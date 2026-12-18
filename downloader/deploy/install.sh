#!/usr/bin/env bash
# Installs omni-dl on the Debian laptop. Run from the setup folder:
#   sudo bash ~/omni-dl-setup/install.sh
# Expects next to it: omni-dl (binary), the unit files, gateway.key, tunnel.token.
# Safe to re-run (updates binaries and units in place).
set -euo pipefail

here="$(cd "$(dirname "$0")" && pwd)"
[ "$(id -u)" -eq 0 ] || { echo "Run with sudo." >&2; exit 1; }
step() { printf '\n== %s\n' "$*"; }

step "Packages (ffmpeg, nftables, cloudflared)"
apt-get update -qq
DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ffmpeg nftables curl ca-certificates python3 >/dev/null
if ! command -v cloudflared >/dev/null; then
  install -d -m 0755 /usr/share/keyrings
  curl -fsSL https://pkg.cloudflare.com/cloudflare-public-v2.gpg -o /usr/share/keyrings/cloudflare-public-v2.gpg
  echo "deb [signed-by=/usr/share/keyrings/cloudflare-public-v2.gpg] https://pkg.cloudflare.com/cloudflared any main" \
    > /etc/apt/sources.list.d/cloudflared.list
  apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq cloudflared >/dev/null
fi
cloudflared --version

step "Service users"
id omni-dl >/dev/null 2>&1 || useradd --system --home-dir /var/cache/omni-dl --no-create-home --shell /usr/sbin/nologin omni-dl
id omni-tunnel >/dev/null 2>&1 || useradd --system --home-dir /nonexistent --no-create-home --shell /usr/sbin/nologin omni-tunnel

step "Binaries (/opt/omni-dl)"
install -d -m 0755 /opt/omni-dl /opt/omni-dl/bin
install -m 0755 "$here/omni-dl" /opt/omni-dl/omni-dl
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
if [ ! -x /opt/omni-dl/bin/yt-dlp ]; then
  curl -fsSL -o "$tmp/yt-dlp_linux" https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp_linux
  curl -fsSL -o "$tmp/SUMS" https://github.com/yt-dlp/yt-dlp/releases/latest/download/SHA2-256SUMS
  (cd "$tmp" && grep ' yt-dlp_linux$' SUMS | sha256sum -c -)
  install -m 0755 "$tmp/yt-dlp_linux" /opt/omni-dl/bin/yt-dlp
fi
if [ ! -x /opt/omni-dl/bin/deno ]; then
  zip=deno-x86_64-unknown-linux-gnu.zip
  curl -fsSL -o "$tmp/$zip" "https://github.com/denoland/deno/releases/latest/download/$zip"
  curl -fsSL -o "$tmp/$zip.sha256sum" "https://github.com/denoland/deno/releases/latest/download/$zip.sha256sum"
  (cd "$tmp" && echo "$(grep -oE '[0-9a-f]{64}' "$zip.sha256sum" | head -1)  $zip" | sha256sum -c -)
  python3 -I -m zipfile -e "$tmp/$zip" "$tmp/deno-x"
  install -m 0755 "$tmp/deno-x/deno" /opt/omni-dl/bin/deno
fi
echo "yt-dlp $(/opt/omni-dl/bin/yt-dlp --version) | $(/opt/omni-dl/bin/deno --version | head -1) | $(ffmpeg -version | head -1 | cut -d' ' -f1-3)"

step "Config (/etc/omni-dl)"
install -d -m 0755 /etc/omni-dl
install -m 0644 "$here/resolv.conf" /etc/omni-dl/resolv.conf
install -m 0644 "$here/tunnel.nft" /etc/omni-dl/tunnel.nft
umask 077
if [ -s "$here/gateway.key" ]; then
  cat > /etc/omni-dl/omni-dl.env <<EOF
OMNI_GATEWAY_KEY=$(tr -d '\n' < "$here/gateway.key")
OMNI_YTDLP=/opt/omni-dl/bin/yt-dlp
OMNI_DENO=/opt/omni-dl/bin/deno
OMNI_FFMPEG=/usr/bin/ffmpeg
OMNI_WORKDIR=/var/cache/omni-dl
OMNI_MAX_JOBS=2
OMNI_MAX_JOBS_PER_IP=1
OMNI_MAX_FILE_MB=4096
OMNI_MIN_FREE_GB=25
EOF
fi
if [ -s "$here/tunnel.token" ]; then
  printf 'TUNNEL_TOKEN=%s\n' "$(tr -d '\n' < "$here/tunnel.token")" > /etc/omni-dl/tunnel.env
fi
umask 022
chmod 600 /etc/omni-dl/omni-dl.env /etc/omni-dl/tunnel.env
nft -c -f /etc/omni-dl/tunnel.nft

step "systemd units"
for u in omni-dl.socket omni-dl.service cloudflared-omni.service omni-dl-update.service omni-dl-update.timer; do
  install -m 0644 "$here/$u" "/etc/systemd/system/$u"
done
systemctl daemon-reload
systemctl enable --now omni-dl.socket omni-dl-update.timer
systemctl enable omni-dl.service cloudflared-omni.service
systemctl restart omni-dl.service cloudflared-omni.service

step "Self-test"
sleep 3
for u in omni-dl.socket omni-dl.service cloudflared-omni.service omni-dl-update.timer; do
  printf '%-28s %s\n' "$u" "$(systemctl is-active "$u")"
done
key="$(grep -oP '^OMNI_GATEWAY_KEY=\K.*' /etc/omni-dl/omni-dl.env)"
echo "health: $(curl -s -H "X-Omni-Key: $key" http://127.0.0.1:8787/health)"
journalctl -u cloudflared-omni -n 5 --no-pager -o cat | grep -iE 'registered|error' || true

# Secrets now live only in /etc/omni-dl (root, 0600).
rm -f "$here/gateway.key" "$here/tunnel.token"
echo
echo "Done. Uninstall any time with: sudo bash $here/uninstall.sh"
