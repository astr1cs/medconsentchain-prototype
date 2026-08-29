/**
 * MedConsentChain — Cross-Institutional FHIR Server
 *
 * Demonstrates the hexagonal architecture's cross-institutional
 * consent management. Two hospital adapters (A and B) connect to
 * their respective HAPI FHIR instances through ONE shared CGP.
 *
 * Architecture:
 *   Hospital A (HAPI :8080) ─┐
 *                             ├─ CGP Cache ─ MedConsent (Sepolia)
 *   Hospital B (HAPI :8081) ─┘
 *
 * Endpoints:
 *   GET /hospital-a/fhir/Patient/:patientId/DocumentReference/:recordId
 *   GET /hospital-b/fhir/Patient/:patientId/DocumentReference/:recordId
 *   POST /test/seed
 *   GET /health
 *
 * Run: node fhir/fhir_cross_institutional.js
 * Test: node fhir/fhir_cross_test.js
 */

'use strict';

require('dotenv').config();
const express    = require('express');
const { ethers } = require('ethers');

const PORT             = 3848;   // Different port from single-hospital server
const HAPI_A           = 'http://localhost:8080/fhir';
const HAPI_B           = 'http://localhost:8081/fhir';
const CONTRACT_ADDRESS = '0xCa90Ec6366181f791f95873E849FB4561bee6fB4';
const INFURA_URL       = process.env.INFURA_URL;
const PRIVATE_KEY      = process.env.PRIVATE_KEY;

const CONTRACT_ABI = [
  'function addRecord(string recordId, bytes32 contentHash, string ipfsPointer, string wrappedKey) external',
  'function grantPermission(string recordId, address provider, uint256 durationSeconds) external',
  'function revokePermission(string recordId, address provider) external',
  'function checkPermission(string recordId, address provider) external returns (bool)',
  'event PermissionGranted(string recordId, address provider, uint256 expiresAt, uint256 timestamp)',
  'event PermissionRevoked(string recordId, address provider, uint256 timestamp)',
  'event AccessLogged(string recordId, address provider, bool allowed, uint256 timestamp)',
];

// ─── Shared CGP — single enforcement boundary for ALL hospitals ───────────────

class ConsentGatedProxy {
  constructor(contract) {
    this.contract    = contract;
    this.cache       = new Map();
    this.accessLog   = [];   // in-memory audit log for test verification
    this._subscribeToEvents();
  }

  _key(recordId, provider) {
    return `${recordId}:${provider.toLowerCase()}`;
  }

  _onGranted(recordId, provider, expiresAt) {
    this.cache.set(this._key(recordId, provider), {
      granted: true, expiresAt: Number(expiresAt),
    });
    console.log(`[CGP] GRANT  ${recordId} → ${provider.slice(0,10)}...`);
  }

  _onRevoked(recordId, provider) {
    this.cache.set(this._key(recordId, provider), { granted: false, expiresAt: 0 });
    console.log(`[CGP] REVOKE ${recordId} → ${provider.slice(0,10)}... (ALL hospitals)`);
  }

  _subscribeToEvents() {
    this.contract.on('PermissionGranted', (r, p, e) => this._onGranted(r, p, e));
    this.contract.on('PermissionRevoked', (r, p)    => this._onRevoked(r, p));
    console.log('[CGP] Subscribed to on-chain events — enforcing for ALL hospitals');
  }

  seedGrant(recordId, provider, expiresAt) {
    this._onGranted(recordId, provider, expiresAt || Math.floor(Date.now()/1000) + 86400);
  }

  seedRevoke(recordId, provider) { this._onRevoked(recordId, provider); }

  checkCache(recordId, provider) {
    const entry = this.cache.get(this._key(recordId, provider));
    if (!entry || !entry.granted) return false;
    if (entry.expiresAt > 0 && Math.floor(Date.now()/1000) > entry.expiresAt) return false;
    return true;
  }

  async logAccessOnChain(recordId, provider) {
    try {
      const tx = await this.contract.checkPermission(recordId, provider);
      console.log(`[CGP] AccessLogged tx=${tx.hash}`);
    } catch (e) {
      console.warn(`[CGP] AccessLogged failed (non-fatal): ${e.message.slice(0,60)}`);
    }
  }
}

// ─── HAPI fetch helper ────────────────────────────────────────────────────────

async function fetchFromHapi(hapiBase, hospitalName, patientId, recordId) {
  const patRes = await fetch(`${hapiBase}/Patient/${patientId}`, {
    headers: { Accept: 'application/fhir+json' },
  });
  if (!patRes.ok) return { found: false, reason: `Patient not found on ${hospitalName}` };

  const docRes = await fetch(`${hapiBase}/DocumentReference/${recordId}`, {
    headers: { Accept: 'application/fhir+json' },
  });
  if (!docRes.ok) return { found: false, reason: `Record not found on ${hospitalName}` };

  const document = await docRes.json();
  return { found: true, document, hospital: hospitalName, hapiBase };
}

// ─── Build FHIR handler factory ───────────────────────────────────────────────

function buildFhirHandler(cgp, hapiBase, hospitalName) {
  return async (req, res) => {
    const { patientId, recordId } = req.params;
    const provider = req.headers['x-provider'];
    const t0 = Date.now();

    if (!provider) {
      return res.status(400).json({
        resourceType: 'OperationOutcome',
        issue: [{ severity: 'error', code: 'required',
          diagnostics: 'X-Provider header required' }],
      });
    }

    // Shared CGP cache check — same cache for both hospitals
    const cacheStart  = performance.now();
    const allowed     = cgp.checkCache(recordId, provider);
    const cacheTimeMs = performance.now() - cacheStart;

    console.log(
      `[${hospitalName}] ${allowed ? 'GRANT' : 'DENY '} ` +
      `record=${recordId} provider=${provider.slice(0,10)}... ` +
      `cache=${cacheTimeMs.toFixed(4)}ms`
    );

    // Log to in-memory audit
    cgp.accessLog.push({
      hospital: hospitalName, recordId, provider,
      allowed, cacheTimeMs, timestamp: Date.now(),
    });

    // Async on-chain audit log
    cgp.logAccessOnChain(recordId, provider);

    if (!allowed) {
      return res.status(403).json({
        resourceType: 'OperationOutcome',
        issue: [{ severity: 'error', code: 'forbidden',
          diagnostics: `Access denied by MedConsentChain CGP for ${hospitalName}.` }],
        _cgp: { hospital: hospitalName, cacheDecisionMs: cacheTimeMs, allowed: false },
      });
    }

    // Fetch from THIS hospital's HAPI instance
    const hapiResult = await fetchFromHapi(hapiBase, hospitalName, patientId, recordId);
    if (!hapiResult.found) {
      return res.status(404).json({
        resourceType: 'OperationOutcome',
        issue: [{ severity: 'error', code: 'not-found',
          diagnostics: hapiResult.reason }],
      });
    }

    return res.status(200).json({
      ...hapiResult.document,
      _cgp: {
        hospital:        hospitalName,
        hapiBase:        hapiBase,
        cacheDecisionMs: cacheTimeMs,
        totalMs:         Date.now() - t0,
        allowed:         true,
        source:          'hapi-fhir-r4',
      },
    });
  };
}

// ─── Server ───────────────────────────────────────────────────────────────────

async function startServer() {
  if (!INFURA_URL || !PRIVATE_KEY) {
    console.error('Missing INFURA_URL or PRIVATE_KEY in .env');
    process.exit(1);
  }

  // Verify both HAPI instances
  for (const [name, url] of [['Hospital A', HAPI_A], ['Hospital B', HAPI_B]]) {
    try {
      const r = await fetch(`${url}/metadata`);
      if (!r.ok) throw new Error('non-200');
      console.log(`[Server] ✓ ${name} HAPI verified at ${url}`);
    } catch (e) {
      console.error(`[Server] ✗ ${name} HAPI not reachable at ${url}`);
      process.exit(1);
    }
  }

  const provider = new ethers.JsonRpcProvider(INFURA_URL);
  const wallet   = new ethers.Wallet(PRIVATE_KEY, provider);
  const contract = new ethers.Contract(CONTRACT_ADDRESS, CONTRACT_ABI, wallet);
  const cgp      = new ConsentGatedProxy(contract);

  console.log(`[Server] Wallet   : ${wallet.address}`);
  console.log(`[Server] Contract : ${CONTRACT_ADDRESS}`);
  console.log(`[Server] CGP      : shared enforcement for Hospital A + B`);

  const app = express();
  app.use(express.json());

  // Health check
  app.get('/health', async (req, res) => {
    const [statusA, statusB] = await Promise.all([
      fetch(`${HAPI_A}/metadata`).then(r => r.ok ? 'ok' : 'error').catch(() => 'unreachable'),
      fetch(`${HAPI_B}/metadata`).then(r => r.ok ? 'ok' : 'error').catch(() => 'unreachable'),
    ]);
    res.json({
      status: 'ok', contract: CONTRACT_ADDRESS,
      hospitalA: { hapi: HAPI_A, status: statusA },
      hospitalB: { hapi: HAPI_B, status: statusB },
      cacheSize: cgp.cache.size,
      auditLogSize: cgp.accessLog.length,
    });
  });

  // Seed endpoint
  app.post('/test/seed', (req, res) => {
    const { recordId, provider, granted, expiresAt } = req.body;
    if (!recordId || !provider) return res.status(400).json({ error: 'recordId and provider required' });
    if (granted) cgp.seedGrant(recordId, provider, expiresAt);
    else         cgp.seedRevoke(recordId, provider);
    res.json({ seeded: true, recordId, provider, granted });
  });

  // Audit log endpoint (for test verification)
  app.get('/test/audit', (req, res) => {
    res.json({ log: cgp.accessLog, total: cgp.accessLog.length });
  });

  // ── Hospital A endpoint ────────────────────────────────────────────────────
  app.get(
    '/hospital-a/fhir/Patient/:patientId/DocumentReference/:recordId',
    buildFhirHandler(cgp, HAPI_A, 'Hospital-A')
  );

  // ── Hospital B endpoint ────────────────────────────────────────────────────
  app.get(
    '/hospital-b/fhir/Patient/:patientId/DocumentReference/:recordId',
    buildFhirHandler(cgp, HAPI_B, 'Hospital-B')
  );

  app.listen(PORT, () => {
    console.log(`\n[Server] Cross-institutional FHIR server on http://localhost:${PORT}`);
    console.log(`[Server] Hospital A: /hospital-a/fhir/Patient/:id/DocumentReference/:rid`);
    console.log(`[Server] Hospital B: /hospital-b/fhir/Patient/:id/DocumentReference/:rid`);
    console.log(`[Server] Ready. Run: node fhir/fhir_cross_test.js\n`);
  });
}

startServer().catch(e => {
  console.error('Fatal:', e.message);
  process.exit(1);
});