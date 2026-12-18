@echo off
REM MedConsentChain v2 - run every experiment on Sepolia in one go.
REM Run from the project folder:   experiments\run_all.cmd
REM Needs: Docker Desktop running, funded wallets in .env (experiments\setup_wallets.js).
REM Results: results\v2\*.json  and a full log in results\v2\run_all.log

setlocal
cd /d "%~dp0.."
if not exist results\v2 mkdir results\v2
set LOG=results\v2\run_all.log
echo ==== run started %date% %time% ==== >> %LOG%

echo [1/9] RPC, balances, gas price, fund the gateway from the patient wallet
node experiments\setup_wallets.js --use-infura >> %LOG% 2>&1
node experiments\setup_wallets.js --balances >> %LOG% 2>&1
node experiments\setup_wallets.js --fund-gateway=0.008 >> %LOG% 2>&1 || goto :fail
node experiments\setup_wallets.js --balances

echo [2/9] Compile and test (Docker)
if exist artifacts\contracts\MedConsent.sol\MedConsent.json (
  echo    already compiled, skipping
) else (
  call npm run test:docker >> %LOG% 2>&1 || goto :fail
)

echo [3/9] Deploy contracts
if exist results\v2\deployment.json (
  echo    deployment.json exists, reusing it
) else (
  node experiments\deploy.js >> %LOG% 2>&1 || goto :fail
)

echo [4/9] Start and seed the two HAPI hospitals
docker compose up -d >> %LOG% 2>&1 || goto :fail
node fhir\hapi_seed_v2.js >> %LOG% 2>&1 || goto :fail

echo [5/9] E5 component benchmark (no chain)
if exist results\v2\e5_component_bench.json (echo    e5_component_bench done, skipping) else (
  node experiments\e5_component_bench.js --batches=1000 >> %LOG% 2>&1 || goto :fail
)

echo [6/9] E1 gas and latency, E3 bypass, E4 audit faults
if exist results\v2\e1_gas_latency.json (echo    e1_gas_latency done, skipping) else (
  node experiments\e1_gas_latency.js --trials=20 >> %LOG% 2>&1 || goto :fail
)
if exist results\v2\e3_bypass.json (echo    e3_bypass done, skipping) else (
  node experiments\e3_bypass.js --trials=10 >> %LOG% 2>&1 || goto :fail
)
if exist results\v2\e4_audit_faults.json (echo    e4_audit_faults done, skipping) else (
  node experiments\e4_audit_faults.js --requests=200 --fail=0.3 --crashes=3 >> %LOG% 2>&1 || goto :fail
)

echo [6b/9] E7 multi-patient (20 wallets funded from the patient wallet)
if exist results\v2\e7_multi_patient.json (echo    e7_multi_patient done, skipping) else (
  node experiments\e7_multi_patient.js --wallets=20 --fund=0.001 >> %LOG% 2>&1 || goto :fail
)

echo [7/9] Start the gateway in its own window
node experiments\wait_gateway.js --timeout=5 > nul 2>&1 && (echo    gateway already running, reusing it) || (start "CGP gateway" cmd /k "node fhir\fhir_gateway.js")
echo    waiting for the gateway to finish syncing...
node experiments\wait_gateway.js --timeout=600 >> %LOG% 2>&1 || goto :fail

echo [8/9] E2 revocation, E6 FHIR end-to-end, E8 load (this part takes the longest)
if exist results\v2\e2_revocation.json (echo    e2_revocation done, skipping) else (
  node experiments\e2_revocation.js --trials=15 --finality=2 --poll=500 >> %LOG% 2>&1 || goto :fail
)
if exist results\v2\e6_fhir_e2e.json (echo    e6_fhir_e2e done, skipping) else (
  node experiments\e6_fhir_e2e.js --reps=50 >> %LOG% 2>&1 || goto :fail
)
if exist results\v2\e8_load.json (echo    e8_load done, skipping) else (
  node experiments\e8_load.js --levels=1,10,25,50 --requests=200 >> %LOG% 2>&1 || goto :fail
)

echo [9/9] Wait for audit flush, then reconcile everything the gateway served
timeout /t 60 /nobreak > nul
node scripts\reconcile_audit.js audit > results\v2\reconcile.txt 2>&1
type results\v2\reconcile.txt >> %LOG%

echo ==== run finished %date% %time% ==== >> %LOG%
echo.
echo DONE. Results are in results\v2. You can close the gateway window.
goto :eof

:fail
echo.
echo FAILED - see %LOG% (last lines below)
powershell -NoProfile -Command "Get-Content '%LOG%' -Tail 25"
exit /b 1
