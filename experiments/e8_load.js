/**
 * E8 - HTTP load on the gateway (replaces v1 "Part A", which ran a
 * synchronous Map lookup under Promise.all and was not concurrency at all).
 *
 * Real HTTP requests against the running gateway and HAPI. Requests are
 * pre-signed (each needs a unique requestId), so client-side signing is not
 * inside the timed window. For each concurrency level, --requests requests
 * are issued by C concurrent workers; we report client latency percentiles,
 * throughput and errors. Every request still passes authentication, the
 * decision and the fsynced audit write inside the gateway.
 *
 *   node experiments/e8_load.js --levels=1,10,25,50,100 --requests=1000 --mix=0.8
 *   (--mix = share of requests from a granted provider; the rest are denied)
 */

'use strict';

const { ethers } = require('ethers');
const L = require('./lib');
const C = require('./client');

const LEVELS = L.arg('levels', '1,10,25,50,100').split(',').map(Number);
const REQS   = Number(L.arg('requests', '1000'));
const MIX    = Number(L.arg('mix', '0.8'));
const DOC    = L.arg('doc', 'fhir-record-3');
const HOSP   = L.arg('hospital', 'A');

async function main() {
  const p = L.provider();
  const { patient } = L.wallets(p);
  const d = L.deployment();
  const mc = L.contract('MedConsent', d.medConsent, patient);
  const dom = await C.domainFor(p, d.medConsent);
  const recordId = await C.ensureRecord(mc, DOC);

  const granted = ethers.Wallet.createRandom();
  const denied  = ethers.Wallet.createRandom();
  const rc = await (await L.sendWithRetry(() => mc.grantPermission(recordId, granted.address, 7200, C.WRAPPED))).wait(1);
  await C.waitSynced(rc.blockNumber);

  const out = {};
  for (const conc of LEVELS) {
    process.stdout.write(`C=${conc}: signing ${REQS} requests... `);
    const reqs = [];
    for (let i = 0; i < REQS; i++) {
      reqs.push({ ...(await C.presign(i < REQS * MIX ? granted : denied, dom, HOSP, DOC)), want: i < REQS * MIX ? 200 : 403 });
    }
    reqs.sort(() => Math.random() - 0.5);

    const lat = [];
    const codes = {};
    let errors = 0;
    let next = 0;
    const t0 = process.hrtime.bigint();
    await Promise.all(Array.from({ length: conc }, async () => {
      for (;;) {
        const i = next++;
        if (i >= reqs.length) return;
        const r = reqs[i];
        const s = process.hrtime.bigint();
        try {
          const res = await fetch(r.url, { headers: r.headers });
          await res.arrayBuffer();
          codes[res.status] = (codes[res.status] || 0) + 1;
          if (res.status !== r.want) errors++;
        } catch {
          errors++;
        }
        lat.push(Number(process.hrtime.bigint() - s) / 1e6);
      }
    }));
    const wallS = Number(process.hrtime.bigint() - t0) / 1e9;
    out[conc] = { requests: REQS, wallS, throughputRps: REQS / wallS, latencyMs: L.stats(lat), codes, errors };
    console.log(`${(REQS / wallS).toFixed(0)} req/s, p50 ${out[conc].latencyMs.p50.toFixed(1)} ms, ` +
      `p99 ${out[conc].latencyMs.p99.toFixed(1)} ms, errors ${errors}, codes ${JSON.stringify(codes)}`);
  }
  L.save('e8_load', { doc: DOC, hospital: HOSP, mix: MIX, levels: out });
}

main().catch((e) => { console.error(e); process.exit(1); });
