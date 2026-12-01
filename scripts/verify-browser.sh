#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
check_name="wework-browser-check-${GITHUB_RUN_ID:-local}-${GITHUB_RUN_ATTEMPT:-1}-$$"
trap 'docker rm -f "$check_name" >/dev/null 2>&1 || true' EXIT

for sandbox in false true; do
  # The offline compatibility case also removes Docker's outer seccomp filter
  # to approximate a NAS without that kernel feature. Production Compose does
  # not set seccomp=unconfined. A supported Linux host tests the true case.
  profile=unconfined
  if [[ "$sandbox" == true ]]; then profile=browser-worker/seccomp_profile.json; fi
  timeout 180s docker run --rm --name "$check_name" --network none --no-healthcheck \
    --user 1026:100 --read-only --tmpfs /tmp:size=768m,mode=1777 --shm-size=256m \
    --cap-drop ALL --security-opt no-new-privileges:true --security-opt "seccomp=$profile" \
    --env "CHROMIUM_SANDBOX=$sandbox" \
    weworkiphelper-browser:1.0.0 node scripts/keyboard-regression.mjs
  timeout 180s docker run --rm --name "$check_name" --network none --no-healthcheck \
    --user 1026:100 --read-only --tmpfs /tmp:size=768m,mode=1777 --shm-size=256m \
    --cap-drop ALL --security-opt no-new-privileges:true --security-opt "seccomp=$profile" \
    --env "CHROMIUM_SANDBOX=$sandbox" \
    weworkiphelper-browser:1.0.0 node scripts/qrcode-regression.mjs
done
