#!/usr/bin/env bash
# setup.sh — one-command setup for APEX PACKAGE.
#
# Usage:
#   bash setup.sh            # install + configure, print next steps
#   bash setup.sh --serve    # install + configure + start the dashboard
#   bash setup.sh --yes      # non-interactive (accept defaults)
#
# Works on Linux, macOS and Termux. On Termux, Node.js is installed
# automatically via pkg when missing.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"

C_RESET='\033[0m'; C_GREEN='\033[0;32m'; C_YELLOW='\033[1;33m'
C_RED='\033[0;31m'; C_CYAN='\033[0;36m'
say() { printf "%b\n" "$*"; }
ok() { say "${C_GREEN}✓${C_RESET} $*"; }
warn() { say "${C_YELLOW}!${C_RESET} $*"; }
die() { say "${C_RED}✗${C_RESET} $*" >&2; exit 1; }

SERVE=0
for a in "$@"; do
  case "$a" in
    --serve) SERVE=1 ;;
    --yes|-y) APEX_YES=1 ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
  esac
done

say "${C_CYAN}APEX PACKAGE setup${C_RESET}"

# --- Node.js ----------------------------------------------------------------
if ! command -v node >/dev/null 2>&1; then
  if command -v pkg >/dev/null 2>&1; then
    warn "Node.js not found; installing via pkg..."
    pkg update -y && pkg install -y nodejs
  else
    die "Node.js >= 20 is required. Install it from https://nodejs.org and re-run."
  fi
fi
NODE_MAJOR="$(node -e 'process.stdout.write(String(process.versions.node.split(".")[0]))')"
[ "$NODE_MAJOR" -ge 20 ] || die "Node.js >= 20 required, found $(node --version)."
ok "Node $(node --version)"

# --- Dependencies -----------------------------------------------------------
if [ ! -d node_modules ] || [ "${APEX_FORCE_INSTALL:-0}" = "1" ]; then
  say "Installing dependencies (optional TypeScript compiler)..."
  npm install --no-audit --no-fund
fi
ok "dependencies ready"

# --- .env + signing key + data dirs (cross-platform, via the CLI) -----------
node bin/apex-package.js setup

# --- Optional start ---------------------------------------------------------
if [ "$SERVE" = "1" ]; then
  say ""
  say "${C_GREEN}Starting APEX PACKAGE...${C_RESET} (Ctrl+C to stop)"
  exec node bin/apex-package.js serve
fi

say ""
say "${C_GREEN}Setup complete.${C_RESET} Next:"
say "  node bin/apex-package.js serve      # dashboard: http://localhost:${APEX_PORT:-8787}/"
say "  node bin/apex-package.js --help     # all commands"
say "  bash setup.sh --serve               # configure and start in one step"
