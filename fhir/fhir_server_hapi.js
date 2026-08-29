/**
 * MedConsentChain — FHIR R4 Hospital Adapter (HAPI Integration)
 *
 * Same CGP enforcement as fhir_server.js but now fetches REAL
 * FHIR R4 DocumentReference resources from a live HAPI FHIR server.
 *
 * Architecture:
 *   Hospital → [this server] → CGP cache check → HAPI FHIR R4 → response
 *                                   ↓
 *                         async on-chain audit log
 *
 * Run:
 *   node fhir/fhir_server_hapi.js
 *
 * Then test:
 *   node fhir/fhir_test.js   (same test script, no changes needed)
 *
 * Prerequisites:
 *   - HAPI FHIR running: docker start hapi-fhir
 *   - HAPI seeded: node fhir/hapi_seed.js
 *   - .env with INFURA_URL and PRIVATE_KEY
 */

'use strict';

require('dotenv').config();
const express    = require('express');
const { ethers } = require('ethers');

// ─── Config ──────────────────────────────────────────────────────────────────

const PORT             = 3847;
const HAPI_BASE        = 'http://localhost:8080/fhir';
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

// ─── CGP Pattern — identical to fhir_server.js ───────────────────────────────

class ConsentGatedProxy {
  constructor(contract) {
    this.contract = contract;
    this.cache    = new Map();
    this._subscribeToEvents();
  }

  _cacheKey(recordId, provider) {
    return `${recordId}:${provider.toLowerCase()}`;
  }

  _onGranted(recordId, provider, expiresAt) {
    this.cache.set(this._cacheKey(recordId, provider), {
      granted: true, expiresAt: Number(expiresAt),
    });
    console.log(`[CGP] GRANT  ${recordId} → ${provider.slice(0,10)}...`);
  }

  _onRevoked(recordId, provider) {
    this.cache.set(this._cacheKey(recordId, provider), { granted: false, expiresAt: 0 });
    console.log(`[CGP] REVOKE ${recordId} → ${provider.slice(0,10)}...`);
  }

  _subscribeToEvents() {
    this.contract.on('PermissionGranted', (r, p, e) => this._onGranted(r, p, e));
    this.contract.on('PermissionRevoked', (r, p)    => this._onRevoked(r, p));
    console.log('[CGP] Subscribed to on-chain consent events');
  }

  seedGrant(recordId, provider, expiresAt) { this._onGranted(recordId, provider, expiresAt); }
  seedRevoke(recordId, provider)           { this._onRevoked(recordId, provider); }

  checkCache(recordId, provider) {
    const entry = this.cache.get(this._cacheKey(recordId, provider));
    if (!entry || !entry.granted) return false;
    if (entry.expiresAt > 0 && Math.floor(Date.now() / 1000) > entry.expiresAt) return false;
    return true;
  }

  async logAccessOnChain(recordId, provider) {
    try {
      const tx = await this.contract.checkPermission(recordId, provider);
      console.log(`[CGP] AccessLogged tx=${tx.hash}`);
    } catch (e) {
      console.warn(`[CGP] AccessLogged failed (non-fatal): ${e.message.slice(0, 80)}`);
    }
  }
}

// ─── HAPI FHIR Fetch ──────────────────────────────────────────────────────────

async function fetchFromHapi(patientId, recordId) {
  // Verify patient exists
  const patientRes = await fetch(`${HAPI_BASE}/Patient/${patientId}`, {
    headers: { Accept: 'application/fhir+json' },
  });

  if (!patientRes.ok) {
    return { found: false, reason: `Patient ${patientId} not found on HAPI` };
  }

  // Fetch the real DocumentReference
  const docRes = await fetch(`${HAPI_BASE}/DocumentReference/${recordId}`, {
    headers: { Accept: 'application/fhir+json' },
  });

  if (!docRes.ok) {
    return { found: false, reason: `DocumentReference ${recordId} not found on HAPI` };
  }

  const document = await docRes.json();
  return { found: true, document };
}

// ─── Server ───────────────────────────────────────────────────────────────────

async function startServer() {
  if (!INFURA_URL || !PRIVATE_KEY) {
    console.error('Missing INFURA_URL or PRIVATE_KEY in .env');
    process.exit(1);
  }

  // Verify HAPI is reachable before starting
  try {
    const check = await fetch(`${HAPI_BASE}/metadata`);
    if (!check.ok) throw new Error('HAPI returned non-200');
    console.log('[Server] HAPI FHIR R4 server verified at localhost:8080');
  } catch (e) {
    console.error('[Server] ✗ HAPI FHIR not reachable. Run: docker start hapi-fhir');
    process.exit(1);
  }

  const provider = new ethers.JsonRpcProvider(INFURA_URL);
  const wallet   = new ethers.Wallet(PRIVATE_KEY, provider);
  const contract = new ethers.Contract(CONTRACT_ADDRESS, CONTRACT_ABI, wallet);
  const cgp      = new ConsentGatedProxy(contract);

  console.log(`[Server] Patient wallet : ${wallet.address}`);
  console.log(`[Server] Contract       : ${CONTRACT_ADDRESS}`);
  console.log(`[Server] HAPI FHIR      : ${HAPI_BASE}`);

  const app = express();
  app.use(express.json());

  // Health check
  app.get('/health', async (req, res) => {
    let hapiStatus = 'unknown';
    try {
      const r = await fetch(`${HAPI_BASE}/metadata`);
      hapiStatus = r.ok ? 'ok' : 'error';
    } catch { hapiStatus = 'unreachable'; }

    res.json({
      status:     'ok',
      contract:   CONTRACT_ADDRESS,
      hapi:       hapiStatus,
      hapiBase:   HAPI_BASE,
      cacheSize:  cgp.cache.size,
    });
  });

  // Seed endpoint (test setup)
  app.post('/test/seed', (req, res) => {
    const { recordId, provider, granted, expiresAt } = req.body;
    if (!recordId || !provider) return res.status(400).json({ error: 'recordId and provider required' });
    if (granted) cgp.seedGrant(recordId, provider, expiresAt || Math.floor(Date.now() / 1000) + 86400);
    else         cgp.seedRevoke(recordId, provider);
    res.json({ seeded: true, recordId, provider, granted });
  });

  // ── FHIR R4 Endpoint — now fetches REAL resources from HAPI ───────────────
  app.get('/fhir/Patient/:patientId/DocumentReference/:recordId', async (req, res) => {
    const { patientId, recordId } = req.params;
    const provider = req.headers['x-provider'];
    const t0 = Date.now();

    if (!provider) {
      return res.status(400).json({
        resourceType: 'OperationOutcome',
        issue: [{ severity: 'error', code: 'required', diagnostics: 'X-Provider header required' }],
      });
    }

    // CGP sub-millisecond cache check
    const cacheStart  = performance.now();
    const allowed     = cgp.checkCache(recordId, provider);
    const cacheTimeMs = performance.now() - cacheStart;

    console.log(
      `[FHIR] ${allowed ? 'GRANT' : 'DENY '} ` +
      `patient=${patientId} record=${recordId} ` +
      `provider=${provider.slice(0,10)}... cache=${cacheTimeMs.toFixed(4)}ms`
    );

    // Async on-chain audit log
    cgp.logAccessOnChain(recordId, provider);

    if (!allowed) {
      return res.status(403).json({
        resourceType: 'OperationOutcome',
        issue: [{
          severity:    'error',
          code:        'forbidden',
          diagnostics: 'Access denied by MedConsentChain CGP.',
        }],
        _cgp: { cacheDecisionMs: cacheTimeMs, allowed: false, source: 'cgp-cache' },
      });
    }

    // ── Fetch REAL document from HAPI FHIR ────────────────────────────────────
    const hapiResult = await fetchFromHapi(patientId, recordId);

    if (!hapiResult.found) {
      return res.status(404).json({
        resourceType: 'OperationOutcome',
        issue: [{ severity: 'error', code: 'not-found', diagnostics: hapiResult.reason }],
        _cgp: { cacheDecisionMs: cacheTimeMs, allowed: true, source: 'hapi-not-found' },
      });
    }

    const totalMs = Date.now() - t0;

    // Return the REAL FHIR DocumentReference from HAPI
    return res.status(200).json({
      ...hapiResult.document,
      _cgp: {
        cacheDecisionMs: cacheTimeMs,
        totalMs,
        allowed:  true,
        source:   'hapi-fhir-r4',        // ← proves real HAPI data returned
        hapiUrl:  `${HAPI_BASE}/DocumentReference/${recordId}`,
      },
    });
  });

  app.listen(PORT, () => {
    console.log(`\n[Server] FHIR R4 + HAPI integration running on http://localhost:${PORT}`);
    console.log(`[Server] Records fetched from: ${HAPI_BASE}`);
    console.log(`[Server] Ready. Run: node fhir/fhir_test.js\n`);
  });
}

startServer().catch(e => {
  console.error('Fatal:', e.message);
  process.exit(1);
});