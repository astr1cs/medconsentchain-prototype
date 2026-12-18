/**
 * MedConsentChain v2 - audit reconciliation.
 *
 * Compares what the gateway decided (audit/wal.jsonl) with what reached the
 * chain (AccessLogged events), matching on requestId:
 *
 *   completeness = |served requestIds found on-chain| / |served requestIds|
 *
 * Also reported:
 *   duplicates         re-sends after a crash (same requestId logged twice)
 *   mismatched         on-chain decision differs from the WAL
 *   allowedLoggedAfterRevoke
 *                      allowed=true but onChainAllowed=false. onChainAllowed is
 *                      the state when the LOG was mined, which can be after
 *                      the decision, so this alone does not mean a stale allow.
 *   staleAllows        allowed=true although a revocation of that pair had
 *                      already been mined (block timestamp <= decision time)
 *                      and not been followed by a re-grant: the stale-cache
 *                      window. staleAllowGapSec gives how long after the
 *                      revoking block's timestamp each one was served. Block
 *                      timestamps mark the START of a slot, so part of this
 *                      gap precedes the block being visible to any node.
 *   unknownOnChain     entries from this gateway in the scanned range that are
 *                      not in this WAL (other runs or tools)
 *
 * The scan starts at the first block recorded in confirmed.jsonl when
 * present, so older entries from other experiments are not counted.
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

const readJsonl = (p) => (fs.existsSync(p)
  ? fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l))
  : []);

async function getAllLogs(provider, address, topics, fromBlock, head, chunk) {
  const out = [];
  for (let from = fromBlock; from <= head; from += chunk) {
    out.push(...await provider.getLogs({ address, topics, fromBlock: from, toBlock: Math.min(head, from + chunk - 1) }));
  }
  return out;
}

const GRANT_TOL_SEC = 12;   // a re-grant up to one slot after a decision may already have applied

async function reconcile({ provider, contractAddress, fromBlock = 0, walPath, gateway, chunk = 2000 }) {
  const wal = readJsonl(walPath);
  const served = new Map(wal.map((e) => [e.requestId.toLowerCase(), e]));
  const confirmed = readJsonl(path.join(path.dirname(walPath), 'confirmed.jsonl'));
  if (confirmed.length) fromBlock = Math.max(fromBlock, Math.min(...confirmed.map((c) => c.block)) - 1);

  const iface = new ethers.Interface(ABI);
  const head  = Number(await provider.send('eth_blockNumber', []));   // uncached
  const tLog = iface.getEvent('AccessLogged').topicHash;
  const tGrant = iface.getEvent('PermissionGranted').topicHash;
  const tRevoke = iface.getEvent('PermissionRevoked').topicHash;

  const onChain = new Map();   // requestId -> [args]
  for (const l of await getAllLogs(provider, contractAddress, [tLog], fromBlock, head, chunk)) {
    const ev = iface.parseLog(l);
    if (gateway && ev.args.gateway.toLowerCase() !== gateway.toLowerCase()) continue;
    const rid = ev.args.requestId.toLowerCase();
    if (!onChain.has(rid)) onChain.set(rid, []);
    onChain.get(rid).push(ev.args);
  }

  // consent timeline per pair (from deployment, so earlier grants are known)
  const timeline = new Map();   // pair -> [{ ts, kind, expiresAt }]
  const pair = (r, p) => `${r.toLowerCase()}|${p.toLowerCase()}`;
  const consentLogs = await getAllLogs(provider, contractAddress, [[tGrant, tRevoke]], 0, head, chunk)
    .catch(() => []);
  for (const l of consentLogs) {
    const ev = iface.parseLog(l);
    const k = pair(ev.args.recordId, ev.args.provider);
    if (!timeline.has(k)) timeline.set(k, []);
    timeline.get(k).push({
      ts: Number(ev.args.timestamp),
      kind: ev.name === 'PermissionGranted' ? 'grant' : 'revoke',
      expiresAt: ev.name === 'PermissionGranted' ? Number(ev.args.expiresAt) : 0,
    });
  }
  // seconds since the pair's latest mined revocation, or null if not revoked at time t
  const revokedFor = (k, t) => {
    const ev = timeline.get(k) || [];
    const rv = ev.filter((e) => e.kind === 'revoke' && e.ts <= t).map((e) => e.ts);
    if (!rv.length) return null;
    const r = Math.max(...rv);
    if (ev.some((e) => e.kind === 'grant' && e.ts > r && e.ts <= t + GRANT_TOL_SEC)) return null;
    return t - r;
  };

  const missing = [];
  const mismatched = [];
  let duplicates = 0;
  let allowedLoggedAfterRevoke = 0;
  let staleAllows = 0;
  const staleGaps = [];
  for (const [rid, e] of served) {
    const evs = onChain.get(rid);
    if (!evs) { missing.push(rid); continue; }
    if (evs.length > 1) duplicates += evs.length - 1;
    if (evs[0].allowed !== e.allowed) mismatched.push(rid);
    if (evs[0].allowed && !evs[0].onChainAllowed) allowedLoggedAfterRevoke++;
    if (e.allowed) {
      const gap = revokedFor(pair(e.recordId, e.provider), e.at / 1000);
      if (gap !== null) { staleAllows++; staleGaps.push(gap); }
    }
  }
  const unknownOnChain = [...onChain.keys()].filter((rid) => !served.has(rid)).length;

  return {
    served: served.size,
    loggedOnChain: served.size - missing.length,
    completeness: served.size ? (served.size - missing.length) / served.size : 1,
    missing, mismatched, duplicates, allowedLoggedAfterRevoke, staleAllows,
    staleAllowGapSec: staleGaps.length ? {
      min: Math.min(...staleGaps), max: Math.max(...staleGaps),
      median: staleGaps.sort((a, b) => a - b)[Math.floor(staleGaps.length / 2)],
    } : null,
    unknownOnChain,
    scannedFromBlock: fromBlock, head,
  };
}

async function main() {
  const dep = path.join(__dirname, '..', 'results', 'v2', 'deployment.json');
  if (!process.env.CONTRACT_ADDRESS && fs.existsSync(dep)) {
    const d = JSON.parse(fs.readFileSync(dep, 'utf8'));
    process.env.CONTRACT_ADDRESS = d.medConsent;
    process.env.DEPLOY_BLOCK = String(d.deployBlock);
  }
  const dir = process.argv[2] || process.env.AUDIT_DIR || './audit';
  const provider = new ethers.JsonRpcProvider(process.env.RPC_URL);
  const gateway = process.env.GATEWAY_ADDRESS
    || (process.env.GATEWAY_PRIVATE_KEY ? new ethers.Wallet(process.env.GATEWAY_PRIVATE_KEY).address : undefined);
  const r = await reconcile({
    provider,
    contractAddress: process.env.CONTRACT_ADDRESS,
    fromBlock: Number(process.env.DEPLOY_BLOCK || 0),
    walPath: path.join(dir, 'wal.jsonl'),
    gateway,
  });
  const out = { ...r, missing: r.missing.length, mismatched: r.mismatched.length };
  console.log(JSON.stringify(out, null, 2));
  console.log(`\nAudit completeness: ${(r.completeness * 100).toFixed(2)}% (${r.loggedOnChain}/${r.served})`);
  const resDir = path.join(__dirname, '..', 'results', 'v2');
  if (fs.existsSync(resDir)) {
    fs.writeFileSync(path.join(resDir, 'reconcile.json'),
      JSON.stringify({ experiment: 'reconcile', at: new Date().toISOString(), ...out }, null, 2));
  }
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { reconcile };
