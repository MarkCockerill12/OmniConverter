#!/usr/bin/env bash
# Removes omni-dl from the laptop completely. Leaves ffmpeg/cloudflared
# packages installed (harmless); remove them with apt if wanted.
set -euo pipefail
[ "$(id -u)" -eq 0 ] || { echo "Run with sudo." >&2; exit 1; }
systemctl disable --now omni-dl-update.timer cloudflared-omni.service omni-dl.service omni-dl.socket 2>/dev/null || true
rm -f /etc/systemd/system/{omni-dl.socket,omni-dl.service,cloudflared-omni.service,omni-dl-update.service,omni-dl-update.timer}
systemctl daemon-reload
nft delete table inet omni_tunnel 2>/dev/null || true
rm -rf /opt/omni-dl /etc/omni-dl /var/cache/omni-dl /var/cache/omni-dl-update
userdel omni-dl 2>/dev/null || true
userdel omni-tunnel 2>/dev/null || true
echo "omni-dl removed."
