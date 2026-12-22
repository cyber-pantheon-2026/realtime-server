/**
 * Cyber Pantheon Realtime VPC Gateway (Cloudflare Workers)
 *
 * Exposes a free public `https://` + `wss://` endpoint on `*.workers.dev` and
 * transparently forwards HTTP (/health, /socket.io/* polling) and WebSocket
 * upgrades through Cloudflare Workers VPC (`env.REALTIME_VM`) to the private
 * GCP Free Tier e2-micro Socket.IO server on `http://127.0.0.1:80`.
 */

const ALLOWED_EXACT_ORIGINS = new Set([
  'https://cyber-pantheon-2026.github.io',
]);

function isAllowedOrigin(origin) {
  if (!origin) return false;
  if (ALLOWED_EXACT_ORIGINS.has(origin)) return true;
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
}

function buildCorsHeaders(origin, requestHeaders) {
  const headers = new Headers();
  if (origin && isAllowedOrigin(origin)) {
    headers.set('Access-Control-Allow-Origin', origin);
    headers.set('Access-Control-Allow-Credentials', 'true');
  } else if (!origin) {
    headers.set('Access-Control-Allow-Origin', '*');
  }
  headers.set('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  const reqAllowHeaders = requestHeaders.get('Access-Control-Request-Headers');
  headers.set(
    'Access-Control-Allow-Headers',
    reqAllowHeaders || 'Content-Type, Authorization, X-Requested-With'
  );
  headers.set('Access-Control-Max-Age', '86400');
  headers.set('Vary', 'Origin');
  return headers;
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get('Origin') || '';

    // 1. CORS Preflight
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: buildCorsHeaders(origin, request.headers),
      });
    }

    if (!env.REALTIME_VM || typeof env.REALTIME_VM.fetch !== 'function') {
      return new Response(
        JSON.stringify({ ok: false, error: 'REALTIME_VM VPC binding is not configured' }),
        {
          status: 503,
          headers: {
            'Content-Type': 'application/json',
            ...Object.fromEntries(buildCorsHeaders(origin, request.headers)),
          },
        }
      );
    }

    // 2. Rewrite public *.workers.dev URL to private VPC target (Port 80 enforced by VPC Service)
    const incomingUrl = new URL(request.url);
    const targetUrl = `http://127.0.0.1${incomingUrl.pathname}${incomingUrl.search}`;

    // Preserve method, headers (including Upgrade: websocket, Sec-WebSocket-*), and body
    const upstreamReq = new Request(targetUrl, request);
    const isWebSocket = (request.headers.get('Upgrade') || '').toLowerCase() === 'websocket';

    try {
      const upstreamResp = await env.REALTIME_VM.fetch(upstreamReq);

      // CRITICAL: Return 101 Switching Protocols directly so the WebSocket handle stays intact
      if (isWebSocket || upstreamResp.status === 101) {
        return upstreamResp;
      }

      // 3. Attach authoritative CORS headers on HTTP responses (GET /health, Socket.IO polling)
      const respHeaders = new Headers(upstreamResp.headers);
      if (origin && isAllowedOrigin(origin)) {
        respHeaders.set('Access-Control-Allow-Origin', origin);
        respHeaders.set('Access-Control-Allow-Credentials', 'true');
        respHeaders.set('Vary', 'Origin');
      } else if (!origin && !respHeaders.has('Access-Control-Allow-Origin')) {
        respHeaders.set('Access-Control-Allow-Origin', '*');
      }

      return new Response(upstreamResp.body, {
        status: upstreamResp.status,
        statusText: upstreamResp.statusText,
        headers: respHeaders,
      });
    } catch (err) {
      return new Response(
        JSON.stringify({
          ok: false,
          error: 'Upstream VPC gateway error',
          detail: err instanceof Error ? err.message : String(err),
        }),
        {
          status: 502,
          headers: {
            'Content-Type': 'application/json',
            ...Object.fromEntries(buildCorsHeaders(origin, request.headers)),
          },
        }
      );
    }
  },
};

