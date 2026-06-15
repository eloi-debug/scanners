#!/usr/bin/env bash
#
# verify-stack.sh — Solana Trenches Stack health & path verifier
#
# Run this ON THE VM as the OS Login user that owns the stack.
# It is READ-ONLY: it inspects services, .env files, paths, and the digest
# DB. It does not restart, edit, or delete anything.
#
# What it checks:
#   1. systemd unit state for every stack service
#   2. Each .env file exists and every *_PATH / *_URL it defines resolves
#   3. No lingering "agencyboldsights" (or any wrong-user) paths remain
#   4. systemd unit files don't reference the wrong home dir
#   5. rugscan health endpoint responds
#   6. Digest DB exists, is readable, and per-chain alert counts
#   7. Cross-repo wiring (RUGSCAN_URL, DIGEST_RECORDER_PATH, DIGEST_DB_PATH)
#
# Usage:
#   chmod +x verify-stack.sh
#   ./verify-stack.sh                 # auto-detect user from $HOME
#   STACK_USER=contact_installaisystems_com ./verify-stack.sh
#
set -uo pipefail

# ── Config ───────────────────────────────────────────────────────────────
STACK_USER="${STACK_USER:-$(id -un)}"
HOME_DIR="${HOME_DIR:-/home/${STACK_USER}}"
WRONG_USER="${WRONG_USER:-agencyboldsights}"   # the example user to flag
RUGSCAN_URL="${RUGSCAN_URL:-http://127.0.0.1:8000}"

SCANNERS_DIR="${HOME_DIR}/scanners"
RUGSCAN_DIR="${HOME_DIR}/rugscan"
SOLSCANNER_DIR="${HOME_DIR}/solscanner"
DIGEST_DB="${SCANNERS_DIR}/digest/data/digest.db"

# Services to check (edit if you bring up more chains).
# NOTE: the digest unit on this VM is named digest.service (the repo docs
# call it scanner-digest.service — adjust DIGEST_SVC if yours differs).
DIGEST_SVC="${DIGEST_SVC:-digest.service}"
SERVICES=(
  "$DIGEST_SVC"
  base-scanner.service
  bsc-scanner.service
  rugscan.service
  solscanner.service
)

# .env files to scan: "label:path"
ENV_FILES=(
  "scanners/digest:${SCANNERS_DIR}/digest/.env"
  "base-scanner:${SCANNERS_DIR}/base-scanner/.env"
  "bsc-scanner:${SCANNERS_DIR}/bsc-scanner/.env"
  "rugscan:${RUGSCAN_DIR}/backend/.env"
  "solscanner:${SOLSCANNER_DIR}/.env"
)

# ── Pretty output ────────────────────────────────────────────────────────
GREEN=$'\033[0;32m'; RED=$'\033[0;31m'; YEL=$'\033[0;33m'; BLU=$'\033[0;34m'
BOLD=$'\033[1m'; NC=$'\033[0m'
PASS=0; WARN=0; FAIL=0

ok()   { echo "  ${GREEN}✓${NC} $*"; PASS=$((PASS+1)); }
warn() { echo "  ${YEL}!${NC} $*"; WARN=$((WARN+1)); }
bad()  { echo "  ${RED}✗${NC} $*"; FAIL=$((FAIL+1)); }
hdr()  { echo; echo "${BOLD}${BLU}== $* ==${NC}"; }

# ── Helpers ──────────────────────────────────────────────────────────────
# Read a key from a .env file (last definition wins), strip quotes/comments.
get_env() {
  local file="$1" key="$2"
  [ -f "$file" ] || return 1
  grep -E "^[[:space:]]*${key}=" "$file" 2>/dev/null | tail -n1 \
    | sed -E "s/^[[:space:]]*${key}=//" \
    | sed -E 's/[[:space:]]*#.*$//; s/^["'"'"']//; s/["'"'"']$//; s/[[:space:]]+$//'
}

# Resolve a recorder module path to its real file (.js or dir/index.js)
resolve_node_module() {
  local p="$1"
  if   [ -f "$p" ];           then echo "$p"
  elif [ -f "${p}.js" ];      then echo "${p}.js"
  elif [ -f "${p}/index.js" ];then echo "${p}/index.js"
  else return 1; fi
}

echo "${BOLD}Solana Trenches Stack — verification${NC}"
echo "User:     ${STACK_USER}"
echo "Home:     ${HOME_DIR}"
echo "Date:     $(date -Is 2>/dev/null || date)"

# ── 0. Home dir sanity ───────────────────────────────────────────────────
hdr "0. Environment sanity"
[ -d "$HOME_DIR" ] && ok "home dir exists: $HOME_DIR" || bad "home dir missing: $HOME_DIR"
for d in "$SCANNERS_DIR" "$RUGSCAN_DIR" "$SOLSCANNER_DIR"; do
  [ -d "$d" ] && ok "repo present: $d" || bad "repo MISSING: $d"
done

# ── 1. systemd service state ─────────────────────────────────────────────
hdr "1. systemd services"
for svc in "${SERVICES[@]}"; do
  # A unit is "installed" if its file exists OR systemd knows about it.
  # (list-unit-files column rendering is unreliable, so check the file too.)
  if [ ! -f "/etc/systemd/system/${svc}" ] \
     && ! systemctl cat "$svc" >/dev/null 2>&1; then
    warn "$svc — unit not installed (skip if intentional)"
    continue
  fi
  state=$(systemctl is-active "$svc" 2>/dev/null)
  enabled=$(systemctl is-enabled "$svc" 2>/dev/null)
  if [ "$state" = "active" ]; then
    ok "$svc — active (boot: ${enabled:-?})"
  else
    bad "$svc — ${state:-unknown} (boot: ${enabled:-?})"
    echo "      last 5 log lines:"
    sudo journalctl -u "$svc" -n 5 --no-pager 2>/dev/null | sed 's/^/        /' \
      || journalctl -u "$svc" -n 5 --no-pager 2>/dev/null | sed 's/^/        /'
  fi
done

# ── 2. systemd unit files: wrong-user / home references ──────────────────
hdr "2. systemd unit files reference correct home"
for svc in "${SERVICES[@]}"; do
  unit="/etc/systemd/system/${svc}"
  [ -f "$unit" ] || continue
  if grep -q "$WRONG_USER" "$unit" 2>/dev/null; then
    bad "$svc references '${WRONG_USER}':"
    grep -n "$WRONG_USER" "$unit" | sed 's/^/        /'
  else
    ok "$svc — no '${WRONG_USER}' references"
  fi
  # Sanity: paths in the unit point at the real home
  for line in $(grep -oE "/home/[A-Za-z0-9._-]+" "$unit" 2>/dev/null | sort -u); do
    [ "$line" = "$HOME_DIR" ] || warn "$svc has home path '${line}' (expected ${HOME_DIR})"
  done
done

# ── 3. .env files exist + path/url values resolve ────────────────────────
hdr "3. .env files — existence, path resolution, wrong-user scan"
for entry in "${ENV_FILES[@]}"; do
  label="${entry%%:*}"; file="${entry#*:}"
  if [ ! -f "$file" ]; then
    warn "[$label] .env not found at $file (skip if this component isn't deployed)"
    continue
  fi
  ok "[$label] .env present: $file"

  # Flag any wrong-user string anywhere in the file
  if grep -q "$WRONG_USER" "$file" 2>/dev/null; then
    bad "[$label] contains '${WRONG_USER}':"
    grep -n "$WRONG_USER" "$file" | sed 's/^/        /'
  fi

  # Check every *_PATH and *_DB_PATH and *_DIR value resolves to a real path
  while IFS= read -r kv; do
    key="${kv%%=*}"
    val=$(get_env "$file" "$key")
    [ -z "$val" ] && continue
    case "$val" in
      /*)  # absolute filesystem path
        if [[ "$key" == *RECORDER* ]]; then
          if real=$(resolve_node_module "$val"); then
            ok "[$label] $key → $real"
          else
            bad "[$label] $key → NOT FOUND ($val / .js / /index.js)"
          fi
        elif [ -e "$val" ]; then
          ok "[$label] $key → $val"
        else
          bad "[$label] $key → MISSING ($val)"
        fi
        ;;
    esac
  done < <(grep -E "^[[:space:]]*[A-Za-z_]+(PATH|DIR)=" "$file" 2>/dev/null)
done

# ── 4. Cross-repo wiring ─────────────────────────────────────────────────
hdr "4. Cross-repo wiring"
SOL_ENV="${SOLSCANNER_DIR}/.env"
RUG_ENV="${RUGSCAN_DIR}/backend/.env"

# 4a. solscanner → rugscan URL
sol_rugurl=$(get_env "$SOL_ENV" RUGSCAN_URL)
if [ -n "$sol_rugurl" ]; then
  ok "solscanner RUGSCAN_URL = $sol_rugurl"
  [[ "$sol_rugurl" == *:8000* ]] || warn "RUGSCAN_URL should end in :8000 (docs warn 8001 is wrong)"
else
  warn "solscanner RUGSCAN_URL not set"
fi

# 4b. solscanner → digest recorder
sol_rec=$(get_env "$SOL_ENV" DIGEST_RECORDER_PATH)
if [ -n "$sol_rec" ]; then
  if real=$(resolve_node_module "$sol_rec"); then
    ok "solscanner DIGEST_RECORDER_PATH resolves → $real"
  else
    bad "solscanner DIGEST_RECORDER_PATH does NOT resolve ($sol_rec)"
  fi
else
  warn "solscanner DIGEST_RECORDER_PATH not set (CEBER stays cold)"
fi

# 4c. rugscan → digest DB
rug_db=$(get_env "$RUG_ENV" DIGEST_DB_PATH)
if [ -n "$rug_db" ]; then
  if [ -f "$rug_db" ]; then
    ok "rugscan DIGEST_DB_PATH → $rug_db"
    [ "$rug_db" = "$DIGEST_DB" ] || warn "rugscan DIGEST_DB_PATH ($rug_db) != canonical ($DIGEST_DB)"
  else
    bad "rugscan DIGEST_DB_PATH → MISSING ($rug_db)"
  fi
else
  warn "rugscan DIGEST_DB_PATH not set in $RUG_ENV (CEBER source)"
fi

# 4d. CMSS path consistency (only if enabled)
rug_cmss=$(get_env "$RUG_ENV" CMSS_ENABLED)
rug_cmss_db=$(get_env "$RUG_ENV" CMSS_DIGEST_DB_PATH)
sol_cmss=$(get_env "$SOL_ENV" CMSS_ENABLED)
echo "  ${BLU}·${NC} CMSS: solscanner=${sol_cmss:-unset} rugscan=${rug_cmss:-unset}"
if [ "${rug_cmss,,}" = "true" ]; then
  if [ -n "$rug_cmss_db" ]; then
    if [ -f "$rug_cmss_db" ]; then
      ok "rugscan CMSS_DIGEST_DB_PATH → $rug_cmss_db"
      [ "$rug_cmss_db" = "$DIGEST_DB" ] || warn "CMSS_DIGEST_DB_PATH != canonical digest DB"
    else
      bad "rugscan CMSS enabled but CMSS_DIGEST_DB_PATH MISSING ($rug_cmss_db)"
    fi
  else
    warn "rugscan CMSS enabled but CMSS_DIGEST_DB_PATH unset (will it default correctly?)"
  fi
fi

# ── 5. rugscan health endpoint ───────────────────────────────────────────
hdr "5. rugscan health endpoint"
health=$(curl -sS --max-time 8 "${RUGSCAN_URL}/api/health" 2>/dev/null)
if [ -n "$health" ]; then
  ok "GET ${RUGSCAN_URL}/api/health → $health"
else
  bad "no response from ${RUGSCAN_URL}/api/health (rugscan down? alerts will be suppressed)"
fi

# ── 6. Digest DB ─────────────────────────────────────────────────────────
hdr "6. Digest DB"
if [ -f "$DIGEST_DB" ]; then
  ok "digest DB exists: $DIGEST_DB"
  ls -la "$DIGEST_DB" | sed 's/^/      /'
  if command -v sqlite3 >/dev/null 2>&1; then
    if sqlite3 "$DIGEST_DB" "SELECT 1;" >/dev/null 2>&1; then
      echo "      per-chain alert counts:"
      sqlite3 "$DIGEST_DB" \
        "SELECT chain, COUNT(*) AS n, MAX(detected_at) AS latest FROM alerts GROUP BY chain ORDER BY n DESC;" \
        2>/dev/null | sed 's/^/        /' || warn "could not query alerts table (schema differ?)"
      total=$(sqlite3 "$DIGEST_DB" "SELECT COUNT(*) FROM alerts;" 2>/dev/null)
      sol=$(sqlite3 "$DIGEST_DB" "SELECT COUNT(*) FROM alerts WHERE chain='solana';" 2>/dev/null)
      echo "      total alerts: ${total:-?} | solana: ${sol:-?}"
      if [ "${sol:-0}" -ge 25 ] 2>/dev/null; then
        ok "solana alert count ≥ 25 (CEBER can have history once cohorts age/rug)"
      else
        warn "solana alerts = ${sol:-0} (<25): CEBER will report insufficient_history (organic time)"
      fi
    else
      bad "digest DB not readable by ${STACK_USER} (check ownership/permissions)"
    fi
  else
    warn "sqlite3 not installed — skipping DB queries (sudo apt-get install sqlite3)"
  fi
else
  bad "digest DB MISSING: $DIGEST_DB (scanner-digest not writing?)"
fi

# ── 6b. Orphaned / unexpected scanner units ──────────────────────────────
hdr "6b. Orphaned scanner units"
expected=" ${SERVICES[*]} "
found_orphan=0
for unit in /etc/systemd/system/*scanner*.service /etc/systemd/system/*digest*.service; do
  [ -e "$unit" ] || continue
  base=$(basename "$unit")
  case "$expected" in
    *" $base "*) : ;;  # expected — already checked in section 1
    *)
      found_orphan=1
      bad "orphaned/unexpected unit: $base (not in expected set)"
      if grep -q "$WRONG_USER" "$unit" 2>/dev/null; then
        echo "        -> also references '${WRONG_USER}' (stale path)"
      fi
      state=$(systemctl is-active "$base" 2>/dev/null)
      echo "        -> state: ${state:-unknown}"
      ;;
  esac
done
[ "$found_orphan" -eq 0 ] && ok "no orphaned scanner units found"

# ── 7. Repo-wide stray wrong-user path scan ──────────────────────────────
hdr "7. Stray '${WRONG_USER}' references across configs"
found_stray=0
for scan_path in \
  "${SCANNERS_DIR}"/*/.env \
  "${SCANNERS_DIR}/digest/.env" \
  "${RUGSCAN_DIR}/backend/.env" \
  "${SOLSCANNER_DIR}/.env" \
  /etc/systemd/system/*.service \
  /etc/sudoers.d/scanners ; do
  [ -e "$scan_path" ] || continue
  if grep -l "$WRONG_USER" "$scan_path" >/dev/null 2>&1; then
    bad "stray '${WRONG_USER}' in: $scan_path"
    found_stray=1
  fi
done
[ "$found_stray" -eq 0 ] && ok "no stray '${WRONG_USER}' references in scanned configs"

# ── Summary ──────────────────────────────────────────────────────────────
hdr "Summary"
echo "  ${GREEN}PASS: ${PASS}${NC}   ${YEL}WARN: ${WARN}${NC}   ${RED}FAIL: ${FAIL}${NC}"
echo
if [ "$FAIL" -gt 0 ]; then
  echo "${RED}${BOLD}✗ ${FAIL} check(s) failed — fix before relying on alerts.${NC}"
  exit 1
elif [ "$WARN" -gt 0 ]; then
  echo "${YEL}${BOLD}! ${WARN} warning(s) — review, but stack may be functional.${NC}"
  exit 0
else
  echo "${GREEN}${BOLD}✓ All checks passed.${NC}"
  exit 0
fi
