#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
version=$(node -p "JSON.parse(require('fs').readFileSync('package.json','utf8')).version")
name="jety-harness-${version}"
output="$(pwd)/../${name}.zip"
checksum="${output}.sha256"
stage=$(mktemp -d)
trap 'rm -rf "$stage"' EXIT

npm run build >/dev/null
mkdir -p "$stage/$name"
tar \
  --exclude='./node_modules' \
  --exclude='./.jety' \
  --exclude='*/.jety' \
  --exclude='./.git' \
  --exclude='*.zip' \
  --exclude='*.sqlite' \
  --exclude='*.sqlite-wal' \
  --exclude='*.sqlite-shm' \
  --exclude='*.db' \
  --exclude='*.db-wal' \
  --exclude='*.db-shm' \
  -cf - . | tar -xf - -C "$stage/$name"
rm -f "$output" "$checksum"
(
  cd "$stage"
  zip -qr "$output" "$name"
)
sha256sum "$output" > "$checksum"
printf '%s\n%s\n' "$output" "$checksum"
