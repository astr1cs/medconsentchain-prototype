/**
 * MedConsentChain v2 - audit reconciliation.
 *
 * Compares what the gateway decided (audit/wal.jsonl) with what reached the
 * chain (AccessLogged events), matching on requestId. This is the evidence
 * behind the audit-completeness figure in the paper:
 *
 *   completeness = |served requestIds found on-chain| / |served requestIds|
 *
 * It also reports duplicates (re-sends after a crash), decision mismatches,
 * and stale-cache allows (allowed=true while the chain said false).
 *
 * Usage:
 *   node scripts/reconcile_audit.js [auditDir]
 *   env: RPC_URL, CONTRACT_ADDRESS, DEPLOY_BLOCK, GATEWAY_ADDRESS (optional filter)
 */

'use strict';

require('dotenv').config();
const fs   = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const { ABI }    = require('../proxy/cgp');

async function reconcile({ provider, contractAddress, fromBlock = 0, walPath, gateway, chunk = 2000 }) {
  const wal = fs.existsSync(walPath)
    ? fs.readFileSync(walPath, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
    : [];
  const served = new Map(wal.map((e) => [e.requestId.toLowerCase(), e]));

  const iface = new ethers.Interface(ABI);
  const topic = iface.getEvent('AccessLogged').topicHash;
  const head  = Number(await provider.send('eth_blockNumber', []));   // uncached
  const onChain = new Map();   // requestId -> [events]
  for (let from = fromBlock; from <= head; from += chunk) {
    const logs = await provider.getLogs({
      address: contractAddress, topics: [topic], fromBlock: from, toBlock: Math.min(head, from + chunk - 1),
    });
    for (const l of logs) {
      const ev = iface.parseLog(l);
      if (gateway && ev.args.gateway.toLowerCase() !== gateway.toLowerCase()) continue;
      const rid = ev.args.requestId.toLowerCase();
      if (!onChain.has(rid)) onChain.set(rid, []);
      onChain.get(rid).push(ev.args);
    }
  }

  const missing = [];
  const mismatched = [];
  let duplicates = 0;
  let staleAllows = 0;
  for (const [rid, e] of served) {
    const evs = onChain.get(rid);
    if (!evs) { missing.push(rid); continue; }
    if (evs.length > 1) duplicates += evs.length - 1;
    if (evs[0].allowed !== e.allowed) mismatched.push(rid);
    if (evs[0].allowed && !evs[0].onChainAllowed) staleAllows++;
  }
  const unknownOnChain = [...onChain.keys()].filter((rid) => !served.has(rid)).length;

  return {
    served: served.size,
    loggedOnChain: served.size - missing.length,
    completeness: served.size ? (served.size - missing.length) / served.size : 1,
    missing, mismatched, duplicates, staleAllows, unknownOnChain,
  };
}

async function main() {
  const dir = process.argv[2] || process.env.AUDIT_DIR || './audit';
  const provider = new ethers.JsonRpcProvider(process.env.RPC_URL);
  const r = await reconcile({
    provider,
    contractAddress: process.env.CONTRACT_ADDRESS,
    fromBlock: Number(process.env.DEPLOY_BLOCK || 0),
    walPath: path.join(dir, 'wal.jsonl'),
    gateway: process.env.GATEWAY_ADDRESS,
  });
  console.log(JSON.stringify({ ...r, missing: r.missing.length, mismatched: r.mismatched.length }, null, 2));
  console.log(`\nAudit completeness: ${(r.completeness * 100).toFixed(2)}% (${r.loggedOnChain}/${r.served})`);
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { reconcile };
