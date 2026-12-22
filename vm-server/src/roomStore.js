import crypto from 'node:crypto';
import { CONFIG } from './config.js';

const CODE_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function generateRoomCode(existingSet, len = 5) {
  for (let attempt = 0; attempt < 32; attempt++) {
    let code = '';
    const bytes = crypto.randomBytes(len);
    for (let i = 0; i < len; i++) {
      code += CODE_ALPHABET[bytes[i] % CODE_ALPHABET.length];
    }
    if (!existingSet.has(code)) return code;
  }
  return crypto.randomBytes(3).toString('hex').toUpperCase();
}

export function normalizeCode(raw) {
  return String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, '')
    .slice(0, 8);
}

/**
 * Lightweight in-memory quick-match waiting queue (per namespace, partitioned by poolKey).
 * Enables instant 2-player pairing when two players search simultaneously,
 * plus instant pull-in when another player opens or flips a room to public.
 */
export class QuickMatchQueue {
  constructor() {
    this.pools = new Map(); // poolKey -> Array<entry>
    this.socketToPool = new Map(); // socketId -> poolKey
  }

  get size() {
    return this.socketToPool.size;
  }

  enqueue(poolKey, entry) {
    this.remove(entry.socketId);
    const key = String(poolKey || 'default');
    if (!this.pools.has(key)) this.pools.set(key, []);
    this.pools.get(key).push({ ...entry, poolKey: key, enqueuedAt: Date.now() });
    this.socketToPool.set(entry.socketId, key);
  }

  remove(socketId) {
    const key = this.socketToPool.get(socketId);
    if (!key) return false;
    this.socketToPool.delete(socketId);
    const list = this.pools.get(key);
    if (!list) return false;
    const next = list.filter((e) => e.socketId !== socketId);
    if (next.length === 0) this.pools.delete(key);
    else this.pools.set(key, next);
    return true;
  }

  popPartner(poolKey, excludeSocketId, isAlive = () => true) {
    const key = String(poolKey || 'default');
    const list = this.pools.get(key);
    if (!list || list.length === 0) return null;

    while (list.length > 0) {
      const idx = list.findIndex((e) => e.socketId !== excludeSocketId);
      if (idx === -1) return null;
      const [candidate] = list.splice(idx, 1);
      this.socketToPool.delete(candidate.socketId);
      if (list.length === 0) this.pools.delete(key);
      if (isAlive(candidate.socketId)) {
        return candidate;
      }
    }
    return null;
  }

  popForOpenRoom(poolKey, maxCount, isAlive = () => true) {
    const popped = [];
    const limit = Math.max(0, Number(maxCount) || 0);
    while (popped.length < limit) {
      const next = this.popPartner(poolKey, null, isAlive);
      if (!next) break;
      popped.push(next);
    }
    return popped;
  }
}

/**
 * Stateless in-memory room store for a single Socket.IO namespace.
 * Supports 4-6 char room codes, public/private visibility, host kick, quick_match,
 * fixed seats with AI bot fill, host migration, disconnect grace window, and idle TTL GC.
 */
export class RoomStore {
  constructor(namespaceName, opts = {}) {
    this.namespaceName = namespaceName;
    this.defaultMaxSeats = opts.defaultMaxSeats ?? 4;
    this.fillWithBots = opts.fillWithBots ?? true;
    this.rooms = new Map(); // code -> room object
    this.socketToRoom = new Map(); // socketId -> code
  }

  get size() {
    return this.rooms.size;
  }

  createRoom({ hostSocketId, playerName, characterId, gameId = null, maxSeats = this.defaultMaxSeats, isPublic = true, meta = {} }) {
    if (this.rooms.size >= CONFIG.maxRoomsPerNamespace) {
      throw new Error('SERVER_ROOM_CAPACITY_REACHED');
    }
    const clampedSeats = Math.max(1, Math.min(8, Number(maxSeats) || this.defaultMaxSeats));
    const code = generateRoomCode(this.rooms, 5);
    const now = Date.now();
    const seats = Array.from({ length: clampedSeats }, (_, idx) => ({
      seatIndex: idx,
      socketId: null,
      playerId: null,
      name: this.fillWithBots ? `AI Bot ${idx + 1}` : null,
      characterId: null,
      ready: false,
      isBot: this.fillWithBots,
      connected: false,
      disconnectedAt: null,
    }));

    const room = {
      code,
      namespace: this.namespaceName,
      gameId,
      isPublic: Boolean(isPublic),
      status: 'lobby', // lobby | playing | finished
      hostId: hostSocketId,
      maxSeats: clampedSeats,
      seats,
      seed: crypto.randomInt(1, 2_147_483_647),
      turnIndex: 0,
      state: {},
      meta: { ...meta },
      createdAt: now,
      updatedAt: now,
    };

    this._assignSeat(room, 0, {
      socketId: hostSocketId,
      playerId: hostSocketId,
      name: playerName || 'Player 1',
      characterId: characterId || null,
    });

    this.rooms.set(code, room);
    this.socketToRoom.set(hostSocketId, code);
    return room;
  }

  _assignSeat(room, seatIndex, { socketId, playerId, name, characterId }) {
    const seat = room.seats[seatIndex];
    seat.socketId = socketId;
    seat.playerId = playerId || socketId;
    seat.name = String(name || `Player ${seatIndex + 1}`).slice(0, 24);
    seat.characterId = characterId || seat.characterId;
    seat.isBot = false;
    seat.connected = true;
    seat.disconnectedAt = null;
    seat.ready = false;
    room.updatedAt = Date.now();
    return seat;
  }

  _vacateSeat(room, seat) {
    seat.socketId = null;
    seat.playerId = null;
    seat.connected = false;
    seat.disconnectedAt = null;
    seat.ready = false;
    seat.isBot = this.fillWithBots;
    seat.name = this.fillWithBots ? `AI Bot ${seat.seatIndex + 1}` : null;
  }

  findOpenPublicRoom({ gameId = null } = {}) {
    for (const room of this.rooms.values()) {
      if (!room.isPublic || (room.status !== 'lobby' && room.status !== 'waiting')) continue;
      if (gameId && room.gameId !== gameId) continue;
      if (room.seats.some((s) => !s.connected)) return room;
    }
    return null;
  }

  joinRoom(rawCode, { socketId, playerName, characterId }) {
    const code = normalizeCode(rawCode);
    const room = this.rooms.get(code);
    if (!room) throw new Error('ROOM_NOT_FOUND');

    // Already in room?
    const existing = room.seats.find((s) => s.socketId === socketId);
    if (existing) {
      existing.connected = true;
      existing.disconnectedAt = null;
      room.updatedAt = Date.now();
      return { room, seat: existing };
    }

    const openIdx = room.seats.findIndex((s) => !s.connected && !s.disconnectedAt);
    const reclaimIdx = openIdx !== -1 ? openIdx : room.seats.findIndex((s) => !s.connected);
    if (reclaimIdx === -1) throw new Error('ROOM_FULL');

    const seat = this._assignSeat(room, reclaimIdx, {
      socketId,
      playerId: socketId,
      name: playerName || `Player ${reclaimIdx + 1}`,
      characterId: characterId || null,
    });
    this.socketToRoom.set(socketId, code);
    return { room, seat };
  }

  setVisibility(hostSocketId, isPublic) {
    const room = this.getRoomBySocket(hostSocketId);
    if (!room) throw new Error('NOT_IN_ROOM');
    if (room.hostId !== hostSocketId) throw new Error('HOST_ONLY');
    if (room.status !== 'lobby' && room.status !== 'waiting') {
      throw new Error('ROOM_ALREADY_STARTED');
    }
    room.isPublic = Boolean(isPublic);
    room.updatedAt = Date.now();
    return room;
  }

  kickPlayer(hostSocketId, { targetSocketId = null, seatIndex = null } = {}) {
    const room = this.getRoomBySocket(hostSocketId);
    if (!room) throw new Error('NOT_IN_ROOM');
    if (room.hostId !== hostSocketId) throw new Error('HOST_ONLY');

    let seat = null;
    if (targetSocketId) {
      seat = room.seats.find((s) => s.socketId === targetSocketId);
    } else if (typeof seatIndex === 'number' && seatIndex >= 0 && seatIndex < room.seats.length) {
      seat = room.seats[seatIndex];
    }

    if (!seat || !seat.socketId) throw new Error('PLAYER_NOT_FOUND');
    if (seat.socketId === hostSocketId) throw new Error('CANNOT_KICK_SELF');

    const kickedSocketId = seat.socketId;
    const kickedSeatIndex = seat.seatIndex;
    this.socketToRoom.delete(kickedSocketId);
    this._vacateSeat(room, seat);
    room.updatedAt = Date.now();
    return { room, kickedSocketId, kickedSeatIndex };
  }

  getRoomBySocket(socketId) {
    const code = this.socketToRoom.get(socketId);
    if (!code) return null;
    return this.rooms.get(code) || null;
  }

  leaveRoom(socketId, { immediate = true } = {}) {
    const code = this.socketToRoom.get(socketId);
    if (!code) return null;
    this.socketToRoom.delete(socketId);
    const room = this.rooms.get(code);
    if (!room) return null;

    const seat = room.seats.find((s) => s.socketId === socketId);
    if (seat) {
      if (immediate || room.status === 'lobby') {
        this._vacateSeat(room, seat);
      } else {
        // Playing: mark disconnected & let AI bot temporarily take over during grace window
        seat.connected = false;
        seat.disconnectedAt = Date.now();
        seat.isBot = this.fillWithBots;
      }
    }

    const activeHumans = room.seats.filter((s) => s.connected);
    if (activeHumans.length === 0) {
      this.rooms.delete(code);
      return { room, deleted: true, hostChanged: false };
    }

    let hostChanged = false;
    if (room.hostId === socketId) {
      room.hostId = activeHumans[0].socketId;
      hostChanged = true;
    }
    room.updatedAt = Date.now();
    return { room, deleted: false, hostChanged };
  }

  sweepExpired(now = Date.now()) {
    let removed = 0;
    for (const [code, room] of this.rooms.entries()) {
      for (const seat of room.seats) {
        if (!seat.connected && seat.disconnectedAt && now - seat.disconnectedAt >= CONFIG.disconnectGraceMs) {
          this._vacateSeat(room, seat);
        }
      }
      const hasHumans = room.seats.some((s) => s.connected);
      const isIdleExpired = now - room.updatedAt >= CONFIG.idleRoomTtlMs;
      if (!hasHumans || isIdleExpired) {
        for (const seat of room.seats) {
          if (seat.socketId) this.socketToRoom.delete(seat.socketId);
        }
        this.rooms.delete(code);
        removed++;
      }
    }
    return removed;
  }

  serialize(room) {
    return {
      code: room.code,
      namespace: room.namespace,
      gameId: room.gameId,
      isPublic: room.isPublic,
      status: room.status,
      hostId: room.hostId,
      maxSeats: room.maxSeats,
      seed: room.seed,
      turnIndex: room.turnIndex,
      meta: room.meta,
      seats: room.seats.map((s) => ({
        seatIndex: s.seatIndex,
        socketId: s.socketId,
        name: s.name,
        characterId: s.characterId,
        ready: s.ready,
        isBot: s.isBot,
        connected: s.connected,
      })),
      humanCount: room.seats.filter((s) => s.connected).length,
      updatedAt: room.updatedAt,
    };
  }
}
