#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
verification_name="wework-next-verify-$$"
verification_volume="$verification_name-data"
cleanup() { docker rm -f "$verification_name" >/dev/null 2>&1 || true; docker volume rm "$verification_volume" >/dev/null 2>&1 || true; }
trap cleanup EXIT
docker volume create "$verification_volume" >/dev/null
docker run -d --name "$verification_name" --network none --user 1026:100 --read-only --tmpfs /tmp:size=64m,mode=1777 --cap-drop ALL --security-opt no-new-privileges:true -e APP_ORIGIN=http://localhost:18093 -e DISABLE_SCHEDULER=1 --mount "type=volume,src=$verification_volume,dst=/app/data" weworkiphelper-next:1.0.0 >/dev/null
docker exec -i -e IPHELPER_SMOKE_TEST_ONLY=1 "$verification_name" node --input-type=module < scripts/smoke-production.mjs
