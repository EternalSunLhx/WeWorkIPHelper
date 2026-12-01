#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
artifact_dir="${1:-artifacts}"
mkdir -p "$artifact_dir"
build_network_args=()
if [ -n "${IPHELPER_BUILD_NETWORK:-}" ]; then
  case "$IPHELPER_BUILD_NETWORK" in bridge|host|none) build_network_args=(--network "$IPHELPER_BUILD_NETWORK");; *) printf '%s\n' "Invalid build network" >&2; exit 1;; esac
fi
docker build "${build_network_args[@]}" --platform linux/amd64 --tag weworkiphelper-browser:1.0.0 ./browser-worker
docker build "${build_network_args[@]}" --platform linux/amd64 --tag weworkiphelper-next:1.0.0 .
docker save --output "$artifact_dir/weworkiphelper-next-1.0.0-linux-amd64.tar" weworkiphelper-next:1.0.0 weworkiphelper-browser:1.0.0
(cd "$artifact_dir" && sha256sum weworkiphelper-next-1.0.0-linux-amd64.tar > SHA256SUMS)
printf '%s\n' "构建完成：$artifact_dir/weworkiphelper-next-1.0.0-linux-amd64.tar"
