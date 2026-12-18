/**
 * Deploy MedConsent v2 and NaiveBaseline v2, register the gateway.
 * Writes results/v2/deployment.json and prints the .env lines to add.
 *
 *   node experiments/deploy.js
 */

'use strict';

const { ethers } = require('ethers');
const L = require('./lib');

async function main() {
  const p = L.provider();
  const { patient, gateway } = L.wallets(p);
  const net = await p.getNetwork();
  console.log(`Network chainId ${net.chainId}`);
  for (const [n, w] of [['patient', patient], ['gateway', gateway]]) {
    console.log(`  ${n.padEnd(8)} ${w.address}  ${ethers.formatEther(await p.getBalance(w.address))} ETH`);
  }

  const out = { chainId: Number(net.chainId), patient: patient.address, gateway: gateway.address };
  for (const name of ['MedConsent', 'NaiveBaseline']) {
    const a = L.artifact(name);
    const f = new ethers.ContractFactory(a.abi, a.bytecode, patient);
    const c = await f.deploy();
    const rc = await c.deploymentTransaction().wait(1);
    out[name === 'MedConsent' ? 'medConsent' : 'naiveBaseline'] = await c.getAddress();
    out[`${name}DeployGas`] = Number(rc.gasUsed);
    if (name === 'MedConsent') out.deployBlock = rc.blockNumber;
    console.log(`  ${name} ${await c.getAddress()} (block ${rc.blockNumber}, gas ${rc.gasUsed})`);
  }

  const mc = L.contract('MedConsent', out.medConsent, patient);
  const rc = await (await mc.addGateway(gateway.address)).wait(1);
  out.addGatewayGas = Number(rc.gasUsed);
  console.log(`  gateway registered (gas ${rc.gasUsed})`);

  L.save('deployment', out);
  console.log('\nAdd to .env:');
  console.log(`CONTRACT_ADDRESS=${out.medConsent}`);
  console.log(`DEPLOY_BLOCK=${out.deployBlock}`);
}

main().catch((e) => { console.error(e); process.exit(1); });
