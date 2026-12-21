import { RoomStore } from '../roomStore.js';

function reply(cb, payload) {
  if (typeof cb === 'function') cb(payload);
}

/**
 * `/survivors` namespace — Pantheon Survivors (2-4 player co-op)
 * Room codes, quick_match, stage + RNG seed sync, high-frequency `volatile` position/facing
 * updates, plus reliable skill, boss HP, and revive broadcasts.
 */
export function registerSurvivorsNamespace(io) {
  const nsp = io.of('/survivors');
  const store = new RoomStore('/survivors', { defaultMaxSeats: 4, fillWithBots: false });

  nsp.on('connection', (socket) => {
    const emitRoom = (room) => {
      nsp.to(room.code).emit('room_state', store.serialize(room));
    };

    const detachCurrent = () => {
      const prev = store.leaveRoom(socket.id, { immediate: true });
      if (!prev) return;
      socket.leave(prev.room.code);
      if (!prev.deleted) {
        if (prev.hostChanged) {
          nsp.to(prev.room.code).emit('host_changed', { hostId: prev.room.hostId });
        }
        emitRoom(prev.room);
      }
    };

    socket.on('create_room', (opts = {}, cb) => {
      try {
        detachCurrent();
        const maxSeats = Math.max(2, Math.min(4, Number(opts.maxSeats) || 4));
        const room = store.createRoom({
          hostSocketId: socket.id,
          playerName: opts.playerName,
          characterId: opts.characterId || 'gemini',
          maxSeats,
          isPublic: opts.isPublic ?? true,
          meta: { stageId: String(opts.stageId || 'stage-1').slice(0, 48) },
        });
        socket.join(room.code);
        const serialized = store.serialize(room);
        reply(cb, { ok: true, room: serialized, seatIndex: 0 });
        emitRoom(room);
      } catch (err) {
        reply(cb, { ok: false, error: err.message });
      }
    });

    socket.on('join_room', (opts = {}, cb) => {
      try {
        detachCurrent();
        const { room, seat } = store.joinRoom(opts.code, {
          socketId: socket.id,
          playerName: opts.playerName,
          characterId: opts.characterId || 'claude',
        });
        socket.join(room.code);
        const serialized = store.serialize(room);
        reply(cb, { ok: true, room: serialized, seatIndex: seat.seatIndex });
        emitRoom(room);
      } catch (err) {
        reply(cb, { ok: false, error: err.message });
      }
    });

    socket.on('quick_match', (opts = {}, cb) => {
      try {
        detachCurrent();
        const open = store.findOpenPublicRoom();
        if (open) {
          const { room, seat } = store.joinRoom(open.code, {
            socketId: socket.id,
            playerName: opts.playerName,
            characterId: opts.characterId || 'claude',
          });
          socket.join(room.code);
          const serialized = store.serialize(room);
          reply(cb, { ok: true, room: serialized, seatIndex: seat.seatIndex, created: false });
          emitRoom(room);
          return;
        }
        const room = store.createRoom({
          hostSocketId: socket.id,
          playerName: opts.playerName,
          characterId: opts.characterId || 'gemini',
          maxSeats: 4,
          isPublic: true,
          meta: { stageId: String(opts.stageId || 'stage-1').slice(0, 48) },
        });
        socket.join(room.code);
        const serialized = store.serialize(room);
        reply(cb, { ok: true, room: serialized, seatIndex: 0, created: true });
        emitRoom(room);
      } catch (err) {
        reply(cb, { ok: false, error: err.message });
      }
    });

    socket.on('select_character', (opts = {}, cb) => {
      const room = store.getRoomBySocket(socket.id);
      if (!room) return reply(cb, { ok: false, error: 'NOT_IN_ROOM' });
      const seat = room.seats.find((s) => s.socketId === socket.id);
      if (!seat) return reply(cb, { ok: false, error: 'SEAT_NOT_FOUND' });
      seat.characterId = opts.characterId ? String(opts.characterId).slice(0, 40) : seat.characterId;
      if (typeof opts.ready === 'boolean') seat.ready = opts.ready;
      room.updatedAt = Date.now();
      reply(cb, { ok: true, seatIndex: seat.seatIndex, characterId: seat.characterId });
      emitRoom(room);
    });

    socket.on('start_game', (opts = {}, cb) => {
      const room = store.getRoomBySocket(socket.id);
      if (!room) return reply(cb, { ok: false, error: 'NOT_IN_ROOM' });
      if (room.hostId !== socket.id) return reply(cb, { ok: false, error: 'HOST_ONLY' });
      room.status = 'playing';
      if (opts.stageId) room.meta.stageId = String(opts.stageId).slice(0, 48);
      if (opts.seed !== undefined) room.seed = Number(opts.seed) || room.seed;
      room.updatedAt = Date.now();
      const serialized = store.serialize(room);
      reply(cb, { ok: true, room: serialized });
      nsp.to(room.code).emit('game_started', {
        room: serialized,
        stageId: room.meta.stageId,
        seed: room.seed,
      });
      emitRoom(room);
    });

    // High-frequency player position/facing: volatile broadcast (no head-of-line queuing)
    socket.on('survivors:pos', (payload = {}) => {
      const room = store.getRoomBySocket(socket.id);
      if (!room) return;
      room.updatedAt = Date.now();
      socket.to(room.code).volatile.emit('survivors:pos', {
        from: socket.id,
        x: Number(payload.x) || 0,
        y: Number(payload.y) || 0,
        vx: Number(payload.vx) || 0,
        vy: Number(payload.vy) || 0,
        facing: Number(payload.facing) || 0,
        hp: payload.hp,
        ts: Date.now(),
      });
    });

    // Reliable co-op gameplay events (skills, boss HP, revive, stage sync)
    for (const evt of ['survivors:skill', 'survivors:boss_hp', 'survivors:revive', 'survivors:stage_sync']) {
      socket.on(evt, (payload = {}, cb) => {
        const room = store.getRoomBySocket(socket.id);
        if (!room) return reply(cb, { ok: false, error: 'NOT_IN_ROOM' });
        room.updatedAt = Date.now();
        socket.to(room.code).emit(evt, {
          from: socket.id,
          payload,
          ts: Date.now(),
        });
        reply(cb, { ok: true });
      });
    }

    socket.on('leave_room', (_opts, cb) => {
      detachCurrent();
      reply(cb, { ok: true });
    });

    socket.on('disconnect', () => {
      detachCurrent();
    });
  });

  return { nsp, store };
}
