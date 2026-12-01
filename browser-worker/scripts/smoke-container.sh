#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
smoke_name="wework-browser-smoke-$$"
cleanup(){ docker rm -f "$smoke_name" >/dev/null 2>&1 || true; }
trap cleanup EXIT
mkdir -p browser-worker/artifacts
docker run -d --name "$smoke_name" --user 1026:100 --read-only --tmpfs /tmp:size=768m,mode=1777 --shm-size=256m --cap-drop ALL --security-opt no-new-privileges:true --security-opt seccomp=browser-worker/seccomp_profile.json --entrypoint sh weworkiphelper-browser:1.0.0 -c 'node scripts/smoke.mjs; tail -f /dev/null' >/dev/null
ready=false
for attempt in $(seq 1 100); do
 if docker exec "$smoke_name" test -s /tmp/wework-anonymous-smoke.jpg; then ready=true; break; fi
 sleep 0.2
done
docker logs "$smoke_name"
if [ "$ready" != true ]; then exit 1; fi
docker exec "$smoke_name" cat /tmp/wework-anonymous-smoke.jpg > browser-worker/artifacts/anonymous-login.jpg
