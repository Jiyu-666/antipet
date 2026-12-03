#!/usr/bin/env bash
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")" && pwd)"
SWIFT_SRC="$APP_DIR/DeskPet.swift"
APP_BUNDLE="$APP_DIR/DeskPet.app"
MACOS_DIR="$APP_BUNDLE/Contents/MacOS"
RESOURCES_DIR="$APP_BUNDLE/Contents/Resources"
BIN_PATH="$MACOS_DIR/DeskPet"
TMP_BIN="$APP_DIR/.DeskPet.bin.tmp"
PLIST_PATH="$APP_BUNDLE/Contents/Info.plist"

if ! command -v swiftc >/dev/null 2>&1; then
  echo "[DeskPet] Error: swiftc not found. Please install Xcode Command Line Tools (xcode-select --install)." >&2
  exit 1
fi

echo "[1/4] Compiling DeskPet.swift to staging binary..."
mkdir -p "$MACOS_DIR" "$RESOURCES_DIR"
swiftc -O -swift-version 5 "$SWIFT_SRC" \
  -framework AppKit \
  -framework ApplicationServices \
  -framework Carbon \
  -framework Network \
  -framework ImageIO \
  -framework UserNotifications \
  -lsqlite3 \
  -o "$TMP_BIN"
chmod +x "$TMP_BIN"

echo "[2/4] Stopping running DeskPet instance and swapping binary..."
pkill -f "DeskPet.app/Contents/MacOS/DeskPet" >/dev/null 2>&1 || true
sleep 0.25
mv -f "$TMP_BIN" "$BIN_PATH"

echo "[3/4] Writing Info.plist..."
cat > "$PLIST_PATH" <<'EOF'
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleExecutable</key>
  <string>DeskPet</string>
  <key>CFBundleIdentifier</key>
  <string>local.antigravity.deskpet</string>
  <key>CFBundleName</key>
  <string>DeskPet</string>
  <key>CFBundleDisplayName</key>
  <string>Desk Pet</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>1.0.0</string>
  <key>CFBundleVersion</key>
  <string>1</string>
  <key>LSUIElement</key>
  <true/>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSUserNotificationAlertStyle</key>
  <string>banner</string>
</dict>
</plist>
EOF

echo "[4/4] Ad-hoc signing DeskPet.app for macOS UserNotifications..."
codesign --force --deep --sign - "$APP_BUNDLE" >/dev/null 2>&1 || true

echo "Built successfully: $APP_BUNDLE"

if [[ "${1:-}" == "--launch" ]]; then
  pkill -f "DeskPet.app/Contents/MacOS/DeskPet" >/dev/null 2>&1 || true
  sleep 0.15
  open -g -a "$APP_BUNDLE"
fi
