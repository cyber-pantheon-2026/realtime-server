import { RoomStore } from '../roomStore.js';

function reply(cb, payload) {
  if (typeof cb === 'function') cb(payload);
}

/**
 * `/classics` namespace — Pantheon Classics (24 classic mini-games via `gameId`)
 * Supports 1-4 seats, room codes, per-gameId quick_match, AI bot fill, and action/board state sync.
 */
export function registerClassicsNamespace(io) {
  const nsp = io.of('/classics');
  const store = new RoomStore('/classics', { defaultMaxSeats: 2, fillWithBots: true });

  nsp.on('connection', (socket) => {
    const emitRoom = (room) => {
      nsp.to(room.code).emit('room_state', store.serialize(room));
    };

    const detachCurrent = (immediate = true) => {
      const prev = store.leaveRoom(socket.id, { immediate });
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
        detachCurrent(true);
        const gameId = String(opts.gameId || 'gomoku').slice(0, 48);
        const maxSeats = Math.max(1, Math.min(4, Number(opts.maxSeats) || 2));
        const room = store.createRoom({
          hostSocketId: socket.id,
          playerName: opts.playerName,
          characterId: opts.characterId,
          gameId,
          maxSeats,
          isPublic: opts.isPublic ?? true,
          meta: opts.meta || {},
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
        detachCurrent(true);
        const { room, seat } = store.joinRoom(opts.code, {
          socketId: socket.id,
          playerName: opts.playerName,
          characterId: opts.characterId,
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
        detachCurrent(true);
        const gameId = String(opts.gameId || 'gomoku').slice(0, 48);
        const maxSeats = Math.max(1, Math.min(4, Number(opts.maxSeats) || 2));
        const open = store.findOpenPublicRoom({ gameId });
        if (open) {
          const { room, seat } = store.joinRoom(open.code, {
            socketId: socket.id,
            playerName: opts.playerName,
            characterId: opts.characterId,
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
          characterId: opts.characterId,
          gameId,
          maxSeats,
          isPublic: true,
          meta: opts.meta || {},
        });
        socket.join(room.code);
        const serialized = store.serialize(room);
        reply(cb, { ok: true, room: serialized, seatIndex: 0, created: true });
        emitRoom(room);
      } catch (err) {
        reply(cb, { ok: false, error: err.message });
      }
    });

    socket.on('start_game', (opts = {}, cb) => {
      const room = store.getRoomBySocket(socket.id);
      if (!room) return reply(cb, { ok: false, error: 'NOT_IN_ROOM' });
      if (room.hostId !== socket.id) return reply(cb, { ok: false, error: 'HOST_ONLY' });
      room.status = 'playing';
      room.turnIndex = 0;
      if (opts.seed !== undefined) room.seed = Number(opts.seed) || room.seed;
      room.updatedAt = Date.now();
      const serialized = store.serialize(room);
      reply(cb, { ok: true, room: serialized });
      nsp.to(room.code).emit('game_started', { room: serialized, gameId: room.gameId, seed: room.seed });
      emitRoom(room);
    });

    for (const evt of ['classics:action', 'classics:board_sync', 'classics:rematch']) {
      socket.on(evt, (payload = {}, cb) => {
        const room = store.getRoomBySocket(socket.id);
        if (!room) return reply(cb, { ok: false, error: 'NOT_IN_ROOM' });
        const seat = room.seats.find((s) => s.socketId === socket.id);
        room.updatedAt = Date.now();
        socket.to(room.code).emit(evt, {
          from: socket.id,
          gameId: room.gameId,
          seatIndex: seat ? seat.seatIndex : -1,
          payload,
          ts: Date.now(),
        });
        reply(cb, { ok: true });
      });
    }

    socket.on('leave_room', (_opts, cb) => {
      detachCurrent(true);
      reply(cb, { ok: true });
    });

    socket.on('disconnect', () => {
      const room = store.getRoomBySocket(socket.id);
      detachCurrent(!room || room.status !== 'playing');
    });
  });

  return { nsp, store };
}
