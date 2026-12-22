#!/usr/bin/env bash
# ==============================================================================
# Cyber Pantheon Stateless Socket.IO Realtime Server — One-Line GCP VM Installer
# Target OS: Debian 13 (trixie) / Debian 12 (bookworm) on GCP Free Tier e2-micro
#
# Usage:
#   curl -fsSL https://raw.githubusercontent.com/cyber-pantheon-2026/realtime-server/main/install_vm.sh | sudo bash
# ==============================================================================
set -euo pipefail

REPO_URL="${REPO_URL:-https://github.com/cyber-pantheon-2026/realtime-server.git}"
INSTALL_DIR="${INSTALL_DIR:-/opt/cyber-pantheon-realtime}"
SERVICE_USER="${SERVICE_USER:-cp-realtime}"
SERVICE_NAME="cyber-pantheon-realtime.service"

if [[ "$(id -u)" -ne 0 ]]; then
  echo "❌ Please run with sudo: curl -fsSL https://raw.githubusercontent.com/cyber-pantheon-2026/realtime-server/main/install_vm.sh | sudo bash" >&2
  exit 1
fi

echo "▶ [1/5] Installing prerequisites (git, curl, ca-certificates)..."
export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq git curl ca-certificates gnupg

echo "▶ [2/5] Ensuring Node.js 22 LTS is installed..."
NEED_NODE=1
if command -v node >/dev/null 2>&1; then
  NODE_MAJOR="$(node -v | sed -E 's/^v([0-9]+).*/\1/')"
  if [[ "$NODE_MAJOR" -ge 22 ]]; then
    NEED_NODE=0
    echo "✅ Found Node.js $(node -v)"
  fi
fi

if [[ "$NEED_NODE" -eq 1 ]]; then
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -y -qq nodejs
  echo "✅ Installed Node.js $(node -v)"
fi

echo "▶ [3/5] Creating system user & syncing repository at $INSTALL_DIR..."
if ! id -u "$SERVICE_USER" >/dev/null 2>&1; then
  useradd --system --no-create-home --shell /usr/sbin/nologin "$SERVICE_USER"
fi

if [[ -d "$INSTALL_DIR/.git" ]]; then
  git -C "$INSTALL_DIR" fetch --quiet origin main
  git -C "$INSTALL_DIR" reset --hard origin/main
else
  rm -rf "$INSTALL_DIR"
  git clone --depth 1 "$REPO_URL" "$INSTALL_DIR"
fi

echo "▶ [4/5] Installing production dependencies (vm-server)..."
cd "$INSTALL_DIR/vm-server"
npm ci --omit=dev --no-audit --no-fund
chown -R "$SERVICE_USER:$SERVICE_USER" "$INSTALL_DIR"

echo "▶ [5/5] Installing & starting systemd service ($SERVICE_NAME on Port 80)..."
cp "$INSTALL_DIR/vm-server/$SERVICE_NAME" "/etc/systemd/system/$SERVICE_NAME"
systemctl daemon-reload
systemctl enable "$SERVICE_NAME"
systemctl restart "$SERVICE_NAME"

# Wait up to 10s for http://127.0.0.1/health
echo "▶ Verifying http://127.0.0.1/health ..."
for i in $(seq 1 10); do
  if RESP="$(curl -fsS http://127.0.0.1/health 2>/dev/null)"; then
    echo ""
    echo "✅ Cyber Pantheon Realtime Server is ONLINE on Port 80!"
    echo "   Health: $RESP"
    exit 0
  fi
  sleep 1
done

echo "❌ Health check failed! Showing recent logs:" >&2
journalctl -u "$SERVICE_NAME" -n 30 --no-pager >&2
exit 1

