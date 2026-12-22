import http from 'node:http';
import { Server } from 'socket.io';
import { CONFIG } from './config.js';
import { registerPartyNamespace } from './namespaces/party.js';
import { registerClassicsNamespace } from './namespaces/classics.js';
import { registerSurvivorsNamespace } from './namespaces/survivors.js';

export function createRealtimeServer(overrides = {}) {
  const startedAt = Date.now();
  const cfg = { ...CONFIG, ...overrides };

  let namespaces = {};

  const httpServer = http.createServer((req, res) => {
    const origin = req.headers.origin || '';
    const url = new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);

    if (origin && cfg.isAllowedOrigin(origin)) {
      res.setHeader('Access-Control-Allow-Origin', origin);
      res.setHeader('Access-Control-Allow-Credentials', 'true');
      res.setHeader('Vary', 'Origin');
    } else if (!origin) {
      res.setHeader('Access-Control-Allow-Origin', '*');
    }

    if (req.method === 'OPTIONS') {
      res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
      res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Requested-With');
      res.writeHead(204);
      res.end();
      return;
    }

    if (req.method === 'GET' && (url.pathname === '/health' || url.pathname === '/')) {
      const mem = process.memoryUsage();
      const nsSummary = {};
      let totalRooms = 0;
      let totalSockets = 0;
      for (const [name, entry] of Object.entries(namespaces)) {
        const rooms = entry.store.size;
        const sockets = entry.nsp.sockets.size;
        nsSummary[name] = { rooms, sockets };
        totalRooms += rooms;
        totalSockets += sockets;
      }
      const body = JSON.stringify({
        ok: true,
        service: cfg.serviceName,
        uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
        memoryMB: {
          rss: Math.round(mem.rss / 1024 / 1024),
          heapUsed: Math.round(mem.heapUsed / 1024 / 1024),
        },
        totalRooms,
        totalSockets,
        namespaces: nsSummary,
      });
      res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(body);
      return;
    }

    // Let Socket.IO handle /socket.io/*; return 404 for unknown paths
    if (!url.pathname.startsWith('/socket.io/')) {
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, error: 'NOT_FOUND' }));
    }
  });

  const io = new Server(httpServer, {
    transports: ['websocket', 'polling'],
    maxHttpBufferSize: cfg.maxHttpBufferSize,
    pingInterval: cfg.pingIntervalMs,
    pingTimeout: cfg.pingTimeoutMs,
    cors: {
      origin: (origin, callback) => {
        if (cfg.isAllowedOrigin(origin)) return callback(null, true);
        return callback(new Error('ORIGIN_NOT_ALLOWED'));
      },
      methods: ['GET', 'POST'],
      credentials: true,
    },
  });

  // Global connection cap for 1 GB RAM e2-micro protection
  io.engine.on('connection_error', () => {});
  const enforceConnectionCap = (socket, next) => {
    const active = io.engine.clientsCount || 0;
    if (active > cfg.maxTotalSockets) {
      return next(new Error('SERVER_CAPACITY_REACHED'));
    }
    return next();
  };

  const party = registerPartyNamespace(io);
  const classics = registerClassicsNamespace(io);
  const survivors = registerSurvivorsNamespace(io);
  namespaces = { '/party': party, '/classics': classics, '/survivors': survivors };

  for (const { nsp } of Object.values(namespaces)) {
    nsp.use(enforceConnectionCap);
  }

  const gcTimer = setInterval(() => {
    const now = Date.now();
    for (const { store } of Object.values(namespaces)) {
      store.sweepExpired(now);
    }
  }, cfg.gcIntervalMs);
  gcTimer.unref?.();

  async function close() {
    clearInterval(gcTimer);
    await new Promise((resolve) => io.close(() => resolve()));
  }

  return { httpServer, io, namespaces, close };
}

// Direct CLI start
const isMain = process.argv[1] && new URL(`file://${process.argv[1]}`).href === import.meta.url;
if (isMain) {
  const { httpServer, close } = createRealtimeServer();
  httpServer.listen(CONFIG.port, CONFIG.host, () => {
    console.log(
      JSON.stringify({
        event: 'server_started',
        service: CONFIG.serviceName,
        host: CONFIG.host,
        port: CONFIG.port,
      })
    );
  });

  const shutdown = async (signal) => {
    console.log(JSON.stringify({ event: 'server_stopping', signal }));
    await close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
}

