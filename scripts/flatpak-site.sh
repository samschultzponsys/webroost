#!/usr/bin/env bash
# Builds the GitHub Pages site for the WebRoost Flatpak repository:
#   <site>/repo/                 the OSTree repository (Flatpak installs update from it)
#   <site>/webroost.flatpakref   one-click install
#   <site>/webroost.flatpakrepo  adds the repository
#   <site>/index.html, icon.png
# Usage: scripts/flatpak-site.sh <ostree-repo> <site-dir> <version> <repo-url> <github-repo> [gpg-pubkey-file]
set -euo pipefail
REPO=$1 SITE=$2 V=$3 REPO_URL=$4 GH=$5 PUBKEY=${6:-}
ROOT=$(cd "$(dirname "$0")/.." && pwd)
mkdir -p "$SITE"
cp -a "$REPO" "$SITE/repo"
rm -rf "$SITE/repo/tmp" "$SITE/repo/.lock"
cp "$ROOT/assets/icons/128x128.png" "$SITE/icon.png"
GPGLINE=""; [ -n "$PUBKEY" ] && GPGLINE="GPGKey=$(base64 -w0 "$PUBKEY")"
printf '[Flatpak Repo]\nTitle=WebRoost\nUrl=%s\nHomepage=https://github.com/%s\nComment=Web apps that live in your tray\nIcon=%sicon.png\nDefaultBranch=stable\n%s\n' \
  "$REPO_URL" "$GH" "${REPO_URL%repo/}" "$GPGLINE" > "$SITE/webroost.flatpakrepo"
printf '[Flatpak Ref]\nTitle=WebRoost\nName=io.github.samschultzponsys.WebRoost\nBranch=stable\nUrl=%s\nSuggestRemoteName=webroost\nHomepage=https://github.com/%s\nIcon=%sicon.png\nRuntimeRepo=https://dl.flathub.org/repo/flathub.flatpakrepo\nIsRuntime=false\n%s\n' \
  "$REPO_URL" "$GH" "${REPO_URL%repo/}" "$GPGLINE" > "$SITE/webroost.flatpakref"
sed "s|@VERSION@|$V|g" "$ROOT/flatpak/site-index.html" > "$SITE/index.html"
touch "$SITE/.nojekyll"
