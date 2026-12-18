/**
 * Wait until the gateway answers /health (it first replays all contract
 * events since deployment, which can take a while). Exits 1 after --timeout s.
 *
 *   node experiments/wait_gateway.js --timeout=600
 */
'use strict';
const L = require('./lib');
const C = require('./client');

(async () => {
  const limit = Number(L.arg('timeout', '600')) * 1000;
  const t0 = Date.now();
  for (;;) {
    try {
      const h = await C.health();
      if (h.gatewayActive && h.fresh) {
        console.log(`gateway ready after ${((Date.now() - t0) / 1000).toFixed(0)} s, synced to block ${h.syncedBlock}`);
        return;
      }
    } catch { /* not listening yet */ }
    if (Date.now() - t0 > limit) {
      console.error('gateway did not become ready in time');
      process.exit(1);
    }
    await L.sleep(3000);
  }
})();
