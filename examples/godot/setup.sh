#!/usr/bin/env bash
# Gets the example ready to run: builds Roster Lock's Godot extension, fetches
# the webrtc-native GDExtension (WebRTC on desktop/mobile Godot), installs the
# services' dependencies and imports the Godot project.
#   ./setup.sh            GODOT=/path/to/godot ./setup.sh
set -euo pipefail
cd "$(dirname "$0")"
EXAMPLE="$PWD"
GODOT="${GODOT:-$(command -v godot || echo "$HOME/.local/bin/godot")}"
CARGO="$(command -v cargo || echo "$HOME/.cargo/bin/cargo")"
WEBRTC_VERSION="1.2.2-stable"

echo "== Roster Lock's Godot extension"
(cd ../../native/wrappers/godot && "$CARGO" build)

if [ ! -d game/addons/webrtc_native ]; then
  echo "== webrtc-native $WEBRTC_VERSION"
  download="$(mktemp -d)"
  curl -fsSL -o "$download/webrtc.zip" \
    "https://github.com/godotengine/webrtc-native/releases/download/$WEBRTC_VERSION/godot-extension-webrtc_native.zip"
  unzip -q "$download/webrtc.zip" -d "$download/unzipped"
  mv "$download/unzipped/addons/webrtc_native" game/addons/webrtc_native
  rm -rf "$download"
fi

echo "== services' dependencies"
(cd ../.. && pnpm install --filter "@roster-lock/godot-example-integration...")

echo "== importing the Godot project"
# Godot 4.8 can crash on exit after a gdext project's first headless import;
# the import itself has finished by then.
("$GODOT" --headless --path game --import) >/dev/null 2>&1 || true
echo "Ready. Start the services with: (cd integration && pnpm start-services)"
