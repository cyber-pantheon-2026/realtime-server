import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { io as createClient } from 'socket.io-client';
import { createRealtimeServer } from '../src/server.js';

function emitAck(socket, event, payload = {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for ack on ${event}`)), 5000);
    socket.emit(event, payload, (res) => {
      clearTimeout(timer);
      resolve(res);
    });
  });
}

function waitEvent(socket, event) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Timeout waiting for event ${event}`)), 5000);
    socket.once(event, (data) => {
      clearTimeout(timer);
      resolve(data);
    });
  });
}

function connect(baseUrl, namespace, transport) {
  return new Promise((resolve, reject) => {
    const client = createClient(`${baseUrl}${namespace}`, {
      transports: [transport],
      forceNew: true,
      reconnection: false,
    });
    const timer = setTimeout(() => reject(new Error(`Connect timeout (${namespace}/${transport})`)), 5000);
    client.once('connect', () => {
      clearTimeout(timer);
      resolve(client);
    });
    client.once('connect_error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

describe('Cyber Pantheon Stateless Realtime Server', () => {
  let srv;
  let baseUrl;

  before(async () => {
    srv = createRealtimeServer({ port: 0, host: '127.0.0.1' });
    await new Promise((resolve) => srv.httpServer.listen(0, '127.0.0.1', resolve));
    const { port } = srv.httpServer.address();
    baseUrl = `http://127.0.0.1:${port}`;
  });

  after(async () => {
    await srv.close();
  });

  it('GET /health returns valid JSON status and namespace counters', async () => {
    const res = await fetch(`${baseUrl}/health`, {
      headers: { Origin: 'https://cyber-pantheon-2026.github.io' },
    });
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), 'https://cyber-pantheon-2026.github.io');
    const json = await res.json();
    assert.equal(json.ok, true);
    assert.equal(json.service, 'cyber-pantheon-realtime');
    assert.equal(typeof json.uptimeSec, 'number');
    assert.equal(typeof json.memoryMB.rss, 'number');
    assert.ok('/party' in json.namespaces);
    assert.ok('/classics' in json.namespaces);
    assert.ok('/survivors' in json.namespaces);
  });

  for (const transport of ['websocket', 'polling']) {
    it(`/party [${transport}]: create, quick_match, bot fill, dice sync, host migration, GC`, async () => {
      const c1 = await connect(baseUrl, '/party', transport);
      const c2 = await connect(baseUrl, '/party', transport);

      try {
        const created = await emitAck(c1, 'create_room', { playerName: 'Hajimi', characterId: 'gemini' });
        assert.equal(created.ok, true);
        assert.equal(created.room.seats.length, 4);
        assert.equal(created.room.seats[0].isBot, false);
        assert.equal(created.room.seats[1].isBot, true);

        const matched = await emitAck(c2, 'quick_match', { playerName: 'Claude', characterId: 'claude' });
        assert.equal(matched.ok, true);
        assert.equal(matched.created, false);
        assert.equal(matched.room.code, created.room.code);
        assert.equal(matched.seatIndex, 1);

        const dicePromise = waitEvent(c2, 'party:roll_dice');
        const diceAck = await emitAck(c1, 'party:roll_dice', { roll: 6 });
        assert.equal(diceAck.ok, true);
        const diceEvt = await dicePromise;
        assert.equal(diceEvt.payload.roll, 6);
        assert.equal(diceEvt.seatIndex, 0);

        // Host disconnect -> c2 becomes host
        const hostProm = waitEvent(c2, 'host_changed');
        c1.disconnect();
        const hostEvt = await hostProm;
        assert.equal(hostEvt.hostId, c2.id);

        // Last player disconnects -> room automatically garbage-collected
        c2.disconnect();
        await new Promise((r) => setTimeout(r, 80));
        assert.equal(srv.namespaces['/party'].store.size, 0);
      } finally {
        c1.close();
        c2.close();
      }
    });

    it(`/classics [${transport}]: per-gameId quick_match & board action sync`, async () => {
      const c1 = await connect(baseUrl, '/classics', transport);
      const c2 = await connect(baseUrl, '/classics', transport);

      try {
        const r1 = await emitAck(c1, 'create_room', { gameId: 'gomoku', playerName: 'P1', maxSeats: 2 });
        assert.equal(r1.ok, true);
        assert.equal(r1.room.gameId, 'gomoku');

        const r2 = await emitAck(c2, 'quick_match', { gameId: 'gomoku', playerName: 'P2' });
        assert.equal(r2.ok, true);
        assert.equal(r2.room.code, r1.room.code);

        const actProm = waitEvent(c2, 'classics:action');
        await emitAck(c1, 'classics:action', { x: 7, y: 7, stone: 'black' });
        const act = await actProm;
        assert.equal(act.gameId, 'gomoku');
        assert.equal(act.payload.x, 7);
      } finally {
        c1.close();
        c2.close();
      }
    });

    it(`/survivors [${transport}]: co-op seed sync, volatile pos & reliable boss_hp`, async () => {
      const c1 = await connect(baseUrl, '/survivors', transport);
      const c2 = await connect(baseUrl, '/survivors', transport);

      try {
        const r1 = await emitAck(c1, 'create_room', { playerName: 'Gemini', stageId: 'stage-2' });
        assert.equal(r1.ok, true);
        const r2 = await emitAck(c2, 'join_room', { code: r1.room.code, playerName: 'Dragon' });
        assert.equal(r2.ok, true);

        const startProm = waitEvent(c2, 'game_started');
        await emitAck(c1, 'start_game', { stageId: 'stage-2', seed: 424242 });
        const started = await startProm;
        assert.equal(started.seed, 424242);

        const posProm = waitEvent(c2, 'survivors:pos');
        c1.emit('survivors:pos', { x: 120, y: 240, facing: 1, hp: 100 });
        const pos = await posProm;
        assert.equal(pos.x, 120);
        assert.equal(pos.y, 240);

        const bossProm = waitEvent(c2, 'survivors:boss_hp');
        await emitAck(c1, 'survivors:boss_hp', { bossId: 'grok-mech', hp: 850, maxHp: 1000 });
        const boss = await bossProm;
        assert.equal(boss.payload.hp, 850);
      } finally {
        c1.close();
        c2.close();
      }
    });
  }
});
