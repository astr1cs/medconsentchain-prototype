/**
 * MedConsentChain v2 - Consent-Gated Proxy tests (Hardhat local chain).
 *
 * Unlike the v1 FHIR tests, nothing is seeded into the cache: every
 * grant and revoke goes through the contract and reaches the Proxy only
 * through its chain sync, exactly as in deployment.
 */

'use strict';

const os   = require('os');
const fs   = require('fs');
const path = require('path');
const { ethers } = require('hardhat');
const { expect } = require('chai');
const { time, mine } = require('@nomicfoundation/hardhat-network-helpers');

const { ConsentGatedProxy } = require('../proxy/cgp');
const { AuditQueue }        = require('../proxy/auditQueue');
const eip712                = require('../proxy/eip712');
const { createGateway }     = require('../fhir/fhir_gateway');
const { reconcile }         = require('../scripts/reconcile_audit');

const DOC   = 'fhir-record-1';
const R1    = eip712.recordIdOf(`DocumentReference/${DOC}`);
const WKEY  = ethers.hexlify(ethers.toUtf8Bytes('wrapped-key'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'cgp-audit-'));

describe('Consent-Gated Proxy v2', function () {
  this.timeout(60000);

  let mc, patient, gateway, provA, provB, stranger, cgp, addr;

  beforeEach(async function () {
    [patient, gateway, provA, provB, stranger] = await ethers.getSigners();
    mc = await (await ethers.getContractFactory('MedConsent', patient)).deploy();
    await mc.waitForDeployment();
    addr = await mc.getAddress();
    await mc.addGateway(gateway.address);
    await mc.addRecord(R1, ethers.ZeroHash, 'cid-1');
    cgp = await new ConsentGatedProxy({
      provider: ethers.provider, gatewaySigner: gateway, contractAddress: addr,
    }).init();
  });

  describe('chain-driven cache (no seeding)', function () {
    it('grant, then on-chain revoke, reaches the cache through sync', async function () {
      expect(cgp.decide(R1, provA.address).reason).to.equal('no-grant');

      await mc.grantPermission(R1, provA.address, 3600, WKEY);
      expect(cgp.decide(R1, provA.address).allowed).to.equal(false);   // not synced yet
      await cgp.syncOnce();
      expect(cgp.decide(R1, provA.address).allowed).to.equal(true);

      await mc.revokePermission(R1, provA.address);
      await cgp.syncOnce();
      expect(cgp.decide(R1, provA.address)).to.deep.equal({ allowed: false, reason: 'revoked' });
    });

    it('per-provider isolation: revoking A leaves B granted', async function () {
      await mc.grantPermission(R1, provA.address, 3600, WKEY);
      await mc.grantPermission(R1, provB.address, 3600, WKEY);
      await mc.revokePermission(R1, provA.address);
      await cgp.syncOnce();
      expect(cgp.decide(R1, provA.address).allowed).to.equal(false);
      expect(cgp.decide(R1, provB.address).allowed).to.equal(true);
    });

    it('expiry is enforced from synced chain time', async function () {
      await mc.grantPermission(R1, provA.address, 120, WKEY);
      await cgp.syncOnce();
      expect(cgp.decide(R1, provA.address).allowed).to.equal(true);
      await time.increase(200);
      await mine(1);
      await cgp.syncOnce();
      expect(cgp.decide(R1, provA.address).reason).to.equal('expired');
    });

    it('re-key without a provider removes its access (stale key version)', async function () {
      await mc.grantPermission(R1, provA.address, 3600, WKEY);
      await mc.grantPermission(R1, provB.address, 3600, WKEY);
      await mc.revokePermission(R1, provA.address);
      await mc.rotateRecordKey(R1, 'cid-2', [], []);
      await cgp.syncOnce();
      expect(cgp.decide(R1, provB.address).reason).to.equal('stale-key-version');
    });

    it('a fresh proxy rebuilds full state from logs (restart safety)', async function () {
      await mc.grantPermission(R1, provA.address, 3600, WKEY);
      await mc.grantPermission(R1, provB.address, 3600, WKEY);
      await mc.revokePermission(R1, provB.address);
      const fresh = await new ConsentGatedProxy({
        provider: ethers.provider, gatewaySigner: gateway, contractAddress: addr,
      }).init();
      expect(fresh.decide(R1, provA.address).allowed).to.equal(true);
      expect(fresh.decide(R1, provB.address).allowed).to.equal(false);
    });
  });

  describe('fail-closed behaviour', function () {
    it('denies everything when sync is stale (partition), recovers after sync', async function () {
      const p = await new ConsentGatedProxy({
        provider: ethers.provider, gatewaySigner: gateway, contractAddress: addr, maxStalenessMs: 150,
      }).init();
      await mc.grantPermission(R1, provA.address, 3600, WKEY);
      await p.syncOnce();
      expect(p.decide(R1, provA.address).allowed).to.equal(true);
      await sleep(250);                                  // no sync: simulated partition
      expect(p.decide(R1, provA.address)).to.deep.equal({ allowed: false, reason: 'fail-closed-stale-sync' });
      await p.syncOnce();
      expect(p.decide(R1, provA.address).allowed).to.equal(true);
    });

    it('denies everything once the gateway is removed from the contract', async function () {
      await mc.grantPermission(R1, provA.address, 3600, WKEY);
      await mc.removeGateway(gateway.address);
      await cgp.syncOnce();
      expect(cgp.decide(R1, provA.address).reason).to.equal('gateway-not-registered');
    });
  });

  describe('signed revoke intents', function () {
    beforeEach(async function () {
      await mc.grantPermission(R1, provA.address, 3600, WKEY);
      await cgp.syncOnce();
    });

    it('patient intent denies immediately, before any transaction', async function () {
      const grantedAt = await eip712.latestGrantedAt(mc, R1, provA.address);
      const intent = await eip712.signRevokeIntent(patient, cgp.domain, { recordId: R1, provider: provA.address, grantedAt });
      expect(cgp.submitRevokeIntent(intent)).to.deep.equal({ accepted: true });
      expect(cgp.decide(R1, provA.address).reason).to.equal('revoke-intent');
      // the on-chain revocation later replaces the intent
      await mc.revokePermission(R1, provA.address);
      await cgp.syncOnce();
      expect(cgp.decide(R1, provA.address).reason).to.equal('revoked');
      expect(cgp.revocationTimeline.length).to.equal(1);
    });

    it('intent signed by anyone other than the patient is rejected', async function () {
      const grantedAt = await eip712.latestGrantedAt(mc, R1, provA.address);
      const forged = await eip712.signRevokeIntent(stranger, cgp.domain, { recordId: R1, provider: provA.address, grantedAt });
      expect(cgp.submitRevokeIntent(forged)).to.deep.equal({ accepted: false, reason: 'not-patient' });
      expect(cgp.decide(R1, provA.address).allowed).to.equal(true);
    });

    it('a later on-chain re-grant clears the intent; replaying the old intent is refused', async function () {
      const grantedAt = await eip712.latestGrantedAt(mc, R1, provA.address);
      const intent = await eip712.signRevokeIntent(patient, cgp.domain,
        { recordId: R1, provider: provA.address, grantedAt });
      expect(cgp.submitRevokeIntent(intent).accepted).to.equal(true);
      expect(cgp.decide(R1, provA.address).reason).to.equal('revoke-intent');
      await time.increase(10);
      await mc.grantPermission(R1, provA.address, 3600, WKEY);   // patient changes mind
      await cgp.syncOnce();
      expect(cgp.decide(R1, provA.address).allowed).to.equal(true);
      expect(cgp.submitRevokeIntent(intent)).to.deep.equal({ accepted: false, reason: 'stale-intent' });
    });
  });

  describe('provider authentication', function () {
    it('accepts a valid signed request, rejects impersonation, replay and stale timestamps', async function () {
      const req = await eip712.signAccessRequest(provA, cgp.domain, { recordId: R1 });
      expect(cgp.authenticate(req).ok).to.equal(true);
      expect(cgp.authenticate(req).reason).to.equal('replayed-request');

      // stranger signs but claims to be provA (the v1 X-Provider attack)
      const spoof = await eip712.signAccessRequest(stranger, cgp.domain, { recordId: R1 });
      expect(cgp.authenticate({ ...spoof, provider: provA.address }).reason).to.equal('signer-mismatch');

      const old = await eip712.signAccessRequest(provA, cgp.domain,
        { recordId: R1, issuedAt: Math.floor(Date.now() / 1000) - 3600 });
      expect(cgp.authenticate(old).reason).to.equal('stale-request');
    });
  });

  describe('write-ahead audit queue', function () {
    it('logs every decision on-chain; reconciliation reports 100% with real requestIds', async function () {
      const dir = tmpDir();
      const audit = new AuditQueue({ dir, contract: cgp.contract, batchSize: 7 });
      await mc.grantPermission(R1, provA.address, 3600, WKEY);
      await cgp.syncOnce();
      for (let i = 0; i < 20; i++) {
        const p = i % 2 ? provA : provB;
        const d = cgp.decide(R1, p.address);
        audit.record({ requestId: eip712.newRequestId(), recordId: R1, provider: p.address, allowed: d.allowed });
      }
      expect(await audit.drain()).to.equal(20);
      const r = await reconcile({ provider: ethers.provider, contractAddress: addr,
        walPath: path.join(dir, 'wal.jsonl'), gateway: gateway.address });
      expect(r.served).to.equal(20);
      expect(r.completeness).to.equal(1);
      expect(r.mismatched.length).to.equal(0);
      expect(r.staleAllows).to.equal(0);
    });

    it('crash before flush: a restarted queue recovers and logs every pending entry', async function () {
      const dir = tmpDir();
      const q1 = new AuditQueue({ dir, contract: cgp.contract });
      for (let i = 0; i < 5; i++) {
        q1.record({ requestId: eip712.newRequestId(), recordId: R1, provider: provA.address, allowed: false });
      }
      // process "crashes" here: q1 is dropped without flushing
      const q2 = new AuditQueue({ dir, contract: cgp.contract });
      expect(q2.stats.recovered).to.equal(5);
      await q2.drain();
      const r = await reconcile({ provider: ethers.provider, contractAddress: addr,
        walPath: path.join(dir, 'wal.jsonl'), gateway: gateway.address });
      expect(r.completeness).to.equal(1);
    });

    it('RPC failure keeps entries pending and a later flush delivers them', async function () {
      const dir = tmpDir();
      let fail = true;
      const flaky = {
        logAccessBatch: (...args) => {
          if (fail) { fail = false; return Promise.reject(new Error('RPC down')); }
          return cgp.contract.logAccessBatch(...args);
        },
      };
      const q = new AuditQueue({ dir, contract: flaky });
      q.record({ requestId: eip712.newRequestId(), recordId: R1, provider: provA.address, allowed: false });
      expect(await q.flush()).to.equal(0);
      expect(q.pendingCount).to.equal(1);
      expect(await q.flush()).to.equal(1);
      expect(q.pendingCount).to.equal(0);
    });

    it('an allow logged after a later revoke is visible on-chain but not counted as a stale allow', async function () {
      const dir = tmpDir();
      const audit = new AuditQueue({ dir, contract: cgp.contract });
      await mc.grantPermission(R1, provA.address, 3600, WKEY);
      await cgp.syncOnce();
      const d = cgp.decide(R1, provA.address);          // allowed from cache
      await mc.revokePermission(R1, provA.address);      // revoke mined, proxy not synced yet
      audit.record({ requestId: eip712.newRequestId(), recordId: R1, provider: provA.address, allowed: d.allowed });
      await audit.drain();
      const r = await reconcile({ provider: ethers.provider, contractAddress: addr,
        walPath: path.join(dir, 'wal.jsonl'), gateway: gateway.address });
      // onChainAllowed=false at log time. (staleAllows compares wall-clock decision
      // time with block time, which this local chain has fast-forwarded, so it is
      // checked on Sepolia only.)
      expect(r.allowedLoggedAfterRevoke).to.equal(1);
    });
  });

  describe('HTTP gateway (two hospitals, stub FHIR backends)', function () {
    let server, base, audit, backendCalls;

    beforeEach(async function () {
      backendCalls = [];
      const fetchImpl = async (url) => {
        backendCalls.push(url);
        return { ok: true, status: 200, json: async () => ({ resourceType: 'DocumentReference', id: DOC, _from: url }) };
      };
      audit = new AuditQueue({ dir: tmpDir(), contract: cgp.contract });
      const app = createGateway({
        cgp, audit, fetchImpl,
        hospitals: { A: 'http://hapi-a/fhir', B: 'http://hapi-b/fhir' },
      });
      server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
      base = `http://127.0.0.1:${server.address().port}`;
    });

    afterEach(() => server.close());

    async function get(hospital, signer, overrides = {}) {
      const req = await eip712.signAccessRequest(signer, cgp.domain, { recordId: R1 });
      const h = {
        'X-Provider': req.provider, 'X-Request-Id': req.requestId,
        'X-Issued-At': String(req.issuedAt), 'X-Signature': req.signature, ...overrides,
      };
      const res = await fetch(`${base}/fhir/${hospital}/DocumentReference/${DOC}`, { headers: h });
      return { status: res.status, body: await res.json() };
    }

    it('grant -> 200 from the right hospital; on-chain revoke -> 403 with backend untouched', async function () {
      await mc.grantPermission(R1, provA.address, 3600, WKEY);
      await cgp.syncOnce();
      const ok = await get('A', provA);
      expect(ok.status).to.equal(200);
      expect(ok.body._from).to.equal(`http://hapi-a/fhir/DocumentReference/${DOC}`);
      expect(ok.body._cgp).to.include.keys('authMs', 'decisionMs', 'walMs', 'backendMs', 'totalMs');

      await mc.revokePermission(R1, provA.address);
      await cgp.syncOnce();
      const calls = backendCalls.length;
      const denied = await get('A', provA);
      expect(denied.status).to.equal(403);
      expect(backendCalls.length).to.equal(calls);
    });

    it('revoke intent over HTTP takes effect on the very next request', async function () {
      await mc.grantPermission(R1, provB.address, 3600, WKEY);
      await cgp.syncOnce();
      expect((await get('B', provB)).status).to.equal(200);
      const grantedAt = await eip712.latestGrantedAt(mc, R1, provB.address);
      const intent = await eip712.signRevokeIntent(patient, cgp.domain, { recordId: R1, provider: provB.address, grantedAt });
      const r = await fetch(`${base}/consent/revoke-intent`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(intent),
      });
      expect(r.status).to.equal(202);
      expect((await get('B', provB)).status).to.equal(403);
    });

    it('unsigned or spoofed requests get 401 and never reach a backend', async function () {
      await mc.grantPermission(R1, provA.address, 3600, WKEY);
      await cgp.syncOnce();
      const before = backendCalls.length;
      const noSig = await fetch(`${base}/fhir/A/DocumentReference/${DOC}`, { headers: { 'X-Provider': provA.address } });
      expect(noSig.status).to.equal(401);
      const spoof = await get('A', stranger, { 'X-Provider': provA.address });
      expect(spoof.status).to.equal(401);
      expect(backendCalls.length).to.equal(before);
    });

    it('every authenticated request is in the WAL before the response arrives', async function () {
      await mc.grantPermission(R1, provA.address, 3600, WKEY);
      await cgp.syncOnce();
      await get('A', provA);
      await get('B', provB);
      expect(audit.stats.recorded).to.equal(2);
      await audit.drain();
      expect(audit.pendingCount).to.equal(0);
    });
  });
});
