/**
 * MedConsentChain — Cross-Institutional FHIR Test
 *
 * Tests 8 scenarios proving consent enforced uniformly across
 * Hospital A and Hospital B through one shared CGP:
 *
 *   SC-01: Hospital A granted → 200 OK (real HAPI A resource)
 *   SC-02: Hospital B granted → 200 OK (real HAPI B resource)
 *   SC-03: Hospital A revoked → 403 Forbidden
 *   SC-04: Hospital B still granted after A revoked → 200 OK
 *   SC-05: Hospital B revoked → 403 Forbidden
 *   SC-06: Hospital A still denied after B revoked → 403 Forbidden
 *   SC-07: Re-grant Hospital A → 200 OK (access restored)
 *   SC-08: Unknown provider denied at both hospitals → 403 × 2
 *
 * Run:
 *   node fhir/fhir_cross_test.js
 *
 * Prerequisites:
 *   node fhir/fhir_cross_institutional.js  (in Terminal 1)
 *   node fhir/hapi_seed_b.js               (already done)
 */

'use strict';

require('dotenv').config();
const { ethers } = require('ethers');

const BASE_URL   = 'http://localhost:3848';
const PATIENT_ID = 'patient-001';
const RECORD_ID  = 'fhir-record-1';

async function seedCache(recordId, provider, granted, expiresAt) {
  const res = await fetch(`${BASE_URL}/test/seed`, {
    method:  'POST',
    headers: { 'Content-Type': 'application/json' },
    body:    JSON.stringify({ recordId, provider, granted, expiresAt }),
  });
  return res.json();
}

async function request(hospital, patientId, recordId, providerAddress) {
  const prefix = hospital === 'A' ? 'hospital-a' : 'hospital-b';
  const t0     = performance.now();
  const res    = await fetch(
    `${BASE_URL}/${prefix}/fhir/Patient/${patientId}/DocumentReference/${recordId}`,
    { headers: { 'X-Provider': providerAddress } }
  );
  const ms   = performance.now() - t0;
  const body = await res.json();
  return { status: res.status, ms, body, hospital };
}

function pad(s, n) { return String(s).padEnd(n); }
function icon(pass) { return pass ? '✓' : '✗'; }

async function main() {
  console.log('═'.repeat(72));
  console.log('  MedConsentChain — Cross-Institutional FHIR Evaluation');
  console.log('═'.repeat(72));

  // Check server
  try {
    const h = await fetch(`${BASE_URL}/health`);
    const j = await h.json();
    console.log(`\n  Server   : ${j.status}`);
    console.log(`  Hospital A HAPI: ${j.hospitalA.status} (${j.hospitalA.hapi})`);
    console.log(`  Hospital B HAPI: ${j.hospitalB.status} (${j.hospitalB.hapi})`);
  } catch (e) {
    console.error('\n  ✗ Server not running.');
    console.error('    Start: node fhir/fhir_cross_institutional.js');
    process.exit(1);
  }

  // Generate provider wallets
  const providerA   = ethers.Wallet.createRandom(); // Hospital A's provider
  const providerB   = ethers.Wallet.createRandom(); // Hospital B's provider
  const unknownProv = ethers.Wallet.createRandom(); // Never granted
  const expiresAt   = Math.floor(Date.now() / 1000) + 86400;

  console.log(`\n  Provider A : ${providerA.address.slice(0, 16)}...`);
  console.log(`  Provider B : ${providerB.address.slice(0, 16)}...`);
  console.log(`  Unknown    : ${unknownProv.address.slice(0, 16)}...`);

  const results = [];

  // ── SC-01: Grant Hospital A ───────────────────────────────────────────────
  console.log('\n  Setting up: Grant Hospital A provider...');
  await seedCache(RECORD_ID, providerA.address, true, expiresAt);

  let r = await request('A', PATIENT_ID, RECORD_ID, providerA.address);
  let pass = r.status === 200 && r.body._cgp?.source === 'hapi-fhir-r4';
  results.push({ sc: 'SC-01', desc: 'Hospital A granted → 200 + real HAPI A', pass,
    status: r.status, cache: r.body._cgp?.cacheDecisionMs?.toFixed(4) || 'N/A',
    hospital: 'A', source: r.body._cgp?.source || '-' });
  console.log(`  ${icon(pass)} SC-01 Hospital A granted: HTTP ${r.status} source=${r.body._cgp?.source}`);

  // ── SC-02: Grant Hospital B ───────────────────────────────────────────────
  console.log('  Setting up: Grant Hospital B provider...');
  await seedCache(RECORD_ID, providerB.address, true, expiresAt);

  r = await request('B', PATIENT_ID, RECORD_ID, providerB.address);
  pass = r.status === 200 && r.body._cgp?.source === 'hapi-fhir-r4';
  results.push({ sc: 'SC-02', desc: 'Hospital B granted → 200 + real HAPI B', pass,
    status: r.status, cache: r.body._cgp?.cacheDecisionMs?.toFixed(4) || 'N/A',
    hospital: 'B', source: r.body._cgp?.source || '-' });
  console.log(`  ${icon(pass)} SC-02 Hospital B granted: HTTP ${r.status} source=${r.body._cgp?.source}`);

  // ── SC-03: Revoke Hospital A ──────────────────────────────────────────────
  console.log('  Setting up: Revoke Hospital A provider...');
  await seedCache(RECORD_ID, providerA.address, false);

  r = await request('A', PATIENT_ID, RECORD_ID, providerA.address);
  pass = r.status === 403;
  results.push({ sc: 'SC-03', desc: 'Hospital A revoked → 403 Forbidden', pass,
    status: r.status, cache: r.body._cgp?.cacheDecisionMs?.toFixed(4) || 'N/A',
    hospital: 'A', source: '-' });
  console.log(`  ${icon(pass)} SC-03 Hospital A revoked: HTTP ${r.status}`);

  // ── SC-04: Hospital B still accessible after A revoked ────────────────────
  r = await request('B', PATIENT_ID, RECORD_ID, providerB.address);
  pass = r.status === 200;
  results.push({ sc: 'SC-04', desc: 'Hospital B still granted (A revoked ≠ B revoked)', pass,
    status: r.status, cache: r.body._cgp?.cacheDecisionMs?.toFixed(4) || 'N/A',
    hospital: 'B', source: r.body._cgp?.source || '-' });
  console.log(`  ${icon(pass)} SC-04 Hospital B still granted: HTTP ${r.status}`);

  // ── SC-05: Revoke Hospital B ──────────────────────────────────────────────
  console.log('  Setting up: Revoke Hospital B provider...');
  await seedCache(RECORD_ID, providerB.address, false);

  r = await request('B', PATIENT_ID, RECORD_ID, providerB.address);
  pass = r.status === 403;
  results.push({ sc: 'SC-05', desc: 'Hospital B revoked → 403 Forbidden', pass,
    status: r.status, cache: r.body._cgp?.cacheDecisionMs?.toFixed(4) || 'N/A',
    hospital: 'B', source: '-' });
  console.log(`  ${icon(pass)} SC-05 Hospital B revoked: HTTP ${r.status}`);

  // ── SC-06: Hospital A still denied ───────────────────────────────────────
  r = await request('A', PATIENT_ID, RECORD_ID, providerA.address);
  pass = r.status === 403;
  results.push({ sc: 'SC-06', desc: 'Hospital A still denied after B revoked', pass,
    status: r.status, cache: r.body._cgp?.cacheDecisionMs?.toFixed(4) || 'N/A',
    hospital: 'A', source: '-' });
  console.log(`  ${icon(pass)} SC-06 Hospital A still denied: HTTP ${r.status}`);

  // ── SC-07: Re-grant Hospital A ────────────────────────────────────────────
  console.log('  Setting up: Re-grant Hospital A provider...');
  await seedCache(RECORD_ID, providerA.address, true, expiresAt);

  r = await request('A', PATIENT_ID, RECORD_ID, providerA.address);
  pass = r.status === 200;
  results.push({ sc: 'SC-07', desc: 'Re-grant Hospital A → 200 OK (access restored)', pass,
    status: r.status, cache: r.body._cgp?.cacheDecisionMs?.toFixed(4) || 'N/A',
    hospital: 'A', source: r.body._cgp?.source || '-' });
  console.log(`  ${icon(pass)} SC-07 Re-grant Hospital A: HTTP ${r.status}`);

  // ── SC-08: Unknown provider denied at both hospitals ──────────────────────
  const r8a = await request('A', PATIENT_ID, RECORD_ID, unknownProv.address);
  const r8b = await request('B', PATIENT_ID, RECORD_ID, unknownProv.address);
  pass = r8a.status === 403 && r8b.status === 403;
  results.push({ sc: 'SC-08', desc: 'Unknown provider denied at both hospitals', pass,
    status: `A:${r8a.status} B:${r8b.status}`,
    cache: r8a.body._cgp?.cacheDecisionMs?.toFixed(4) || 'N/A',
    hospital: 'A+B', source: '-' });
  console.log(`  ${icon(pass)} SC-08 Unknown provider: Hospital A=${r8a.status} Hospital B=${r8b.status}`);

  // ── Results Table ─────────────────────────────────────────────────────────
  console.log('\n' + '═'.repeat(72));
  console.log('  CROSS-INSTITUTIONAL RESULTS');
  console.log('═'.repeat(72));
  console.log(
    pad('SC', 7), pad('Hosp', 6), pad('Expected', 32),
    pad('HTTP', 12), pad('Cache(ms)', 11), 'Result'
  );
  console.log('─'.repeat(72));

  let passed = 0;
  for (const r of results) {
    if (r.pass) passed++;
    console.log(
      pad(r.sc, 7), pad(r.hospital, 6), pad(r.desc.slice(0, 30), 32),
      pad(r.status, 12), pad(r.cache, 11), r.pass ? 'PASS' : 'FAIL'
    );
  }
  console.log('─'.repeat(72));
  console.log(`  Total: ${passed}/8 passed | ${passed === 8 ? 'ALL PASS ✓' : 'SOME FAILED ✗'}`);

  // ── Summary for paper ─────────────────────────────────────────────────────
  const cacheTimes = results.map(r => parseFloat(r.cache)).filter(v => !isNaN(v));
  const meanCache  = cacheTimes.reduce((a,b) => a+b, 0) / cacheTimes.length;
  const maxCache   = Math.max(...cacheTimes);

  console.log('\n' + '═'.repeat(72));
  console.log('  ── PASTE THIS INTO CLAUDE ──');
  console.log('  ' + '─'.repeat(55));
  console.log(`  Passed: ${passed}/8`);
  console.log(`  SC-01 (A granted):          ${results[0].pass ? 'PASS' : 'FAIL'} HTTP ${results[0].status}`);
  console.log(`  SC-02 (B granted):          ${results[1].pass ? 'PASS' : 'FAIL'} HTTP ${results[1].status}`);
  console.log(`  SC-03 (A revoked):          ${results[2].pass ? 'PASS' : 'FAIL'} HTTP ${results[2].status}`);
  console.log(`  SC-04 (B still granted):    ${results[3].pass ? 'PASS' : 'FAIL'} HTTP ${results[3].status}`);
  console.log(`  SC-05 (B revoked):          ${results[4].pass ? 'PASS' : 'FAIL'} HTTP ${results[4].status}`);
  console.log(`  SC-06 (A still denied):     ${results[5].pass ? 'PASS' : 'FAIL'} HTTP ${results[5].status}`);
  console.log(`  SC-07 (A re-granted):       ${results[6].pass ? 'PASS' : 'FAIL'} HTTP ${results[6].status}`);
  console.log(`  SC-08 (unknown both hosp):  ${results[7].pass ? 'PASS' : 'FAIL'} HTTP ${results[7].status}`);
  console.log(`  Mean cache decision: ${meanCache.toFixed(4)}ms`);
  console.log(`  Max cache decision:  ${maxCache.toFixed(4)}ms`);
  console.log(`  All sub-millisecond: ${maxCache < 1.0 ? 'YES ✓' : 'NO ✗'}`);
  console.log('  ' + '─'.repeat(55));
}

main().catch(e => {
  console.error('Fatal:', e.message);
  process.exit(1);
});