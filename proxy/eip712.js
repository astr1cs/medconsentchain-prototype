/**
 * MedConsentChain v2 - EIP-712 message types shared by the Proxy,
 * providers (hospital clients) and the patient app.
 *
 *  AccessRequest  signed by a provider for every record request.
 *                 Replaces the unauthenticated X-Provider header of v1.
 *  RevokeIntent   signed by the patient. The Proxy applies it at once
 *                 (deny-only), before the on-chain revocation is mined.
 */

'use strict';

const { ethers } = require('ethers');

const TYPES = {
  AccessRequest: [
    { name: 'recordId',  type: 'bytes32' },
    { name: 'provider',  type: 'address' },
    { name: 'requestId', type: 'bytes32' },
    { name: 'issuedAt',  type: 'uint64'  },
  ],
  // grantedAt = timestamp of the PermissionGranted event being revoked.
  // Binding the intent to one grant makes it useless after a re-grant
  // (no replay) without comparing anyone's clock with block time.
  RevokeIntent: [
    { name: 'recordId',  type: 'bytes32' },
    { name: 'provider',  type: 'address' },
    { name: 'grantedAt', type: 'uint64'  },
    { name: 'issuedAt',  type: 'uint64'  },
  ],
};

function domain(chainId, contractAddress) {
  return {
    name: 'MedConsentChain',
    version: '2',
    chainId: Number(chainId),
    verifyingContract: contractAddress,
  };
}

/** FHIR resource id -> on-chain bytes32 record id (no plain ids on-chain). */
function recordIdOf(fhirId) {
  return ethers.keccak256(ethers.toUtf8Bytes(fhirId));
}

function newRequestId() {
  return ethers.hexlify(ethers.randomBytes(32));
}

async function signAccessRequest(signer, dom, { recordId, requestId, issuedAt }) {
  const value = {
    recordId,
    provider: await signer.getAddress(),
    requestId: requestId || newRequestId(),
    issuedAt: issuedAt ?? Math.floor(Date.now() / 1000),
  };
  const signature = await signer.signTypedData(dom, { AccessRequest: TYPES.AccessRequest }, value);
  return { ...value, signature };
}

async function signRevokeIntent(patientSigner, dom, { recordId, provider, grantedAt, issuedAt }) {
  if (grantedAt === undefined) throw new Error('grantedAt required (see latestGrantedAt)');
  const value = { recordId, provider, grantedAt, issuedAt: issuedAt ?? Math.floor(Date.now() / 1000) };
  const signature = await patientSigner.signTypedData(dom, { RevokeIntent: TYPES.RevokeIntent }, value);
  return { ...value, signature };
}

function recoverAccessRequest(dom, req) {
  const { recordId, provider, requestId, issuedAt, signature } = req;
  return ethers.verifyTypedData(
    dom, { AccessRequest: TYPES.AccessRequest },
    { recordId, provider, requestId, issuedAt }, signature);
}

function recoverRevokeIntent(dom, intent) {
  const { recordId, provider, grantedAt, issuedAt, signature } = intent;
  return ethers.verifyTypedData(
    dom, { RevokeIntent: TYPES.RevokeIntent },
    { recordId, provider, grantedAt, issuedAt }, signature);
}

/** Patient-app helper: timestamp of the latest PermissionGranted for a pair. */
async function latestGrantedAt(contract, recordId, provider, fromBlock = 0) {
  const evs = await contract.queryFilter(contract.filters.PermissionGranted(recordId, provider), fromBlock);
  if (!evs.length) return 0;
  return Number(evs[evs.length - 1].args.timestamp);
}

module.exports = {
  TYPES, domain, recordIdOf, newRequestId,
  signAccessRequest, signRevokeIntent,
  recoverAccessRequest, recoverRevokeIntent, latestGrantedAt,
};
