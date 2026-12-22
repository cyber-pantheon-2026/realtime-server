/**
 * Runtime configuration tuned for GCP Free Tier e2-micro (1 GB RAM, 0.25-2 vCPU).
 */

export const CONFIG = {
  serviceName: 'cyber-pantheon-realtime',
  host: process.env.HOST || '0.0.0.0',
  port: Number(process.env.PORT ?? 80),

  // Memory & safety guardrails for 1 GB RAM VM
  maxHttpBufferSize: Number(process.env.MAX_HTTP_BUFFER_SIZE ?? 64 * 1024), // 64 KB
  maxRoomsPerNamespace: Number(process.env.MAX_ROOMS_PER_NS ?? 150),
  maxTotalSockets: Number(process.env.MAX_TOTAL_SOCKETS ?? 600),
  idleRoomTtlMs: Number(process.env.IDLE_ROOM_TTL_MS ?? 15 * 60 * 1000), // 15 min
  disconnectGraceMs: Number(process.env.DISCONNECT_GRACE_MS ?? 15 * 1000), // 15s reconnect grace
  gcIntervalMs: Number(process.env.GC_INTERVAL_MS ?? 30 * 1000), // 30s sweep

  // Socket.IO heartbeat tuning
  pingIntervalMs: 25_000,
  pingTimeoutMs: 20_000,

  // Allowed browser origins
  isAllowedOrigin(origin) {
    if (!origin) return true;
    if (origin === 'https://cyber-pantheon-2026.github.io') return true;
    if (/^https:\/\/[a-z0-9-]+\.workers\.dev$/i.test(origin)) return true;
    if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) return true;
    return false;
  },
};

