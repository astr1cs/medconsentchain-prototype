/**
 * MedConsentChain v2 - record encryption and per-provider key wrapping.
 *
 *  encryptRecord   AES-256-GCM with a fresh random key per key version
 *  wrapKey         ECIES on secp256k1 (the providers' Ethereum keys):
 *                  ephemeral ECDH -> SHA-256 KDF -> AES-256-GCM
 *  unwrapKey       provider side
 *
 * Wrapped key layout (bytes): ephemeralPubKey(65) | iv(12) | tag(16) | ct(32)  = 125 bytes
 * Ciphertext layout:          iv(12) | tag(16) | ct
 */

'use strict';

const nodeCrypto = require('crypto');
const { ethers } = require('ethers');

function aesGcmEncrypt(key, plaintext) {
  const iv = nodeCrypto.randomBytes(12);
  const c = nodeCrypto.createCipheriv('aes-256-gcm', key, iv);
  const ct = Buffer.concat([c.update(plaintext), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), ct]);
}

function aesGcmDecrypt(key, blob) {
  const iv = blob.subarray(0, 12);
  const tag = blob.subarray(12, 28);
  const d = nodeCrypto.createDecipheriv('aes-256-gcm', key, iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(blob.subarray(28)), d.final()]);   // throws if key is wrong
}

function encryptRecord(plaintext) {
  const key = nodeCrypto.randomBytes(32);
  const ciphertext = aesGcmEncrypt(key, Buffer.from(plaintext));
  const contentHash = ethers.sha256(Buffer.from(plaintext));
  return { key, ciphertext, contentHash };
}

function decryptRecord(key, ciphertext) {
  return aesGcmDecrypt(key, ciphertext);
}

function kdf(shared) {
  return Buffer.from(ethers.getBytes(ethers.sha256(shared)));
}

/** Wrap a content key for a provider's uncompressed secp256k1 public key (0x04...). */
function wrapKey(providerPublicKey, contentKey) {
  const eph = ethers.Wallet.createRandom();
  const shared = eph.signingKey.computeSharedSecret(providerPublicKey);
  const box = aesGcmEncrypt(kdf(shared), contentKey);
  return ethers.hexlify(Buffer.concat([Buffer.from(ethers.getBytes(eph.signingKey.publicKey)), box]));
}

/** Provider side: recover the content key with its own private key. */
function unwrapKey(providerPrivateKey, wrappedHex) {
  const b = Buffer.from(ethers.getBytes(wrappedHex));
  const ephPub = ethers.hexlify(b.subarray(0, 65));
  const shared = new ethers.SigningKey(providerPrivateKey).computeSharedSecret(ephPub);
  return aesGcmDecrypt(kdf(shared), b.subarray(65));
}

module.exports = { encryptRecord, decryptRecord, wrapKey, unwrapKey };
