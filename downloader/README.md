# Omni download server

```
browser ──> omni-dl Worker (workers.dev) ──Workers VPC──> Cloudflare Tunnel ──> laptop 127.0.0.1:8787 ──> yt-dlp + ffmpeg
```

- `server/`: Go service (`omni-dl`). `POST /extract` lists download options; `POST /jobs` starts a
  download; `GET /jobs/{id}` reports progress; `GET /jobs/{id}/file` serves the result;
  `DELETE /jobs/{id}` cancels it. Clients choose from a fixed menu of options and never pass
  yt-dlp flags. Every request needs the `X-Omni-Key` header, which only the Worker has.
- `gateway/`: the Worker. It requires a signed-in visitor on every API call, allows browser calls only from the site's own origins, rate-limits each
  visitor, adds the key and the visitor's IP, and streams files through without buffering them.
- `deploy/`: units and the install script for the laptop (`hyperlaptopserver`, Debian 13).

## Limits (`/etc/omni-dl/omni-dl.env`)

| Setting | Default | Meaning |
| --- | --- | --- |
| `OMNI_MAX_JOBS` | 2 | downloads running at once (all visitors) |
| `OMNI_MAX_JOBS_PER_IP` | 1 | downloads running at once per visitor |
| `OMNI_MAX_FILE_MB` | 4096 | largest file |
| `OMNI_MAX_DURATION_MIN` | 360 | longest video; live streams are refused |
| `OMNI_MIN_FREE_GB` | 25 | no new jobs below this much free disk; a running job is stopped below half of it |
| `OMNI_JOB_TTL_MIN` | 30 | finished files are deleted after this |

## Sharing the laptop with the trading bot

- **CPU, IO and memory:** `CPUWeight=20` and `IOWeight=20`. Docker containers default to 100,
  so under contention the bot gets five times the share. `CPUQuota=400%` caps the service at
  half the threads. `MemoryMax=3G` caps memory, and `OOMScoreAdjust=900` means the kernel
  kills this service first if memory runs out.
- **Network, kernel-enforced:** `IPAddressDeny` covers yt-dlp, ffmpeg, deno and every redirect.
  They can reach only the public internet: not localhost (FreqUI :9870, Docker API), the LAN,
  the router, Tailscale peers or Docker networks. DNS goes to 1.1.1.1 for that reason.
- **Tunnel fence:** an nftables rule lets the tunnel user (`omni-tunnel`) reach only
  `127.0.0.1:8787` locally. Even a wrong VPC service in the Cloudflare account can't reach SSH or FreqUI.
- **Files:** separate system users, `ProtectHome=yes` (the bot lives in `/home`), and no
  access to the Docker socket. Downloads live in `/var/cache/omni-dl` and are wiped on restart.
- **Ports:** 8787 on loopback only. The bot uses 9870.

## Install / update

From the dev machine:

```bash
cd downloader/server && CGO_ENABLED=0 go build -trimpath -ldflags="-s -w" -o /tmp/omni-dl .
scp /tmp/omni-dl ../deploy/* laptop:omni-dl-setup/
# first install only, also copy gateway.key and tunnel.token (see below)
ssh -t laptop sudo bash omni-dl-setup/install.sh
```

The first install needs the two secrets in `omni-dl-setup/`. The script moves them into
`/etc/omni-dl` (root-only, mode 0600) and deletes the copies.

- `gateway.key`: random string, also stored as the Worker secret (`wrangler secret put OMNI_KEY`).
- `tunnel.token`: `GET /accounts/{acct}/cfd_tunnel/33eb6870-ee17-492f-ae8b-137920006872/token`.

Cloudflare resources: tunnel `omni-dl` (`33eb6870-…`), VPC service `omni-dl`
(`01a1f12e-29c8-7a70-a35b-1ac9e0e3b71f`, http 127.0.0.1:8787), Worker `omni-dl`.
Deploy the Worker with `cd gateway && wrangler deploy`.

yt-dlp and deno update themselves daily (`omni-dl-update.timer`). Running downloads are not
interrupted.

Remove everything: `sudo bash ~/omni-dl-setup/uninstall.sh`.

## Password
The downloader page asks for a password, which only the Worker knows (secret `ACCESS_KEY`; without
it every call is refused). `POST /auth` checks it, rate limited, and returns a token valid for 90
days. Every other call needs that token, except the finished-file link (unguessable job id).
To set or change it: `cd gateway && wrangler secret put ACCESS_KEY`. All devices then sign in again.
Use several random words: guessing is slowed, not impossible.

## Operating

```bash
systemctl status omni-dl cloudflared-omni
journalctl -u omni-dl -f
sudo systemctl start omni-dl-update     # update yt-dlp now
```
