#!/usr/bin/env bash
# Build from a committed tree on the laptop. Never package the working directory.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
revision=$(git rev-parse --verify "HEAD^{commit}")
out="$PWD/dist/hub-$revision.tar.gz"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT
git archive "$revision" -- 'server/*.ts' server/agy-usage-bin/open 'shared/*.ts' config/worker-defaults.json \
  scripts/check-codex-remote.ts scripts/check-hub-dispatch.ts scripts/check-hub-upgrade.ts scripts/check-machine-migration.ts scripts/check-relay-chat.ts scripts/hub-access.ts scripts/hub-action.ts scripts/hub-coordinator.ts scripts/hub-machine-registry.ts scripts/hub-node.ts scripts/hub-registry-backup.ts scripts/hub-result.ts scripts/hub-relay-snapshot.ts scripts/hub-relay-owner.ts scripts/hub.ts scripts/restart-server.sh scripts/open-agy-chat.swift \
  package.json package-lock.json vite.config.ts web | tar -xf - -C "$stage"
mkdir -p dist
(
  cd "$stage"
  npm ci --ignore-scripts --no-audit --no-fund
  npm run build
  printf '%s\n' "$revision" > REVISION
  find REVISION server shared config scripts package.json package-lock.json dist/web -type f -exec shasum -a 256 {} + > SHA256SUMS
  COPYFILE_DISABLE=1 tar -czf release.tar.gz SHA256SUMS REVISION server shared config scripts package.json package-lock.json dist/web
)
mv "$stage/release.tar.gz" "$out"
shasum -a 256 "$out"
