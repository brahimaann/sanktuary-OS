#!/usr/bin/env bash
# Copy the built Y2K Console from a SANKHQBUILD checkout into public/console/ (served at /console/).
# Usage: ops/console-sync.sh ../SANKHQBUILD   (run `npx vite build` in its console/ folder first)
set -euo pipefail
SRC="${1:?path to SANKHQBUILD checkout}/console/dist"
DEST="$(dirname "$0")/../public/console"
rm -rf "$DEST" && mkdir -p "$DEST/assets"
cp "$SRC"/{index.html,content.json,favicon.svg,icon-192.png,icon-512.png,manifest.webmanifest} "$DEST/"
cp -r "$SRC/fonts" "$DEST/"
for f in "$SRC"/assets/*; do case "$(basename "$f")" in atlas*|loop*) ;; *) cp "$f" "$DEST/assets/" ;; esac; done
echo "Console copied to $DEST"
