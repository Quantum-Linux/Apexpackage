#!/usr/bin/env bash
# termux-menu.sh — colourful interactive menu for APEX PACKAGE on Termux.
#
# Run:  apex-menu   (after install)  or  bash scripts/termux-menu.sh
#
set -u

# ---------- colours ----------
RED='\033[0;31m'; GREEN='\033[0;32m'; YELLOW='\033[1;33m'
BLUE='\033[0;34m'; MAGENTA='\033[0;35m'; CYAN='\033[0;36m'
WHITE='\033[1;37m'; BOLD='\033[1m'; DIM='\033[2m'; RESET='\033[0m'

HOME_DIR="${HOME:-/data/data/com.termux/files/home}"
INSTALL_DIR="${APEX_INSTALL_DIR:-$HOME_DIR/apex-package}"
PREFIX="${PREFIX:-/data/data/com.termux/files/usr}"
APEX_BIN="${APEX_BIN:-$PREFIX/bin/apex-package}"

clear_screen() { clear 2>/dev/null || printf '\033[2J\033[H'; }

banner() {
  clear_screen
  echo -e "${MAGENTA}${BOLD}"
  echo "  ╔══════════════════════════════════════════════════════════╗"
  echo "  ║   █████╗ ██████╗ ███████╗██╗  ██╗   ██████╗  █████╗      ║"
  echo "  ║  ██╔══██╗██╔══██╗██╔════╝╚██╗██╔╝   ██╔══██╗██╔══██╗     ║"
  echo "  ║  ███████║██████╔╝█████╗   ╚███╔╝    ██████╔╝███████║     ║"
  echo "  ║  ██╔══██║██╔═══╝ ██╔══╝   ██╔██╗    ██╔═══╝ ██╔══██║     ║"
  echo "  ║  ██║  ██║██║     ███████╗██╔╝ ██╗   ██║     ██║  ██║     ║"
  echo "  ║  ╚═╝  ╚═╝╚═╝     ╚══════╝╚═╝  ╚═╝   ╚═╝     ╚═╝  ╚═╝     ║"
  echo "  ║                APEX PACKAGE — Termux Menu                 ║"
  echo "  ╚══════════════════════════════════════════════════════════╝"
  echo -e "${RESET}${DIM}  install dir: $INSTALL_DIR${RESET}"
  echo
}

pause() { echo; read -rp "$(echo -e "${CYAN}Press Enter to continue...${RESET}")" _; }

run_apex() { "$APEX_BIN" "$@"; }

# Set (or replace) a KEY=value line in $ENV_FILE instead of appending duplicates.
set_env() {
  local key="$1" value="$2" file="${3:-$ENV_FILE}"
  [ -z "$value" ] && return 0
  touch "$file"
  # remove any existing line for this key, then append
  local tmp; tmp="$(mktemp)"
  grep -v "^${key}=" "$file" > "$tmp" 2>/dev/null || true
  printf '%s=%s\n' "$key" "$value" >> "$tmp"
  mv "$tmp" "$file"
}

# ---------- helpers ----------
ensure_apex() {
  if [ ! -x "$APEX_BIN" ]; then
    echo -e "${RED}apex-package not found at $APEX_BIN${RESET}"
    echo "Run: bash $INSTALL_DIR/scripts/install-termux.sh"
    return 1
  fi
  return 0
}

# Strip surrounding whitespace and quotes, and expand a leading tilde.
clean_path() {
  local v="$1"
  v="${v#"${v%%[![:space:]]*}"}"; v="${v%"${v##*[![:space:]]}"}"
  v="${v#\~}"; [ "$v" != "$1" ] && v="$HOME$v"
  v="${v%\"}"; v="${v#\"}"; v="${v%\'}"; v="${v#\'}"
  printf '%s' "$v"
}

# Prompt for an existing regular file into IN_FILE. Lists the cwd on failure.
pick_input() {
  local label="${1:-Input file}"
  read -rp "$label: " IN_FILE
  IN_FILE="$(clean_path "$IN_FILE")"
  if [ -z "$IN_FILE" ]; then
    echo -e "${RED}No input given.${RESET}"; return 1
  fi
  if [ -d "$IN_FILE" ]; then
    echo -e "${YELLOW}$IN_FILE is a directory, not a file.${RESET}"
    return 1
  fi
  if [ ! -f "$IN_FILE" ]; then
    echo -e "${RED}File not found: $IN_FILE${RESET}"
    echo -e "${DIM}Current directory: $(pwd)${RESET}"
    echo -e "${DIM}Files here:${RESET}"
    ls -1Ap 2>/dev/null | grep -v '/$' | head -20 || true
    echo -e "${DIM}Tip: enter an absolute path or cd to the file's folder first.${RESET}"
    return 1
  fi
  return 0
}

# Prompt for an output path into OUT_FILE, defaulting to $1.
pick_output() {
  local def="$1"
  read -rp "Output file [${def}]: " OUT_FILE
  OUT_FILE="$(clean_path "$OUT_FILE")"
  [ -z "$OUT_FILE" ] && OUT_FILE="$def"
  if [ "$OUT_FILE" = "$IN_FILE" ]; then
    OUT_FILE="${IN_FILE}.enc"
    echo -e "${YELLOW}Output cannot overwrite the input; using $OUT_FILE${RESET}"
  fi
  mkdir -p "$(dirname "$OUT_FILE")" 2>/dev/null || true
}

# Read a non-empty passphrase into PASS.
pick_passphrase() {
  read -rsp "Passphrase: " PASS; echo
  if [ -z "$PASS" ]; then
    echo -e "${RED}Passphrase cannot be empty.${RESET}"; return 1
  fi
  return 0
}

# ---------- API settings ----------
menu_api_settings() {
  banner
  echo -e "${YELLOW}${BOLD} API Settings${RESET}"
  echo
  ENV_FILE="$INSTALL_DIR/.env"
  echo -e "${DIM}Editing: $ENV_FILE${RESET}"
  echo "1) View current .env"
  echo "2) APEX CLOUD settings (key/url/bucket)"
  echo "3) Cloudflare settings (account/token/R2 bucket/D1)"
  echo "4) Other database service settings (URL/key)"
  echo "5) Choose storage provider (APEX/Cloudflare/Custom/Local)"
  echo "6) APEX_JWT_SECRET"
  echo "7) Port/host (APEX_PORT / APEX_HOST)"
  echo "8) Open .env in editor (\$EDITOR)"
  echo "9) AI / MCP secret — lets AI tools use APEX PACKAGE (APEX_API_SECRET)"
  echo "0) Back"
  read -rp "$(echo -e "${CYAN}Choice: ${RESET}")" c
  case "$c" in
    1) echo; [ -f "$ENV_FILE" ] && cat "$ENV_FILE" || echo "(no .env)"; pause ;;
    2)
      read -rp "APEX_PACKAGE_KEY: " v; set_env APEX_PACKAGE_KEY "$v"
      read -rp "APEX_CLOUD_URL (default https://apex-cloud-0f5f.fly.dev): " u; set_env APEX_CLOUD_URL "$u"
      read -rp "APEX_CLOUD_BUCKET (default apex-packages): " b; set_env APEX_CLOUD_BUCKET "$b"
      echo -e "${GREEN}saved${RESET}"; pause ;;
    3)
      read -rp "CLOUDFLARE_ACCOUNT_ID: " a; set_env CLOUDFLARE_ACCOUNT_ID "$a"
      read -rsp "CLOUDFLARE_API_TOKEN: " t; echo; set_env CLOUDFLARE_API_TOKEN "$t"
      read -rp "CLOUDFLARE_R2_BUCKET: " b; set_env CLOUDFLARE_R2_BUCKET "$b"
      read -rp "CLOUDFLARE_D1_DATABASE_ID (optional): " d; set_env CLOUDFLARE_D1_DATABASE_ID "$d"
      echo -e "${GREEN}saved${RESET}"; pause ;;
    4)
      read -rp "STORAGE_API_URL: " u; set_env STORAGE_API_URL "$u"
      read -rsp "STORAGE_API_KEY: " k; echo; set_env STORAGE_API_KEY "$k"
      echo -e "${GREEN}saved${RESET}"; pause ;;
    5)
      echo "Providers: apex | cloudflare | custom | local | auto"; read -rp "APEX_STORAGE_PROVIDER: " p; set_env APEX_STORAGE_PROVIDER "$p"
      echo -e "${GREEN}saved${RESET}"; pause ;;
    6) read -rp "APEX_JWT_SECRET: " v; set_env APEX_JWT_SECRET "$v"; echo -e "${GREEN}saved${RESET}"; pause ;;
    7)
      read -rp "APEX_PORT (empty keeps current value): " p; [ -n "$p" ] && set_env APEX_PORT "$p"
      read -rp "APEX_HOST (empty keeps current value): " h; [ -n "$h" ] && set_env APEX_HOST "$h"
      echo -e "${GREEN}saved${RESET}"; pause ;;
    8) "${EDITOR:-nano}" "$ENV_FILE" 2>/dev/null || "${EDITOR:-vi}" "$ENV_FILE" ;;
    9)
      echo -e "${DIM}AI clients use this secret in the Authorization header against /mcp.${RESET}"
      read -rp "APEX_API_SECRET (empty = generate a random secret): " v
      if [ -z "$v" ]; then
        v="$(node -e 'console.log(require("crypto").randomBytes(24).toString("hex"))' 2>/dev/null || true)"
      fi
      if [ -n "$v" ]; then
        set_env APEX_API_SECRET "$v"
        echo -e "${GREEN}saved${RESET}"
        echo
        echo -e "${CYAN}AI / MCP connection${RESET}"
        echo "  MCP endpoint : <server URL>/mcp  (local: http://localhost:8787/mcp)"
        echo "  Header       : Authorization: Bearer $v"
        echo "  API key alt  : create one in the dashboard (AI / MCP access panel)"
        echo "  Stdio bridge : node $INSTALL_DIR/bin/apex-mcp.js"
        echo -e "${DIM}Restart the server (option 13) to apply the new secret.${RESET}"
      else
        echo -e "${RED}Could not create a secret. Enter one by hand.${RESET}"
      fi
      pause ;;
    0) return ;;
    *) echo -e "${RED}invalid${RESET}"; pause ;;
  esac
  menu_api_settings
}

# ---------- encryption helpers ----------
encrypt_file() {
  local src="$1" dst="$2" pass="$3"
  if command -v openssl >/dev/null 2>&1; then
    openssl enc -aes-256-cbc -salt -pbkdf2 -in "$src" -out "$dst" -pass pass:"$pass"
  else
    node -e '
      const fs=require("fs"),c=require("crypto");
      const [src,dst,pass]=process.argv.slice(1);
      const salt=c.randomBytes(16),iv=c.randomBytes(12);
      const key=c.scryptSync(pass,salt,32);
      const cipher=c.createCipheriv("aes-256-gcm",key,iv);
      const data=fs.readFileSync(src);
      const enc=Buffer.concat([cipher.update(data),cipher.final()]);
      const tag=cipher.getAuthTag();
      fs.writeFileSync(dst,Buffer.concat([salt,iv,tag,enc]));
    ' "$src" "$dst" "$pass"
  fi
}

decrypt_file() {
  local src="$1" dst="$2" pass="$3"
  if command -v openssl >/dev/null 2>&1; then
    openssl enc -d -aes-256-cbc -pbkdf2 -in "$src" -out "$dst" -pass pass:"$pass"
  else
    node -e '
      const fs=require("fs"),c=require("crypto");
      const [src,dst,pass]=process.argv.slice(1);
      const buf=fs.readFileSync(src);
      const salt=buf.subarray(0,16),iv=buf.subarray(16,28),tag=buf.subarray(28,44),enc=buf.subarray(44);
      const key=c.scryptSync(pass,salt,32);
      const dec=c.createDecipheriv("aes-256-gcm",key,iv);
      dec.setAuthTag(tag);
      const out=Buffer.concat([dec.update(enc),dec.final()]);
      fs.writeFileSync(dst,out);
    ' "$src" "$dst" "$pass"
  fi
}

menu_encrypt() {
  banner
  echo -e "${YELLOW}${BOLD} Encrypt / Decrypt${RESET}"
  echo
  echo "1) Encrypt a file (AES-256)"
  echo "2) Decrypt a file (AES-256)"
  echo "3) Encrypt a directory (tar + AES-256)"
  echo "4) Decrypt a directory archive"
  echo "5) Hash a file (SHA-256)"
  echo "6) Generate a random secret (32 bytes)"
  echo "7) Base64 encode a file"
  echo "8) Base64 decode a file"
  echo "9) Encrypt an .apx package (wrap)"
  echo "0) Back"
  read -rp "$(echo -e "${CYAN}Choice: ${RESET}")" c
  case "$c" in
    1)
      if pick_input "Input file" && pick_passphrase; then
        pick_output "${IN_FILE}.enc"
        encrypt_file "$IN_FILE" "$OUT_FILE" "$PASS" && echo -e "${GREEN}encrypted -> $OUT_FILE${RESET}" || echo -e "${RED}failed${RESET}"
      fi
      pause ;;
    2)
      if pick_input "Encrypted file" && pick_passphrase; then
        case "$IN_FILE" in
          *.enc) pick_output "${IN_FILE%.enc}" ;;
          *) pick_output "${IN_FILE}.dec" ;;
        esac
        decrypt_file "$IN_FILE" "$OUT_FILE" "$PASS" && echo -e "${GREEN}decrypted -> $OUT_FILE${RESET}" || echo -e "${RED}failed${RESET}"
      fi
      pause ;;
    3)
      read -rp "Directory: " d; d="$(clean_path "$d")"
      if [ ! -d "$d" ]; then
        echo -e "${RED}Directory not found: ${d:-<empty>}${RESET}"; echo -e "${DIM}cwd: $(pwd)${RESET}"
        pause; menu_encrypt; return
      fi
      if pick_passphrase; then
        read -rp "Output archive [${d%/}.tar.gz.enc]: " dst; dst="$(clean_path "$dst")"; [ -z "$dst" ] && dst="${d%/}.tar.gz.enc"
        tmp="$(mktemp).tar.gz"; tar -czf "$tmp" -C "$(dirname "$d")" "$(basename "$d")"
        encrypt_file "$tmp" "$dst" "$PASS"; rm -f "$tmp"
        echo -e "${GREEN}encrypted archive -> $dst${RESET}"
      fi
      pause ;;
    4)
      if pick_input "Encrypted archive" && pick_passphrase; then
        read -rp "Output directory [${IN_FILE}.dir]: " d; d="$(clean_path "$d")"; [ -z "$d" ] && d="${IN_FILE}.dir"
        tmp="$(mktemp).tar.gz"
        if decrypt_file "$IN_FILE" "$tmp" "$PASS"; then
          mkdir -p "$d" && tar -xzf "$tmp" -C "$d" && echo -e "${GREEN}extracted -> $d${RESET}" || echo -e "${RED}extract failed${RESET}"
        else
          echo -e "${RED}decrypt failed${RESET}"
        fi
        rm -f "$tmp"
      fi
      pause ;;
    5)
      if pick_input "File to hash"; then
        sha256sum "$IN_FILE" 2>/dev/null || node -e 'const c=require("crypto"),fs=require("fs");console.log(c.createHash("sha256").update(fs.readFileSync(process.argv[1])).digest("hex"),process.argv[1])' "$IN_FILE"
      fi
      pause ;;
    6)
      node -e 'console.log(require("crypto").randomBytes(32).toString("hex"))'; pause ;;
    7)
      if pick_input "Input file"; then
        pick_output "${IN_FILE}.b64"
        base64 "$IN_FILE" > "$OUT_FILE" 2>/dev/null || node -e 'const fs=require("fs");fs.writeFileSync(process.argv[2],Buffer.from(fs.readFileSync(process.argv[1])).toString("base64"))' "$IN_FILE" "$OUT_FILE"
        echo -e "${GREEN}encoded -> $OUT_FILE${RESET}"
      fi
      pause ;;
    8)
      if pick_input "Input file"; then
        case "$IN_FILE" in
          *.b64) pick_output "${IN_FILE%.b64}" ;;
          *) pick_output "${IN_FILE}.bin" ;;
        esac
        base64 -d "$IN_FILE" > "$OUT_FILE" 2>/dev/null || node -e 'const fs=require("fs");fs.writeFileSync(process.argv[2],Buffer.from(fs.readFileSync(process.argv[1],"utf8"),"base64"))' "$IN_FILE" "$OUT_FILE"
        echo -e "${GREEN}decoded -> $OUT_FILE${RESET}"
      fi
      pause ;;
    9)
      if pick_input "Input .apx" && pick_passphrase; then
        pick_output "${IN_FILE}.enc"
        encrypt_file "$IN_FILE" "$OUT_FILE" "$PASS" && echo -e "${GREEN}wrapped -> $OUT_FILE${RESET}" || echo -e "${RED}failed${RESET}"
      fi
      pause ;;
    0) return ;;
    *) echo -e "${RED}invalid${RESET}"; pause ;;
  esac
  menu_encrypt
}

# ---------- login / signup ----------
menu_auth() {
  banner
  echo -e "${YELLOW}${BOLD} Login / Sign-up${RESET}"
  echo
  echo "1) Create local user (sign-up)"
  echo "2) Issue API key for a user"
  echo "3) List users (via server)"
  echo "4) Probe cloud auth"
  echo "0) Back"
  read -rp "$(echo -e "${CYAN}Choice: ${RESET}")" c
  case "$c" in
    1)
      read -rp "Email: " email; read -rsp "Password: " pass; echo
      ensure_apex && run_apex users create "$email" "$pass"; pause ;;
    2)
      read -rp "Email: " email; read -rp "Key name (optional): " name
      ensure_apex && run_apex apikey create "$email" ${name:+$name}; pause ;;
    3)
      echo "Start the server (option 13) then open the dashboard."; pause ;;
    4)
      ensure_apex && run_apex cloud; pause ;;
    0) return ;;
    *) echo -e "${RED}invalid${RESET}"; pause ;;
  esac
  menu_auth
}

# ---------- ls projects ----------
menu_ls() {
  banner
  echo -e "${YELLOW}${BOLD} Projects in user directory${RESET}"
  echo
  echo -e "${CYAN}Home: $HOME_DIR${RESET}"
  echo
  find "$HOME_DIR" -maxdepth 3 -type f \( -name '*.zip' -o -name '*.apx' -o -name 'apex-package.json' -o -name 'package.json' \) 2>/dev/null | head -50
  echo
  echo -e "${DIM}Directories:${RESET}"
  ls -la "$HOME_DIR" 2>/dev/null | head -40
  pause
}

# Best-effort Downloads folder (Termux shared storage or a normal Linux home).
find_download_dir() {
  for d in "$HOME/storage/downloads" "/sdcard/Download" "/sdcard/downloads" "$HOME/Download" "$HOME/Downloads"; do
    [ -d "$d" ] && { printf '%s' "$d"; return 0; }
  done
  return 1
}

# ---------- sign & package ----------
menu_build() {
  banner
  echo -e "${YELLOW}${BOLD} Sign & package (.apx)${RESET}"
  echo
  echo -e "${DIM}Bundles, compiles, signs and verifies a project into a .apx, then offers to copy it to Downloads.${RESET}"
  echo
  ensure_apex || { pause; return; }
  pick_input "Project ZIP" || { pause; return; }
  zip="$IN_FILE"

  base="$(basename "$zip")"; base="${base%.zip}"
  read -rp "Output .apx [${base}.apx]: " out
  out="$(clean_path "$out")"
  [ -z "$out" ] && out="${base}.apx"
  case "$out" in */) out="${out}${base}.apx" ;; esac
  if [ -d "$out" ]; then out="${out%/}/${base}.apx"; fi
  case "$out" in *.apx) ;; *) out="${out}.apx" ;; esac
  if [ "$out" = "$zip" ]; then out="${base}.apx"; fi

  # Build in a private temp dir so an old source-bundle.json in the output
  # folder can never be picked up as this package's bundle.
  work="$(mktemp -d)"
  tmp_out="$work/${base}.apx"
  echo
  if ! run_apex build "$zip" --out "$tmp_out"; then
    echo -e "${RED}Build failed. See the log above.${RESET}"
    rm -rf "$work"
    pause; return
  fi
  mkdir -p "$(dirname "$out")" 2>/dev/null || true
  if ! cp -f "$tmp_out" "$out"; then
    echo -e "${RED}Could not write $out${RESET}"
    rm -rf "$work"
    pause; return
  fi

  # Give the sidecar bundle a package-specific name so the pair is portable.
  side="${out%.apx}.source-bundle.json"
  if [ -f "$work/source-bundle.json" ]; then
    cp -f "$work/source-bundle.json" "$side" 2>/dev/null || true
  fi
  rm -rf "$work"

  echo
  echo -e "${CYAN}Verifying signature...${RESET}"
  if ! run_apex verify "$out"; then
    echo -e "${RED}Verification failed. The package was not copied to Downloads.${RESET}"
    pause; return
  fi

  echo
  read -rp "$(echo -e "${CYAN}Copy the .apx to Downloads? [y/N]: ${RESET}")" ans
  case "$ans" in
    y|Y|yes|YES)
      dl="$(find_download_dir || true)"
      if [ -z "$dl" ]; then
        echo -e "${YELLOW}No Downloads folder found.${RESET}"
        if command -v termux-setup-storage >/dev/null 2>&1; then
          echo -e "${DIM}Run 'termux-setup-storage' once so Termux can use shared storage (Downloads).${RESET}"
          read -rp "$(echo -e "${CYAN}Run termux-setup-storage now? [Y/n]: ${RESET}")" setup
          case "$setup" in
            n|N|no|NO) ;;
            *)
              termux-setup-storage || true
              # Android shows a permission dialog; wait for the folder to appear.
              for _ in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15; do
                dl="$(find_download_dir || true)"
                [ -n "$dl" ] && break
                sleep 1
              done
              if [ -n "$dl" ]; then
                echo -e "${GREEN}Downloads folder ready: $dl${RESET}"
              else
                echo -e "${YELLOW}Still no Downloads folder.${RESET}"
                echo -e "${DIM}Grant storage permission to Termux, then pick the option again, or type a path below.${RESET}"
              fi
              ;;
          esac
        else
          echo -e "${DIM}On Termux, run 'termux-setup-storage' once to create ~/storage/downloads.${RESET}"
        fi
      fi
      if [ -z "$dl" ]; then
        echo -e "${DIM}Examples: ~/storage/downloads  or  $(pwd)  (Enter to skip)${RESET}"
        read -rp "Download directory: " dl
        dl="$(clean_path "$dl")"
      fi
      if [ -n "$dl" ]; then
        mkdir -p "$dl" 2>/dev/null || true
        if cp -f "$out" "$dl/" 2>/dev/null; then
          echo -e "${GREEN}downloaded -> $dl/$(basename "$out")${RESET}"
          [ -f "$side" ] && cp -f "$side" "$dl/" 2>/dev/null && echo -e "${DIM}source bundle -> $dl/$(basename "$side")${RESET}"
        else
          echo -e "${RED}Could not copy to $dl${RESET}"
          echo -e "${DIM}Run 'termux-setup-storage' once, or choose a path you can write.${RESET}"
        fi
      else
        echo -e "${YELLOW}No download directory chosen.${RESET}"
      fi
      ;;
  esac
  echo
  echo -e "${DIM}Package: $out${RESET}"
  pause
}

menu_detect() {
  banner
  echo -e "${YELLOW}${BOLD} Detect project${RESET}"
  echo
  ensure_apex || { pause; return; }
  pick_input "Project ZIP" || { pause; return; }
  run_apex detect "$IN_FILE"
  pause
}

menu_inspect() {
  banner; echo -e "${YELLOW}${BOLD} Inspect package${RESET}"; echo
  ensure_apex || { pause; return; }
  pick_input "Package .apx" || { pause; return; }
  run_apex inspect "$IN_FILE"
  pause
}

menu_verify() {
  banner; echo -e "${YELLOW}${BOLD} Verify package${RESET}"; echo
  ensure_apex || { pause; return; }
  pick_input "Package .apx" || { pause; return; }
  run_apex verify "$IN_FILE"
  pause
}

menu_extract() {
  banner; echo -e "${YELLOW}${BOLD} Extract package${RESET}"; echo
  ensure_apex || { pause; return; }
  pick_input "Package .apx" || { pause; return; }
  f="$IN_FILE"
  def="${f%.apx}.extracted"
  read -rp "Destination dir [${def}]: " d; d="$(clean_path "$d")"; [ -z "$d" ] && d="$def"
  run_apex extract "$f" "$d"
  pause
}

menu_runtime() {
  banner; echo -e "${YELLOW}${BOLD} Run package (runtime)${RESET}"; echo
  ensure_apex || { pause; return; }
  pick_input "Package .apx" || { pause; return; }
  run_apex runtime "$IN_FILE"
  pause
}

menu_keys() {
  banner; echo -e "${YELLOW}${BOLD} Signing keys${RESET}"; echo
  echo "1) Generate signing key"
  echo "2) Force regenerate"
  echo "0) Back"
  read -rp "$(echo -e "${CYAN}Choice: ${RESET}")" c
  case "$c" in
    1) ensure_apex && run_apex keys generate; pause ;;
    2) ensure_apex && run_apex keys generate --force; pause ;;
    0) return ;;
  esac
  menu_keys
}

menu_cloud() {
  banner; echo -e "${YELLOW}${BOLD} Cloud probe${RESET}"; echo
  ensure_apex && run_apex cloud
  pause
}

menu_serve() {
  banner; echo -e "${YELLOW}${BOLD} Serve dashboard${RESET}"; echo
  echo "Starting server... Ctrl+C to stop."
  ensure_apex && run_apex serve
}

menu_formats() {
  banner; echo -e "${YELLOW}${BOLD} Supported formats${RESET}"; echo
  ensure_apex && run_apex formats
  pause
}

menu_clean() {
  banner; echo -e "${YELLOW}${BOLD} Clean temp builds${RESET}"; echo
  find /tmp -maxdepth 1 -type d -name 'apex-cli-*' -exec rm -rf {} + 2>/dev/null
  find "$INSTALL_DIR/var/builds" -type f -name '*.tmp' -delete 2>/dev/null
  echo -e "${GREEN}cleaned${RESET}"; pause
}

menu_about() {
  banner; echo -e "${YELLOW}${BOLD} About${RESET}"; echo
  ensure_apex && run_apex --help | head -20
  echo
  node --version 2>/dev/null && echo "node: $(node --version)"
  pause
}

# ---------- main loop ----------
while true; do
  banner
  echo -e "${WHITE}${BOLD} Main Menu${RESET}"
  echo -e " ${GREEN}1${RESET})  API settings"
  echo -e " ${GREEN}2${RESET})  Encrypt / Decrypt"
  echo -e " ${GREEN}3${RESET})  Login / Sign-up"
  echo -e " ${GREEN}4${RESET})  ls (projects in user dir)"
  echo -e " ${GREEN}5${RESET})  Sign & package (.apx)"
  echo -e " ${GREEN}6${RESET})  Detect project"
  echo -e " ${GREEN}7${RESET})  Inspect package"
  echo -e " ${GREEN}8${RESET})  Verify package"
  echo -e " ${GREEN}9${RESET})  Extract package"
  echo -e " ${GREEN}10${RESET}) Run package (runtime)"
  echo -e " ${GREEN}11${RESET}) Signing keys"
  echo -e " ${GREEN}12${RESET}) Cloud probe"
  echo -e " ${GREEN}13${RESET}) Serve dashboard"
  echo -e " ${GREEN}14${RESET}) Formats"
  echo -e " ${GREEN}15${RESET}) Clean temp builds"
  echo -e " ${GREEN}16${RESET}) About / version"
  echo -e " ${RED}0${RESET})  Exit"
  echo
  read -rp "$(echo -e "${CYAN}${BOLD}Select option: ${RESET}")" choice
  choice="$(printf '%s' "$choice" | tr -d '[:space:]')"
  case "$choice" in
    1) menu_api_settings ;;
    2) menu_encrypt ;;
    3) menu_auth ;;
    4) menu_ls ;;
    5) menu_build ;;
    6) menu_detect ;;
    7) menu_inspect ;;
    8) menu_verify ;;
    9) menu_extract ;;
    10) menu_runtime ;;
    11) menu_keys ;;
    12) menu_cloud ;;
    13) menu_serve ;;
    14) menu_formats ;;
    15) menu_clean ;;
    16) menu_about ;;
    0) echo -e "${MAGENTA}Goodbye!${RESET}"; exit 0 ;;
    *) echo -e "${RED}Invalid option${RESET}"; sleep 1 ;;
  esac
done