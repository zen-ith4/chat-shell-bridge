#!/usr/bin/env bash
# Builds a self-contained AppImage from the system Electron (no downloads of Electron).
set -euo pipefail

APP_DIR="$(cd "$(dirname "$0")" && pwd)"
ELECTRON_DIR="${ELECTRON_DIR:-/usr/lib/electron44}"
NAME=deepseek-desk
BUILD="$APP_DIR/build"
APPDIR="$BUILD/${NAME}.AppDir"
OUT="$APP_DIR/dist"

[ -x "$ELECTRON_DIR/electron" ] || { echo "Electron not found in $ELECTRON_DIR" >&2; exit 1; }

echo "==> icon"
mkdir -p "$BUILD/icons"
magick -size 420x420 radial-gradient:'#b9f8d8'-'#1e7a58' "$BUILD/icons/grad.png"
magick -size 512x512 xc:none -fill white -draw "circle 256,256 256,96" "$BUILD/icons/mask.png"
magick "$BUILD/icons/grad.png" -resize 512x512 \
  "$BUILD/icons/mask.png" -alpha off -compose CopyOpacity -composite "$BUILD/icons/glyph.png"
magick -size 512x512 xc:none -fill '#0d1114' -draw "roundrectangle 6,6 506,506 116,116" "$BUILD/icons/bg.png"
magick "$BUILD/icons/bg.png" "$BUILD/icons/glyph.png" -compose over -composite \
  -fill '#0c2b21' -stroke none \
  -draw "polygon 214,196 214,316 286,256" \
  -draw "rectangle 300,300 360,312" \
  "$BUILD/icons/$NAME.png"
magick "$BUILD/icons/$NAME.png" -resize 256x256 "$BUILD/icons/$NAME-256.png"

echo "==> appdir"
rm -rf "$APPDIR"
mkdir -p "$APPDIR/usr/lib/$NAME" "$APPDIR/usr/share/icons/hicolor/512x512/apps"
cp -a "$ELECTRON_DIR/." "$APPDIR/usr/lib/$NAME/"
rm -f "$APPDIR/usr/lib/$NAME/resources/default_app.asar"
rm -rf "$APPDIR/usr/lib/$NAME/resources/app"
mkdir -p "$APPDIR/usr/lib/$NAME/resources/app"
cp "$APP_DIR/package.json" "$APP_DIR/main.js" "$APP_DIR/preload.js" "$APPDIR/usr/lib/$NAME/resources/app/"
cp -a "$APP_DIR/ui" "$APPDIR/usr/lib/$NAME/resources/app/ui"

cp "$BUILD/icons/$NAME.png" "$APPDIR/$NAME.png"
cp "$BUILD/icons/$NAME.png" "$APPDIR/usr/share/icons/hicolor/512x512/apps/$NAME.png"

cat > "$APPDIR/$NAME.desktop" <<EOF
[Desktop Entry]
Type=Application
Name=DeepSeek Desk
Comment=Chat and local agent for chat.deepseek.com
Exec=$NAME
Icon=$NAME
Categories=Development;Utility;
Terminal=false
StartupWMClass=DeepSeek Desk
EOF
cp "$APPDIR/$NAME.desktop" "$APPDIR/usr/share/applications/$NAME.desktop" 2>/dev/null || {
  mkdir -p "$APPDIR/usr/share/applications"
  cp "$APPDIR/$NAME.desktop" "$APPDIR/usr/share/applications/$NAME.desktop"
}

cat > "$APPDIR/AppRun" <<'EOF'
#!/usr/bin/env bash
HERE="$(dirname "$(readlink -f "$0")")"
export ELECTRON_IS_DEV=0
export ELECTRON_OZONE_PLATFORM_HINT="${ELECTRON_OZONE_PLATFORM_HINT:-auto}"
exec "$HERE/usr/lib/deepseek-desk/electron" --no-sandbox --class=deepseek-desk "$@"
EOF
chmod +x "$APPDIR/AppRun"

echo "==> appimage"
mkdir -p "$OUT"
TOOL="${APPIMAGETOOL:-$BUILD/appimagetool.AppImage}"
if [ ! -x "$TOOL" ]; then
  curl -L --fail --retry 3 -o "$TOOL" \
    https://github.com/AppImage/appimagetool/releases/download/continuous/appimagetool-x86_64.AppImage
  chmod +x "$TOOL"
fi

export ARCH=x86_64
export APPIMAGE_EXTRACT_AND_RUN=1
"$TOOL" --no-appstream "$APPDIR" "$OUT/DeepSeek-Desk-x86_64.AppImage" \
  || "$TOOL" "$APPDIR" "$OUT/DeepSeek-Desk-x86_64.AppImage"

chmod +x "$OUT/DeepSeek-Desk-x86_64.AppImage"
ls -lh "$OUT/DeepSeek-Desk-x86_64.AppImage"
