/**
 * MedConsentChain v2 - shared helpers for the experiment scripts (E1-E8).
 *
 * Every script reads .env, writes raw data and a summary to
 * results/v2/<experiment>.json, and prints the summary.
 */

'use strict';

require('dotenv').config();
const fs   = require('fs');
const path = require('path');
const { ethers } = require('ethers');

const ROOT    = path.join(__dirname, '..');
const RESULTS = path.join(ROOT, 'results', 'v2');

function env(name, fallback) {
  const v = process.env[name];
  if (v === undefined || v === '') {
    if (fallback !== undefined) return fallback;
    throw new Error(`Missing ${name} in .env`);
  }
  return v;
}

function arg(name, fallback) {
  const hit = process.argv.find((a) => a.startsWith(`--${name}=`));
  return hit ? hit.split('=').slice(1).join('=') : fallback;
}

function provider() {
  return new ethers.JsonRpcProvider(env('RPC_URL', process.env.INFURA_URL));
}

/** Wallet wrapped in a NonceManager (back-to-back txs must not reuse a cached nonce). */
function managed(key, p) {
  const w = new ethers.Wallet(key, p);
  const m = new ethers.NonceManager(w);
  m.address = w.address;
  m.wallet  = w;
  return m;
}

function wallets(p = provider()) {
  return {
    patient: managed(env('PRIVATE_KEY'), p),
    gateway: managed(env('GATEWAY_PRIVATE_KEY'), p),
  };
}

function artifact(name) {
  const f = path.join(ROOT, 'artifacts', 'contracts', `${name}.sol`, `${name}.json`);
  if (!fs.existsSync(f)) throw new Error(`${f} missing: run "npm run test:docker" (or npx hardhat compile) first`);
  return JSON.parse(fs.readFileSync(f, 'utf8'));
}

function contract(name, address, runner) {
  return new ethers.Contract(address, artifact(name).abi, runner);
}

function deployment() {
  const f = path.join(RESULTS, 'deployment.json');
  if (fs.existsSync(f)) return JSON.parse(fs.readFileSync(f, 'utf8'));
  return {
    medConsent: env('CONTRACT_ADDRESS'),
    deployBlock: Number(env('DEPLOY_BLOCK', '0')),
  };
}

function stats(xs) {
  const a = xs.filter((x) => Number.isFinite(x)).sort((x, y) => x - y);
  if (!a.length) return { n: 0 };
  const pct = (p) => a[Math.min(a.length - 1, Math.max(0, Math.ceil((p / 100) * a.length) - 1))];
  const mean = a.reduce((s, x) => s + x, 0) / a.length;
  const sd = Math.sqrt(a.reduce((s, x) => s + (x - mean) ** 2, 0) / Math.max(1, a.length - 1));
  return { n: a.length, mean, sd, min: a[0], p50: pct(50), p95: pct(95), p99: pct(99), max: a[a.length - 1] };
}

function save(name, data) {
  fs.mkdirSync(RESULTS, { recursive: true });
  const f = path.join(RESULTS, `${name}.json`);
  fs.writeFileSync(f, JSON.stringify({ experiment: name, at: new Date().toISOString(), ...data }, (k, v) =>
    typeof v === 'bigint' ? v.toString() : v, 2));
  console.log(`\nSaved ${path.relative(ROOT, f)}`);
  return f;
}

/** Send a tx and time it: wall-clock submit -> receipt, and block-level delay. */
async function headBlock(p) {
  return Number(await p.send('eth_blockNumber', []));   // uncached, unlike getBlockNumber()
}

/**
 * Send with retry: RPC providers that load-balance across nodes can answer
 * eth_estimateGas from a node one block behind, which reverts (e.g.
 * UnknownRecord right after addRecord). Retry a few times before failing.
 */
async function sendWithRetry(sendFn, tries = 6) {
  for (let i = 1; ; i++) {
    try {
      return await sendFn();
    } catch (e) {
      const lag = e.code === 'CALL_EXCEPTION' && e.action === 'estimateGas';
      if (!lag || i >= tries) throw e;
      await sleep(2000 * i);
    }
  }
}

async function timedTx(sendFn, p) {
  const submitBlock = await headBlock(p);
  const t0 = Date.now();
  const tx = await sendWithRetry(sendFn);
  const rc = await tx.wait(1);
  const t1 = Date.now();
  return {
    hash: rc.hash, gasUsed: Number(rc.gasUsed), block: rc.blockNumber,
    wallMs: t1 - t0, blocksWaited: rc.blockNumber - submitBlock,
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fmt(s, unit = '', d = 2) {
  if (!s || !s.n) return 'n/a';
  const f = (x) => Number(x).toFixed(d);
  return `mean ${f(s.mean)}${unit} sd ${f(s.sd)} p50 ${f(s.p50)} p95 ${f(s.p95)} p99 ${f(s.p99)} (n=${s.n})`;
}

module.exports = { ROOT, RESULTS, env, arg, provider, wallets, managed, headBlock, sendWithRetry, artifact, contract, deployment, stats, save, timedTx, sleep, fmt };
