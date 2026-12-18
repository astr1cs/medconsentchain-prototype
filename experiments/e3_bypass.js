/**
 * E3 - revocation-bypass test (reviewer: "direct decryption by previously
 * authorized providers"). Real AES-256-GCM content encryption and ECIES key
 * wrapping to the providers' secp256k1 keys; ciphertext lives in a
 * content-addressed store that anyone can read by CID (as on public IPFS).
 *
 * Attacker = provider A, legitimately granted, then revoked. A kept its
 * unwrapped content key and the CID from when it had access.
 *
 *   B1  A reads the old CID directly from storage and decrypts with its
 *       cached key, after revocation but BEFORE re-keying.     -> expected: SUCCEEDS (the gap)
 *   B2  same, AFTER rotateRecordKey (old CID unpinned).        -> expected: fails, CID gone
 *   B3  A fetches the NEW CID and tries its cached key.        -> expected: fails (GCM auth)
 *   B4  A reads its wrapped key from the contract again.       -> expected: empty (deleted)
 *   B5  A asks the gateway (if GATEWAY_URL is reachable).      -> expected: 403
 *   C1  provider B (kept) unwraps the NEW key and decrypts.    -> expected: succeeds
 *
 * Also measured: re-encryption + re-wrap time off-chain, rotateRecordKey gas.
 *
 *   node experiments/e3_bypass.js --trials=10
 */

'use strict';

const path = require('path');
const { ethers } = require('ethers');
const L = require('./lib');
const C = require('./client');
const { encryptRecord, decryptRecord, wrapKey, unwrapKey } = require('../proxy/crypto');
const { ContentStore } = require('../proxy/contentStore');
const eip712 = require('../proxy/eip712');

const TRIALS = Number(L.arg('trials', '10'));
const SIZE_KB = Number(L.arg('kb', '64'));

function tryDecrypt(key, blob) {
  if (!blob) return { ok: false, why: 'ciphertext not found (unpinned)' };
  try { decryptRecord(key, blob); return { ok: true }; }
  catch { return { ok: false, why: 'authentication failed (wrong key)' }; }
}

async function gatewayUp() {
  try { await C.health(); return true; } catch { return false; }
}

async function main() {
  const p = L.provider();
  const { patient } = L.wallets(p);
  const d = L.deployment();
  const mc = L.contract('MedConsent', d.medConsent, patient);
  const store = new ContentStore(path.join(L.RESULTS, 'store'));
  const dom = await C.domainFor(p, d.medConsent);
  const useGateway = await gatewayUp();

  const rows = [];
  for (let i = 0; i < TRIALS; i++) {
    const A = ethers.Wallet.createRandom();
    const B = ethers.Wallet.createRandom();
    const docId = `bypass-${Date.now()}-${i}`;
    const recordId = eip712.recordIdOf(`DocumentReference/${docId}`);
    const plaintext = Buffer.alloc(SIZE_KB * 1024, `record ${i} `);

    // patient publishes version 1 and grants A and B
    const v1 = encryptRecord(plaintext);
    const cid1 = store.put(v1.ciphertext);
    await (await L.sendWithRetry(() => mc.addRecord(recordId, v1.contentHash, cid1))).wait(1);
    await (await L.sendWithRetry(() => mc.grantPermission(recordId, A.address, 3600, wrapKey(A.signingKey.publicKey, v1.key)))).wait(1);
    await (await L.sendWithRetry(() => mc.grantPermission(recordId, B.address, 3600, wrapKey(B.signingKey.publicKey, v1.key)))).wait(1);

    // A legitimately reads and keeps the key and CID
    const aKey = unwrapKey(A.privateKey, await mc.getWrappedKey(recordId, A.address));
    const aCid = (await mc.getRecord(recordId))[1];
    const legit = tryDecrypt(aKey, store.get(aCid));

    // revoke A
    await (await L.sendWithRetry(() => mc.revokePermission(recordId, A.address))).wait(1);
    const b1 = tryDecrypt(aKey, store.get(aCid));

    // re-key: new content key, new ciphertext/CID, re-wrap only for B, unpin old CID
    const t0 = process.hrtime.bigint();
    const v2 = encryptRecord(plaintext);
    const cid2 = store.put(v2.ciphertext);
    const wkB2 = wrapKey(B.signingKey.publicKey, v2.key);
    const offChainMs = Number(process.hrtime.bigint() - t0) / 1e6;
    const rk = await L.timedTx(() => mc.rotateRecordKey(recordId, cid2, [B.address], [wkB2]), p);
    store.unpin(cid1);

    const b2 = tryDecrypt(aKey, store.get(aCid));
    const b3 = tryDecrypt(aKey, store.get((await mc.getRecord(recordId))[1]));
    const b4 = await mc.getWrappedKey(recordId, A.address);
    const bKey = unwrapKey(B.privateKey, await mc.getWrappedKey(recordId, B.address));
    const c1 = tryDecrypt(bKey, store.get(cid2));

    let b5 = null;
    if (useGateway) {
      await C.waitSynced(rk.block);
      b5 = (await C.signedGet(A, dom, L.arg('hospital', 'A'), docId)).status;
    }

    const row = {
      trial: i + 1, sizeKB: SIZE_KB,
      legitimateRead: legit.ok,
      B1_oldCidCachedKey_beforeRekey: b1.ok,
      B2_oldCidCachedKey_afterRekey: b2.ok, B2_why: b2.why,
      B3_newCidCachedKey: b3.ok, B3_why: b3.why,
      B4_wrappedKeyAfterRevoke: b4 === '0x' ? 'deleted' : 'present',
      B5_gatewayStatus: b5,
      C1_keptProviderReadsNewVersion: c1.ok,
      rekeyOffChainMs: offChainMs, rekeyGas: rk.gasUsed, rekeyWallMs: rk.wallMs,
    };
    rows.push(row);
    console.log(`trial ${i + 1}: B1 ${b1.ok ? 'SUCCEEDS' : 'fails'} | B2 ${b2.ok ? 'SUCCEEDS' : 'fails'} | ` +
      `B3 ${b3.ok ? 'SUCCEEDS' : 'fails'} | B4 ${row.B4_wrappedKeyAfterRevoke} | B5 ${b5 ?? 'skipped'} | ` +
      `C1 ${c1.ok ? 'ok' : 'FAILED'} | rekey ${offChainMs.toFixed(1)} ms + ${rk.gasUsed} gas`);
  }

  const count = (k) => rows.filter((r) => r[k] === true).length;
  const summary = {
    trials: TRIALS,
    B1_succeeded: count('B1_oldCidCachedKey_beforeRekey'),
    B2_succeeded: count('B2_oldCidCachedKey_afterRekey'),
    B3_succeeded: count('B3_newCidCachedKey'),
    B4_keysDeleted: rows.filter((r) => r.B4_wrappedKeyAfterRevoke === 'deleted').length,
    B5_denied: rows.filter((r) => r.B5_gatewayStatus === 403).length,
    C1_succeeded: count('C1_keptProviderReadsNewVersion'),
    rekeyOffChainMs: L.stats(rows.map((r) => r.rekeyOffChainMs)),
    rekeyGas: L.stats(rows.map((r) => r.rekeyGas)),
  };
  console.log('\n', summary);
  L.save('e3_bypass', { summary, raw: rows });
}

main().catch((e) => { console.error(e); process.exit(1); });
