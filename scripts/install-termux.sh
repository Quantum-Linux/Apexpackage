#!/usr/bin/env bash
# install-termux.sh — install APEX PACKAGE as a `apex-package` command in Termux.
#
# Usage (from the extracted project directory):
#   bash scripts/install-termux.sh
#
# Or one-shot from a downloaded archive:
#   tar -xzf apex-package-termux.tar.gz && cd apex-package && bash scripts/install-termux.sh

set -euo pipefail

PREFIX="${PREFIX:-/data/data/com.termux/files/usr}"
HOME_DIR="${HOME:-/data/data/com.termux/files/home}"
INSTALL_DIR="${APEX_INSTALL_DIR:-$HOME_DIR/apex-package}"

# --- Termux detection ---------------------------------------------------------
if [ ! -d "$PREFIX" ] || [ ! -x "$PREFIX/bin/pkg" ]; then
  echo "[apex] This does not look like Termux (\$PREFIX=$PREFIX)."
  echo "[apex] The script still works on any Linux with Node 20+; continuing."
fi

# --- Node.js -----------------------------------------------------------------
if ! command -v node >/dev/null 2>&1; then
  if command -v pkg >/dev/null 2>&1; then
    echo "[apex] Node.js not found; installing via pkg..."
    pkg update -y
    pkg install -y nodejs
  else
    echo "[apex] ERROR: Node.js is required (>=20). Install it first." >&2
    exit 1
  fi
fi

NODE_MAJOR="$(node -e 'process.stdout.write(String(process.versions.node.split(".")[0]))')"
if [ "$NODE_MAJOR" -lt 20 ]; then
  echo "[apex] ERROR: Node.js >=20 required, found $(node --version)." >&2
  exit 1
fi

# --- Install location ---------------------------------------------------------
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
if [ "$SRC_DIR" != "$INSTALL_DIR" ]; then
  echo "[apex] Copying project to $INSTALL_DIR ..."
  mkdir -p "$INSTALL_DIR"
  # rsync may not exist on Termux; fall back to cp.
  if command -v rsync >/dev/null 2>&1; then
    rsync -a --exclude node_modules --exclude data --exclude artifacts --exclude var --exclude config/keys --exclude '*.log' "$SRC_DIR/" "$INSTALL_DIR/"
  else
    cp -a "$SRC_DIR/." "$INSTALL_DIR/"
  fi
fi

cd "$INSTALL_DIR"
chmod +x "$INSTALL_DIR/bin/apex-package.js"
chmod +x "$INSTALL_DIR/scripts/termux-menu.sh"

# --- Command symlink ----------------------------------------------------------
mkdir -p "$PREFIX/bin"
ln -sf "$INSTALL_DIR/bin/apex-package.js" "$PREFIX/bin/apex-package"
ln -sf "$INSTALL_DIR/scripts/termux-menu.sh" "$PREFIX/bin/apex-menu"
echo "[apex] Installed command: $PREFIX/bin/apex-package"
echo "[apex] Installed menu    : $PREFIX/bin/apex-menu"

# --- Data directories ---------------------------------------------------------
mkdir -p "$INSTALL_DIR/data" "$INSTALL_DIR/artifacts" "$INSTALL_DIR/var/builds"
echo "[apex] Data directory: $INSTALL_DIR/data"

# --- Optional: storage permission hint (Android) ------------------------------
cat <<EOF

[apex] Done. Run:
      apex-package serve          # start the dashboard + API (default port 8787)
      apex-package --help        # CLI help
      apex-package keys generate # generate a signing key
      apex-menu                   # colourful interactive menu

[apex] On Termux, bind to 0.0.0.0 to reach the dashboard from another device:
      APEX_HOST=0.0.0.0 apex-package serve

[apex] Store secrets in $INSTALL_DIR/.env (APEX_PACKAGE_KEY, APEX_JWT_SECRET, ...).
EOF
