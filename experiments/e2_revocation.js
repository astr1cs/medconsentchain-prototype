/**
 * E2 - end-to-end revocation latency: patient clicks "revoke" -> first 403.
 *
 * Needs the gateway running (npm run gateway) and HAPI up (npm run hapi:up).
 * Each trial uses a fresh provider wallet:
 *   1. grant on-chain, wait until the provider gets 200
 *   2. t0 = revoke clicked
 *        mode "chain":  only the revokePermission transaction is sent
 *        mode "intent": a signed RevokeIntent goes to the gateway AND the tx is sent
 *   3. the provider polls (signed requests every POLL_MS) until the first 403
 *
 * Reported per trial: revoke -> first 403, revoke -> tx inclusion,
 * inclusion -> first 403, and (for --finality trials) revoke -> finalized.
 *
 *   node experiments/e2_revocation.js --trials=30 --modes=chain,intent --finality=3 --poll=500
 */

'use strict';

const { ethers } = require('ethers');
const L = require('./lib');
const C = require('./client');
const eip712 = require('../proxy/eip712');

const TRIALS   = Number(L.arg('trials', '30'));
const MODES    = L.arg('modes', 'chain,intent').split(',');
const FINALITY = Number(L.arg('finality', '0'));
const POLL_MS  = Number(L.arg('poll', '500'));
const DOC      = L.arg('doc', 'fhir-record-1');
const HOSP     = L.arg('hospital', 'A');

async function pollUntil(status, prov, dom, timeoutMs = 600000) {
  const t0 = Date.now();
  let n = 0;
  for (;;) {
    const r = await C.signedGet(prov, dom, HOSP, DOC);
    n++;
    if (r.status === status) return { at: Date.now(), polls: n, reason: r.body?._cgp?.reason };
    if (Date.now() - t0 > timeoutMs) throw new Error(`no ${status} within ${timeoutMs} ms (last ${r.status})`);
    await L.sleep(POLL_MS);
  }
}

async function waitFinalized(p, block) {
  for (;;) {
    const f = await p.send('eth_getBlockByNumber', ['finalized', false]);
    if (f && Number(f.number) >= block) return Date.now();
    await L.sleep(12000);
  }
}

async function main() {
  const p = L.provider();
  const { patient } = L.wallets(p);
  const d = L.deployment();
  const mc = L.contract('MedConsent', d.medConsent, patient);
  const dom = await C.domainFor(p, d.medConsent);
  const recordId = await C.ensureRecord(mc, DOC);

  const rows = [];
  let finalityLeft = FINALITY;
  for (let i = 0; i < TRIALS; i++) {
    for (const mode of MODES) {
      const prov = ethers.Wallet.createRandom();

      const tg = Date.now();
      const grc = await (await L.sendWithRetry(() => mc.grantPermission(recordId, prov.address, 3600, C.WRAPPED))).wait(1);
      const granted = await pollUntil(200, prov, dom);
      const grantedAt = C.grantedAtFrom(mc, grc);

      const t0 = Date.now();
      let intentMs = null;
      if (mode === 'intent') {
        const intent = await eip712.signRevokeIntent(patient.wallet, dom, { recordId, provider: prov.address, grantedAt });
        const r = await C.postIntent(intent);
        if (r.status !== 202) throw new Error(`intent rejected: ${JSON.stringify(r.body)}`);
        intentMs = Date.now() - t0;
      }
      const tx = await L.sendWithRetry(() => mc.revokePermission(recordId, prov.address));
      const denied = pollUntil(403, prov, dom);
      const rc = await tx.wait(1);
      const tIncl = Date.now();
      const firstDeny = await denied;
      await C.waitSynced(rc.blockNumber);   // gateway fully caught up before the next trial

      let finalMs = null;
      if (finalityLeft > 0 && mode === 'chain') {
        finalityLeft--;
        finalMs = (await waitFinalized(p, rc.blockNumber)) - t0;
      }

      const row = {
        trial: i + 1, mode,
        grantToFirst200Ms: granted.at - tg,
        revokeToFirst403Ms: firstDeny.at - t0,
        denyReason: firstDeny.reason,
        revokeToInclusionMs: tIncl - t0,
        // negative in intent mode: the gateway denied before the tx was even mined
        inclusionToFirst403Ms: firstDeny.at - tIncl,
        intentPostMs: intentMs,
        revokeToFinalizedMs: finalMs,
        revokeBlock: rc.blockNumber,
      };
      rows.push(row);
      console.log(`trial ${i + 1} ${mode.padEnd(6)} first 403 after ${row.revokeToFirst403Ms} ms ` +
        `(${row.denyReason}); tx included after ${row.revokeToInclusionMs} ms` +
        (finalMs ? `; finalized after ${(finalMs / 1000).toFixed(0)} s` : ''));
    }
  }

  const summary = {};
  for (const mode of MODES) {
    const r = rows.filter((x) => x.mode === mode);
    summary[mode] = {
      revokeToFirst403Ms: L.stats(r.map((x) => x.revokeToFirst403Ms)),
      revokeToInclusionMs: L.stats(r.map((x) => x.revokeToInclusionMs)),
      grantToFirst200Ms: L.stats(r.map((x) => x.grantToFirst200Ms)),
      revokeToFinalizedMs: L.stats(r.map((x) => x.revokeToFinalizedMs).filter((x) => x !== null)),
    };
    console.log(`\n[${mode}] revoke -> first 403:  ${L.fmt(summary[mode].revokeToFirst403Ms, ' ms', 0)}`);
    console.log(`[${mode}] revoke -> inclusion:  ${L.fmt(summary[mode].revokeToInclusionMs, ' ms', 0)}`);
  }
  L.save('e2_revocation', { trials: TRIALS, pollMs: POLL_MS, modes: MODES, summary, raw: rows });
}

main().catch((e) => { console.error(e); process.exit(1); });
