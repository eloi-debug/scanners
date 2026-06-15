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
#   ./deploy-all.sh                 # pull + restart all deployed scanners + digest
#   ./deploy-all.sh base bsc        # pull + restart only the listed chains
#   ./deploy-all.sh digest          # pull + restart only the digest daemon
#   SKIP_PULL=1 ./deploy-all.sh     # restart without git-pull (config-only deploy)

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

ALL_CHAINS=(base bsc eth hyperliquid ton tron)
TARGETS=("$@")
# When no positional targets are given we deploy everything (all chains + digest).
DEPLOY_ALL=0
if [ "${#TARGETS[@]}" -eq 0 ]; then
  TARGETS=("${ALL_CHAINS[@]}")
  DEPLOY_ALL=1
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
  # digest does not follow the ${chain}-scanner pattern; handled separately below.
  if [ "$chain" = "digest" ]; then
    continue
  fi

  dir="${chain}-scanner"
  svc="${chain}-scanner.service"

  if [ ! -d "$dir" ]; then
    echo "[deploy] skip ${chain}: directory missing (not built yet)"
    continue
  fi

  echo "[deploy] ${chain}: npm install…"
  (cd "$dir" && npm install --omit=dev --no-fund --no-audit) >/dev/null

  if systemctl cat "$svc" >/dev/null 2>&1; then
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

# digest daemon — special-cased: its dir is `digest/` (not `digest-scanner/`)
# and its unit is `scanner-digest.service` (not `digest-scanner.service`), so it
# does not fit the ${chain}-scanner naming pattern used in the loop above.
# Restart it only when no explicit chain targets were given (i.e. full deploy),
# or when "digest" is named explicitly on the command line.
DEPLOY_DIGEST="$DEPLOY_ALL"
for t in "${TARGETS[@]}"; do
  if [ "$t" = "digest" ]; then DEPLOY_DIGEST=1; fi
done
if [ "$DEPLOY_DIGEST" = "1" ]; then
  dir="digest"
  svc="scanner-digest.service"

  if [ ! -d "$dir" ]; then
    echo "[deploy] skip digest: directory missing (not built yet)"
  else
    echo "[deploy] digest: npm install…"
    (cd "$dir" && npm install --omit=dev --no-fund --no-audit) >/dev/null

    if systemctl cat "$svc" >/dev/null 2>&1; then
      echo "[deploy] digest: systemctl restart ${svc}"
      sudo systemctl restart "$svc"
      sleep 1
      sudo systemctl --no-pager --quiet is-active "$svc" \
        && echo "[deploy] digest: active ✓" \
        || { echo "[deploy] digest: NOT ACTIVE — recent logs:"; sudo journalctl -u "$svc" -n 20 --no-pager; }
    else
      echo "[deploy] digest: systemd unit ${svc} not installed (skipping restart)"
    fi
  fi
fi

echo "[deploy] done."
