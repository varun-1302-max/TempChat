import crypto from 'crypto';
import type { IncomingMessage, ServerResponse } from 'http';
import { WebSocketServer, WebSocket } from 'ws';

export interface Room {
  id: string;
  room_token: string;
  expires_at: string;
  last_activity_at: string;
  created_at: string;
}

export interface Participant {
  id: string;
  room_id: string;
  nickname: string;
  session_token: string;
  joined_at: string;
  last_seen_at: string;
}

export interface Message {
  id: string;
  room_id: string;
  participant_id: string;
  nickname: string;
  content: string;
  created_at: string;
  is_system?: boolean;
}

export interface TypingUser {
  participantId: string;
  nickname: string;
  lastTypingAt: number;
}

interface RoomStore {
  room: Room;
  participants: Map<string, Participant>;
  messages: Message[];
  typingUsers: Map<string, TypingUser>;
  disconnectTimers: Map<string, NodeJS.Timeout>;
  creatorId: string;
}

interface SocketClient {
  ws: WebSocket;
  roomId: string;
  participantId: string;
  nickname: string;
  isAlive: boolean;
}

export interface TempChatCoreOptions {
  maxRooms?: number;
  maxMessagesPerRoom?: number;
  maxParticipantsPerRoom?: number;
  maxBodyBytes?: number;
  maxWsPayloadBytes?: number;
  heartbeatIntervalMs?: number;
  disconnectGraceMs?: number;
  cleanupIntervalMs?: number;
  minDurationMinutes?: number;
  maxDurationMinutes?: number;
  allowedOrigin?: string;
}

const TOKEN_CHARS = '23456789abcdefghjkmnpqrstuvwxyz';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROOM_TOKEN_RE = /^tc-[a-z0-9]{4}-[a-z0-9]{4}$/;

const ROUTE_ROOM_TOKEN = /^\/api\/rooms\/([^/]+)$/;
const ROUTE_ROOM_JOIN = /^\/api\/rooms\/([^/]+)\/join$/;
const ROUTE_ROOM_MESSAGES = /^\/api\/rooms\/([^/]+)\/messages$/;
const ROUTE_ROOM_LEAVE = /^\/api\/rooms\/([^/]+)\/leave$/;

const RATE_WINDOW_MS = 3000;
const MSG_RATE_LIMIT = 5;
const CREATE_ROOM_WINDOW_MS = 60_000;
const CREATE_ROOM_LIMIT = 15;
const JOIN_ROOM_WINDOW_MS = 60_000;
const JOIN_ROOM_LIMIT = 30;
const TYPING_TTL_MS = 3000;
const WS_CLOSE_EXPIRED = 4000;
const WS_CLOSE_UNAUTHORIZED = 4001;

class SlidingWindowLimiter {
  private buckets = new Map<string, number[]>();
  private readonly limit: number;
  private readonly windowMs: number;

  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  allow(key: string): boolean {
    const now = Date.now();
    const list = this.buckets.get(key);
    const active = list ? list.filter((t) => now - t < this.windowMs) : [];
    if (active.length >= this.limit) {
      this.buckets.set(key, active);
      return false;
    }
    active.push(now);
    this.buckets.set(key, active);
    return true;
  }

  prune(now = Date.now()): void {
    for (const [key, list] of this.buckets) {
      const active = list.filter((t) => now - t < this.windowMs);
      if (active.length === 0) {
        this.buckets.delete(key);
      } else if (active.length !== list.length) {
        this.buckets.set(key, active);
      }
    }
  }

  clear(): void {
    this.buckets.clear();
  }
}

export function sanitizeText(raw: unknown, maxLen: number): string {
  if (typeof raw !== 'string') return '';
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if ((code >= 32 && code !== 127) || code === 9 || code === 10 || code === 13 || code > 159) {
      out += raw[i];
    }
  }
  return out.trim().slice(0, maxLen);
}

export function normalizeServerToken(raw: string): string {
  let t = (raw || '').trim().toLowerCase();
  if (t.includes('room=')) {
    const match = t.match(/room=([a-z0-9_-]+)/i);
    if (match) t = match[1].toLowerCase();
  }
  t = t.replace(/[^a-z0-9_-]/g, '');
  if (!t.startsWith('tc-')) {
    const cleanChars = t.replace(/[^a-z0-9]/g, '');
    if (cleanChars.length === 8) {
      return `tc-${cleanChars.slice(0, 4)}-${cleanChars.slice(4)}`;
    }
  }
  return t;
}

export function generateRoomToken(): string {
  let p1 = '';
  let p2 = '';
  for (let i = 0; i < 4; i++) p1 += TOKEN_CHARS[crypto.randomInt(0, TOKEN_CHARS.length)];
  for (let i = 0; i < 4; i++) p2 += TOKEN_CHARS[crypto.randomInt(0, TOKEN_CHARS.length)];
  return `tc-${p1}-${p2}`;
}

export function generateSessionToken(): string {
  return crypto.randomBytes(24).toString('hex');
}

function safeEqual(a: string, b: string): boolean {
  if (!a || !b || a.length !== b.length) return false;
  return crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));
}

function getClientIp(req: IncomingMessage): string {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.trim()) {
    return fwd.split(',')[0].trim();
  }
  return req.socket?.remoteAddress || 'unknown';
}

function getHeaderToken(req: IncomingMessage): string {
  const header = req.headers['x-session-token'];
  if (typeof header === 'string') return header.trim();
  return '';
}

function getPathAndQuery(req: IncomingMessage): { pathname: string; searchParams: URLSearchParams } {
  const host = req.headers.host || 'localhost';
  const parsed = new URL(req.url || '/', `http://${host}`);
  return { pathname: parsed.pathname, searchParams: parsed.searchParams };
}

class PayloadTooLargeError extends Error {
  constructor() {
    super('Request body too large');
  }
}

class InvalidJsonError extends Error {
  constructor() {
    super('Invalid JSON payload');
  }
}

function parseJsonBody(req: IncomingMessage, maxBytes: number): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    const contentLength = Number(req.headers['content-length']);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      reject(new PayloadTooLargeError());
      return;
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;

    req.on('data', (chunk: Buffer) => {
      if (settled) return;
      total += chunk.length;
      if (total > maxBytes) {
        settled = true;
        chunks.length = 0;
        req.resume();
        reject(new PayloadTooLargeError());
        return;
      }
      chunks.push(chunk);
    });

    req.on('end', () => {
      if (settled) return;
      settled = true;
      if (total === 0) {
        resolve({});
        return;
      }
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          resolve(parsed as Record<string, unknown>);
        } else {
          reject(new InvalidJsonError());
        }
      } catch {
        reject(new InvalidJsonError());
      }
    });

    req.on('error', () => {
      if (settled) return;
      settled = true;
      reject(new InvalidJsonError());
    });
  });
}

export function setSecurityHeaders(res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    "default-src 'self'; script-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com data:; connect-src 'self' ws: wss: https:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'"
  );
}

export function createTempChatCore(options: TempChatCoreOptions = {}) {
  const maxRooms = options.maxRooms ?? 1000;
  const maxMessagesPerRoom = options.maxMessagesPerRoom ?? 500;
  const maxParticipantsPerRoom = options.maxParticipantsPerRoom ?? 100;
  const maxBodyBytes = options.maxBodyBytes ?? 16 * 1024;
  const maxWsPayloadBytes = options.maxWsPayloadBytes ?? 16 * 1024;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? 30_000;
  const disconnectGraceMs = options.disconnectGraceMs ?? 15_000;
  const cleanupIntervalMs = options.cleanupIntervalMs ?? 2_000;
  const minDurationMinutes = options.minDurationMinutes ?? 1;
  const maxDurationMinutes = options.maxDurationMinutes ?? 1440;
  const allowedOrigin = options.allowedOrigin ?? process.env.ALLOWED_ORIGIN ?? '';

  const rooms = new Map<string, RoomStore>();
  const tokenToRoomId = new Map<string, string>();
  const socketsByRoom = new Map<string, Set<SocketClient>>();
  const activeParticipantSockets = new Map<string, number>();

  const messageLimiter = new SlidingWindowLimiter(MSG_RATE_LIMIT, RATE_WINDOW_MS);
  const createRoomLimiter = new SlidingWindowLimiter(CREATE_ROOM_LIMIT, CREATE_ROOM_WINDOW_MS);
  const joinRoomLimiter = new SlidingWindowLimiter(JOIN_ROOM_LIMIT, JOIN_ROOM_WINDOW_MS);

  const startedAt = Date.now();

  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: maxWsPayloadBytes,
  });

  function applyCors(req: IncomingMessage, res: ServerResponse): void {
    const origin = req.headers.origin;
    if (!origin) return;
    if (allowedOrigin) {
      if (origin === allowedOrigin) {
        res.setHeader('Access-Control-Allow-Origin', origin);
        res.setHeader('Vary', 'Origin');
      }
      return;
    }
    const host = req.headers.host;
    if (host) {
      try {
        if (new URL(origin).host === host) {
          res.setHeader('Access-Control-Allow-Origin', origin);
          res.setHeader('Vary', 'Origin');
        }
      } catch {
        // Ignore invalid origin header
      }
    }
  }

  function sendJson(req: IncomingMessage, res: ServerResponse, status: number, data: unknown): void {
    res.statusCode = status;
    setSecurityHeaders(res);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    applyCors(req, res);
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Session-Token');
    res.end(status === 204 ? undefined : JSON.stringify(data));
  }

  function isExpired(room: Room, now = Date.now()): boolean {
    return new Date(room.expires_at).getTime() <= now;
  }

  function publicParticipants(store: RoomStore): { id: string; nickname: string }[] {
    return Array.from(store.participants.values()).map((p) => ({
      id: p.id,
      nickname: p.nickname,
    }));
  }

  function safeSend(ws: WebSocket, payload: string): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(payload);
    } catch {
      // Socket closed mid-write; cleanup runs on close/heartbeat
    }
  }

  function broadcastToRoom(roomId: string, data: unknown, excludeWs?: WebSocket): void {
    const list = socketsByRoom.get(roomId);
    if (!list) return;
    const payload = JSON.stringify(data);
    for (const client of list) {
      if (client.ws !== excludeWs) {
        safeSend(client.ws, payload);
      }
    }
  }

  function clearRoomSockets(roomId: string, code: number, reason: string): void {
    const list = socketsByRoom.get(roomId);
    if (!list) return;
    for (const client of list) {
      try {
        client.ws.close(code, reason);
      } catch {
        client.ws.terminate();
      }
    }
    socketsByRoom.delete(roomId);
  }

  function destroyRoomInternal(roomId: string, notifyClients = true): boolean {
    const store = rooms.get(roomId);
    if (notifyClients) {
      broadcastToRoom(roomId, { type: 'EXPIRED', roomId });
    }
    clearRoomSockets(roomId, WS_CLOSE_EXPIRED, 'Room expired or deleted');
    if (!store) return false;

    for (const timer of store.disconnectTimers.values()) {
      clearTimeout(timer);
    }
    store.disconnectTimers.clear();

    for (const pid of store.participants.keys()) {
      activeParticipantSockets.delete(pid);
    }

    tokenToRoomId.delete(store.room.room_token.toLowerCase());
    rooms.delete(roomId);
    return true;
  }

  function findActiveRoomByToken(rawToken: string): RoomStore | null {
    const token = normalizeServerToken(rawToken);
    const id = tokenToRoomId.get(token);
    if (!id) return null;
    const store = rooms.get(id);
    if (!store) {
      tokenToRoomId.delete(token);
      return null;
    }
    if (isExpired(store.room)) {
      destroyRoomInternal(id, true);
      return null;
    }
    return store;
  }

  function verifyParticipant(store: RoomStore, participantId: string, sessionToken: string): Participant | null {
    if (!participantId || !sessionToken) return null;
    const participant = store.participants.get(participantId);
    if (!participant) return null;
    if (!safeEqual(participant.session_token, sessionToken)) return null;
    return participant;
  }

  function verifyRoomSession(store: RoomStore, sessionToken: string): Participant | null {
    if (!sessionToken) return null;
    for (const p of store.participants.values()) {
      if (safeEqual(p.session_token, sessionToken)) return p;
    }
    return null;
  }

  function removeParticipant(roomId: string, participantId: string): void {
    const store = rooms.get(roomId);
    if (!store) return;
    const timer = store.disconnectTimers.get(participantId);
    if (timer) {
      clearTimeout(timer);
      store.disconnectTimers.delete(participantId);
    }
    const existing = store.participants.get(participantId);
    if (!existing) return;

    store.participants.delete(participantId);
    store.typingUsers.delete(participantId);
    activeParticipantSockets.delete(participantId);

    broadcastToRoom(roomId, {
      type: 'SYSTEM',
      roomId,
      text: `${existing.nickname} left the room`,
    });
    broadcastToRoom(roomId, {
      type: 'PARTICIPANTS',
      roomId,
      participants: publicParticipants(store),
    });
    broadcastToRoom(roomId, {
      type: 'TYPING',
      roomId,
      typingUsers: Array.from(store.typingUsers.values()),
    });
  }

  function pruneTypingUsers(store: RoomStore, now = Date.now()): boolean {
    let changed = false;
    for (const [pid, entry] of store.typingUsers) {
      if (now - entry.lastTypingAt > TYPING_TTL_MS || !store.participants.has(pid)) {
        store.typingUsers.delete(pid);
        changed = true;
      }
    }
    return changed;
  }

  function uniqueRoomToken(): string | null {
    for (let i = 0; i < 16; i++) {
      const candidate = generateRoomToken();
      if (!tokenToRoomId.has(candidate)) return candidate;
    }
    return null;
  }

  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, store] of rooms) {
      if (isExpired(store.room, now)) {
        destroyRoomInternal(id, true);
      } else if (pruneTypingUsers(store, now)) {
        broadcastToRoom(id, {
          type: 'TYPING',
          roomId: id,
          typingUsers: Array.from(store.typingUsers.values()),
        });
      }
    }
    messageLimiter.prune(now);
    createRoomLimiter.prune(now);
    joinRoomLimiter.prune(now);
  }, cleanupIntervalMs);
  cleanupTimer.unref();

  const heartbeatTimer = setInterval(() => {
    for (const [roomId, list] of socketsByRoom) {
      for (const client of list) {
        if (!client.isAlive) {
          list.delete(client);
          client.ws.terminate();
          continue;
        }
        client.isAlive = false;
        try {
          client.ws.ping();
        } catch {
          list.delete(client);
          client.ws.terminate();
        }
      }
      if (list.size === 0) {
        socketsByRoom.delete(roomId);
      }
    }
  }, heartbeatIntervalMs);
  heartbeatTimer.unref();

  wss.on('connection', (ws: WebSocket) => {
    let clientEntry: SocketClient | null = null;
    let authedRoomId = '';
    let authedParticipantId = '';
    let isAlive = true;

    // Require first-frame AUTH so session tokens never appear in URLs or proxy logs
    const authTimer = setTimeout(() => {
      if (!clientEntry) {
        ws.close(WS_CLOSE_UNAUTHORIZED, 'Authentication timeout');
      }
    }, 5000);
    authTimer.unref();

    ws.on('pong', () => {
      isAlive = true;
      if (clientEntry) clientEntry.isAlive = true;
    });

    ws.on('message', (raw) => {
      isAlive = true;
      if (clientEntry) clientEntry.isAlive = true;

      let data: {
        type?: string;
        roomId?: string;
        participantId?: string;
        sessionToken?: string;
        isTyping?: boolean;
        typingUsers?: unknown[];
      };
      try {
        data = JSON.parse(raw.toString());
      } catch {
        return;
      }

      if (!clientEntry) {
        if (data.type !== 'AUTH') {
          clearTimeout(authTimer);
          ws.close(WS_CLOSE_UNAUTHORIZED, 'Authentication required');
          return;
        }

        const roomId = typeof data.roomId === 'string' ? data.roomId : '';
        const participantId = typeof data.participantId === 'string' ? data.participantId : '';
        const sessionToken = typeof data.sessionToken === 'string' ? data.sessionToken : '';

        const store = rooms.get(roomId);
        if (!store || isExpired(store.room)) {
          clearTimeout(authTimer);
          ws.close(WS_CLOSE_EXPIRED, 'Room expired or not found');
          return;
        }

        const participant = verifyParticipant(store, participantId, sessionToken);
        if (!participant) {
          clearTimeout(authTimer);
          ws.close(WS_CLOSE_UNAUTHORIZED, 'Invalid session');
          return;
        }

        clearTimeout(authTimer);
        authedRoomId = roomId;
        authedParticipantId = participant.id;

        const pendingTimer = store.disconnectTimers.get(participant.id);
        if (pendingTimer) {
          clearTimeout(pendingTimer);
          store.disconnectTimers.delete(participant.id);
        }

        let roomSockets = socketsByRoom.get(roomId);
        if (!roomSockets) {
          roomSockets = new Set();
          socketsByRoom.set(roomId, roomSockets);
        }

        clientEntry = {
          ws,
          roomId,
          participantId: participant.id,
          nickname: participant.nickname,
          isAlive,
        };
        roomSockets.add(clientEntry);
        activeParticipantSockets.set(participant.id, (activeParticipantSockets.get(participant.id) || 0) + 1);
        participant.last_seen_at = new Date().toISOString();

        safeSend(ws, JSON.stringify({ type: 'AUTH_OK', roomId }));
        safeSend(ws, JSON.stringify({
          type: 'PARTICIPANTS',
          roomId,
          participants: publicParticipants(store),
        }));

        const activeTyping = Array.from(store.typingUsers.values());
        if (activeTyping.length > 0) {
          safeSend(ws, JSON.stringify({
            type: 'TYPING',
            roomId,
            typingUsers: activeTyping,
          }));
        }
        return;
      }

      const currentStore = rooms.get(authedRoomId);
      if (!currentStore || isExpired(currentStore.room)) {
        ws.close(WS_CLOSE_EXPIRED, 'Room expired');
        return;
      }

      if (data.type === 'PING') {
        safeSend(ws, JSON.stringify({ type: 'PONG' }));
        return;
      }
      if (data.type === 'TYPING') {
        const isTyping =
          typeof data.isTyping === 'boolean'
            ? data.isTyping
            : Array.isArray(data.typingUsers) && data.typingUsers.length > 0;

        if (isTyping) {
          currentStore.typingUsers.set(authedParticipantId, {
            participantId: authedParticipantId,
            nickname: clientEntry.nickname,
            lastTypingAt: Date.now(),
          });
        } else {
          currentStore.typingUsers.delete(authedParticipantId);
        }

        broadcastToRoom(authedRoomId, {
          type: 'TYPING',
          roomId: authedRoomId,
          typingUsers: Array.from(currentStore.typingUsers.values()),
        });
      }
    });

    ws.on('close', () => {
      clearTimeout(authTimer);
      if (!clientEntry) return;

      const list = socketsByRoom.get(authedRoomId);
      if (list) {
        list.delete(clientEntry);
        if (list.size === 0) {
          socketsByRoom.delete(authedRoomId);
        }
      }

      const remaining = (activeParticipantSockets.get(authedParticipantId) || 1) - 1;
      if (remaining > 0) {
        activeParticipantSockets.set(authedParticipantId, remaining);
        return;
      }
      activeParticipantSockets.delete(authedParticipantId);

      const currentStore = rooms.get(authedRoomId);
      if (!currentStore || !currentStore.participants.has(authedParticipantId)) return;

      // Wait briefly so page refreshes reconnect seamlessly without ghost leave/join spam
      const timer = setTimeout(() => {
        if (!activeParticipantSockets.has(authedParticipantId)) {
          removeParticipant(authedRoomId, authedParticipantId);
        }
      }, disconnectGraceMs);
      timer.unref();
      currentStore.disconnectTimers.set(authedParticipantId, timer);
    });
  });

  function handleUpgrade(req: IncomingMessage, socket: import('stream').Duplex, head: Buffer): boolean {
    const { pathname } = getPathAndQuery(req);
    if (pathname !== '/tempchat-ws') return false;
    wss.handleUpgrade(req, socket, head, (ws) => {
      wss.emit('connection', ws, req);
    });
    return true;
  }

  async function handleApiRequest(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const { pathname, searchParams } = getPathAndQuery(req);
    if (!pathname.startsWith('/api/')) return false;

    if (req.method === 'OPTIONS') {
      sendJson(req, res, 204, null);
      return true;
    }

    // Health check for Render and uptime monitors
    if (req.method === 'GET' && pathname === '/api/health') {
      const mem = process.memoryUsage();
      let socketCount = 0;
      for (const set of socketsByRoom.values()) socketCount += set.size;
      sendJson(req, res, 200, {
        status: 'ok',
        uptimeSeconds: Math.floor((Date.now() - startedAt) / 1000),
        rooms: rooms.size,
        sockets: socketCount,
        memory: {
          rssMB: Math.round((mem.rss / 1024 / 1024) * 100) / 100,
          heapUsedMB: Math.round((mem.heapUsed / 1024 / 1024) * 100) / 100,
        },
      });
      return true;
    }

    try {
      // CREATE ROOM: POST /api/rooms
      if (req.method === 'POST' && pathname === '/api/rooms') {
        if (!createRoomLimiter.allow(getClientIp(req))) {
          sendJson(req, res, 429, { error: 'Too many rooms created. Please wait a moment.' });
          return true;
        }
        if (rooms.size >= maxRooms) {
          sendJson(req, res, 503, { error: 'Server room capacity reached. Please try again later.' });
          return true;
        }

        const body = await parseJsonBody(req, maxBodyBytes);
        const nickname = sanitizeText(body.nickname, 30);
        if (!nickname) {
          sendJson(req, res, 400, { error: 'Nickname is required' });
          return true;
        }

        const rawDuration = body.durationMinutes;
        const duration = rawDuration === undefined ? 60 : Number(rawDuration);
        if (!Number.isFinite(duration) || duration < minDurationMinutes || duration > maxDurationMinutes) {
          sendJson(req, res, 400, {
            error: `Duration must be between ${minDurationMinutes} and ${maxDurationMinutes} minutes`,
          });
          return true;
        }

        const token = uniqueRoomToken();
        if (!token) {
          sendJson(req, res, 503, { error: 'Failed to allocate room code' });
          return true;
        }

        const id = crypto.randomUUID();
        const now = new Date();
        const expiresAt = new Date(now.getTime() + duration * 60 * 1000);

        const room: Room = {
          id,
          room_token: token,
          expires_at: expiresAt.toISOString(),
          last_activity_at: now.toISOString(),
          created_at: now.toISOString(),
        };

        const participant: Participant = {
          id: crypto.randomUUID(),
          room_id: id,
          nickname,
          session_token: generateSessionToken(),
          joined_at: now.toISOString(),
          last_seen_at: now.toISOString(),
        };

        rooms.set(id, {
          room,
          participants: new Map([[participant.id, participant]]),
          messages: [],
          typingUsers: new Map(),
          disconnectTimers: new Map(),
          creatorId: participant.id,
        });
        tokenToRoomId.set(token, id);

        sendJson(req, res, 201, { room, participant });
        return true;
      }

      // JOIN ROOM: POST /api/rooms/:token/join
      const joinMatch = req.method === 'POST' ? pathname.match(ROUTE_ROOM_JOIN) : null;
      if (joinMatch) {
        if (!joinRoomLimiter.allow(getClientIp(req))) {
          sendJson(req, res, 429, { error: 'Too many join attempts. Please wait a moment.' });
          return true;
        }

        const rawToken = decodeURIComponent(joinMatch[1]);
        const token = normalizeServerToken(rawToken);
        if (!ROOM_TOKEN_RE.test(token)) {
          sendJson(req, res, 404, { error: 'Room expired or not found' });
          return true;
        }

        const body = await parseJsonBody(req, maxBodyBytes);
        const nickname = sanitizeText(body.nickname, 30);
        if (!nickname) {
          sendJson(req, res, 400, { error: 'Nickname is required' });
          return true;
        }

        const targetStore = findActiveRoomByToken(token);
        if (!targetStore) {
          sendJson(req, res, 404, { error: 'Room expired or not found' });
          return true;
        }

        if (targetStore.participants.size >= maxParticipantsPerRoom) {
          sendJson(req, res, 403, { error: 'Room participant limit reached' });
          return true;
        }

        const now = new Date();
        const participant: Participant = {
          id: crypto.randomUUID(),
          room_id: targetStore.room.id,
          nickname,
          session_token: generateSessionToken(),
          joined_at: now.toISOString(),
          last_seen_at: now.toISOString(),
        };

        targetStore.participants.set(participant.id, participant);
        targetStore.room.last_activity_at = now.toISOString();

        broadcastToRoom(targetStore.room.id, {
          type: 'SYSTEM',
          roomId: targetStore.room.id,
          text: `${nickname} joined the room`,
        });
        broadcastToRoom(targetStore.room.id, {
          type: 'PARTICIPANTS',
          roomId: targetStore.room.id,
          participants: publicParticipants(targetStore),
        });

        sendJson(req, res, 200, { room: targetStore.room, participant });
        return true;
      }

      // GET MESSAGES: GET /api/rooms/:roomId/messages
      const getMsgMatch = req.method === 'GET' ? pathname.match(ROUTE_ROOM_MESSAGES) : null;
      if (getMsgMatch) {
        const roomId = getMsgMatch[1];
        if (!UUID_RE.test(roomId)) {
          sendJson(req, res, 404, { error: 'Room expired or not found' });
          return true;
        }

        const store = rooms.get(roomId);
        if (!store || isExpired(store.room)) {
          if (store) destroyRoomInternal(roomId, true);
          sendJson(req, res, 404, { error: 'Room expired or not found' });
          return true;
        }

        const sessionToken = getHeaderToken(req);
        if (!verifyRoomSession(store, sessionToken)) {
          sendJson(req, res, 401, { error: 'Valid room session token required' });
          return true;
        }

        const since = searchParams.get('since');
        if (since) {
          const sinceMs = Date.parse(since);
          if (Number.isFinite(sinceMs)) {
            const missed = store.messages.filter((m) => Date.parse(m.created_at) >= sinceMs);
            sendJson(req, res, 200, missed);
            return true;
          }
        }

        sendJson(req, res, 200, store.messages);
        return true;
      }

      // POST MESSAGE: POST /api/rooms/:roomId/messages
      const postMsgMatch = req.method === 'POST' ? pathname.match(ROUTE_ROOM_MESSAGES) : null;
      if (postMsgMatch) {
        const roomId = postMsgMatch[1];
        if (!UUID_RE.test(roomId)) {
          sendJson(req, res, 404, { error: 'Room expired or not found' });
          return true;
        }

        const store = rooms.get(roomId);
        if (!store || isExpired(store.room)) {
          if (store) destroyRoomInternal(roomId, true);
          sendJson(req, res, 404, { error: 'Room expired or not found' });
          return true;
        }

        const body = await parseJsonBody(req, maxBodyBytes);
        const participantId = typeof body.participantId === 'string' ? body.participantId : '';
        const sessionToken = getHeaderToken(req) || (typeof body.sessionToken === 'string' ? body.sessionToken : '');
        const participant = verifyParticipant(store, participantId, sessionToken);
        if (!participant) {
          sendJson(req, res, 401, { error: 'Valid participant session required' });
          return true;
        }

        if (!messageLimiter.allow(participant.id)) {
          sendJson(req, res, 429, { error: 'Please wait a moment before sending another message' });
          return true;
        }

        const content = sanitizeText(body.content, 2000);
        if (!content) {
          sendJson(req, res, 400, { error: 'Message cannot be empty' });
          return true;
        }

        const now = new Date();
        // Always derive nickname from the verified server-side participant record
        const message: Message = {
          id: crypto.randomUUID(),
          room_id: roomId,
          participant_id: participant.id,
          nickname: participant.nickname,
          content,
          created_at: now.toISOString(),
        };

        store.messages.push(message);
        if (store.messages.length > maxMessagesPerRoom) {
          store.messages.splice(0, store.messages.length - maxMessagesPerRoom);
        }
        store.room.last_activity_at = now.toISOString();
        participant.last_seen_at = now.toISOString();

        broadcastToRoom(roomId, { type: 'MESSAGE', roomId, message });
        sendJson(req, res, 201, message);
        return true;
      }

      // LEAVE ROOM: POST /api/rooms/:roomId/leave
      const leaveMatch = req.method === 'POST' ? pathname.match(ROUTE_ROOM_LEAVE) : null;
      if (leaveMatch) {
        const roomId = leaveMatch[1];
        if (!UUID_RE.test(roomId)) {
          sendJson(req, res, 404, { error: 'Room expired or not found' });
          return true;
        }

        const store = rooms.get(roomId);
        if (!store || isExpired(store.room)) {
          sendJson(req, res, 200, { success: true });
          return true;
        }

        const body = await parseJsonBody(req, maxBodyBytes);
        const participantId = typeof body.participantId === 'string' ? body.participantId : '';
        const sessionToken = getHeaderToken(req) || (typeof body.sessionToken === 'string' ? body.sessionToken : '');
        const participant = verifyParticipant(store, participantId, sessionToken);
        if (!participant) {
          sendJson(req, res, 401, { error: 'Valid participant session required' });
          return true;
        }

        removeParticipant(roomId, participant.id);
        sendJson(req, res, 200, { success: true });
        return true;
      }

      // GET ROOM BY TOKEN: GET /api/rooms/:token
      const getRoomMatch = req.method === 'GET' ? pathname.match(ROUTE_ROOM_TOKEN) : null;
      if (getRoomMatch) {
        const token = normalizeServerToken(decodeURIComponent(getRoomMatch[1]));
        if (!ROOM_TOKEN_RE.test(token)) {
          sendJson(req, res, 404, { error: 'Room not found or expired' });
          return true;
        }

        const store = findActiveRoomByToken(token);
        if (!store) {
          sendJson(req, res, 404, { error: 'Room not found or expired' });
          return true;
        }

        sendJson(req, res, 200, store.room);
        return true;
      }

      // DESTROY ROOM: DELETE /api/rooms/:roomId
      const delMatch = req.method === 'DELETE' ? pathname.match(ROUTE_ROOM_TOKEN) : null;
      if (delMatch) {
        const roomId = delMatch[1];
        if (!UUID_RE.test(roomId)) {
          sendJson(req, res, 404, { error: 'Room not found or expired' });
          return true;
        }

        const store = rooms.get(roomId);
        if (!store) {
          sendJson(req, res, 404, { error: 'Room not found or expired' });
          return true;
        }

        const sessionToken = getHeaderToken(req);
        if (!verifyRoomSession(store, sessionToken)) {
          sendJson(req, res, 401, { error: 'Valid room session token required' });
          return true;
        }

        destroyRoomInternal(roomId, true);
        sendJson(req, res, 200, { success: true });
        return true;
      }

      sendJson(req, res, 404, { error: 'API endpoint not found' });
      return true;
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        res.setHeader('Connection', 'close');
        sendJson(req, res, 413, { error: 'Request payload too large' });
        return true;
      }
      if (err instanceof InvalidJsonError) {
        sendJson(req, res, 400, { error: 'Invalid JSON body' });
        return true;
      }
      console.error('TempChat API error:', err);
      sendJson(req, res, 500, { error: 'Internal server error' });
      return true;
    }
  }

  function close(): Promise<void> {
    clearInterval(cleanupTimer);
    clearInterval(heartbeatTimer);

    for (const roomId of Array.from(rooms.keys())) {
      destroyRoomInternal(roomId, true);
    }
    for (const list of socketsByRoom.values()) {
      for (const client of list) {
        client.ws.close(1001, 'Server shutting down');
      }
    }
    socketsByRoom.clear();
    messageLimiter.clear();
    createRoomLimiter.clear();
    joinRoomLimiter.clear();

    return new Promise((resolve) => {
      wss.close(() => resolve());
    });
  }

  return {
    handleApiRequest,
    handleUpgrade,
    close,
    wss,
    stats: () => ({
      rooms: rooms.size,
      tokens: tokenToRoomId.size,
      socketRooms: socketsByRoom.size,
      participantSockets: activeParticipantSockets.size,
    }),
  };
}
