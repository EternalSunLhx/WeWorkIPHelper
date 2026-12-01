#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
smoke_name="wework-browser-smoke-$$"
cleanup(){ docker rm -f "$smoke_name" >/dev/null 2>&1 || true; }
trap cleanup EXIT
mkdir -p browser-worker/artifacts
chromium_sandbox="${CHROMIUM_SANDBOX-true}"
sandbox_options=()
case "$chromium_sandbox" in
 true) sandbox_options=(--security-opt seccomp=browser-worker/seccomp_profile.json);;
 false) ;; # Compatibility mode keeps Docker's available default security policy.
 *) printf '%s\n' 'CHROMIUM_SANDBOX must be exactly true or false' >&2; exit 1;;
esac
docker run -d --name "$smoke_name" --user 1026:100 --read-only --tmpfs /tmp:size=768m,mode=1777 --shm-size=256m --cap-drop ALL --security-opt no-new-privileges:true "${sandbox_options[@]}" -e "CHROMIUM_SANDBOX=$chromium_sandbox" --entrypoint sh weworkiphelper-browser:1.0.0 -c 'node scripts/smoke.mjs; result=$?; printf "%s" "$result" > /tmp/wework-smoke-exit; tail -f /dev/null' >/dev/null
ready=false
for attempt in $(seq 1 100); do
 if docker exec "$smoke_name" test -s /tmp/wework-smoke-exit; then ready=true; break; fi
 sleep 0.2
done
docker logs "$smoke_name"
if [ "$ready" != true ]; then exit 1; fi
if [ "$(docker exec "$smoke_name" cat /tmp/wework-smoke-exit)" != 0 ]; then exit 1; fi
docker exec "$smoke_name" cat /tmp/wework-anonymous-smoke.jpg > browser-worker/artifacts/anonymous-login.jpg
