/**
 * MedConsentChain — Step 2: Seed HAPI FHIR Server
 *
 * Creates real FHIR R4 resources on the local HAPI FHIR server:
 *   - 1 Patient resource (patient-001)
 *   - 10 DocumentReference resources (fhir-record-1 to fhir-record-10)
 *
 * Run: node fhir/hapi_seed.js
 *
 * Prerequisites:
 *   HAPI FHIR must be running: docker run -d --name hapi-fhir -p 8080:8080 hapiproject/hapi:latest
 *
 * Takes: ~30 seconds
 */

'use strict';

const HAPI_BASE = 'http://localhost:8080/fhir';

async function hapiRequest(method, path, body) {
  const res = await fetch(`${HAPI_BASE}${path}`, {
    method,
    headers: { 'Content-Type': 'application/fhir+json', 'Accept': 'application/fhir+json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json();
  if (!res.ok) {
    throw new Error(`HAPI ${method} ${path} → ${res.status}: ${JSON.stringify(json).slice(0, 200)}`);
  }
  return json;
}

async function main() {
  console.log('═'.repeat(55));
  console.log('  MedConsentChain — Seed HAPI FHIR R4 Server');
  console.log('═'.repeat(55));

  // ── Verify HAPI is running ─────────────────────────────────────────────────
  try {
    await fetch(`${HAPI_BASE}/metadata`);
    console.log('  ✓ HAPI FHIR server reachable at localhost:8080\n');
  } catch (e) {
    console.error('  ✗ HAPI FHIR not reachable. Is Docker running?');
    console.error('    Run: docker start hapi-fhir');
    process.exit(1);
  }

  // ── Create Patient resource ────────────────────────────────────────────────
  console.log('  Creating Patient resource...');
  const patient = await hapiRequest('PUT', '/Patient/patient-001', {
    resourceType: 'Patient',
    id:           'patient-001',
    identifier: [{
      system: 'https://medconsentchain.io/patient-id',
      value:  'patient-001',
    }],
    name: [{
      family: 'MedConsent',
      given:  ['Test', 'Patient'],
    }],
    gender:    'unknown',
    birthDate: '1990-01-01',
    meta: {
      tag: [{
        system:  'https://medconsentchain.io',
        code:    'cgp-patient',
        display: 'MedConsentChain CGP Patient',
      }],
    },
  });
  console.log(`  ✓ Patient created: ${patient.id}`);

  // ── Create 10 DocumentReference resources ─────────────────────────────────
  console.log('\n  Creating DocumentReference resources...');

  const records = [];
  for (let i = 1; i <= 10; i++) {
    const recordId = `fhir-record-${i}`;
    const doc = await hapiRequest('PUT', `/DocumentReference/${recordId}`, {
      resourceType: 'DocumentReference',
      id:           recordId,
      status:       'current',
      type: {
        coding: [{
          system:  'http://loinc.org',
          code:    '34133-9',
          display: 'Summary of episode note',
        }],
      },
      subject: {
        reference: 'Patient/patient-001',
      },
      date: new Date().toISOString(),
      description: `EHR Record ${i} for MedConsentChain CGP evaluation`,
      content: [{
        attachment: {
          contentType: 'application/pdf',
          url:         `ipfs://QmMedConsentChain${recordId}`,
          title:       `Clinical Record ${recordId}`,
          creation:    new Date().toISOString().split('T')[0],
        },
      }],
      context: {
        period: {
          start: new Date().toISOString(),
        },
      },
      meta: {
        tag: [{
          system:  'https://medconsentchain.io',
          code:    'cgp-controlled',
          display: 'Access controlled by MedConsentChain CGP',
        }],
      },
    });
    records.push(doc.id);
    console.log(`  ✓ DocumentReference created: ${doc.id}`);
  }

  // ── Verify resources ───────────────────────────────────────────────────────
  console.log('\n  Verifying resources on HAPI...');
  const patientCheck = await hapiRequest('GET', '/Patient/patient-001');
  console.log(`  ✓ Patient verified: ${patientCheck.id}`);

  const docCheck = await hapiRequest('GET', '/DocumentReference/fhir-record-1');
  console.log(`  ✓ DocumentReference verified: ${docCheck.id}`);

  console.log('\n' + '═'.repeat(55));
  console.log('  Seeding complete!');
  console.log(`  Patient:    ${HAPI_BASE}/Patient/patient-001`);
  console.log(`  Records:    fhir-record-1 to fhir-record-10`);
  console.log('\n  Next: node fhir/fhir_server_hapi.js');
  console.log('═'.repeat(55));
}

main().catch(e => {
  console.error('Fatal:', e.message);
  process.exit(1);
});