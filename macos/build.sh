#!/bin/bash
set -eu
cd "$(dirname "$0")/.."
app="desktop/release/SYSU LMS Auto.app"
m="$app/Contents/MacOS"
r="$app/Contents/Resources"
mkdir -p "$m" "$r" desktop/build/Auto.iconset
node desktop/tools/build.js
cp -R desktop/src "$r/"
cp "$(command -v node)" "$m/node"
cp "$(dirname "$(command -v node)")/../LICENSE" "$r/Node-LICENSE.txt"
clang -fobjc-arc -framework Cocoa macos/launch.m -o "$m/Launcher"
for n in 16 32 128 256 512; do
 sips -z $n $n desktop/assets/icon.png --out "desktop/build/Auto.iconset/icon_${n}x$n.png" >/dev/null
 if [ $n -le 512 ]; then sips -z $((2*n)) $((2*n)) desktop/assets/icon.png --out "desktop/build/Auto.iconset/icon_${n}x$n@2x.png" >/dev/null; fi
done
python3 - "$r/Auto.icns" <<'PYICON'
import sys,struct,pathlib
def chunk(key,data):return key.encode()+struct.pack('>I',len(data)+8)+data
pathlib.Path(sys.argv[1]).write_bytes(chunk('icns',b''.join(chunk('ic'+key,pathlib.Path('desktop/build/Auto.iconset/icon_'+name+'.png').read_bytes()) for key,name in zip(['p4','p5','p6','07','08','09','10'],['16x16','32x32','32x32@2x','128x128','256x256','512x512','512x512@2x']))))
PYICON
cat > "$app/Contents/Info.plist" <<'PLIST'
<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>CFBundleName</key><string>SYSU LMS Auto</string>
<key>CFBundleIdentifier</key><string>local.sysu.lms.auto.mac</string>
<key>CFBundleExecutable</key><string>Launcher</string>
<key>CFBundleIconFile</key><string>Auto.icns</string>
<key>CFBundlePackageType</key><string>APPL</string>
<key>CFBundleVersion</key><string>1</string>
<key>CFBundleShortVersionString</key><string>1.0.0</string>
<key>LSUIElement</key><true/>
</dict></plist>
PLIST
codesign -f -s - "$m/node"
codesign -f -s - "$app"
codesign --verify --deep --strict "$app"
