/**
 * MedConsentChain v2 - FHIR R4 gateway (Consent-Gated Proxy in front of HAPI).
 *
 * Replaces fhir_server.js, fhir_server_hapi.js and fhir_cross_institutional.js.
 * One gateway serves several hospitals (HAPI backends); consent state comes
 * only from the chain and from patient-signed revoke intents. The v1
 * POST /test/seed shortcut is gone, so tests exercise the real sync path.
 *
 *   GET  /fhir/:hospital/DocumentReference/:docId
 *        headers: X-Provider, X-Request-Id, X-Issued-At, X-Signature
 *        (EIP-712 AccessRequest signed by the provider)
 *   POST /consent/revoke-intent   { recordId, provider, grantedAt, issuedAt, signature }
 *   GET  /health
 *
 * Every authenticated request is written to the audit WAL BEFORE the
 * response is sent. Responses carry a _cgp timing breakdown (ms):
 *   authMs      EIP-712 signature check
 *   decisionMs  cache decision
 *   walMs       durable audit write (fsync)
 *   backendMs   HAPI round trip (granted only)
 *   totalMs     whole request inside the gateway
 *
 * Env:
 *   RPC_URL, GATEWAY_PRIVATE_KEY, CONTRACT_ADDRESS, DEPLOY_BLOCK
 *   HOSPITALS="A=http://localhost:8080/fhir,B=http://localhost:8081/fhir"
 *   PORT=3847  POLL_MS=2000  FLUSH_MS=5000  MAX_STALENESS_MS=30000  AUDIT_DIR=./audit
 */

'use strict';

require('dotenv').config();
const express    = require('express');
const { ethers } = require('ethers');
const { ConsentGatedProxy } = require('../proxy/cgp');
const { AuditQueue }        = require('../proxy/auditQueue');
const { recordIdOf }        = require('../proxy/eip712');

const ms = (t0) => Number(process.hrtime.bigint() - t0) / 1e6;

function parseHospitals(s) {
  const out = {};
  for (const part of String(s || '').split(',').filter(Boolean)) {
    const [name, url] = part.split('=');
    out[name.trim()] = url.trim().replace(/\/$/, '');
  }
  return out;
}

function outcome(code, diagnostics, cgp) {
  return {
    resourceType: 'OperationOutcome',
    issue: [{ severity: 'error', code, diagnostics }],
    ...(cgp ? { _cgp: cgp } : {}),
  };
}

/**
 * Build the Express app. Exported so tests can run it against a local
 * chain and stub HAPI servers.
 */
function createGateway({ cgp, audit, hospitals, fetchImpl = fetch }) {
  const app = express();
  app.use(express.json());

  app.get('/health', (req, res) => {
    const h = cgp.health();
    res.status(h.ok ? 200 : 503).json({
      ...h, auditPending: audit.pendingCount, hospitals: Object.keys(hospitals),
    });
  });

  app.post('/consent/revoke-intent', (req, res) => {
    const r = cgp.submitRevokeIntent(req.body || {});
    res.status(r.accepted ? 202 : 400).json(r);
  });

  app.get('/fhir/:hospital/DocumentReference/:docId', async (req, res) => {
    const t0 = process.hrtime.bigint();
    const { hospital, docId } = req.params;
    const base = hospitals[hospital];
    if (!base) return res.status(404).json(outcome('not-found', `Unknown hospital ${hospital}`));

    const recordId = recordIdOf(`DocumentReference/${docId}`);
    const accessReq = {
      recordId,
      provider:  req.get('X-Provider'),
      requestId: req.get('X-Request-Id'),
      issuedAt:  Number(req.get('X-Issued-At')),
      signature: req.get('X-Signature'),
    };
    if (!accessReq.provider || !accessReq.requestId || !accessReq.signature || !accessReq.issuedAt) {
      return res.status(401).json(outcome('login', 'Signed AccessRequest headers required'));
    }

    // 1. authenticate the provider
    const tAuth = process.hrtime.bigint();
    const auth = cgp.authenticate(accessReq);
    const authMs = ms(tAuth);
    if (!auth.ok) return res.status(401).json(outcome('security', auth.reason, { authMs }));

    // 2. decide
    const tDec = process.hrtime.bigint();
    const d = cgp.decide(recordId, auth.provider);
    const decisionMs = ms(tDec);

    // 3. durable audit write before any response
    const tWal = process.hrtime.bigint();
    audit.record({
      requestId: accessReq.requestId, recordId,
      provider: ethers.getAddress(auth.provider), allowed: d.allowed, reason: d.reason,
    });
    const walMs = ms(tWal);

    if (!d.allowed) {
      return res.status(403).json(outcome('forbidden', `Denied by MedConsentChain CGP: ${d.reason}`,
        { allowed: false, reason: d.reason, authMs, decisionMs, walMs, totalMs: ms(t0) }));
    }

    // 4. fetch the real resource from the hospital's FHIR server
    const tBack = process.hrtime.bigint();
    let doc;
    try {
      const r = await fetchImpl(`${base}/DocumentReference/${encodeURIComponent(docId)}`,
        { headers: { Accept: 'application/fhir+json' } });
      if (!r.ok) {
        return res.status(r.status === 404 ? 404 : 502).json(outcome('not-found',
          `Backend ${hospital} returned ${r.status}`, { allowed: true, reason: d.reason, backendMs: ms(tBack) }));
      }
      doc = await r.json();
    } catch (e) {
      return res.status(502).json(outcome('exception', `Backend ${hospital} unreachable`));
    }
    const backendMs = ms(tBack);

    return res.status(200).json({
      ...doc,
      _cgp: { allowed: true, reason: d.reason, hospital, authMs, decisionMs, walMs, backendMs, totalMs: ms(t0) },
    });
  });

  return app;
}

function deploymentFallback() {
  // experiments/deploy.js writes results/v2/deployment.json; use it if .env has no address
  const f = require('path').join(__dirname, '..', 'results', 'v2', 'deployment.json');
  if (!process.env.CONTRACT_ADDRESS && require('fs').existsSync(f)) {
    const d = JSON.parse(require('fs').readFileSync(f, 'utf8'));
    process.env.CONTRACT_ADDRESS = d.medConsent;
    process.env.DEPLOY_BLOCK = String(d.deployBlock);
  }
}

async function main() {
  deploymentFallback();
  const need = ['RPC_URL', 'GATEWAY_PRIVATE_KEY', 'CONTRACT_ADDRESS'];
  const missing = need.filter((k) => !process.env[k]);
  if (missing.length) {
    console.error(`Missing env: ${missing.join(', ')}`);
    process.exit(1);
  }
  const hospitals = parseHospitals(process.env.HOSPITALS || 'A=http://localhost:8080/fhir,B=http://localhost:8081/fhir');
  const provider  = new ethers.JsonRpcProvider(process.env.RPC_URL);
  const gateway   = new ethers.Wallet(process.env.GATEWAY_PRIVATE_KEY, provider);

  const cgp = await new ConsentGatedProxy({
    provider, gatewaySigner: gateway,
    contractAddress: process.env.CONTRACT_ADDRESS,
    fromBlock: Number(process.env.DEPLOY_BLOCK || 0),
    maxStalenessMs: Number(process.env.MAX_STALENESS_MS || 30000),
  }).init();
  cgp.start(Number(process.env.POLL_MS || 2000));

  const audit = new AuditQueue({
    dir: process.env.AUDIT_DIR || './audit',
    contract: cgp.contract,
  });
  audit.start(Number(process.env.FLUSH_MS || 5000));

  const port = Number(process.env.PORT || 3847);
  createGateway({ cgp, audit, hospitals }).listen(port, () => {
    console.log(`[gateway] ${gateway.address} on :${port}`);
    console.log(`[gateway] contract ${process.env.CONTRACT_ADDRESS}, synced to block ${cgp.syncedBlock}`);
    console.log(`[gateway] hospitals ${JSON.stringify(hospitals)}`);
    console.log(`[gateway] audit recovered ${audit.stats.recovered} pending entries`);
    if (!cgp.gatewayActive) console.warn('[gateway] NOT registered: patient must call addGateway() first');
  });
}

if (require.main === module) {
  main().catch((e) => { console.error(e); process.exit(1); });
}

module.exports = { createGateway, parseHospitals };
