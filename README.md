# ⚡ Cyber Pantheon Realtime Server

Zero-cost multiplayer realtime infrastructure for **Cyber Pantheon** web games (`Pantheon Party 3D`, `Pantheon Classics`, `Pantheon Survivors`), built on:

- **Cloudflare Workers VPC Gateway** (`cf-vpc-gateway/`): Public `https://` + `wss://` endpoint on free `*.workers.dev`, routing privately over Cloudflare Tunnel (`cyber_pantheon`) to the GCP VM with zero public VM firewall ports opened.
- **GCP Free Tier VM (`e2-micro`, 1 GB RAM, Debian 13 `trixie`)** (`vm-server/`): Stateless in-memory **Node.js 22 LTS + Socket.IO v4** server bound securely to `0.0.0.0:80` via non-root `systemd` (`CAP_NET_BIND_SERVICE`, `--max-old-space-size=512`, `MemoryMax=700M`).

---

## 🏗️ Architecture

```text
Browser (https://cyber-pantheon-2026.github.io/*)
   │  HTTPS (/health, /socket.io/* polling) & WSS (Upgrade: websocket)
   ▼
Cloudflare Worker: cyber-pantheon-realtime.<subdomain>.workers.dev
   │  env.REALTIME_VM.fetch()  (Workers VPC Service: 01a297d8-8ddf-7c93-9de7-b749901c23f6)
   ▼
Cloudflare Tunnel: cyber_pantheon (outbound-only from GCP VM; external HTTP/HTTPS ports closed)
   ▼
GCP e2-micro (127.0.0.1:80): Node.js 22 + Socket.IO v4 (Stateless RAM Map)
   ├── /party      (Pantheon Party 3D — 4-seat rooms, AI bot fill, dice/cards/roulette/events)
   ├── /classics   (Pantheon Classics — 24 games via gameId, 1-4 seats, AI fill, board sync)
   └── /survivors  (Pantheon Survivors — 2-4 co-op, seed sync, volatile pos + reliable skills/boss/revive)
```

---

## 🚀 Quick Deployment

### 1. GCP Free Tier VM (One-Line Install / Update)
Run this single command inside your GCP Debian 13 (`trixie`) SSH terminal:

```bash
curl -fsSL https://raw.githubusercontent.com/cyber-pantheon-2026/realtime-server/main/install_vm.sh | sudo bash
```

It automatically installs Node.js 22 LTS, clones `/opt/cyber-pantheon-realtime`, installs production dependencies, starts `cyber-pantheon-realtime.service` on Port `80` as non-root `cp-realtime`, and verifies `http://127.0.0.1/health`.

### 2. Cloudflare Workers VPC Gateway Deploy
From your local machine (or any authenticated Wrangler shell):

```bash
cd cf-vpc-gateway
npm install
npx wrangler login
npx wrangler deploy
```

Wrangler prints your live `https://cyber-pantheon-realtime.<your-subdomain>.workers.dev` URL! Verify with:

```bash
curl https://cyber-pantheon-realtime.<your-subdomain>.workers.dev/health
```

---

## 🎮 Socket.IO Namespace Contract (for Frontend / Game Dev)

All namespaces share standard room events with acknowledgement callbacks:
- `create_room(opts, cb)` → `{ ok, room, seatIndex }`
- `join_room({ code, playerName, characterId }, cb)` → `{ ok, room, seatIndex }`
- `quick_match({ playerName, characterId, gameId? }, cb)` → `{ ok, room, seatIndex, created }`
- `select_character({ characterId, ready? }, cb)` / `set_ready({ ready }, cb)`
- `start_game({ seed?, stageId? }, cb)` (host only) → broadcasts `game_started`
- `leave_room(_, cb)` → broadcasts `room_state` & `host_changed` (deletes room when 0 humans remain)

Namespace-specific gameplay events:
- **`/party`**: `party:roll_dice`, `party:use_card`, `party:roulette`, `party:event`, `party:turn_end`, `party:state_sync`
- **`/classics`**: `classics:action`, `classics:board_sync`, `classics:rematch`
- **`/survivors`**: `survivors:pos` (`volatile` broadcast), `survivors:skill`, `survivors:boss_hp`, `survivors:revive`, `survivors:stage_sync`

---

## 🧪 Local Testing

```bash
cd vm-server
npm install
npm test
```

