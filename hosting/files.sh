#!/usr/bin/env bash
# Collects the files to host. Usage: hosting/files.sh <output folder>
set -euo pipefail
unset CDPATH
out=$1; version=0.12.6
mkdir -p "$out"
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT

# npm checks each download against the registry's checksum.
for kind in single:core threaded:core-mt; do
  to="$out/ffmpeg/$version/${kind%%:*}"
  [ -s "$to/ffmpeg-core.wasm.gz" ] && continue
  mkdir -p "$to" "$tmp/${kind##*:}"
  file=$(npm pack --silent --pack-destination "$tmp" "@ffmpeg/${kind##*:}@$version")
  tar -xzf "$tmp/$file" -C "$tmp/${kind##*:}"
  cp "$tmp/${kind##*:}"/package/dist/umd/*.js "$to/"
  # Cloudflare takes files up to 25 MB; the page unpacks this itself.
  gzip -9nc "$tmp/${kind##*:}/package/dist/umd/ffmpeg-core.wasm" > "$to/ffmpeg-core.wasm.gz"
done

# The families that stand in for the usual proprietary fonts (METRIC_TWINS in
# pdf-faces.ts), unpacked from WOFF to the TTF a PDF needs.
fonts=5.2.5
for id in arimo tinos cousine carlito caladea gelasio; do
  mkdir -p "$out/fonts/$id" "$tmp/$id"
  file=$(npm pack --silent --pack-destination "$tmp" "@fontsource/$id@^$fonts")
  tar -xzf "$tmp/$file" -C "$tmp/$id"
  cp "$tmp/$id/package/LICENSE" "$out/fonts/$id/LICENSE.txt"
done
uv run --quiet --no-project --with fonttools==4.60.1 python - "$tmp" "$out/fonts" <<'PY'
import pathlib, re, sys
from fontTools.ttLib import TTFont
tmp, out = map(pathlib.Path, sys.argv[1:])
name = re.compile(r"(.+?)-((?:latin|latin-ext|cyrillic|greek|vietnamese)-\d00-(?:normal|italic))\.woff$")
for folder in sorted(p for p in out.iterdir() if p.is_dir()):
    made = 0
    for source in (tmp / folder.name / "package" / "files").glob("*.woff"):
        match = name.match(source.name)
        if not match or match[1] != folder.name:
            continue
        font = TTFont(source)
        font.flavor = None
        font.save(folder / f"{match[2]}.ttf")
        made += 1
    if not made:
        sys.exit(f"No fonts found for {folder.name}")
    print(f"{folder.name}: {made} fonts")
PY

cat > "$out/_headers" <<'H'
/*
  Access-Control-Allow-Origin: *
  Cross-Origin-Resource-Policy: cross-origin
  X-Content-Type-Options: nosniff
  Cache-Control: public, max-age=31536000, immutable
H
du -sh "$out"
