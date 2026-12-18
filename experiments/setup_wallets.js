/**
 * Create fresh patient and gateway wallets and write them into .env.
 * Private keys go ONLY into .env (never printed). The old .env is kept as
 * .env.old. Uses a public Sepolia RPC, so no Infura key is needed.
 *
 *   node experiments/setup_wallets.js          (refuses if .env already has v2 wallets)
 *   node experiments/setup_wallets.js --force  (replace them)
 *   node experiments/setup_wallets.js --balances
 *   node experiments/setup_wallets.js --fund-gateway=0.01   (patient -> gateway, if gateway is low)
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const { ethers } = require('ethers');

const ROOT = path.join(__dirname, '..');
const ENV  = path.join(ROOT, '.env');
const RPC  = 'https://ethereum-sepolia-rpc.publicnode.com';

function readEnv() {
  if (!fs.existsSync(ENV)) return {};
  const out = {};
  for (const line of fs.readFileSync(ENV, 'utf8').split(/\r?\n/)) {
    const m = line.match(/^([A-Z_]+)=(.*)$/);
    if (m) out[m[1]] = m[2];
  }
  return out;
}

async function balances(env) {
  const p = new ethers.JsonRpcProvider(env.RPC_URL || RPC);
  const fee = await p.getFeeData();
  console.log(`Sepolia gas price: ${Number(ethers.formatUnits(fee.gasPrice, 'gwei')).toFixed(3)} gwei`);
  for (const k of ['PRIVATE_KEY', 'GATEWAY_PRIVATE_KEY']) {
    if (!env[k]) continue;
    const a = new ethers.Wallet(env[k]).address;
    console.log(`${k === 'PRIVATE_KEY' ? 'patient' : 'gateway'} ${a}  ${ethers.formatEther(await p.getBalance(a))} ETH`);
  }
}

async function fundGateway(env, amountEth) {
  const p = new ethers.JsonRpcProvider(env.RPC_URL || RPC);
  const patient = new ethers.Wallet(env.PRIVATE_KEY, p);
  const gateway = new ethers.Wallet(env.GATEWAY_PRIVATE_KEY).address;
  const want = ethers.parseEther(amountEth);
  const have = await p.getBalance(gateway);
  if (have >= want / 2n) {
    console.log(`gateway already has ${ethers.formatEther(have)} ETH, no transfer needed`);
    return;
  }
  const tx = await patient.sendTransaction({ to: gateway, value: want });
  await tx.wait(1);
  console.log(`sent ${amountEth} ETH patient -> gateway (${tx.hash})`);
}

/** Use the Infura URL from .env.old (single provider; public RPC pools can lag a block). */
function useInfura() {
  const old = path.join(ROOT, '.env.old');
  if (!fs.existsSync(old)) return console.log('no .env.old, keeping the current RPC');
  const m = fs.readFileSync(old, 'utf8').match(/^INFURA_URL=(https:\/\/sepolia\.infura\.io\/v3\/[0-9a-f]+)\s*$/m);
  if (!m) return console.log('.env.old has no Infura URL, keeping the current RPC');
  const lines = fs.readFileSync(ENV, 'utf8').split(/\r?\n/)
    .map((l) => (l.startsWith('RPC_URL=') ? `RPC_URL=${m[1]}` : l.startsWith('INFURA_URL=') ? `INFURA_URL=${m[1]}` : l));
  fs.writeFileSync(ENV, lines.join('\n'));
  console.log('RPC set to the Infura endpoint from .env.old');
}

async function main() {
  const env = readEnv();
  if (process.argv.includes('--use-infura')) return useInfura();
  if (process.argv.includes('--balances')) return balances(env);
  const fg = process.argv.find((a) => a.startsWith('--fund-gateway='));
  if (fg) return fundGateway(env, fg.split('=')[1]);

  if (env.GATEWAY_PRIVATE_KEY && !process.argv.includes('--force')) {
    console.log('.env already has v2 wallets (use --force to replace). Current:');
    return balances(env);
  }
  if (fs.existsSync(ENV)) fs.copyFileSync(ENV, path.join(ROOT, '.env.old'));

  const patient = ethers.Wallet.createRandom();
  const gateway = ethers.Wallet.createRandom();
  const lines = [
    `RPC_URL=${RPC}`,
    `INFURA_URL=${RPC}`,
    `PRIVATE_KEY=${patient.privateKey}`,
    `GATEWAY_PRIVATE_KEY=${gateway.privateKey}`,
    'GATEWAY_URL=http://localhost:3847',
    'HOSPITALS=A=http://localhost:8080/fhir,B=http://localhost:8081/fhir',
    'PORT=3847',
    'POLL_MS=2000',
    'FLUSH_MS=5000',
    'MAX_STALENESS_MS=30000',
    'AUDIT_DIR=./audit',
    'REPORT_GAS=false',
    '',
  ];
  fs.writeFileSync(ENV, lines.join('\n'));
  console.log('New wallets written to .env (keys not shown). Fund these addresses on Sepolia:');
  console.log(`  patient ${patient.address}`);
  console.log(`  gateway ${gateway.address}`);
}

main().catch((e) => { console.error(e.message); process.exit(1); });
