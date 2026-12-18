/**
 * MedConsentChain v2 - CGP invariant tests (randomised operation sequences)
 *
 * A seeded PRNG drives random sequences of grant / revoke / re-grant /
 * expiry / re-key / log operations over several records and providers.
 * After every step, contract state is compared with an independent
 * reference model written in JavaScript. Seeds are fixed so every run is
 * reproducible; set INV_SEQUENCES / INV_STEPS to scale it up.
 *
 *   INV-01  no access after revoke (until an explicit re-grant)
 *   INV-02  no access without a grant
 *   INV-03  every logAccess call emits exactly one AccessLogged whose
 *           onChainAllowed equals the model's permission state
 *   INV-04  only registered gateways can write audit entries
 *   INV-05  the logged provider and gateway are the real parties
 *           (never the patient as caller)
 *   INV-06  a revoked provider's wrapped key is deleted, and after a
 *           re-key its old key version no longer grants access
 *
 * Run: npx hardhat test test/Medconsent.invariants.test.js
 */

'use strict';

const { ethers } = require('hardhat');
const { expect } = require('chai');
const { time }   = require('@nomicfoundation/hardhat-network-helpers');

const SEQUENCES = Number(process.env.INV_SEQUENCES || 20);
const STEPS     = Number(process.env.INV_STEPS || 50);

// mulberry32: small, deterministic PRNG
function prng(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const rid   = (s) => ethers.keccak256(ethers.toUtf8Bytes(s));
const wkey  = (s) => ethers.hexlify(ethers.toUtf8Bytes(s));
const reqId = (n) => ethers.zeroPadValue(ethers.toBeHex(n), 32);

describe('CGP invariants (randomised sequences)', function () {
  this.timeout(0);

  let signers;
  before(async () => { signers = await ethers.getSigners(); });

  const stats = { sequences: 0, steps: 0, checks: 0, logs: 0 };

  for (let s = 0; s < SEQUENCES; s++) {
    it(`sequence ${s + 1}/${SEQUENCES} (seed ${1000 + s}) holds INV-01..06`, async function () {
      const rand = prng(1000 + s);
      const pick = (arr) => arr[Math.floor(rand() * arr.length)];

      const [patient, gateway, outsider, ...rest] = signers;
      const providers = rest.slice(0, 3);
      const mc = await (await ethers.getContractFactory('MedConsent', patient)).deploy();
      await mc.addGateway(gateway.address);

      const recordIds = [0, 1, 2].map((i) => rid(`seq${s}-rec${i}`));
      // reference model
      const model = {};          // `${r}|${p}` -> { exists, revoked, expiresAt, kv }
      const recKv = {};          // r -> key version
      for (const r of recordIds) {
        await mc.addRecord(r, ethers.ZeroHash, `cid-${r.slice(2, 8)}-1`);
        recKv[r] = 1;
      }
      const k = (r, p) => `${r}|${p}`;
      const now = async () => BigInt(await time.latest());
      const modelAllowed = async (r, p) => {
        const e = model[k(r, p)];
        if (!e || !e.exists || e.revoked) return false;
        // logAccess / hasPermission are evaluated in the next block, so
        // compare against the timestamp the contract will actually see.
        return (await now()) <= e.expiresAt && e.kv === recKv[r];
      };

      let req = 0;
      for (let step = 0; step < STEPS; step++) {
        const r = pick(recordIds);
        const p = pick(providers).address;
        const op = rand();

        if (op < 0.25) {                                   // grant
          const dur = BigInt(Math.floor(rand() * 600) + 30);
          await mc.grantPermission(r, p, dur, wkey(`k-${step}`));
          const t = await now();
          model[k(r, p)] = { exists: true, revoked: false, expiresAt: t + dur, kv: recKv[r] };
        } else if (op < 0.45) {                            // revoke
          if (model[k(r, p)]?.exists) {
            await mc.revokePermission(r, p);
            Object.assign(model[k(r, p)], { revoked: true, expiresAt: 0n });
            // INV-06a: wrapped key deleted
            expect(await mc.getWrappedKey(r, p)).to.equal('0x');
          } else {
            await expect(mc.revokePermission(r, p))
              .to.be.revertedWithCustomError(mc, 'UnknownPermission');
          }
        } else if (op < 0.55) {                            // time passes
          await time.increase(Math.floor(rand() * 400) + 1);
        } else if (op < 0.65) {                            // re-key, keep a random subset
          const keep = providers.map((x) => x.address).filter((a) => {
            const e = model[k(r, a)];
            return e && e.exists && !e.revoked && rand() < 0.6;
          });
          await mc.rotateRecordKey(r, `cid-${step}`, keep, keep.map((a) => wkey(`rk-${a}`)));
          recKv[r] += 1;
          for (const a of keep) model[k(r, a)].kv = recKv[r];
        } else if (op < 0.75) {                            // INV-04: non-gateway log attempt
          const who = pick([patient, outsider, ...providers]);
          await expect(mc.connect(who).logAccess(r, p, reqId(++req), true))
            .to.be.revertedWithCustomError(mc, 'NotGateway');
        } else {                                           // gateway logs an access
          const decision = rand() < 0.5;
          const tx = await mc.connect(gateway).logAccess(r, p, reqId(++req), decision);
          const rc = await tx.wait();
          const evs = rc.logs.filter((l) => l.fragment?.name === 'AccessLogged');
          const block = await ethers.provider.getBlock(rc.blockNumber);
          const e = model[k(r, p)];
          const expected = !!(e && e.exists && !e.revoked
            && BigInt(block.timestamp) <= e.expiresAt && e.kv === recKv[r]);
          // INV-03: exactly one event, on-chain state matches the model
          expect(evs.length).to.equal(1);
          expect(evs[0].args.onChainAllowed).to.equal(expected);
          expect(evs[0].args.allowed).to.equal(decision);
          // INV-05: real parties recorded
          expect(evs[0].args.provider).to.equal(p);
          expect(evs[0].args.gateway).to.equal(gateway.address);
          expect(evs[0].args.gateway).to.not.equal(patient.address);
          stats.logs++;
        }

        // INV-01 / INV-02 / INV-06b: view agrees with the model for every pair
        for (const rr of recordIds) {
          for (const pp of providers) {
            const got  = await mc.hasPermission(rr, pp.address);
            const want = await modelAllowed(rr, pp.address);
            expect(got, `step ${step} ${rr.slice(0, 10)} ${pp.address.slice(0, 8)}`).to.equal(want);
            stats.checks++;
          }
        }
        stats.steps++;
      }
      stats.sequences++;
    });
  }

  after(() => {
    console.log(`\n    Invariant run: ${stats.sequences} sequences, ${stats.steps} random steps, ` +
      `${stats.checks} state checks, ${stats.logs} audit logs verified`);
  });
});
