import { QuickMatchQueue, RoomStore } from '../roomStore.js';

function reply(cb, payload) {
  if (typeof cb === 'function') cb(payload);
}

/**
 * `/party` namespace — Pantheon Party 3D
 * Fixed 4-seat rooms, public/private visibility toggle, host kick, quick_match 60s queue
 * with instant 2-player pairing, AI bot fill, host migration, and turn/dice/card/roulette sync.
 */
export function registerPartyNamespace(io) {
  const nsp = io.of('/party');
  const store = new RoomStore('/party', { defaultMaxSeats: 4, fillWithBots: true });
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
      const waiting = queue.popForOpenRoom('default', openSlots, isSocketAlive);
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
        const room = store.createRoom({
          hostSocketId: socket.id,
          playerName: opts.playerName,
          characterId: opts.characterId,
          maxSeats: 4,
          isPublic: opts.isPublic ?? true,
          meta: { boardId: opts.boardId || 'starlight-campus', maxTurns: Number(opts.maxTurns) || 10 },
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
        const createIfEmpty = opts.createIfEmpty ?? true;
        const open = store.findOpenPublicRoom();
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
          // Check if another player is already waiting in the quick-match queue -> instant pair!
          const partner = queue.popPartner('default', socket.id, isSocketAlive);
          if (partner) {
            const partnerSocket = nsp.sockets.get(partner.socketId);
            const room = store.createRoom({
              hostSocketId: partner.socketId,
              playerName: partner.playerName,
              characterId: partner.characterId,
              maxSeats: 4,
              isPublic: true,
              meta: {
                boardId: partner.boardId || opts.boardId || 'starlight-campus',
                maxTurns: Number(partner.maxTurns || opts.maxTurns) || 10,
              },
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

          queue.enqueue('default', {
            socketId: socket.id,
            playerName: opts.playerName,
            characterId: opts.characterId,
            boardId: opts.boardId,
            maxTurns: opts.maxTurns,
          });
          reply(cb, { ok: true, matched: false, searching: true, queuedAt: Date.now() });
          return;
        }

        const room = store.createRoom({
          hostSocketId: socket.id,
          playerName: opts.playerName,
          characterId: opts.characterId,
          maxSeats: 4,
          isPublic: true,
          meta: { boardId: opts.boardId || 'starlight-campus', maxTurns: Number(opts.maxTurns) || 10 },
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

    socket.on('select_character', (opts = {}, cb) => {
      const room = store.getRoomBySocket(socket.id);
      if (!room) return reply(cb, { ok: false, error: 'NOT_IN_ROOM' });
      const seat = room.seats.find((s) => s.socketId === socket.id);
      if (!seat) return reply(cb, { ok: false, error: 'SEAT_NOT_FOUND' });
      seat.characterId = opts.characterId ? String(opts.characterId).slice(0, 40) : null;
      if (typeof opts.ready === 'boolean') seat.ready = opts.ready;
      room.updatedAt = Date.now();
      reply(cb, { ok: true, seatIndex: seat.seatIndex, characterId: seat.characterId });
      emitRoom(room);
    });

    socket.on('set_ready', (opts = {}, cb) => {
      const room = store.getRoomBySocket(socket.id);
      if (!room) return reply(cb, { ok: false, error: 'NOT_IN_ROOM' });
      const seat = room.seats.find((s) => s.socketId === socket.id);
      if (!seat) return reply(cb, { ok: false, error: 'SEAT_NOT_FOUND' });
      seat.ready = Boolean(opts.ready);
      room.updatedAt = Date.now();
      reply(cb, { ok: true, ready: seat.ready });
      emitRoom(room);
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
      nsp.to(room.code).emit('game_started', { room: serialized, seed: room.seed });
      emitRoom(room);
    });

    for (const evt of [
      'party:roll_dice',
      'party:use_card',
      'party:roulette',
      'party:event',
      'party:turn_end',
      'party:state_sync',
    ]) {
      socket.on(evt, (payload = {}, cb) => {
        const room = store.getRoomBySocket(socket.id);
        if (!room) return reply(cb, { ok: false, error: 'NOT_IN_ROOM' });
        const seat = room.seats.find((s) => s.socketId === socket.id);
        room.updatedAt = Date.now();
        if (evt === 'party:turn_end') {
          room.turnIndex = (room.turnIndex + 1) % room.maxSeats;
        }
        const msg = {
          from: socket.id,
          seatIndex: seat ? seat.seatIndex : -1,
          turnIndex: room.turnIndex,
          payload,
          ts: Date.now(),
        };
        socket.to(room.code).emit(evt, msg);
        reply(cb, { ok: true, turnIndex: room.turnIndex });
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
