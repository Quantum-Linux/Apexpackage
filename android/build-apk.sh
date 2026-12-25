#!/usr/bin/env bash
# build-apk.sh — build the APEX PACKAGE Android shell APK.
#
# The APK is a WebView client for the APEX PACKAGE dashboard. It does not
# include the Node server; the server runs in Termux on the phone or on a
# computer.
#
# Requirements:
#   JDK 17+ (set JAVA_HOME or put javac/java on PATH)
#   Android build-tools (aapt2, d8, zipalign, apksigner)
#   Android platform android.jar (API 36)
#
# Usage:
#   ANDROID_BUILD_TOOLS=/path/to/build-tools \
#   ANDROID_JAR=/path/to/platforms/android-36/android.jar \
#   JAVA_HOME=/path/to/jdk \
#   bash android/build-apk.sh
#
# Optional: APEX_APK_OUT=/path/to/output.apk

set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ANDROID_DIR="$ROOT/android"
: "${ANDROID_BUILD_TOOLS:?Set ANDROID_BUILD_TOOLS to the Android build-tools directory}"
: "${ANDROID_JAR:?Set ANDROID_JAR to the Android platform android.jar}"

BT="$ANDROID_BUILD_TOOLS"
AAPT2="$BT/aapt2"
D8="$BT/d8"
ZIPALIGN="$BT/zipalign"
APKSIGNER="$BT/apksigner"
OUT="${APEX_APK_OUT:-$ROOT/apex-package-android-1.0.0.apk}"
KS="${APEX_DEBUG_KEYSTORE:-$ANDROID_DIR/debug.keystore}"

VERSION_CODE=1
VERSION_NAME="1.0.0"
MIN_SDK=24
TARGET_SDK=36

if [ -n "${JAVA_HOME:-}" ]; then
  export PATH="$JAVA_HOME/bin:$PATH"
fi
for tool in java javac keytool zip; do
  command -v "$tool" >/dev/null 2>&1 || { echo "Missing tool: $tool" >&2; exit 1; }
done

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/classes" "$WORK/dex" "$(dirname "$OUT")"

echo "[apk] Compiling resources..."
"$AAPT2" compile --dir "$ANDROID_DIR/res" -o "$WORK/res.zip"

echo "[apk] Linking manifest and resources..."
"$AAPT2" link \
  -o "$WORK/base.apk" \
  -I "$ANDROID_JAR" \
  --manifest "$ANDROID_DIR/AndroidManifest.xml" \
  -A "$ANDROID_DIR/assets" \
  --min-sdk-version "$MIN_SDK" \
  --target-sdk-version "$TARGET_SDK" \
  --version-code "$VERSION_CODE" \
  --version-name "$VERSION_NAME" \
  --auto-add-overlay \
  "$WORK/res.zip"

echo "[apk] Compiling Java..."
find "$ANDROID_DIR/src" -name '*.java' > "$WORK/sources.txt"
javac -source 8 -target 8 -Xlint:-options \
  -classpath "$ANDROID_JAR" -d "$WORK/classes" @"$WORK/sources.txt"

echo "[apk] Converting to DEX..."
find "$WORK/classes" -name '*.class' > "$WORK/classes.txt"
"$D8" --release --min-api "$MIN_SDK" --lib "$ANDROID_JAR" \
  --output "$WORK/dex" @"$WORK/classes.txt"

cp "$WORK/base.apk" "$WORK/unsigned.apk"
(cd "$WORK/dex" && zip -q "$WORK/unsigned.apk" classes*.dex)

echo "[apk] Aligning..."
"$ZIPALIGN" -f -p 4 "$WORK/unsigned.apk" "$WORK/aligned.apk"

if [ ! -f "$KS" ]; then
  echo "[apk] Creating debug keystore at $KS ..."
  mkdir -p "$(dirname "$KS")"
  keytool -genkeypair -keystore "$KS" -alias apex -storepass android -keypass android \
    -keyalg RSA -keysize 2048 -validity 10000 -dname "CN=APEX PACKAGE, O=APEXEND" >/dev/null 2>&1
fi

echo "[apk] Signing..."
"$APKSIGNER" sign --ks "$KS" --ks-key-alias apex \
  --ks-pass pass:android --key-pass pass:android \
  --out "$OUT" "$WORK/aligned.apk"

"$APKSIGNER" verify --verbose "$OUT"
echo "[apk] Built: $OUT ($(stat -c%s "$OUT" 2>/dev/null || stat -f%z "$OUT") bytes)"
