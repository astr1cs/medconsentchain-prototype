/**
 * Seed every HAPI server in HOSPITALS with Patient/patient-001 and
 * DocumentReference/fhir-record-1..10 (same ids on each hospital).
 *
 *   npm run hapi:up      (wait ~60 s for HAPI to start)
 *   node fhir/hapi_seed_v2.js
 */

'use strict';

require('dotenv').config();
const { parseHospitals } = require('./fhir_gateway');

const HOSPITALS = parseHospitals(process.env.HOSPITALS || 'A=http://localhost:8080/fhir,B=http://localhost:8081/fhir');
const N = 10;

async function put(base, path, body) {
  const r = await fetch(`${base}${path}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/fhir+json' }, body: JSON.stringify(body),
  });
  if (!r.ok) throw new Error(`${base}${path} -> ${r.status} ${await r.text()}`);
  return r.json();
}

async function waitUp(name, base, timeoutMs = 240000) {
  const t0 = Date.now();
  for (;;) {
    try {
      const r = await fetch(`${base}/metadata`);
      if (r.ok) return;
    } catch { /* still starting */ }
    if (Date.now() - t0 > timeoutMs) throw new Error(`HAPI ${name} not reachable at ${base}`);
    console.log(`waiting for HAPI ${name}...`);
    await new Promise((r) => setTimeout(r, 5000));
  }
}

async function seed(name, base) {
  await waitUp(name, base);
  await put(base, '/Patient/patient-001', {
    resourceType: 'Patient', id: 'patient-001',
    identifier: [{ system: 'https://medconsentchain.io/patient', value: 'patient-001' }],
    name: [{ family: 'Test', given: ['Patient'] }],
  });
  for (let i = 1; i <= N; i++) {
    await put(base, `/DocumentReference/fhir-record-${i}`, {
      resourceType: 'DocumentReference', id: `fhir-record-${i}`, status: 'current',
      type: { coding: [{ system: 'http://loinc.org', code: '34133-9', display: 'Summary of episode note' }] },
      subject: { reference: 'Patient/patient-001' },
      description: `Hospital ${name} clinical record ${i}`,
      content: [{ attachment: { contentType: 'application/pdf', url: `ipfs://record-${i}`, title: `Record ${i} (${name})` } }],
    });
  }
  console.log(`Hospital ${name}: Patient/patient-001 and ${N} DocumentReferences at ${base}`);
}

(async () => {
  for (const [name, base] of Object.entries(HOSPITALS)) await seed(name, base);
})().catch((e) => { console.error(e.message); process.exit(1); });
