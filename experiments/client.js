/**
 * MedConsentChain v2 - test clients for the gateway (provider and patient side).
 */

'use strict';

const { ethers } = require('ethers');
const eip712 = require('../proxy/eip712');
const L = require('./lib');

const GATEWAY_URL = () => L.env('GATEWAY_URL', 'http://localhost:3847');

/** Signed provider GET. Returns { status, body, rttMs }. */
async function signedGet(providerWallet, dom, hospital, docId, headerOverrides = {}) {
  const recordId = eip712.recordIdOf(`DocumentReference/${docId}`);
  const r = await eip712.signAccessRequest(providerWallet, dom, { recordId });
  const headers = {
    'X-Provider': r.provider, 'X-Request-Id': r.requestId,
    'X-Issued-At': String(r.issuedAt), 'X-Signature': r.signature, ...headerOverrides,
  };
  const t0 = process.hrtime.bigint();
  const res = await fetch(`${GATEWAY_URL()}/fhir/${hospital}/DocumentReference/${encodeURIComponent(docId)}`, { headers });
  const body = await res.json().catch(() => ({}));
  return { status: res.status, body, rttMs: Number(process.hrtime.bigint() - t0) / 1e6 };
}

/** Pre-sign a request (for load tests, so signing cost is outside the timed loop). */
async function presign(providerWallet, dom, hospital, docId) {
  const recordId = eip712.recordIdOf(`DocumentReference/${docId}`);
  const r = await eip712.signAccessRequest(providerWallet, dom, { recordId });
  return {
    url: `${GATEWAY_URL()}/fhir/${hospital}/DocumentReference/${encodeURIComponent(docId)}`,
    headers: {
      'X-Provider': r.provider, 'X-Request-Id': r.requestId,
      'X-Issued-At': String(r.issuedAt), 'X-Signature': r.signature,
    },
  };
}

async function postIntent(intent) {
  const res = await fetch(`${GATEWAY_URL()}/consent/revoke-intent`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(intent, (k, v) => (typeof v === 'bigint' ? Number(v) : v)),
  });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

async function health() {
  const res = await fetch(`${GATEWAY_URL()}/health`);
  return res.json();
}

/** Wait until the gateway has synced at least `block`. */
async function waitSynced(block, timeoutMs = 120000) {
  const t0 = Date.now();
  for (;;) {
    const h = await health();
    if (h.syncedBlock >= block) return Date.now() - t0;
    if (Date.now() - t0 > timeoutMs) throw new Error(`gateway did not reach block ${block}`);
    await L.sleep(200);
  }
}

/** grantedAt (event timestamp) from a grantPermission receipt. */
function grantedAtFrom(contract, receipt) {
  for (const log of receipt.logs) {
    try {
      const ev = contract.interface.parseLog(log);
      if (ev && ev.name === 'PermissionGranted') return Number(ev.args.timestamp);
    } catch { /* other contract's log */ }
  }
  throw new Error('PermissionGranted not found in receipt');
}

/** Make sure the record for docId exists on-chain. */
async function ensureRecord(mc, docId) {
  const recordId = eip712.recordIdOf(`DocumentReference/${docId}`);
  try {
    await mc.getRecord(recordId);
  } catch {
    await (await L.sendWithRetry(() => mc.addRecord(recordId, ethers.sha256(ethers.toUtf8Bytes(docId)), `bafy-${docId}`))).wait(1);
  }
  return recordId;
}

async function domainFor(p, address) {
  const net = await p.getNetwork();
  return eip712.domain(net.chainId, address);
}

const WRAPPED = ethers.hexlify(ethers.toUtf8Bytes('experiment-wrapped-key'));

module.exports = { signedGet, presign, postIntent, health, waitSynced, grantedAtFrom, ensureRecord, domainFor, WRAPPED, GATEWAY_URL };
