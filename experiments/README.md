# MedConsentChain v2 experiments (E1-E8)

All commands run from the project folder in **cmd** on Windows, except tests (`npm run test:docker`).
Results go to `results/v2/<experiment>.json`.

**Shortcut:** `node experiments\setup_wallets.js`, fund the printed patient address, then
`experiments\run_all.cmd` runs everything below in order (resumable; log in `results\v2\run_all.log`).
The parameters it uses are the ones reported in the paper.

## 0. One-time setup
1. `.env` (see `.env.example`): `RPC_URL`/`INFURA_URL`, `PRIVATE_KEY` (patient), `GATEWAY_PRIVATE_KEY` (gateway). Fund both on Sepolia.
2. `npm run test:docker`  (compiles to `artifacts/` and runs the 59 tests)
3. `node experiments/deploy.js` then copy `CONTRACT_ADDRESS` and `DEPLOY_BLOCK` into `.env`
4. `npm run hapi:up`, wait ~60 s, then `node fhir/hapi_seed_v2.js`

## 1. Gateway-independent runs
| Exp | Command | What it measures |
|---|---|---|
| E1 | `node experiments/e1_gas_latency.js --trials=50` | gas, per-tx inclusion latency, on-chain bytes |
| E3 | `node experiments/e3_bypass.js --trials=10` | revoked-provider bypass before/after re-key |
| E5 | `node experiments/e5_component_bench.js` | decide / EIP-712 auth / WAL fsync cost (no chain) |
| E4 | `node experiments/e4_audit_faults.js --requests=300 --fail=0.3 --crashes=3` | audit completeness under RPC failures and crashes. **Gateway must be stopped.** |

## 2. With the gateway running (second cmd window: `npm run gateway`)
| Exp | Command | What it measures |
|---|---|---|
| E2 | `node experiments/e2_revocation.js --trials=30 --finality=3` | revoke click -> first 403 (chain vs signed intent), finality |
| E6 | `node experiments/e6_fhir_e2e.js --reps=200` | 11 cross-institutional scenarios + latency breakdown |
| E8 | `node experiments/e8_load.js --levels=1,10,25,50,100 --requests=1000` | HTTP throughput and latency under concurrency |
| -- | `npm run reconcile` | audit completeness of everything the gateway served |

## 3. Multi-patient (E7)
`node multi_wallet/step1_generate_wallets.js`, `node multi_wallet/step2_fund_wallets.js`, then `node experiments/e7_multi_patient.js`.
