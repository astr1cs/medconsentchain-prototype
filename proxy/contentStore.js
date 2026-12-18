/**
 * MedConsentChain v2 - content-addressed ciphertext store.
 *
 * Emulates public IPFS retrieval for the experiments: anyone who knows a
 * CID can fetch the bytes, and "unpin" removes our copy. It does NOT model
 * third-party pinning (another node keeping a copy); the paper states that
 * limitation. CID format here: "sha256-<hex>" of the ciphertext.
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const nodeCrypto = require('crypto');

class ContentStore {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true });
  }

  put(bytes) {
    const cid = 'sha256-' + nodeCrypto.createHash('sha256').update(bytes).digest('hex');
    fs.writeFileSync(path.join(this.dir, cid), bytes);
    return cid;
  }

  get(cid) {
    const f = path.join(this.dir, cid);
    return fs.existsSync(f) ? fs.readFileSync(f) : null;
  }

  unpin(cid) {
    const f = path.join(this.dir, cid);
    if (fs.existsSync(f)) fs.unlinkSync(f);
  }
}

module.exports = { ContentStore };
