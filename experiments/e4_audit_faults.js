/**
 * E4 - audit completeness under injected faults.
 *
 * Runs the real gateway code in-process (createGateway + ConsentGatedProxy +
 * AuditQueue) against the deployed contract, with a stub FHIR backend so
 * only the audit path is being tested. Faults:
 *
 *   F1  flush failures: each logAccessBatch call fails with probability --fail
 *       (simulated RPC errors; entries must stay pending and be retried)
 *   F2  crashes: at --crashes evenly spaced points the gateway is torn down
 *       WITHOUT flushing (in-memory queue lost) and a new one is built from
 *       the same audit directory, as after a process kill and restart
 *
 * Requests are a mix of granted and denied providers. Afterwards the queue
 * is drained and scripts/reconcile_audit.js compares served requestIds
 * with on-chain AccessLogged events.
 *
 * STOP the standalone gateway (npm run gateway) first: this script signs
 * audit transactions with the same gateway key, and two processes sending
 * from one key collide on nonces.
 *
 *   node experiments/e4_audit_faults.js --requests=300 --fail=0.3 --crashes=3
 */

'use strict';

const os   = require('os');
const fs   = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const L = require('./lib');
const C = require('./client');
const { ConsentGatedProxy } = require('../proxy/cgp');
const { AuditQueue } = require('../proxy/auditQueue');
const { createGateway } = require('../fhir/fhir_gateway');
const { reconcile } = require('../scripts/reconcile_audit');
const eip712 = require('../proxy/eip712');

const N        = Number(L.arg('requests', '300'));
const FAIL     = Number(L.arg('fail', '0.3'));
const CRASHES  = Number(L.arg('crashes', '3'));
const DOC      = 'fhir-record-1';

function flakyContract(real, rate, counter) {
  return {
    logAccessBatch: (...a) => {
      if (Math.random() < rate) { counter.injected++; return Promise.reject(new Error('injected RPC failure')); }
      return real.logAccessBatch(...a);
    },
  };
}

async function startGateway(p, gatewaySigner, d, dir, counter) {
  const cgp = await new ConsentGatedProxy({
    provider: p, gatewaySigner, contractAddress: d.medConsent, fromBlock: d.deployBlock,
  }).init();
  cgp.start(Number(L.env('POLL_MS', '2000')));
  const audit = new AuditQueue({ dir, contract: flakyContract(cgp.contract, FAIL, counter), batchSize: 25 });
  const app = createGateway({
    cgp, audit, hospitals: { A: 'http://stub/fhir' },
    fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ resourceType: 'DocumentReference', id: DOC }) }),
  });
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  process.env.GATEWAY_URL = `http://127.0.0.1:${server.address().port}`;
  return { cgp, audit, server };
}

async function main() {
  const p = L.provider();
  const { patient, gateway } = L.wallets(p);
  const d = L.deployment();
  const mc = L.contract('MedConsent', d.medConsent, patient);
  const recordId = await C.ensureRecord(mc, DOC);
  const dom = await C.domainFor(p, d.medConsent);

  const granted = ethers.Wallet.createRandom();
  const denied  = ethers.Wallet.createRandom();
  await (await L.sendWithRetry(() => mc.grantPermission(recordId, granted.address, 3600, C.WRAPPED))).wait(1);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e4-audit-'));
  const counter = { injected: 0 };
  const crashAt = new Set(Array.from({ length: CRASHES }, (_, k) => Math.floor(((k + 1) * N) / (CRASHES + 1))));
  const fromBlock = await L.headBlock(p);

  let g = await startGateway(p, gateway, d, dir, counter);
  let crashes = 0;
  let lostInMemory = 0;
  const statuses = {};
  for (let i = 0; i < N; i++) {
    const who = i % 3 === 0 ? denied : granted;
    const r = await C.signedGet(who, dom, 'A', DOC);
    statuses[r.status] = (statuses[r.status] || 0) + 1;
    if (i % 25 === 24) {                                 // periodic flush, may fail
      const n = await g.audit.flush();
      if (n === 0 && g.audit.lastError && !/injected/.test(g.audit.lastError)) console.warn(`flush error: ${g.audit.lastError}`);
    }
    if (crashAt.has(i)) {
      lostInMemory += g.audit.pendingCount;            // what a crash would lose without the WAL
      g.server.close();
      g.cgp.stop();
      g = await startGateway(p, gateway, d, dir, counter);
      crashes++;
      console.log(`crash ${crashes} at request ${i + 1}: restart recovered ${g.audit.stats.recovered} pending entries`);
    }
  }
  // drain with retries (failures are still being injected)
  for (let k = 0; k < 200 && g.audit.pendingCount > 0; k++) await g.audit.flush();
  if (g.audit.pendingCount > 0) console.warn(`still pending: ${g.audit.pendingCount} (last error: ${g.audit.lastError})`);
  g.server.close();
  g.cgp.stop();

  const r = await reconcile({
    provider: p, contractAddress: d.medConsent, fromBlock,
    walPath: path.join(dir, 'wal.jsonl'), gateway: gateway.address,
  });
  const summary = {
    requests: N, statuses, failRate: FAIL, injectedFailures: counter.injected,
    crashes, entriesPendingAtCrashes: lostInMemory,
    served: r.served, loggedOnChain: r.loggedOnChain,
    completeness: r.completeness, missing: r.missing.length,
    duplicates: r.duplicates, mismatched: r.mismatched.length, staleAllows: r.staleAllows,
  };
  console.log('\n', summary);
  console.log(`\nAudit completeness under faults: ${(r.completeness * 100).toFixed(2)}% ` +
    `(${r.loggedOnChain}/${r.served}), ${counter.injected} injected RPC failures, ${crashes} crashes`);
  L.save('e4_audit_faults', { summary });
}

main().catch((e) => { console.error(e); process.exit(1); });
