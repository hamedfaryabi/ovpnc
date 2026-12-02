#!/usr/bin/env bash
# Installs the ovpnc GUI as a desktop application:
#   - .desktop entry  -> ~/.local/share/applications/ovpnc.desktop
#   - icons           -> ~/.local/share/icons/hicolor/{scalable,512x512,128x128}/apps/
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
APP_DIR="$HOME/.local/share/applications"
ICONS="$HOME/.local/share/icons/hicolor"

# Prefer bun, fall back to node (both run the GUI fine).
RUNTIME="$(command -v bun || true)"
if [ -z "$RUNTIME" ]; then
  RUNTIME="$(command -v node)"
fi
if [ -z "$RUNTIME" ]; then
  echo "error: neither bun nor node found in PATH" >&2
  exit 1
fi

mkdir -p "$APP_DIR" \
  "$ICONS/scalable/apps" "$ICONS/512x512/apps" "$ICONS/192x192/apps" "$ICONS/128x128/apps"

cp "$ROOT/assets/icon.svg"      "$ICONS/scalable/apps/ovpnc.svg"
cp "$ROOT/assets/icon-512.png"  "$ICONS/512x512/apps/ovpnc.png"
cp "$ROOT/assets/icon-192.png"  "$ICONS/192x192/apps/ovpnc.png"
cp "$ROOT/assets/icon-128.png"  "$ICONS/128x128/apps/ovpnc.png"

cat > "$APP_DIR/ovpnc.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=ovpnc
GenericName=OpenVPN Client
Comment=Pick the fastest server from your local .ovpn profiles and connect
Exec=$RUNTIME $ROOT/src/gui.js
Path=$ROOT
Icon=ovpnc
Terminal=false
Categories=Network;
Keywords=vpn;openvpn;ovpnc;tunnel;
StartupNotify=true
DESKTOP

chmod 644 "$APP_DIR/ovpnc.desktop" "$ICONS/scalable/apps/ovpnc.svg" \
  "$ICONS/512x512/apps/ovpnc.png" "$ICONS/192x192/apps/ovpnc.png" \
  "$ICONS/128x128/apps/ovpnc.png"

# Refresh desktop caches (best effort, per desktop environment).
update-desktop-database "$APP_DIR" 2>/dev/null || true
if command -v kbuildsycoca6 >/dev/null 2>&1; then kbuildsycoca6 2>/dev/null || true
elif command -v kbuildsycoca5 >/dev/null 2>&1; then kbuildsycoca5 2>/dev/null || true
fi

echo "Installed: $APP_DIR/ovpnc.desktop (runtime: $RUNTIME)"
echo "Find 'ovpnc' in your application launcher."
