import { QuickMatchQueue, RoomStore } from '../roomStore.js';

function reply(cb, payload) {
  if (typeof cb === 'function') cb(payload);
}

/**
 * `/classics` namespace — Pantheon Classics (24 classic mini-games via `gameId`)
 * Supports 1-4 seats, public/private visibility toggle, host kick, per-gameId quick_match
 * 60s queue with instant 2-player pairing, AI bot fill, and action/board state sync.
 */
export function registerClassicsNamespace(io) {
  const nsp = io.of('/classics');
  const store = new RoomStore('/classics', { defaultMaxSeats: 2, fillWithBots: true });
  const queue = new QuickMatchQueue();

  const isSocketAlive = (sid) => {
    const s = nsp.sockets.get(sid);
    return Boolean(s && s.connected && !store.getRoomBySocket(sid));
  };

  nsp.on('connection', (socket) => {
    const emitRoom = (room) => {
      const serialized = store.serialize(room);
      nsp.to(room.code).emit('room_state', serialized);
      nsp.to(room.code).emit('room_update', serialized);
    };

    const pullQueuedIntoPublicRoom = (room) => {
      if (!room.isPublic || room.status !== 'lobby') return;
      const openSlots = room.seats.filter((s) => !s.connected).length;
      if (openSlots <= 0) return;
      const poolKey = room.gameId || 'gomoku';
      const waiting = queue.popForOpenRoom(poolKey, openSlots, isSocketAlive);
      for (const entry of waiting) {
        const peerSocket = nsp.sockets.get(entry.socketId);
        if (!peerSocket) continue;
        try {
          const { seat } = store.joinRoom(room.code, {
            socketId: entry.socketId,
            playerName: entry.playerName,
            characterId: entry.characterId,
          });
          peerSocket.join(room.code);
          const serialized = store.serialize(room);
          peerSocket.emit('match_found', { room: serialized, seatIndex: seat.seatIndex, created: false });
        } catch {
          // Room filled concurrently
        }
      }
    };

    const detachCurrent = (immediate = true) => {
      queue.remove(socket.id);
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
        pullQueuedIntoPublicRoom(room);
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
        const createIfEmpty = opts.createIfEmpty ?? true;
        const open = store.findOpenPublicRoom({ gameId });
        if (open) {
          const { room, seat } = store.joinRoom(open.code, {
            socketId: socket.id,
            playerName: opts.playerName,
            characterId: opts.characterId,
          });
          socket.join(room.code);
          const serialized = store.serialize(room);
          reply(cb, { ok: true, matched: true, searching: false, room: serialized, seatIndex: seat.seatIndex, created: false });
          emitRoom(room);
          return;
        }

        if (!createIfEmpty) {
          const partner = queue.popPartner(gameId, socket.id, isSocketAlive);
          if (partner) {
            const partnerSocket = nsp.sockets.get(partner.socketId);
            const room = store.createRoom({
              hostSocketId: partner.socketId,
              playerName: partner.playerName,
              characterId: partner.characterId,
              gameId,
              maxSeats: Math.max(maxSeats, partner.maxSeats || 2),
              isPublic: true,
              meta: partner.meta || opts.meta || {},
            });
            partnerSocket?.join(room.code);
            const { seat } = store.joinRoom(room.code, {
              socketId: socket.id,
              playerName: opts.playerName,
              characterId: opts.characterId,
            });
            socket.join(room.code);
            const serialized = store.serialize(room);
            partnerSocket?.emit('match_found', { room: serialized, seatIndex: 0, created: true });
            reply(cb, { ok: true, matched: true, searching: false, room: serialized, seatIndex: seat.seatIndex, created: false });
            emitRoom(room);
            return;
          }

          queue.enqueue(gameId, {
            socketId: socket.id,
            playerName: opts.playerName,
            characterId: opts.characterId,
            gameId,
            maxSeats,
            meta: opts.meta || {},
          });
          reply(cb, { ok: true, matched: false, searching: true, queuedAt: Date.now() });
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
        reply(cb, { ok: true, matched: true, searching: false, room: serialized, seatIndex: 0, created: true });
        emitRoom(room);
      } catch (err) {
        reply(cb, { ok: false, error: err.message });
      }
    });

    socket.on('cancel_quick_match', (_opts, cb) => {
      const removed = queue.remove(socket.id);
      reply(cb, { ok: true, removed });
    });

    socket.on('set_visibility', (opts = {}, cb) => {
      try {
        const room = store.setVisibility(socket.id, Boolean(opts.isPublic));
        if (room.isPublic) pullQueuedIntoPublicRoom(room);
        const serialized = store.serialize(room);
        reply(cb, { ok: true, isPublic: room.isPublic, room: serialized });
        emitRoom(room);
      } catch (err) {
        reply(cb, { ok: false, error: err.message });
      }
    });

    socket.on('kick_player', (opts = {}, cb) => {
      try {
        const { room, kickedSocketId, kickedSeatIndex } = store.kickPlayer(socket.id, {
          targetSocketId: opts.targetSocketId,
          seatIndex: typeof opts.seatIndex === 'number' ? opts.seatIndex : null,
        });
        const targetSocket = nsp.sockets.get(kickedSocketId);
        if (targetSocket) {
          targetSocket.leave(room.code);
          targetSocket.emit('kicked', { code: room.code, reason: 'KICKED_BY_HOST' });
        }
        const serialized = store.serialize(room);
        reply(cb, { ok: true, kickedSocketId, kickedSeatIndex, room: serialized });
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
        // Keep room.gameId in sync when Host browses the 3D carousel
        if (evt === 'classics:action' && payload?.kind === 'select_game' && room.hostId === socket.id && payload?.gameId) {
          room.gameId = String(payload.gameId).slice(0, 48);
        }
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
      queue.remove(socket.id);
      const room = store.getRoomBySocket(socket.id);
      detachCurrent(!room || room.status !== 'playing');
    });
  });

  return { nsp, store, queue };
}
