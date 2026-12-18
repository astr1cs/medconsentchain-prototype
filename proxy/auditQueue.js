/**
 * MedConsentChain v2 - write-ahead audit queue.
 *
 * v1 served the record and then fired checkPermission() without waiting
 * ("fire and forget"); a failed or dropped transaction meant an access
 * with no audit entry. v2:
 *
 *   1. record()  appends the decision to an on-disk write-ahead log and
 *                fsyncs it BEFORE the gateway sends the HTTP response.
 *   2. flush()   sends pending entries to MedConsent.logAccessBatch()
 *                and, once mined, appends their requestIds to the
 *                confirmed log.
 *   3. On restart, everything in the WAL that is not confirmed is pending
 *      again, so a crash between serving and logging loses nothing.
 *
 * A crash after a batch is mined but before it is marked confirmed causes
 * a re-send: the chain then holds a duplicate entry for that requestId.
 * Reconciliation (scripts/reconcile_audit.js) counts distinct requestIds,
 * so duplicates are visible but never hide a missing entry.
 */

'use strict';

const fs   = require('fs');
const path = require('path');

class AuditQueue {
  /**
   * @param {object} opts
   * @param {string} opts.dir             folder for wal.jsonl / confirmed.jsonl
   * @param {object} opts.contract        MedConsent contract connected to the gateway signer
   * @param {number} [opts.batchSize=50]
   * @param {number} [opts.confirmations=1]
   */
  constructor({ dir, contract, batchSize = 50, confirmations = 1 }) {
    this.contract      = contract;
    this.batchSize     = batchSize;
    this.confirmations = confirmations;
    fs.mkdirSync(dir, { recursive: true });
    this.walPath       = path.join(dir, 'wal.jsonl');
    this.confirmedPath = path.join(dir, 'confirmed.jsonl');

    this.pending   = new Map();   // requestId -> entry (insertion ordered)
    this.confirmed = new Set();
    this._flushing = false;
    this.stats     = { recorded: 0, submitted: 0, confirmed: 0, failures: 0, recovered: 0 };
    this._recover();
  }

  _readLines(p) {
    if (!fs.existsSync(p)) return [];
    return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  }

  _appendSync(p, obj) {
    const fd = fs.openSync(p, 'a');
    try {
      fs.writeSync(fd, JSON.stringify(obj) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
  }

  _recover() {
    for (const c of this._readLines(this.confirmedPath)) this.confirmed.add(c.requestId);
    for (const e of this._readLines(this.walPath)) {
      if (!this.confirmed.has(e.requestId)) {
        this.pending.set(e.requestId, e);
        this.stats.recovered++;
      }
    }
  }

  /** Durably record one decision. Call before responding to the client. */
  record({ requestId, recordId, provider, allowed, reason }) {
    const entry = { requestId, recordId, provider, allowed, reason, at: Date.now() };
    this._appendSync(this.walPath, entry);
    this.pending.set(requestId, entry);
    this.stats.recorded++;
    return entry;
  }

  get pendingCount() { return this.pending.size; }

  /** Submit up to batchSize pending entries. Returns the number confirmed. */
  async flush() {
    if (this._flushing || this.pending.size === 0) return 0;
    this._flushing = true;
    const batch = [...this.pending.values()].slice(0, this.batchSize);
    try {
      const tx = await this.contract.logAccessBatch(
        batch.map((e) => e.recordId),
        batch.map((e) => e.provider),
        batch.map((e) => e.requestId),
        batch.map((e) => e.allowed),
      );
      this.stats.submitted += batch.length;
      const rc = await tx.wait(this.confirmations);
      for (const e of batch) {
        this._appendSync(this.confirmedPath, {
          requestId: e.requestId, txHash: rc.hash, block: rc.blockNumber,
        });
        this.pending.delete(e.requestId);
        this.confirmed.add(e.requestId);
      }
      this.stats.confirmed += batch.length;
      return batch.length;
    } catch (err) {
      this.stats.failures++;
      this.lastError = err.shortMessage || err.message;
      return 0;   // entries stay pending; the next flush retries them
    } finally {
      this._flushing = false;
    }
  }

  /** Flush repeatedly until nothing is pending or a flush fails. */
  async drain() {
    let total = 0;
    while (this.pending.size > 0) {
      const n = await this.flush();
      if (n === 0) break;
      total += n;
    }
    return total;
  }

  start(intervalMs = 5000) {
    this._timer = setInterval(() => { this.flush().catch(() => {}); }, intervalMs);
    this._timer.unref?.();
  }

  stop() { clearInterval(this._timer); }
}

module.exports = { AuditQueue };
