/**
 * E5 - unified microbenchmark of the gateway's per-request components.
 *
 * Replaces both v1 cache benchmarks (which timed a simplified Map, one call
 * at a time, at the edge of timer resolution). Here:
 *   - the REAL code is timed: ConsentGatedProxy.decide(), authenticate()
 *     (EIP-712 signature recovery), AuditQueue.record() (fsync to disk)
 *   - decide() is timed in batches of 10,000 calls with process.hrtime.bigint
 *     and divided, so the result is far above timer resolution
 *   - every row states its boundary; none of them is end-to-end latency
 *     (that is E6 and E8)
 *
 * No chain needed: the proxy state is built from synthetic events.
 *
 *   node experiments/e5_component_bench.js --batches=1000
 */

'use strict';

const os   = require('os');
const fs   = require('fs');
const path = require('path');
const { ethers } = require('ethers');
const L = require('./lib');
const { ConsentGatedProxy } = require('../proxy/cgp');
const { AuditQueue } = require('../proxy/auditQueue');
const eip712 = require('../proxy/eip712');

const BATCHES = Number(L.arg('batches', '1000'));
const PER     = 10000;
const SIG_N   = Number(L.arg('sigs', '2000'));
const WAL_N   = Number(L.arg('wal', '2000'));
const RECORDS = 1000;   // cache population: 1,000 records x 10 providers

function offlineProxy() {
  const gw = ethers.Wallet.createRandom();
  const cgp = new ConsentGatedProxy({ provider: null, gatewaySigner: gw, contractAddress: ethers.ZeroAddress });
  cgp.gatewayAddress = gw.address.toLowerCase();
  cgp.gatewayActive = true;
  cgp.lastHeadSyncAt = Date.now() + 3600e3;   // keep "fresh" for the whole run
  cgp.domain = eip712.domain(1, ethers.ZeroAddress);
  return cgp;
}

function timeBatches(fn) {
  const perCallNs = [];
  for (let i = 0; i < 20; i++) for (let j = 0; j < PER; j++) fn(j);   // warm-up
  for (let b = 0; b < BATCHES; b++) {
    const t0 = process.hrtime.bigint();
    for (let j = 0; j < PER; j++) fn(j);
    perCallNs.push(Number(process.hrtime.bigint() - t0) / PER);
  }
  return L.stats(perCallNs);
}

async function main() {
  const cgp = offlineProxy();
  const now = Math.floor(Date.now() / 1000);
  const ids = [];
  const provs = Array.from({ length: 10 }, () => ethers.Wallet.createRandom().address);
  for (let r = 0; r < RECORDS; r++) {
    const recordId = ethers.hexlify(ethers.randomBytes(32));
    ids.push(recordId);
    cgp._apply({ name: 'RecordAdded', args: { recordId } }, now);
    provs.forEach((pv, k) => {
      cgp._apply({ name: 'PermissionGranted', args: { recordId, provider: pv, expiresAt: now + 86400, keyVersion: 1, timestamp: now } }, now);
      if (k % 2) cgp._apply({ name: 'PermissionRevoked', args: { recordId, provider: pv, timestamp: now } }, now);
    });
  }
  const unknown = ethers.Wallet.createRandom().address;

  const results = {};
  results.decide_granted = timeBatches((j) => cgp.decide(ids[j % RECORDS], provs[0]));
  results.decide_revoked = timeBatches((j) => cgp.decide(ids[j % RECORDS], provs[1]));
  results.decide_noGrant = timeBatches((j) => cgp.decide(ids[j % RECORDS], unknown));

  // EIP-712 verification (one call at a time is fine: each is ~ms)
  const prov = ethers.Wallet.createRandom();
  const reqs = [];
  for (let i = 0; i < SIG_N; i++) reqs.push(await eip712.signAccessRequest(prov, cgp.domain, { recordId: ids[i % RECORDS] }));
  const authNs = [];
  for (const r of reqs) {
    const t0 = process.hrtime.bigint();
    cgp.authenticate(r);
    authNs.push(Number(process.hrtime.bigint() - t0));
  }
  results.authenticate_eip712 = L.stats(authNs);

  // durable WAL append (open, write, fsync, close)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'e5-wal-'));
  const q = new AuditQueue({ dir, contract: null });
  const walNs = [];
  for (let i = 0; i < WAL_N; i++) {
    const t0 = process.hrtime.bigint();
    q.record({ requestId: eip712.newRequestId(), recordId: ids[0], provider: prov.address, allowed: true });
    walNs.push(Number(process.hrtime.bigint() - t0));
  }
  results.audit_wal_fsync = L.stats(walNs);

  const env = {
    node: process.version, platform: `${os.platform()} ${os.release()}`,
    cpu: os.cpus()[0].model, cores: os.cpus().length, memGB: Math.round(os.totalmem() / 2 ** 30),
    cacheEntries: RECORDS * provs.length, batches: BATCHES, callsPerBatch: PER,
  };
  console.log(env);
  console.log('\nComponent (boundary)                         mean        p50         p99   [µs]');
  for (const [k, s] of Object.entries(results)) {
    const us = (x) => (x / 1000).toFixed(3).padStart(10);
    console.log(`${k.padEnd(42)} ${us(s.mean)}  ${us(s.p50)}  ${us(s.p99)}`);
  }
  L.save('e5_component_bench', { env, unit: 'ns', results });
}

main().catch((e) => { console.error(e); process.exit(1); });
