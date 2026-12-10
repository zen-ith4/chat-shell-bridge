#!/usr/bin/env bash
# Installs the built AppImage into ~/Applications and adds a menu entry.
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
SRC="$DIR/dist/DeepSeek-Desk-x86_64.AppImage"
[ -x "$SRC" ] || { echo "Build it first: ./build-appimage.sh" >&2; exit 1; }

mkdir -p "$HOME/Applications" \
  "$HOME/.local/share/icons/hicolor/512x512/apps" \
  "$HOME/.local/share/applications"

install -m 755 "$SRC" "$HOME/Applications/DeepSeek-Desk.AppImage"
install -m 644 "$DIR/ui/icon.png" "$HOME/.local/share/icons/hicolor/512x512/apps/deepseek-desk.png"

cat > "$HOME/.local/share/applications/deepseek-desk.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=DeepSeek Desk
Comment=Chat and local agent for chat.deepseek.com
Exec=$HOME/Applications/DeepSeek-Desk.AppImage
Icon=deepseek-desk
Categories=Development;Utility;
Terminal=false
StartupWMClass=deepseek-desk
EOF

update-desktop-database "$HOME/.local/share/applications" 2>/dev/null || true
gtk-update-icon-cache -f -t "$HOME/.local/share/icons/hicolor" 2>/dev/null || true
echo "Installed: $HOME/Applications/DeepSeek-Desk.AppImage"
echo "Menu entry: DeepSeek Desk"
