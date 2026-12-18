/**
 * E6 - FHIR end-to-end: cross-institutional scenarios + latency breakdown.
 *
 * Needs: HAPI A and B up and seeded (npm run hapi:up; node fhir/hapi_seed_v2.js)
 * and the gateway running (npm run gateway). Every consent change is a real
 * transaction that reaches the gateway only through its chain sync (the v1
 * /test/seed shortcut no longer exists).
 *
 * Part 1: scenarios SC-01..SC-10 (two hospitals, two providers)
 * Part 2: --reps granted and --reps denied requests per hospital, reporting
 *         the gateway's own breakdown (authMs, decisionMs, walMs, backendMs,
 *         totalMs) and the client round trip.
 *
 *   node experiments/e6_fhir_e2e.js --reps=200
 */

'use strict';

const { ethers } = require('ethers');
const L = require('./lib');
const C = require('./client');
const eip712 = require('../proxy/eip712');

const REPS = Number(L.arg('reps', '200'));
const DOC  = L.arg('doc', 'fhir-record-2');

async function main() {
  const p = L.provider();
  const { patient } = L.wallets(p);
  const d = L.deployment();
  const mc = L.contract('MedConsent', d.medConsent, patient);
  const dom = await C.domainFor(p, d.medConsent);
  const recordId = await C.ensureRecord(mc, DOC);

  const pA = ethers.Wallet.createRandom();   // clinician at Hospital A
  const pB = ethers.Wallet.createRandom();   // clinician at Hospital B
  const stranger = ethers.Wallet.createRandom();

  async function chain(fn) {
    const rc = await (await L.sendWithRetry(fn)).wait(1);
    await C.waitSynced(rc.blockNumber);
    return rc;
  }

  const scenarios = [];
  async function sc(id, desc, hospital, signer, expect, opts = {}) {
    const r = await C.signedGet(signer, dom, hospital, DOC, opts.headers || {});
    const pass = r.status === expect
      && (expect !== 200 || r.body?.resourceType === 'DocumentReference');
    scenarios.push({ id, desc, hospital, expect, got: r.status, pass,
      reason: r.body?._cgp?.reason || r.body?.issue?.[0]?.diagnostics, totalMs: r.body?._cgp?.totalMs, rttMs: r.rttMs });
    console.log(`${pass ? 'PASS' : 'FAIL'} ${id} [${hospital}] ${desc}: ${r.status}`);
  }

  // ---- Part 1: scenarios
  let grcA = await chain(() => mc.grantPermission(recordId, pA.address, 3600, C.WRAPPED));
  await sc('SC-01', 'grant A -> real HAPI A resource', 'A', pA, 200);
  await chain(() => mc.grantPermission(recordId, pB.address, 3600, C.WRAPPED));
  await sc('SC-02', 'grant B -> real HAPI B resource', 'B', pB, 200);
  await chain(() => mc.revokePermission(recordId, pA.address));
  await sc('SC-03', 'revoke A on-chain -> 403', 'A', pA, 403);
  await sc('SC-04', 'B unaffected by A revoke (per-provider isolation)', 'B', pB, 200);
  const gB = await eip712.latestGrantedAt(mc, recordId, pB.address, d.deployBlock);
  const intent = await eip712.signRevokeIntent(patient.wallet, dom, { recordId, provider: pB.address, grantedAt: gB });
  await C.postIntent(intent);
  await sc('SC-05', 'signed revoke intent for B -> 403 before any tx', 'B', pB, 403);
  await chain(() => mc.revokePermission(recordId, pB.address));
  await sc('SC-06', 'A still denied after B revoke', 'A', pA, 403);
  grcA = await chain(() => mc.grantPermission(recordId, pA.address, 3600, C.WRAPPED));
  await sc('SC-07', 're-grant A -> 200 (Revoked -> Granted)', 'A', pA, 200);
  await sc('SC-08a', 'never-granted provider denied at A', 'A', stranger, 403);
  await sc('SC-08b', 'never-granted provider denied at B', 'B', stranger, 403);
  await sc('SC-09', 'stranger claims to be A (spoofed X-Provider) -> 401', 'A', stranger, 401,
    { headers: { 'X-Provider': pA.address } });
  const req = await eip712.signAccessRequest(pA, dom, { recordId });
  const hdr = { 'X-Provider': req.provider, 'X-Request-Id': req.requestId, 'X-Issued-At': String(req.issuedAt), 'X-Signature': req.signature };
  const url = `${C.GATEWAY_URL()}/fhir/A/DocumentReference/${DOC}`;
  await fetch(url, { headers: hdr });
  const replay = await fetch(url, { headers: hdr });
  scenarios.push({ id: 'SC-10', desc: 'replayed signed request -> 401', hospital: 'A', expect: 401, got: replay.status, pass: replay.status === 401 });
  console.log(`${replay.status === 401 ? 'PASS' : 'FAIL'} SC-10 [A] replayed signed request: ${replay.status}`);

  // ---- Part 2: latency breakdown (pA granted, stranger denied)
  await chain(() => mc.grantPermission(recordId, pB.address, 3600, C.WRAPPED));
  const lat = {};
  for (const [label, hosp, who, want] of [
    ['granted_A', 'A', pA, 200], ['granted_B', 'B', pB, 200],
    ['denied_A', 'A', stranger, 403], ['denied_B', 'B', stranger, 403],
  ]) {
    const rows = [];
    for (let i = 0; i < REPS; i++) {
      const r = await C.signedGet(who, dom, hosp, DOC);
      if (r.status !== want) throw new Error(`${label}: expected ${want}, got ${r.status}`);
      rows.push({ ...r.body._cgp, rttMs: r.rttMs });
    }
    lat[label] = {};
    for (const k of ['authMs', 'decisionMs', 'walMs', 'backendMs', 'totalMs', 'rttMs']) {
      const xs = rows.map((x) => x[k]).filter((x) => typeof x === 'number');
      if (xs.length) lat[label][k] = L.stats(xs);
    }
    console.log(`${label.padEnd(10)} gateway total ${L.fmt(lat[label].totalMs, ' ms')} | client RTT p50 ${lat[label].rttMs.p50.toFixed(1)} ms`);
  }

  const passed = scenarios.filter((s) => s.pass).length;
  console.log(`\nScenarios: ${passed}/${scenarios.length} passed`);
  L.save('e6_fhir_e2e', { reps: REPS, scenarios, passed, total: scenarios.length, latency: lat });
}

main().catch((e) => { console.error(e); process.exit(1); });
