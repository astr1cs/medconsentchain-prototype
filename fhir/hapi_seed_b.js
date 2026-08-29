/**
 * MedConsentChain — Seed Hospital B HAPI FHIR Server
 *
 * Seeds the second HAPI instance (Hospital B, port 8081) with the
 * same patient and records as Hospital A — simulating a real
 * cross-institutional scenario where both hospitals hold copies
 * of the patient's record metadata.
 *
 * Run: node fhir/hapi_seed_b.js
 *
 * Prerequisites:
 *   Hospital B running: docker run -d --name hapi-fhir-b -p 8081:8080 hapiproject/hapi:latest
 */

'use strict';

const HAPI_BASE_B = 'http://localhost:8081/fhir';

async function hapiRequest(base, method, path, body) {
  const res = await fetch(`${base}${path}`, {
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
  console.log('  MedConsentChain — Seed Hospital B HAPI FHIR R4');
  console.log('═'.repeat(55));

  // Verify Hospital B is running
  try {
    await fetch(`${HAPI_BASE_B}/metadata`);
    console.log('  ✓ Hospital B HAPI reachable at localhost:8081\n');
  } catch (e) {
    console.error('  ✗ Hospital B HAPI not reachable.');
    console.error('    Run: docker start hapi-fhir-b');
    process.exit(1);
  }

  // Create Patient resource on Hospital B
  console.log('  Creating Patient resource on Hospital B...');
  const patient = await hapiRequest(HAPI_BASE_B, 'PUT', '/Patient/patient-001', {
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
        display: 'MedConsentChain CGP Patient — Hospital B',
      }],
    },
  });
  console.log(`  ✓ Patient created on Hospital B: ${patient.id}`);

  // Create 10 DocumentReference resources on Hospital B
  console.log('\n  Creating DocumentReference resources on Hospital B...');
  for (let i = 1; i <= 10; i++) {
    const recordId = `fhir-record-${i}`;
    const doc = await hapiRequest(HAPI_BASE_B, 'PUT', `/DocumentReference/${recordId}`, {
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
      subject: { reference: 'Patient/patient-001' },
      date:        new Date().toISOString(),
      description: `EHR Record ${i} — Hospital B copy`,
      content: [{
        attachment: {
          contentType: 'application/pdf',
          url:         `ipfs://QmMedConsentChainHospB${recordId}`,
          title:       `Clinical Record ${recordId} (Hospital B)`,
          creation:    new Date().toISOString().split('T')[0],
        },
      }],
      meta: {
        tag: [{
          system:  'https://medconsentchain.io',
          code:    'cgp-controlled',
          display: 'Hospital B — CGP controlled',
        }],
      },
    });
    console.log(`  ✓ DocumentReference on Hospital B: ${doc.id}`);
  }

  console.log('\n' + '═'.repeat(55));
  console.log('  Hospital B seeding complete!');
  console.log(`  Patient:  ${HAPI_BASE_B}/Patient/patient-001`);
  console.log(`  Records:  fhir-record-1 to fhir-record-10`);
  console.log('\n  Next: node fhir/fhir_cross_institutional.js');
  console.log('═'.repeat(55));
}

main().catch(e => {
  console.error('Fatal:', e.message);
  process.exit(1);
});