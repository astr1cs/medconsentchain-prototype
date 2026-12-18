/**
 * E1 - gas, inclusion latency and on-chain storage, per operation.
 *
 * Fixes the v1 measurement error: v1 reported block(revoke) - block(addRecord),
 * i.e. four sequential transactions, as "revocation latency". Here every
 * transaction is timed on its own: wall clock from submit to receipt, and
 * blocks waited between the head at submit and the inclusion block.
 *
 * Per trial (MedConsent v2): addRecord, grantPermission (real ECIES-wrapped key),
 * logAccess, logAccessBatch(10), revokePermission, rotateRecordKey.
 * Per trial (NaiveBaseline v2): addRecord, grantPermission, revokePermission.
 * Trial 1 also reads storage slots to measure the on-chain footprint.
 *
 *   node experiments/e1_gas_latency.js --trials=100
 */

'use strict';

const { ethers } = require('ethers');
const L = require('./lib');
const { encryptRecord, wrapKey } = require('../proxy/crypto');
const { newRequestId } = require('../proxy/eip712');

const TRIALS = Number(L.arg('trials', '100'));
const BATCH  = 10;

/** Storage layout of MedConsent v2: records=0, permissions=1, wrappedKeys=2, isGateway=3. */
async function footprint(p, addr, recordId, provider) {
  const coder = ethers.AbiCoder.defaultAbiCoder();
  const slotOf = (key, keyType, slot) => BigInt(ethers.keccak256(coder.encode([keyType, 'uint256'], [key, slot])));
  const read = (s) => p.getStorage(addr, s);
  const nonZero = async (slots) => {
    let n = 0;
    for (const s of slots) if ((await read(s)) !== ethers.ZeroHash) n++;
    return n;
  };
  const dynSlots = async (slot) => {   // string/bytes: 1 length slot + data slots
    const v = BigInt(await read(slot));
    if ((v & 1n) === 0n) return [slot];   // short form, fits in one slot
    const len = (v - 1n) / 2n;
    const base = BigInt(ethers.keccak256(ethers.toBeHex(slot, 32)));
    return [slot, ...Array.from({ length: Number((len + 31n) / 32n) }, (_, i) => base + BigInt(i))];
  };

  const rec = slotOf(recordId, 'bytes32', 0n);
  const recordSlots = [rec, ...(await dynSlots(rec + 1n)), rec + 2n];
  const permOuter = slotOf(recordId, 'bytes32', 1n);
  const perm = BigInt(ethers.keccak256(coder.encode(['address', 'uint256'], [provider, permOuter])));
  const wkOuter = slotOf(recordId, 'bytes32', 2n);
  const wk = BigInt(ethers.keccak256(coder.encode(['address', 'uint256'], [provider, wkOuter])));
  const wkSlots = await dynSlots(wk);

  const r = {
    recordSlots: await nonZero(recordSlots),
    permissionSlots: await nonZero([perm]),
    wrappedKeySlots: await nonZero(wkSlots),
  };
  r.recordBytes = r.recordSlots * 32;
  r.perProviderBytes = (r.permissionSlots + r.wrappedKeySlots) * 32;
  return r;
}

async function main() {
  const p = L.provider();
  const { patient, gateway } = L.wallets(p);
  const d = L.deployment();
  const mc  = L.contract('MedConsent', d.medConsent, patient);
  const mcG = mc.connect(gateway);
  const nb  = d.naiveBaseline ? L.contract('NaiveBaseline', d.naiveBaseline, patient) : null;

  // cost preview: ~864k gas per trial (both contracts)
  const fee = await p.getFeeData();
  const estEth = Number(ethers.formatEther((fee.maxFeePerGas || fee.gasPrice) * 864000n * BigInt(TRIALS)));
  const bal = Number(ethers.formatEther(await p.getBalance(patient.address)));
  console.log(`Gas price ${ethers.formatUnits(fee.gasPrice, 'gwei')} gwei: ${TRIALS} trials need about ` +
    `${estEth.toFixed(4)} ETH (worst case at max fee); patient balance ${bal.toFixed(4)} ETH`);
  if (estEth > bal) console.warn('WARNING: balance may not cover the run; lower --trials or top up.');
  await L.sleep(5000);

  const ops = {};
  const push = (k, r) => { (ops[k] = ops[k] || []).push(r); };
  let storage = null;

  for (let i = 0; i < TRIALS; i++) {
    const recordId = ethers.hexlify(ethers.randomBytes(32));
    const prov = ethers.Wallet.createRandom();
    const rec = encryptRecord(`trial ${i} clinical note ${Date.now()}`);
    const cid = `bafy${ethers.hexlify(ethers.randomBytes(28)).slice(2)}`;   // CIDv1-length pointer
    const wk = wrapKey(prov.signingKey.publicKey, rec.key);

    push('addRecord',        await L.timedTx(() => mc.addRecord(recordId, rec.contentHash, cid), p));
    push('grantPermission',  await L.timedTx(() => mc.grantPermission(recordId, prov.address, 3600, wk), p));
    if (i === 0) storage = await footprint(p, d.medConsent, recordId, prov.address);
    push('logAccess',        await L.timedTx(() => mcG.logAccess(recordId, prov.address, newRequestId(), true), p));
    push(`logAccessBatch${BATCH}`, await L.timedTx(() => mcG.logAccessBatch(
      Array(BATCH).fill(recordId), Array(BATCH).fill(prov.address),
      Array.from({ length: BATCH }, newRequestId), Array(BATCH).fill(true)), p));
    push('revokePermission', await L.timedTx(() => mc.revokePermission(recordId, prov.address), p));
    push('rotateRecordKey',  await L.timedTx(() => mc.rotateRecordKey(recordId, `${cid}2`, [], []), p));

    if (nb) {
      const nid = ethers.hexlify(ethers.randomBytes(32));
      push('naive.addRecord',        await L.timedTx(() => nb.addRecord(nid, rec.contentHash, cid), p));
      push('naive.grantPermission',  await L.timedTx(() => nb.grantPermission(nid, prov.address, 3600, wk), p));
      push('naive.revokePermission', await L.timedTx(() => nb.revokePermission(nid, prov.address), p));
    }
    console.log(`trial ${i + 1}/${TRIALS}  revoke ${ops.revokePermission.at(-1).wallMs} ms, ` +
      `${ops.revokePermission.at(-1).blocksWaited} block(s)`);
  }

  const summary = {};
  for (const [k, rs] of Object.entries(ops)) {
    summary[k] = {
      gas: L.stats(rs.map((r) => r.gasUsed)),
      wallMs: L.stats(rs.map((r) => r.wallMs)),
      blocksWaited: L.stats(rs.map((r) => r.blocksWaited)),
    };
  }
  summary[`logAccessBatch${BATCH}`].gasPerEntry = summary[`logAccessBatch${BATCH}`].gas.mean / BATCH;

  console.log('\nOperation            gas(mean)   inclusion wall ms (mean / p95)   blocks (p50 / p95)');
  for (const [k, s] of Object.entries(summary)) {
    console.log(`${k.padEnd(22)} ${s.gas.mean.toFixed(0).padStart(8)}   ` +
      `${s.wallMs.mean.toFixed(0).padStart(7)} / ${String(s.wallMs.p95).padStart(6)}            ` +
      `${s.blocksWaited.p50} / ${s.blocksWaited.p95}`);
  }
  console.log('\nOn-chain footprint:', storage);
  L.save('e1_gas_latency', { trials: TRIALS, summary, storage, raw: ops });
}

main().catch((e) => { console.error(e); process.exit(1); });
