/**
 * MedConsentChain v2 - Consent-Gated Proxy (CGP) core.
 *
 * Fixes the v1 issues raised in review:
 *
 *  Stale cache / partition  v1 relied on a live event subscription and
 *      had no way to notice it had stopped. v2 pulls logs block by block
 *      (syncOnce) and records when it last reached the chain head. If that
 *      is older than maxStalenessMs, or the gateway has been removed from
 *      the contract, every decision is DENY (fail closed), so the CP claim
 *      of ADR-05 holds in the implementation, not only on paper.
 *
 *  Revocation latency       The patient app can send a signed RevokeIntent
 *      straight to the Proxy. It is deny-only (it can never grant), so it
 *      is applied at once; the on-chain revocation stays the audit record.
 *
 *  Provider spoofing        Every request must carry an EIP-712 AccessRequest
 *      signed by the provider's key, with a fresh timestamp and a requestId
 *      never seen before. v1 trusted a plain X-Provider header.
 *
 *  Unaudited access         decide() results go through AuditQueue.record()
 *      (fsynced write-ahead log) before the caller may respond.
 *
 * Expiry is checked against max(local clock, timestamp of the last synced
 * block), which can only make expiry earlier, never later.
 */

'use strict';

const { ethers } = require('ethers');
const eip712     = require('./eip712');

const ABI = [
  'function patient() view returns (address)',
  'function isGateway(address) view returns (bool)',
  'function logAccessBatch(bytes32[] recordIds, address[] providers, bytes32[] requestIds, bool[] allowed)',
  'event GatewayAdded(address indexed gateway, uint256 timestamp)',
  'event GatewayRemoved(address indexed gateway, uint256 timestamp)',
  'event RecordAdded(bytes32 indexed recordId, bytes32 contentHash, uint256 timestamp)',
  'event RecordRekeyed(bytes32 indexed recordId, uint32 keyVersion, string ipfsPointer, uint256 timestamp)',
  'event PermissionGranted(bytes32 indexed recordId, address indexed provider, uint64 expiresAt, uint32 keyVersion, uint256 timestamp)',
  'event PermissionRevoked(bytes32 indexed recordId, address indexed provider, uint256 timestamp)',
  'event AccessLogged(bytes32 indexed recordId, address indexed provider, address indexed gateway, bytes32 requestId, bool allowed, bool onChainAllowed, uint256 timestamp)',
];

const nowSec = () => Math.floor(Date.now() / 1000);
const pairKey = (recordId, provider) => `${recordId.toLowerCase()}|${provider.toLowerCase()}`;

class ConsentGatedProxy {
  /**
   * @param {object} o
   * @param {object} o.provider          ethers provider
   * @param {object} o.gatewaySigner     signer for this gateway (registered via addGateway)
   * @param {string} o.contractAddress
   * @param {number} [o.fromBlock=0]     deployment block of MedConsent
   * @param {number} [o.maxStalenessMs=30000]   fail closed if not synced to head within this
   * @param {number} [o.requestMaxAgeSec=60]    accepted clock skew for AccessRequest.issuedAt
   * @param {number} [o.logChunk=2000]          blocks per eth_getLogs call
   */
  constructor(o) {
    this.provider        = o.provider;
    this.gatewaySigner   = o.gatewaySigner;
    this.contractAddress = o.contractAddress;
    this.fromBlock       = o.fromBlock ?? 0;
    this.maxStalenessMs  = o.maxStalenessMs ?? 30000;
    this.requestMaxAge   = o.requestMaxAgeSec ?? 60;
    this.logChunk        = o.logChunk ?? 2000;

    this.contract = new ethers.Contract(this.contractAddress, ABI, this.gatewaySigner);
    this.iface    = this.contract.interface;

    this.perms     = new Map();   // pairKey -> { expiresAt, keyVersion, revoked, grantedAt }
    this.recordKv  = new Map();   // recordId -> keyVersion
    this.intents   = new Map();   // pairKey -> { issuedAt, receivedAt }
    this.seenReq   = new Map();   // requestId -> issuedAt (replay protection)

    this.syncedBlock   = this.fromBlock - 1;
    this.syncedBlockTs = 0;
    this.lastHeadSyncAt = 0;      // ms; when syncedBlock last equalled the head
    this.gatewayActive = false;
    this.revocationTimeline = []; // for the evaluation: intent -> chain observed
  }

  async init() {
    const net = await this.provider.getNetwork();
    this.chainId  = net.chainId;
    this.domain   = eip712.domain(this.chainId, this.contractAddress);
    this.patient  = (await this.contract.patient()).toLowerCase();
    this.gatewayAddress = (await this.gatewaySigner.getAddress()).toLowerCase();
    this.gatewayActive  = await this.contract.isGateway(this.gatewayAddress);
    await this.syncOnce();
    return this;
  }

  // ------------------------------------------------------------- chain sync

  /** Pull and apply all logs up to the current head. */
  async syncOnce() {
    // eth_blockNumber directly: ethers' getBlockNumber() is cached for
    // several seconds, which would silently delay revocations.
    const head = Number(await this.provider.send('eth_blockNumber', []));
    let from = this.syncedBlock + 1;
    while (from <= head) {
      const to = Math.min(head, from + this.logChunk - 1);
      // Only advance past blocks the node can actually serve: a load-balanced
      // RPC may route getLogs to a node that is behind and return too little.
      if (!(await this.provider.getBlock(to))) break;
      const logs = await this.provider.getLogs({
        address: this.contractAddress, fromBlock: from, toBlock: to,
      });
      logs.sort((a, b) => a.blockNumber - b.blockNumber || a.index - b.index);
      const tsCache = new Map();
      for (const log of logs) {
        let ts = tsCache.get(log.blockNumber);
        if (ts === undefined) {
          ts = (await this.provider.getBlock(log.blockNumber)).timestamp;
          tsCache.set(log.blockNumber, ts);
        }
        this._apply(this.iface.parseLog(log), ts);
      }
      this.syncedBlock = to;
      from = to + 1;
    }
    if (this.syncedBlock < head) return this.syncedBlock;   // node behind: not fresh, retry next poll
    const b = await this.provider.getBlock(head);
    if (!b) return this.syncedBlock;
    this.syncedBlockTs = b.timestamp;
    this.lastHeadSyncAt = Date.now();
    return head;
  }

  _apply(ev, blockTs) {
    if (!ev) return;
    const a = ev.args;
    switch (ev.name) {
      case 'GatewayAdded':
        if (a.gateway.toLowerCase() === this.gatewayAddress) this.gatewayActive = true;
        break;
      case 'GatewayRemoved':
        if (a.gateway.toLowerCase() === this.gatewayAddress) this.gatewayActive = false;
        break;
      case 'RecordAdded':
        this.recordKv.set(a.recordId.toLowerCase(), 1);
        break;
      case 'RecordRekeyed':
        this.recordKv.set(a.recordId.toLowerCase(), Number(a.keyVersion));
        break;
      case 'PermissionGranted': {
        const k = pairKey(a.recordId, a.provider);
        const grantedAt = Number(a.timestamp);
        this.perms.set(k, {
          expiresAt: Number(a.expiresAt), keyVersion: Number(a.keyVersion),
          revoked: false, grantedAt,
        });
        // A newer grant than the one an intent targets supersedes the intent.
        const it = this.intents.get(k);
        if (it && grantedAt > it.grantedAt) this.intents.delete(k);
        break;
      }
      case 'PermissionRevoked': {
        const k = pairKey(a.recordId, a.provider);
        const p = this.perms.get(k) || { keyVersion: 0, grantedAt: 0 };
        this.perms.set(k, { ...p, revoked: true, expiresAt: 0 });
        const it = this.intents.get(k);
        if (it) {
          this.revocationTimeline.push({ key: k, intentReceivedAt: it.receivedAt, chainObservedAt: Date.now() });
          this.intents.delete(k);
        }
        break;
      }
      default:
        break;
    }
  }

  start(pollMs = 2000) {
    this._timer = setInterval(() => { this.syncOnce().catch((e) => { this.lastSyncError = e.message; }); }, pollMs);
    this._timer.unref?.();
  }

  stop() { clearInterval(this._timer); }

  // ----------------------------------------------------------------- health

  health() {
    const stalenessMs = Date.now() - this.lastHeadSyncAt;
    const fresh = this.lastHeadSyncAt > 0 && stalenessMs <= this.maxStalenessMs;
    return {
      ok: fresh && this.gatewayActive,
      fresh, gatewayActive: this.gatewayActive,
      syncedBlock: this.syncedBlock, stalenessMs,
    };
  }

  // ------------------------------------------------------- revoke intents

  /**
   * Apply a patient-signed RevokeIntent. Deny-only, so it is safe to apply
   * before the chain confirms. Returns { accepted, reason }.
   */
  submitRevokeIntent(intent) {
    let signer;
    try { signer = eip712.recoverRevokeIntent(this.domain, intent).toLowerCase(); }
    catch { return { accepted: false, reason: 'bad-signature' }; }
    if (signer !== this.patient) return { accepted: false, reason: 'not-patient' };

    const k = pairKey(intent.recordId, intent.provider);
    const p = this.perms.get(k);
    const target = Number(intent.grantedAt);
    // The intent names the grant it cancels. If the proxy already knows a
    // newer grant, the intent is stale (e.g. replayed after a re-grant).
    // If the proxy has not yet seen that grant (target > known), accept:
    // denying more is always safe.
    if (p && target < p.grantedAt) return { accepted: false, reason: 'stale-intent' };
    this.intents.set(k, { grantedAt: target, issuedAt: Number(intent.issuedAt), receivedAt: Date.now() });
    return { accepted: true };
  }

  // ------------------------------------------------- request authentication

  /** Verify an EIP-712 AccessRequest. Returns { ok, provider, reason }. */
  authenticate(req) {
    let signer;
    try { signer = eip712.recoverAccessRequest(this.domain, req).toLowerCase(); }
    catch { return { ok: false, reason: 'bad-signature' }; }
    if (signer !== String(req.provider).toLowerCase()) return { ok: false, reason: 'signer-mismatch' };

    const age = nowSec() - Number(req.issuedAt);
    if (Math.abs(age) > this.requestMaxAge) return { ok: false, reason: 'stale-request' };

    const rid = String(req.requestId).toLowerCase();
    if (this.seenReq.has(rid)) return { ok: false, reason: 'replayed-request' };
    this.seenReq.set(rid, Number(req.issuedAt));
    this._pruneSeen();
    return { ok: true, provider: signer };
  }

  _pruneSeen() {
    if (this.seenReq.size < 10000) return;
    const cutoff = nowSec() - 2 * this.requestMaxAge;
    for (const [k, t] of this.seenReq) if (t < cutoff) this.seenReq.delete(k);
  }

  // --------------------------------------------------------------- decision

  /** The enforcement decision. Pure in-memory lookup. */
  decide(recordId, provider) {
    const h = this.health();
    if (!h.gatewayActive) return { allowed: false, reason: 'gateway-not-registered' };
    if (!h.fresh)         return { allowed: false, reason: 'fail-closed-stale-sync' };

    const k = pairKey(recordId, provider);
    if (this.intents.has(k)) return { allowed: false, reason: 'revoke-intent' };

    const p = this.perms.get(k);
    if (!p)          return { allowed: false, reason: 'no-grant' };
    if (p.revoked)   return { allowed: false, reason: 'revoked' };
    const now = Math.max(nowSec(), this.syncedBlockTs);
    if (now > p.expiresAt) return { allowed: false, reason: 'expired' };
    if (p.keyVersion !== (this.recordKv.get(recordId.toLowerCase()) ?? -1)) {
      return { allowed: false, reason: 'stale-key-version' };
    }
    return { allowed: true, reason: 'granted' };
  }
}

module.exports = { ConsentGatedProxy, ABI, pairKey };
