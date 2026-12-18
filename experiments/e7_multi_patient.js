/**
 * E7 - multi-patient evaluation (v2 of multi_wallet/step3).
 *
 * Each funded wallet in wallets/patient_wallets.json acts as an independent
 * patient: deploys its own MedConsent, registers the gateway, adds a record,
 * grants, logs one access through the gateway key, revokes, and checks
 * hasPermission() == false on-chain (INV-01) and the wrapped key is deleted.
 *
 * Wallets are created and funded from the patient wallet on first run and
 * kept in wallets/patient_wallets_v2.json (git-ignored folder).
 *
 *   node experiments/e7_multi_patient.js --wallets=20 --fund=0.001
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const L = require('./lib');
const { encryptRecord, wrapKey } = require('../proxy/crypto');
const { newRequestId } = require('../proxy/eip712');

async function prepareWallets(p, funder, file, n, fundEth) {
  let list = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
  for (let i = list.length; i < n; i++) {
    const w = ethers.Wallet.createRandom();
    list.push({ index: i + 1, address: w.address, privateKey: w.privateKey, funded: false });
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const save = () => fs.writeFileSync(file, JSON.stringify(list, null, 2));
  save();
  for (const w of list.slice(0, n)) {
    if (w.funded) continue;
    const tx = await funder.sendTransaction({ to: w.address, value: ethers.parseEther(fundEth) });
    await tx.wait(1);
    w.funded = true;
    save();
    console.log(`funded wallet ${w.index} with ${fundEth} ETH`);
  }
  return list.slice(0, n);
}

async function main() {
  const p = L.provider();
  const { patient, gateway } = L.wallets(p);
  const file = path.join(L.ROOT, 'wallets', 'patient_wallets_v2.json');
  const list = (await prepareWallets(p, patient, file,
    Number(L.arg('wallets', '20')), L.arg('fund', '0.001'))).filter((w) => w.funded);
  const a = L.artifact('MedConsent');

  const rows = [];
  for (const w of list) {
    const pat = L.managed(w.privateKey, p);
    try {
      const f = new ethers.ContractFactory(a.abi, a.bytecode, pat);
      const t0 = Date.now();
      const c = await f.deploy();
      const drc = await c.deploymentTransaction().wait(1);
      const mc = c.connect(pat);
      const prov = ethers.Wallet.createRandom();
      const rid = ethers.hexlify(ethers.randomBytes(32));
      const rec = encryptRecord(`patient ${w.index} record`);

      const g = {};
      g.addGateway = await L.timedTx(() => mc.addGateway(gateway.address), p);
      g.addRecord  = await L.timedTx(() => mc.addRecord(rid, rec.contentHash, `bafy-patient-${w.index}`), p);
      g.grant      = await L.timedTx(() => mc.grantPermission(rid, prov.address, 3600, wrapKey(prov.signingKey.publicKey, rec.key)), p);
      g.logAccess  = await L.timedTx(() => mc.connect(gateway).logAccess(rid, prov.address, newRequestId(), true), p);
      g.revoke     = await L.timedTx(() => mc.revokePermission(rid, prov.address), p);
      const inv01  = (await mc.hasPermission(rid, prov.address)) === false;
      const keyGone = (await mc.getWrappedKey(rid, prov.address)) === '0x';

      rows.push({
        wallet: w.index, address: w.address, contract: await c.getAddress(), ok: inv01 && keyGone,
        deployGas: Number(drc.gasUsed), inv01, keyDeleted: keyGone, lifecycleMs: Date.now() - t0,
        gas: Object.fromEntries(Object.entries(g).map(([k, v]) => [k, v.gasUsed])),
        revokeWallMs: g.revoke.wallMs, revokeBlocks: g.revoke.blocksWaited,
      });
      console.log(`wallet ${w.index}: ok=${inv01 && keyGone} deploy ${drc.gasUsed} gas, revoke ${g.revoke.wallMs} ms`);
    } catch (e) {
      rows.push({ wallet: w.index, address: w.address, ok: false, error: e.shortMessage || e.message });
      console.log(`wallet ${w.index}: FAILED ${e.shortMessage || e.message}`);
    }
  }

  const ok = rows.filter((r) => r.ok);
  const summary = {
    wallets: rows.length, succeeded: ok.length,
    deployGas: L.stats(ok.map((r) => r.deployGas)),
    revokeWallMs: L.stats(ok.map((r) => r.revokeWallMs)),
    revokeBlocks: L.stats(ok.map((r) => r.revokeBlocks)),
  };
  for (const k of ['addGateway', 'addRecord', 'grant', 'logAccess', 'revoke']) summary[`${k}Gas`] = L.stats(ok.map((r) => r.gas[k]));
  console.log(`\n${ok.length}/${rows.length} patients completed; INV-01 held for ${ok.filter((r) => r.inv01).length}`);
  L.save('e7_multi_patient', { summary, raw: rows });
}

main().catch((e) => { console.error(e); process.exit(1); });
