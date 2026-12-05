#!/usr/bin/env bash
# Build the demo images, including both orders-api tags (latest and faulty).
set -euo pipefail
cd "$(dirname "$0")/.."

docker build -t gateway:latest demo/gateway
docker build -t orders-api:latest --build-arg FAULTY=0 demo/orders-api
docker build -t orders-api:faulty --build-arg FAULTY=1 demo/orders-api
if [ -d demo/load-generator ]; then
  docker build -t load-generator:latest demo/load-generator
fi
echo "Built: gateway:latest orders-api:latest orders-api:faulty load-generator:latest"
