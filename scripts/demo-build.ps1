# Build the demo images, including both orders-api tags (latest and faulty).
$ErrorActionPreference = "Stop"
Set-Location (Join-Path $PSScriptRoot "..")

function Build($args_) {
    docker build @args_
    if ($LASTEXITCODE -ne 0) { throw "docker build failed: $args_" }
}

Build @("-t", "gateway:latest", "demo/gateway")
Build @("-t", "orders-api:latest", "--build-arg", "FAULTY=0", "demo/orders-api")
Build @("-t", "orders-api:faulty", "--build-arg", "FAULTY=1", "demo/orders-api")
if (Test-Path "demo/load-generator") {
    Build @("-t", "load-generator:latest", "demo/load-generator")
}
Write-Host "Built: gateway:latest orders-api:latest orders-api:faulty load-generator:latest"
