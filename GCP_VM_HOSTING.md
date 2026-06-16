# GCP VM hosting — scanners (multi-chain monorepo)

This is the **canonical** guide for standing up the full Solana Trenches Stack
on a fresh Google Cloud Platform VM, from the moment you click "Create
instance" to the moment Telegram alerts start landing.

It covers the **scanners** repo (`base`, `bsc`, `hyperliquid`, `ton`, `tron`
scanners + the `digest` service). You will also need:

- [`rugscan/GCP_VM_HOSTING.md`](https://github.com/eloi-debug/rugscan/blob/main/GCP_VM_HOSTING.md) — Python FastAPI risk service (Solana)
- [`solscanner/GCP_VM_HOSTING.md`](https://github.com/eloi-debug/solscanner/blob/main/GCP_VM_HOSTING.md) — Solana scanner (depends on rugscan + digest)

All three are designed to **share a single VM**. They co-tenant cleanly because
each runs as its own systemd unit and the combined memory footprint is well
under the e2-small budget.

> **After setup — verify the stack.** Run the read-only health checker
> [`scripts/verify-stack.sh`](./scripts/verify-stack.sh) to confirm every
> service is active, all `.env` paths resolve under your OS Login user, the
> rugscan health endpoint responds, and no stale paths or orphaned units
> remain:
>
> ```bash
> cd ~/scanners && git pull --ff-only
> chmod +x scripts/verify-stack.sh
> ./scripts/verify-stack.sh
> ```
>
> It auto-detects your user/home, so the hardcoded `agencyboldsights` paths in
> this guide are treated as examples. If your digest unit is named differently,
> override it: `DIGEST_SVC=scanner-digest.service ./scripts/verify-stack.sh`.

---

## Table of contents

1. [VM sizing recommendation](#1-vm-sizing-recommendation)
2. [Create the VM in GCP Console](#2-create-the-vm-in-gcp-console)
3. [Firewall rules](#3-firewall-rules)
4. [Static IP (optional but recommended)](#4-static-ip-optional-but-recommended)
5. [SSH access](#5-ssh-access)
6. [First-boot OS setup](#6-first-boot-os-setup)
7. [Install Node.js, Python, build tools](#7-install-nodejs-python-build-tools)
8. [Clone repositories](#8-clone-repositories)
9. [Configure environment files](#9-configure-environment-files)
10. [Install scanners + digest as systemd services](#10-install-scanners--digest-as-systemd-services)
11. [Sudoers setup for password-less restarts](#11-sudoers-setup-for-password-less-restarts)
12. [Verify everything is running](#12-verify-everything-is-running)
13. [Day-2 operations](#13-day-2-operations)
14. [Backups](#14-backups)
15. [Cost estimate](#15-cost-estimate)
16. [Migration: moving to a new VM](#16-migration-moving-to-a-new-vm)
17. [Troubleshooting](#17-troubleshooting)

---

## 1. VM sizing recommendation

| Workload                                            | Machine type    | Memory  | vCPU  | Monthly cost (us-central1, sustained-use) | Notes |
| --------------------------------------------------- | --------------- | ------- | ----- | ----------------------------------------- | ----- |
| **Recommended: all scanners + digest + rugscan + solscanner** | `e2-small`      | 2 GB    | 2 shared | **~$13/mo**                            | Current production sizing. ~400 MB headroom under full load. |
| Bare minimum (Solana only)                          | `e2-micro`      | 1 GB    | 2 shared | ~$7/mo (free-tier eligible in us-west1/us-central1/us-east1) | Tight. Skip ton+tron scanners. |
| Comfortable headroom (room for growth)              | `e2-medium`     | 4 GB    | 2 shared | ~$24/mo                                | Worth it if you plan to add more chains. |
| Don't bother                                        | `e2-standard-2` | 8 GB    | 2     | ~$48/mo                                  | Over-provisioned for this workload. |

**Why e2-small.** The five chain scanners together use ~400 MB RSS. rugscan
(FastAPI + uvicorn) adds ~150 MB. solscanner adds ~80 MB. Digest adds ~70 MB.
Total ~700 MB on a 2 GB box leaves comfortable margin for `apt`, `git`, and
the occasional `pip install`.

**Disk.** 10 GB standard persistent disk is plenty. The largest single thing
on disk is the digest SQLite file, which grows ~50 KB per alert and is GC'd
after the 48 h tracker horizon. After 6 months of production, expect ~50 MB.

**Region.** Pick whatever is closest to where your Telegram bot users are.
us-central1 / us-east1 / us-west1 are free-tier eligible for `e2-micro`.
Network egress to Telegram + RPC providers is the same price everywhere
within North America.

---

## 2. Create the VM in GCP Console

Either use the web Console or `gcloud` CLI. The CLI is faster and reproducible.

### Option A — gcloud CLI (recommended)

```bash
# Set your project + zone defaults so you can drop them from later commands
gcloud config set project YOUR_PROJECT_ID
gcloud config set compute/zone us-central1-a

gcloud compute instances create solana-scanner \
  --machine-type=e2-small \
  --image-family=debian-12 \
  --image-project=debian-cloud \
  --boot-disk-size=10GB \
  --boot-disk-type=pd-standard \
  --tags=scanner-vm \
  --metadata=enable-oslogin=TRUE
```

### Option B — Web Console

1. Compute Engine → VM instances → **Create instance**
2. Name: `solana-scanner`
3. Region/zone: pick a free-tier-eligible region (us-central1, us-east1, us-west1)
4. Machine configuration → E2 → `e2-small`
5. Boot disk → **Change** → Debian 12, 10 GB Standard persistent disk
6. Firewall: leave both HTTP/HTTPS unchecked for now (we'll set explicit rules)
7. **Networking → Network tags** → add `scanner-vm`
8. Security → OS Login → **Enabled** (uses your Google identity for SSH)
9. **Create**

---

## 3. Firewall rules

The scanners are **outbound-only** — they poll RPC endpoints and call
Telegram's API. They do not listen on any public port. The only inbound
traffic you need is SSH.

```bash
# SSH from your IP only (replace 1.2.3.4 with your home/work IP)
gcloud compute firewall-rules create allow-ssh-from-me \
  --direction=INGRESS \
  --network=default \
  --action=ALLOW \
  --rules=tcp:22 \
  --source-ranges=1.2.3.4/32 \
  --target-tags=scanner-vm

# Block everything else inbound (default Debian image is already firewalled,
# this is belt-and-braces in case you re-tag)
gcloud compute firewall-rules create deny-all-other \
  --direction=INGRESS \
  --network=default \
  --action=DENY \
  --rules=all \
  --source-ranges=0.0.0.0/0 \
  --target-tags=scanner-vm \
  --priority=65534
```

> If you also plan to host rugscan behind Caddy and expose its frontend
> publicly, you will additionally need ports 80/443 — see
> `rugscan/GCP_VM_HOSTING.md` section on Caddy + HTTPS.

---

## 4. Static IP (optional but recommended)

VMs get ephemeral IPs that change on stop/start. If you SSH by IP rather
than hostname, this is annoying. Reserve a static external IP and attach it:

```bash
gcloud compute addresses create solana-scanner-ip --region=us-central1
gcloud compute instances delete-access-config solana-scanner --access-config-name="External NAT"
gcloud compute instances add-access-config solana-scanner \
  --address=$(gcloud compute addresses describe solana-scanner-ip --region=us-central1 --format='value(address)')
```

Static IPs cost ~$3.50/mo when **unattached** but are free while attached
to a running VM.

---

## 5. SSH access

### First-time setup

```bash
# Make sure gcloud SSH keys are up to date
gcloud compute ssh agencyboldsights@solana-scanner

# OR via plain ssh once gcloud has injected your key
ssh agencyboldsights@<STATIC_IP>
```

GCP with OS Login enabled injects your Google-account SSH key automatically.
Your Linux username is derived from your email (replace dots / `@` with
underscores). The production VM uses `agencyboldsights` — adapt to whatever
gcloud creates for you.

### Convenience: SSH alias

Add to `~/.ssh/config` on your laptop:

```
Host solana-scanner
  HostName <STATIC_IP>
  User agencyboldsights
  IdentityFile ~/.ssh/google_compute_engine
  ServerAliveInterval 60
```

Then just `ssh solana-scanner`.

---

## 6. First-boot OS setup

Once SSH'd in:

```bash
# System updates
sudo apt-get update
sudo apt-get -y upgrade

# Essential tools
sudo apt-get -y install \
  git curl jq htop tmux build-essential ca-certificates \
  python3 python3-venv python3-pip \
  sqlite3

# Timezone (so logs are easier to correlate)
sudo timedatectl set-timezone America/Toronto
```

### Swap (optional)

If you're on `e2-micro` (1 GB RAM), add 1 GB of swap so a bad `npm install`
doesn't OOM-kill a running service:

```bash
sudo fallocate -l 1G /swapfile
sudo chmod 600 /swapfile
sudo mkswap /swapfile
sudo swapon /swapfile
echo '/swapfile none swap sw 0 0' | sudo tee -a /etc/fstab
```

Skip this on `e2-small` and larger — you have plenty of RAM.

---

## 7. Install Node.js, Python, build tools

### Node.js 20 LTS

The scanners require Node **20+** (uses `node --test`, top-level await, and
native `fetch`). Debian 12 ships Node 18; install 20 from NodeSource.

```bash
curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
sudo apt-get -y install nodejs

# Verify
node --version    # should print v20.x
npm --version
```

### Python 3.11+ (for rugscan)

Debian 12 ships Python 3.11 — already installed by the previous step. If you
need newer (rugscan supports 3.11+):

```bash
python3 --version  # Debian 12 → 3.11.x
```

No `pyenv` required. Each Python project lives in its own venv.

---

## 8. Clone repositories

```bash
cd ~

# Public repos — clone via HTTPS
git clone https://github.com/eloi-debug/scanners.git
git clone https://github.com/eloi-debug/rugscan.git
git clone https://github.com/eloi-debug/solscanner.git
```

If your forks are private, generate a deploy key per repo:

```bash
ssh-keygen -t ed25519 -f ~/.ssh/scanners_deploy -N "" -C "scanners@vm"
cat ~/.ssh/scanners_deploy.pub
# Paste in: github.com/eloi-debug/scanners → Settings → Deploy keys → Add
```

Then in `~/.ssh/config`:

```
Host github-scanners
  HostName github.com
  User git
  IdentityFile ~/.ssh/scanners_deploy
Host github-rugscan
  HostName github.com
  User git
  IdentityFile ~/.ssh/rugscan_deploy
Host github-solscanner
  HostName github.com
  User git
  IdentityFile ~/.ssh/solscanner_deploy
```

And clone via `git@github-<repo>:eloi-debug/<repo>.git`.

---

## 9. Configure environment files

Each component has its own `.env`. They are **gitignored** — never committed.

### scanners/digest

```bash
cd ~/scanners/digest
cp .env.example .env
$EDITOR .env
```

Fill in at minimum:

```
DIGEST_BOT_TOKEN=...        # separate Telegram bot from the scanner bots
DIGEST_CHAT_ID=...
DIGEST_DB_PATH=/home/agencyboldsights/scanners/digest/data/digest.db
TRACKER_HORIZON_HOURS=48
TRACKER_INTERVAL_MS=3600000

# --- Hourly runners digest (optional; posts to a SEPARATE Telegram
# channel so the high-frequency hourly notes don't drown the daily/weekly
# recap). Leave both blank to disable — the hourly job will silent-skip.
TELEGRAM_HOURLY_BOT_TOKEN=          # NEW BotFather token (do NOT reuse DIGEST_BOT_TOKEN)
TELEGRAM_HOURLY_CHAT_ID=            # chat id of the new channel (e.g. -1001234567890)
HOURLY_RUNNERS_THRESHOLD_X=2.0      # ≥2x ATH-since-alert to qualify as a runner
HOURLY_RUNNERS_LOOKBACK_H=24        # how far back to scan the alerts table
HOURLY_RUNNERS_TZ_LABEL=UTC         # only affects the header timestamp label
```

#### Creating the hourly-runners Telegram channel

1. In Telegram: **New Channel** → name it (e.g. “Solscanner — Hourly Runners”) → set to **Private**.
2. Open the channel → **Manage channel → Administrators → Add Administrator** → search for the new bot → grant **Post Messages** at minimum.
3. Get the channel’s chat id: post a placeholder message in the channel, then run
   `curl -s "https://api.telegram.org/bot$TELEGRAM_HOURLY_BOT_TOKEN/getUpdates" | python3 -m json.tool` — the negative integer under `channel_post.chat.id` is your `TELEGRAM_HOURLY_CHAT_ID`.
4. **Never reuse the daily digest bot token here.** Use a fresh token from
   `@BotFather` so a credential leak on one channel can't compromise the
   other.

### Per-chain scanner (.env in each `<chain>-scanner/` dir)

```bash
cd ~/scanners/base-scanner
cp .env.example .env
$EDITOR .env
```

Common keys across all chains:

```
TELEGRAM_BOT_TOKEN=...
TELEGRAM_CHAT_ID=...
RPC_URL=...                 # Alchemy, QuickNode, etc.
```

Each chain's `.env.example` documents its specific needs (Helius for solscanner,
Alchemy for base/bsc, public TonAPI/Trongrid for ton/tron, etc.).

> **Never email or paste API keys.** If you must share a complete `.env`
> with another machine, use `gcloud compute scp` over SSH.

---

## 10. Install scanners + digest as systemd services

Each chain dir ships a `deploy/<chain>-scanner.service` unit. The digest
service has its own at `digest/deploy/scanner-digest.service`.

```bash
# Pick the scanners you want to run. To start, just base + bsc + the digest:
cd ~/scanners

# Install dependencies for shared + each target chain
(cd shared && npm install --omit=dev --no-fund --no-audit)
(cd base-scanner && npm install --omit=dev --no-fund --no-audit)
(cd bsc-scanner  && npm install --omit=dev --no-fund --no-audit)
(cd digest       && npm install --omit=dev --no-fund --no-audit)

# Smoke-test each in the foreground first
(cd base-scanner && node src/index.js)   # Ctrl-C when "[BOOT] base scanner started" shows
(cd bsc-scanner  && node src/index.js)
(cd digest       && node src/index.js)

# Install units
sudo cp base-scanner/deploy/base-scanner.service /etc/systemd/system/
sudo cp bsc-scanner/deploy/bsc-scanner.service   /etc/systemd/system/
sudo cp digest/digest.service                    /etc/systemd/system/scanner-digest.service

# Reload + enable + start
sudo systemctl daemon-reload
sudo systemctl enable --now base-scanner.service
sudo systemctl enable --now bsc-scanner.service
sudo systemctl enable --now scanner-digest.service
```

Repeat for `hyperliquid-scanner`, `ton-scanner`, `tron-scanner` when you're
ready to bring them up. Each follows the exact same pattern.

### Hourly runners timer (optional, separate Telegram channel)

If you populated the `TELEGRAM_HOURLY_*` env vars in `digest/.env`, install
the one-shot service + hourly timer:

```bash
sudo cp ~/scanners/digest/scanner-digest-hourly.service /etc/systemd/system/
sudo cp ~/scanners/digest/scanner-digest-hourly.timer   /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now scanner-digest-hourly.timer

# Preview the message without sending (no Telegram call):
cd ~/scanners/digest && DRY_RUN=true node src/run.js hourly_runners

# Fire one for real, on demand:
cd ~/scanners/digest && node src/run.js hourly_runners

# Inspect the timer / next firing
systemctl list-timers scanner-digest-hourly.timer --no-pager
```

The timer fires at `:00` of every hour (UTC on the VM, with a 30-second
randomised jitter so we don't hammer DexScreener at exactly the same
instant every hour). Hours with no qualifying runners **silent-skip** —
no message is posted at all. To disable the hourly digest temporarily:
`sudo systemctl disable --now scanner-digest-hourly.timer`.

---

## 11. Sudoers setup for password-less restarts

So `deploy-all.sh` and ad-hoc restarts don't prompt for a password:

```bash
sudo visudo -f /etc/sudoers.d/scanners
```

Paste (adjust the user if not `agencyboldsights`):

```
agencyboldsights ALL=(root) NOPASSWD: /bin/systemctl restart base-scanner.service, /bin/systemctl restart bsc-scanner.service, /bin/systemctl restart hyperliquid-scanner.service, /bin/systemctl restart ton-scanner.service, /bin/systemctl restart tron-scanner.service, /bin/systemctl restart scanner-digest.service, /bin/systemctl is-active *
```

> This is **scoped** — it can only restart these specific units, not run
> arbitrary commands as root. Safe to commit nothing about it.

---

## 12. Verify everything is running

```bash
# Quick fleet status
sudo systemctl list-units --type=service --state=running | grep -E 'scanner|digest'

# Detailed per-unit
sudo systemctl status base-scanner.service --no-pager
sudo systemctl status bsc-scanner.service --no-pager
sudo systemctl status scanner-digest.service --no-pager

# Tail live logs
sudo journalctl -u base-scanner.service -f

# Confirm digest is recording new alerts
sqlite3 ~/scanners/digest/data/digest.db "SELECT COUNT(*), MAX(detected_at) FROM alerts;"

# Trigger an immediate snapshot pass (don't wait an hour)
cd ~/scanners/digest && node src/run.js tracker
```

You should see Telegram alerts within ~60 s of the first scanner booting
(once it finds a qualifying pair). If you don't, see
[Troubleshooting](#17-troubleshooting).

---

## 13. Day-2 operations

### Deploy a code update

```bash
cd ~/scanners
./deploy-all.sh                  # pull + npm install + restart everything
./deploy-all.sh base bsc         # just those two
SKIP_PULL=1 ./deploy-all.sh base # config-only, no git pull
```

### Inspect logs

```bash
sudo journalctl -u base-scanner.service -n 200 --no-pager
sudo journalctl -u base-scanner.service -f                # live tail
sudo journalctl -u base-scanner.service -p err --no-pager # errors only
sudo journalctl --since "1 hour ago" -u scanner-digest.service
```

### Manual digest run (test before midnight)

```bash
cd ~/scanners/digest
DRY_RUN=true node src/run.js daily    # prints to stdout instead of Telegram
DRY_RUN=true node src/run.js weekly
DRY_RUN=true node src/run.js monthly
```

### Check resource usage

```bash
free -m
htop
node ~/scanners/monitor.js   # if present — prints per-scanner RSS + heartbeat
```

---

## 14. Backups

The only stateful thing the scanners own is `digest/data/digest.db`. Lose it
and you lose alert history (not catastrophic — scanners regenerate fresh
alerts on the next pass).

```bash
# Daily snapshot to Google Cloud Storage (one-time setup)
gcloud storage buckets create gs://YOUR-BACKUP-BUCKET --location=us-central1

# Cron entry — backs up at 5 AM EDT (after the 4 PM digest run has flushed):
crontab -e
# Add:
0 5 * * * /usr/bin/gcloud storage cp /home/agencyboldsights/scanners/digest/data/digest.db gs://YOUR-BACKUP-BUCKET/digest-$(date +\%Y\%m\%d).db
```

Or, for cheaper "free-ish" backup, just `tar.gz` to `/var/backups/` daily
and let GCP snapshot the boot disk weekly (covered in section 16).

---

## 15. Cost estimate

Steady-state monthly cost with the recommended sizing:

| Item                                        | Monthly cost |
| ------------------------------------------- | ------------ |
| `e2-small` VM (sustained-use discount)      | ~$13         |
| 10 GB pd-standard boot disk                 | ~$0.40       |
| Static external IP (while attached to VM)   | $0           |
| Network egress (~1 GB/mo Telegram + RPC)    | ~$0.12       |
| GCS bucket for backups (~100 MB)            | <$0.01       |
| **Total**                                   | **~$13.50/mo** |

Free-tier (e2-micro in us-central1/east1/west1) cuts this to **$0** if you
strip down to Solana-only.

---

## 16. Migration: moving to a new VM

This is the scenario you said you want this doc to support. Steps to migrate
the whole stack to a brand-new VM with **zero downtime alerts** lost:

```bash
# 1. On the OLD VM — take a final snapshot of the digest DB
sudo systemctl stop scanner-digest.service
cp ~/scanners/digest/data/digest.db ~/digest-final.db
sudo systemctl start scanner-digest.service

# 2. Provision the new VM following sections 1–7 of this doc.

# 3. On the NEW VM — clone repos, install deps, set up systemd units
#    (sections 8–11), but DO NOT start services yet.

# 4. Copy environment files + digest DB from OLD → NEW
#    From your laptop (you have SSH access to both):
gcloud compute scp ~/.env-backup/ agencyboldsights@solana-scanner-new:~/scanners/ --recurse
gcloud compute scp agencyboldsights@solana-scanner:~/digest-final.db \
                   agencyboldsights@solana-scanner-new:~/scanners/digest/data/digest.db

# 5. On the OLD VM — stop all units
sudo systemctl stop base-scanner bsc-scanner scanner-digest
# (and any other scanners you're running)

# 6. On the NEW VM — start units
sudo systemctl enable --now base-scanner bsc-scanner scanner-digest

# 7. Verify on the NEW VM
sudo journalctl -u base-scanner -f
sqlite3 ~/scanners/digest/data/digest.db 'SELECT COUNT(*) FROM alerts;'

# 8. Once you've watched it run for 30+ min and confirmed Telegram alerts
#    are still landing, DELETE the old VM
gcloud compute instances delete solana-scanner --zone=us-central1-a
```

**Tip:** before deleting the old VM, **create a snapshot** of its boot disk
so you can resurrect it if the new VM has issues:

```bash
gcloud compute disks snapshot solana-scanner \
  --snapshot-names=solana-scanner-final-$(date +%Y%m%d) \
  --zone=us-central1-a
```

Snapshots cost ~$0.026 per GB-month. A 10 GB boot disk snapshot is ~$0.26/mo.
Delete it after a week of new-VM uptime.

---

## 17. Troubleshooting

### `gh: command not found` after install

```bash
sudo apt-get install -y gh
# OR:
curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg | sudo dd of=/usr/share/keyrings/githubcli-archive-keyring.gpg
echo "deb [arch=$(dpkg --print-architecture) signed-by=/usr/share/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" | sudo tee /etc/apt/sources.list.d/github-cli.list > /dev/null
sudo apt update && sudo apt install gh
```

### A scanner says `[ERR] HTTP 429` repeatedly

You're being rate-limited by your RPC provider. Either:

- Increase `POLL_INTERVAL_MS` in that scanner's `.env`
- Move to a paid RPC tier (Alchemy growth, Helius developer, etc.)
- Distribute load across two RPC providers (add a fallback `RPC_URL_FALLBACK`
  if the scanner supports it — check its `.env.example`)

### `failed to fetch pair` warnings flood the digest log

Expected when tokens rug — DexScreener stops indexing dead pairs. After
PR #4, those are logged as `pair not indexed (likely rugged/delisted)`,
which is informational, not an error. The `ok=N failed=M` summary tells
you the real success rate.

### Service won't start, `journalctl` shows `MODULE_NOT_FOUND`

`npm install` skipped because a previous one failed mid-way:

```bash
cd ~/scanners/<chain>-scanner
rm -rf node_modules package-lock.json
npm install --omit=dev
sudo systemctl restart <chain>-scanner.service
```

### `free -m` shows <100 MB available

A scanner has memory-leaked. Identify the culprit:

```bash
ps aux --sort=-%mem | head -10
```

If a single scanner is over **150 MB RSS**, that's a bug — open an issue
and restart that unit as a stopgap. If everything is at expected levels
but RAM is just full, upgrade to `e2-medium`.

### SSH key suddenly stopped working

OS Login keys rotate. Re-run `gcloud compute ssh agencyboldsights@solana-scanner`
once from your laptop and gcloud will re-inject the key.

### Telegram alerts stopped landing

```bash
# 1. Is the scanner running?
sudo systemctl status <chain>-scanner --no-pager

# 2. Is it dispatching?
sudo journalctl -u <chain>-scanner --since "10 min ago" | grep -iE "telegram|alert|dispatch"

# 3. Is the bot token valid? (curl directly)
curl -sS "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/getMe"

# 4. Is the chat ID correct?
curl -sS "https://api.telegram.org/bot$TELEGRAM_BOT_TOKEN/getUpdates" | jq '.result[-1].message.chat'
```

---

_Last updated for: scanners (base/bsc/hyperliquid/ton/tron/digest), Debian 12,
Node 20.x, GCP e2-small (sustained-use discount), as of May 2026._
