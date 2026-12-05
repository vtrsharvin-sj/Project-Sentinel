# Runs backend and demo service tests using backend/.venv.
# Setup once: python -m venv backend/.venv; backend/.venv/Scripts/python -m pip install -e "backend[dev]" -r demo/orders-api/requirements.txt -r demo/gateway/requirements.txt -r demo/requirements-dev.txt
$ErrorActionPreference = "Continue"
$root = Split-Path -Parent $PSScriptRoot
$py = Join-Path $root "backend\.venv\Scripts\python.exe"
$failed = 0

Push-Location (Join-Path $root "backend")
& $py -m pytest -q
if ($LASTEXITCODE -ne 0) { $failed = 1 }
Pop-Location

Push-Location (Join-Path $root "demo")
foreach ($svc in "orders-api", "gateway", "load-generator") {
    & $py -m pytest $svc -q
    if ($LASTEXITCODE -ne 0) { $failed = 1 }
}
Pop-Location

exit $failed
