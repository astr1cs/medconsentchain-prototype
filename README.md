# MedConsentChain

Patient-controlled consent for electronic health records, anchored on Ethereum
and enforced by a **Consent-Gated Proxy (CGP)** in front of hospital FHIR servers.

This branch (`v2-reviewer-fixes`) is the revised prototype behind the journal
version of the paper. It replaces the v1 code, whose measurement and
access-control issues are described in the paper's response to reviewers.

## What is in the repository

| Path | Contents |
|---|---|
| `contracts/MedConsent.sol` | Consent contract: records, per-provider grants and wrapped keys, re-keying, gateway registry, gateway-only audit log |
| `contracts/NaiveBaseline.sol` | Comparison contract: same storage, scattered checks, an unchecked emergency path, no audit log |
| `proxy/cgp.js` | The CGP: chain-synced cache, fail-closed when stale, EIP-712 request authentication, signed revocation intents |
| `proxy/auditQueue.js` | Write-ahead audit log (fsync before responding), batched on-chain logging, crash recovery |
| `proxy/eip712.js` | `AccessRequest` and `RevokeIntent` message types |
| `proxy/crypto.js` | AES-256-GCM record encryption, ECIES (secp256k1) key wrapping |
| `fhir/fhir_gateway.js` | HTTP gateway serving several HAPI FHIR R4 hospitals |
| `docker-compose.yml` | Two HAPI FHIR R4 servers (Hospital A on 8080, Hospital B on 8081) |
| `test/` | 59 tests, including randomised invariant checks (INV-01..06) |
| `experiments/` | Experiment scripts E1-E8 and the one-command runner |
| `scripts/reconcile_audit.js` | Matches every served request with its on-chain audit entry |
| `results/v2/` | Raw results of the Sepolia runs reported in the paper |

## The CGP in five rules

1. **Chain-derived state.** The cache is built only from contract events, pulled block by block, and rebuilt from the chain on restart.
2. **Fail closed when stale.** If the proxy has not reached the chain head within 30 s, or the patient has removed the gateway, every request is denied.
3. **Authenticated requests.** Each request carries an EIP-712 signature from the provider's key, with a fresh timestamp and a never-seen request id.
4. **Deny-only revocation intents.** A patient-signed intent takes effect on receipt, before the revocation transaction is mined. It names the grant it cancels, so it cannot be replayed after a re-grant.
5. **Write-ahead audit.** Each decision is fsynced to a local log before the response is sent, then logged on-chain in batches.

## Deployed contracts (Ethereum Sepolia)

| Contract | Address |
|---|---|
| MedConsent v2 | `0x2D0fd334595197B58a98D27301B07b825370f5AA` |
| NaiveBaseline v2 | `0x61B5c37a1AABD47903EA8c6A719310775Ab0bE34` |

## Running the tests

```
npm install
npx hardhat test
```

On Windows machines where Smart App Control blocks Hardhat's native module, run the tests in Docker instead:

```
npm run test:docker
```

## Reproducing the experiments

Requirements: Node.js 20+, Docker Desktop, a Sepolia RPC URL.

1. `node experiments/setup_wallets.js` creates a patient and a gateway wallet in `.env` (keys are never printed) and prints their addresses.
2. Fund the patient address from a Sepolia faucet. The runner sends the gateway and the E7 wallets their share from it.
3. Run everything with `experiments\run_all.cmd` (Windows). The runner resumes where it stopped, and writes to `results/v2/` and `results/v2/run_all.log`.

`experiments/README.md` lists each experiment, its parameters and what it measures.

## Security notes

- Secrets live only in `.env` (see `.env.example`); never commit it.
- Earlier commits of this repository contained test-network keys. Those keys are retired and must not be reused.

## Licence

MIT
