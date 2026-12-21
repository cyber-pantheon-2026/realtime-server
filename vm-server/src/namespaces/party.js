import { RoomStore } from '../roomStore.js';

function reply(cb, payload) {
  if (typeof cb === 'function') cb(payload);
}

/**
 * `/party` namespace — Pantheon Party 3D
 * Fixed 4-seat rooms, 5-char room codes, public quick_match, character selection,
 * automatic AI Bot fill for empty/disconnected seats, host migration, and turn/dice/card/roulette/event sync.
 */
export function registerPartyNamespace(io) {
  const nsp = io.of('/party');
  const store = new RoomStore('/party', { defaultMaxSeats: 4, fillWithBots: true });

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
        const room = store.createRoom({
          hostSocketId: socket.id,
          playerName: opts.playerName,
          characterId: opts.characterId,
          maxSeats: 4,
          isPublic: opts.isPublic ?? true,
          meta: { boardId: opts.boardId || 'starlight-campus', maxTurns: Number(opts.maxTurns) || 10 },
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
        const open = store.findOpenPublicRoom();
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
          maxSeats: 4,
          isPublic: true,
          meta: { boardId: opts.boardId || 'starlight-campus', maxTurns: Number(opts.maxTurns) || 10 },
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

    // Party gameplay broadcast events (dice, cards, roulette, board events, turn end, full state sync)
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
      const room = store.getRoomBySocket(socket.id);
      // In-game disconnect triggers AI bot takeover during reconnect grace window
      detachCurrent(!room || room.status !== 'playing');
    });
  });

  return { nsp, store };
}
