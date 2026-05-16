#!/usr/bin/env bash
#
# deploy-all.sh
# Pull latest code and restart every chain scanner.
#
# Assumptions:
#   - This script lives at the repo root on the VM (~/scanners/deploy-all.sh).
#   - Each <chain>-scanner/ directory has a sibling systemd unit named
#     `<chain>-scanner.service` already enabled. Missing services are skipped.
#   - The repo is a single monorepo at ~/scanners; we git-pull once at the root,
#     then restart each chain.
#   - `sudo systemctl restart …` is permitted for the running user. The expected
#     setup uses a /etc/sudoers.d/ drop-in granting NOPASSWD on these two units.
#
# Usage:
#   ./deploy-all.sh                 # pull + restart all deployed scanners
#   ./deploy-all.sh base bsc        # pull + restart only the listed chains
#   SKIP_PULL=1 ./deploy-all.sh     # restart without git-pull (config-only deploy)

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

ALL_CHAINS=(base bsc hyperliquid ton tron)
TARGETS=("$@")
if [ "${#TARGETS[@]}" -eq 0 ]; then
  TARGETS=("${ALL_CHAINS[@]}")
fi

if [ "${SKIP_PULL:-0}" != "1" ]; then
  echo "[deploy] git pull (monorepo)…"
  git pull --ff-only
else
  echo "[deploy] SKIP_PULL=1 — using current working tree"
fi

# Ensure shared/ deps (npm install is idempotent and cheap).
if [ -f shared/package.json ]; then
  echo "[deploy] shared/ npm install…"
  (cd shared && npm install --omit=dev --no-fund --no-audit) >/dev/null
fi

for chain in "${TARGETS[@]}"; do
  dir="${chain}-scanner"
  svc="${chain}-scanner.service"

  if [ ! -d "$dir" ]; then
    echo "[deploy] skip ${chain}: directory missing (not built yet)"
    continue
  fi

  echo "[deploy] ${chain}: npm install…"
  (cd "$dir" && npm install --omit=dev --no-fund --no-audit) >/dev/null

  if systemctl list-unit-files --no-legend | awk '{print $1}' | grep -qx "$svc"; then
    echo "[deploy] ${chain}: systemctl restart ${svc}"
    sudo systemctl restart "$svc"
    sleep 1
    sudo systemctl --no-pager --quiet is-active "$svc" \
      && echo "[deploy] ${chain}: active ✓" \
      || { echo "[deploy] ${chain}: NOT ACTIVE — recent logs:"; sudo journalctl -u "$svc" -n 20 --no-pager; }
  else
    echo "[deploy] ${chain}: systemd unit ${svc} not installed (skipping restart)"
  fi
done

echo "[deploy] done."
