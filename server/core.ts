import crypto from 'crypto';
import type { IncomingMessage, ServerResponse } from 'http';
import { WebSocketServer, WebSocket } from 'ws';
import {
  createRepositoryFromEnv,
  hashSessionToken,
  RepositoryError,
  type TempChatRepository,
} from './repository.js';

export interface Room {
  id: string;
  room_token: string;
  expires_at: string;
  last_activity_at: string;
  created_at: string;
  owner_id?: string;
  burn_on_exit?: boolean;
  typing_enabled?: boolean;
  requires_password?: boolean;
  is_locked?: boolean;
}

export interface Participant {
  id: string;
  room_id: string;
  nickname: string;
  session_token: string;
  joined_at: string;
  last_seen_at: string;
}

export type MessageStatus = 'sending' | 'sent' | 'delivered' | 'failed';

export interface ReplyPreview {
  id: string;
  nickname: string;
  content: string;
  deleted?: boolean;
}

export interface Message {
  id: string;
  room_id: string;
  participant_id: string;
  nickname: string;
  content: string;
  created_at: string;
  is_system?: boolean;
  client_id?: string;
  status?: MessageStatus;
  edited_at?: string;
  deleted_at?: string;
  reply_to_id?: string;
  reply_to_preview?: ReplyPreview;
  reactions?: Record<string, string[]>;
  expires_at?: string;
  view_once?: boolean;
  viewed_at?: string;
}

export interface TypingUser {
  participantId: string;
  nickname: string;
  lastTypingAt: number;
}

interface RoomStore {
  room: Room;
  passwordHash: string | null;
  participants: Map<string, Participant>;
  revokedSessionTokens: Set<string>;
  messages: Message[];
  viewOnceContent: Map<string, string>;
  deliveredByMessage: Map<string, Set<string>>;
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
  trustProxy?: boolean;
  /** Optional persistence repository (defaults to Supabase Postgres when env vars are set, else in-memory). */
  repository?: TempChatRepository;
}

const TOKEN_CHARS = '23456789abcdefghjkmnpqrstuvwxyz';
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ROOM_TOKEN_RE = /^tc-[a-z0-9]{4}-[a-z0-9]{4}$/;

const ROUTE_ROOM_TOKEN = /^\/api\/rooms\/([^/]+)$/;
const ROUTE_ROOM_JOIN = /^\/api\/rooms\/([^/]+)\/join$/;
const ROUTE_ROOM_SETTINGS = /^\/api\/rooms\/([^/]+)\/settings$/;
const ROUTE_ROOM_MESSAGES = /^\/api\/rooms\/([^/]+)\/messages$/;
const ROUTE_ROOM_MESSAGE_ID = /^\/api\/rooms\/([^/]+)\/messages\/([^/]+)$/;
const ROUTE_ROOM_MESSAGE_REACTIONS = /^\/api\/rooms\/([^/]+)\/messages\/([^/]+)\/reactions$/;
const ROUTE_ROOM_MESSAGE_VIEW = /^\/api\/rooms\/([^/]+)\/messages\/([^/]+)\/view$/;
const ROUTE_ROOM_REMOVE_PARTICIPANT = /^\/api\/rooms\/([^/]+)\/participants\/([^/]+)\/remove$/;
const ROUTE_ROOM_LEAVE = /^\/api\/rooms\/([^/]+)\/leave$/;
const MAX_DISTINCT_REACTIONS_PER_MSG = 50;
const MIN_MSG_TTL_SECONDS = 10;
const MAX_MSG_TTL_SECONDS = 3600;

const graphemeSegmenter =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

const EMOJI_START_RE = /^(?:\p{Extended_Pictographic}|\p{Regional_Indicator}{2}|[0-9#*]\uFE0F?\u20E3)/u;

export function sliceGraphemes(text: string, maxGraphemes: number): string {
  if (!text) return '';
  if (!graphemeSegmenter) {
    return Array.from(text).slice(0, maxGraphemes).join('');
  }
  const segments = Array.from(graphemeSegmenter.segment(text), (s) => s.segment);
  if (segments.length <= maxGraphemes) return text;
  return segments.slice(0, maxGraphemes).join('') + '…';
}

export function isValidEmojiReaction(raw: unknown): raw is string {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64) return false;
  if (/[<>a-zA-Z\s]/.test(trimmed)) return false;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 32 || code === 127) return false;
  }
  if (!EMOJI_START_RE.test(trimmed)) return false;
  if (graphemeSegmenter) {
    const segs = Array.from(graphemeSegmenter.segment(trimmed));
    if (segs.length !== 1) return false;
  }
  return true;
}

const RATE_WINDOW_MS = 3000;
const MSG_RATE_LIMIT = 5;
const MUTATION_WINDOW_MS = 10_000;
const EDIT_RATE_LIMIT = 10;
const DELETE_MSG_RATE_LIMIT = 10;
const REACTION_RATE_LIMIT = 20;
const MODERATION_RATE_LIMIT = 10;
const VIEW_ONCE_RATE_LIMIT = 15;
const CREATE_ROOM_WINDOW_MS = 60_000;
const CREATE_ROOM_LIMIT = 15;
const JOIN_ROOM_WINDOW_MS = 60_000;
const JOIN_ROOM_LIMIT = 30;
const PASSWORD_FAIL_WINDOW_MS = 60_000;
const PASSWORD_FAIL_LIMIT = 5;
const MAX_PASSWORD_LENGTH = 128;
const TYPING_TTL_MS = 3000;
const WS_CLOSE_EXPIRED = 4000;
const WS_CLOSE_UNAUTHORIZED = 4001;
const WS_CLOSE_REMOVED = 4003;

class SlidingWindowLimiter {
  private buckets = new Map<string, number[]>();
  private readonly limit: number;
  private readonly windowMs: number;

  constructor(limit: number, windowMs: number) {
    this.limit = limit;
    this.windowMs = windowMs;
  }

  activeCount(key: string): number {
    const now = Date.now();
    const list = this.buckets.get(key);
    if (!list) return 0;
    const active = list.filter((t) => now - t < this.windowMs);
    if (active.length === 0) {
      this.buckets.delete(key);
      return 0;
    }
    this.buckets.set(key, active);
    return active.length;
  }

  isLimited(key: string): boolean {
    return this.activeCount(key) >= this.limit;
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

const HEX_32_RE = /^[0-9a-f]{32}$/i;
const HEX_128_RE = /^[0-9a-f]{128}$/i;

export function hashPassword(password: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const saltBuf = crypto.randomBytes(16);
    crypto.scrypt(password, saltBuf, 64, (err, derivedKey) => {
      if (err) reject(err);
      else resolve(`${saltBuf.toString('hex')}:${derivedKey.toString('hex')}`);
    });
  });
}

export function verifyPassword(password: string, stored: string): Promise<boolean> {
  return new Promise((resolve) => {
    if (typeof password !== 'string' || typeof stored !== 'string') {
      resolve(false);
      return;
    }
    const parts = stored.split(':');
    if (parts.length !== 2) {
      resolve(false);
      return;
    }
    const [saltHex, keyHex] = parts;
    if (!HEX_32_RE.test(saltHex) || !HEX_128_RE.test(keyHex)) {
      resolve(false);
      return;
    }
    const saltBuf = Buffer.from(saltHex, 'hex');
    const keyBuf = Buffer.from(keyHex, 'hex');
    if (saltBuf.length !== 16 || keyBuf.length !== 64) {
      resolve(false);
      return;
    }
    crypto.scrypt(password, saltBuf, 64, (err, derivedKey) => {
      if (err || derivedKey.length !== keyBuf.length) {
        resolve(false);
        return;
      }
      resolve(crypto.timingSafeEqual(keyBuf, derivedKey));
    });
  });
}

function getClientIp(req: IncomingMessage, trustProxy: boolean): string {
  if (trustProxy) {
    const fwd = req.headers['x-forwarded-for'];
    if (typeof fwd === 'string' && fwd.trim()) {
      return fwd.split(',')[0].trim();
    }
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
  const trustProxy = options.trustProxy ?? process.env.TRUST_PROXY === 'true';
  const hasSupabaseUrl = Boolean(process.env.SUPABASE_URL?.trim());
  const hasSupabaseServiceKey = Boolean(process.env.SUPABASE_SERVICE_ROLE_KEY?.trim());
  const externalRepo =
    options.repository ??
    (hasSupabaseUrl || hasSupabaseServiceKey ? createRepositoryFromEnv() : null);
  const repoTypingByRoom = new Map<string, Map<string, TypingUser>>();
  const repoDeliveredByRoom = new Map<string, Map<string, Set<string>>>();

  const rooms = new Map<string, RoomStore>();
  const tokenToRoomId = new Map<string, string>();
  const socketsByRoom = new Map<string, Set<SocketClient>>();
  const activeParticipantSockets = new Map<string, number>();

  const messageLimiter = new SlidingWindowLimiter(MSG_RATE_LIMIT, RATE_WINDOW_MS);
  const editLimiter = new SlidingWindowLimiter(EDIT_RATE_LIMIT, MUTATION_WINDOW_MS);
  const deleteMsgLimiter = new SlidingWindowLimiter(DELETE_MSG_RATE_LIMIT, MUTATION_WINDOW_MS);
  const reactionLimiter = new SlidingWindowLimiter(REACTION_RATE_LIMIT, MUTATION_WINDOW_MS);
  const moderationLimiter = new SlidingWindowLimiter(MODERATION_RATE_LIMIT, MUTATION_WINDOW_MS);
  const viewOnceLimiter = new SlidingWindowLimiter(VIEW_ONCE_RATE_LIMIT, MUTATION_WINDOW_MS);
  const createRoomLimiter = new SlidingWindowLimiter(CREATE_ROOM_LIMIT, CREATE_ROOM_WINDOW_MS);
  const joinRoomLimiter = new SlidingWindowLimiter(JOIN_ROOM_LIMIT, JOIN_ROOM_WINDOW_MS);
  const passwordFailLimiter = new SlidingWindowLimiter(PASSWORD_FAIL_LIMIT, PASSWORD_FAIL_WINDOW_MS);
  const inFlightPasswordChecks = new Map<string, number>();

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
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PATCH, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-Session-Token');
    res.end(status === 204 ? undefined : JSON.stringify(data));
  }

  function isExpired(room: Room, now = Date.now()): boolean {
    return new Date(room.expires_at).getTime() <= now;
  }

  function publicParticipants(store: RoomStore): { id: string; nickname: string; online: boolean }[] {
    return Array.from(store.participants.values()).map((p) => ({
      id: p.id,
      nickname: p.nickname,
      online: (activeParticipantSockets.get(p.id) || 0) > 0,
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
    if (store.revokedSessionTokens.has(sessionToken)) return null;
    const participant = store.participants.get(participantId);
    if (!participant) return null;
    if (!safeEqual(participant.session_token, sessionToken)) return null;
    return participant;
  }

  function verifyRoomSession(store: RoomStore, sessionToken: string): Participant | null {
    if (!sessionToken || store.revokedSessionTokens.has(sessionToken)) return null;
    for (const p of store.participants.values()) {
      if (safeEqual(p.session_token, sessionToken)) return p;
    }
    return null;
  }

  function closeParticipantSockets(roomId: string, participantId: string, code: number, reason: string): void {
    const list = socketsByRoom.get(roomId);
    if (!list) return;
    for (const client of list) {
      if (client.participantId === participantId) {
        list.delete(client);
        try {
          client.ws.close(code, reason);
        } catch {
          client.ws.terminate();
        }
      }
    }
    if (list.size === 0) {
      socketsByRoom.delete(roomId);
    }
  }

  function transferOwnershipIfNeeded(store: RoomStore, departedParticipantId: string): void {
    if (departedParticipantId !== store.creatorId || store.participants.size === 0) return;
    // Deterministic transfer to oldest remaining eligible participant
    let nextOwner: Participant | null = null;
    for (const candidate of store.participants.values()) {
      if (!nextOwner || Date.parse(candidate.joined_at) < Date.parse(nextOwner.joined_at)) {
        nextOwner = candidate;
      }
    }
    if (!nextOwner) return;
    store.creatorId = nextOwner.id;
    store.room.owner_id = nextOwner.id;
    broadcastToRoom(store.room.id, {
      type: 'OWNER_CHANGED',
      roomId: store.room.id,
      ownerId: nextOwner.id,
    });
    broadcastToRoom(store.room.id, {
      type: 'SYSTEM',
      roomId: store.room.id,
      text: `${nextOwner.nickname} is now the room owner`,
    });
  }

  function removeParticipant(roomId: string, participantId: string, reasonText?: string): void {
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

    // Burn on Exit: destroy room only when its LAST active participant leaves
    if (store.participants.size === 0 && store.room.burn_on_exit) {
      destroyRoomInternal(roomId, true);
      return;
    }

    transferOwnershipIfNeeded(store, participantId);

    broadcastToRoom(roomId, {
      type: 'SYSTEM',
      roomId,
      text: reasonText || `${existing.nickname} left the room`,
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

  function pruneExpiredMessages(store: RoomStore, now = Date.now(), broadcast = true): void {
    for (const msg of store.messages) {
      if (!msg.deleted_at && msg.expires_at && Date.parse(msg.expires_at) <= now) {
        msg.content = '';
        msg.deleted_at = new Date(now).toISOString();
        delete msg.reactions;
        store.viewOnceContent.delete(msg.id);
        store.deliveredByMessage.delete(msg.id);
        if (broadcast) {
          broadcastToRoom(store.room.id, {
            type: 'MESSAGE_DELETED',
            roomId: store.room.id,
            messageId: msg.id,
            deleted_at: msg.deleted_at,
          });
        }
      }
    }
  }

  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [id, store] of rooms) {
      if (isExpired(store.room, now)) {
        destroyRoomInternal(id, true);
      } else {
        pruneExpiredMessages(store, now, true);
        if (pruneTypingUsers(store, now)) {
          broadcastToRoom(id, {
            type: 'TYPING',
            roomId: id,
            typingUsers: Array.from(store.typingUsers.values()),
          });
        }
      }
    }
    messageLimiter.prune(now);
    editLimiter.prune(now);
    deleteMsgLimiter.prune(now);
    reactionLimiter.prune(now);
    moderationLimiter.prune(now);
    viewOnceLimiter.prune(now);
    createRoomLimiter.prune(now);
    joinRoomLimiter.prune(now);
    passwordFailLimiter.prune(now);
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
        messageId?: string;
        isTyping?: boolean;
        typingUsers?: unknown[];
        targetParticipantId?: string;
        payload?: unknown;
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

        if (externalRepo) {
          void (async () => {
            try {
              const tokenHash = hashSessionToken(sessionToken);
              const res = await externalRepo.verifySession(roomId, tokenHash);
              if (res.status === 'room_not_found') {
                clearTimeout(authTimer);
                ws.close(WS_CLOSE_EXPIRED, 'Room expired or not found');
                return;
              }
              if (res.status === 'revoked') {
                clearTimeout(authTimer);
                ws.close(WS_CLOSE_REMOVED, 'Removed by room owner');
                return;
              }
              if (res.status !== 'ok' || res.participant.id !== participantId) {
                clearTimeout(authTimer);
                ws.close(WS_CLOSE_UNAUTHORIZED, 'Invalid session');
                return;
              }
              clearTimeout(authTimer);
              authedRoomId = roomId;
              authedParticipantId = res.participant.id;
              let roomSockets = socketsByRoom.get(roomId);
              if (!roomSockets) {
                roomSockets = new Set();
                socketsByRoom.set(roomId, roomSockets);
              }
              clientEntry = {
                ws,
                roomId,
                participantId: res.participant.id,
                nickname: res.participant.nickname,
                isAlive,
              };
              roomSockets.add(clientEntry);
              activeParticipantSockets.set(authedParticipantId, (activeParticipantSockets.get(authedParticipantId) || 0) + 1);
              safeSend(ws, JSON.stringify({ type: 'AUTH_OK', roomId }));
              const list = await externalRepo.listParticipants(roomId, tokenHash);
              broadcastToRoom(roomId, {
                type: 'PARTICIPANTS',
                roomId,
                participants: list.map((p) => ({
                  id: p.id,
                  nickname: p.nickname,
                  online: (activeParticipantSockets.get(p.id) || 0) > 0,
                })),
              });
            } catch {
              clearTimeout(authTimer);
              ws.close(WS_CLOSE_UNAUTHORIZED, 'Authentication failed');
            }
          })();
          return;
        }

        const store = rooms.get(roomId);
        if (!store || isExpired(store.room)) {
          clearTimeout(authTimer);
          ws.close(WS_CLOSE_EXPIRED, 'Room expired or not found');
          return;
        }

        const participant = verifyParticipant(store, participantId, sessionToken);
        if (!participant) {
          clearTimeout(authTimer);
          const closeCode = store.revokedSessionTokens.has(sessionToken) ? WS_CLOSE_REMOVED : WS_CLOSE_UNAUTHORIZED;
          const closeReason = closeCode === WS_CLOSE_REMOVED ? 'Removed by room owner' : 'Invalid session';
          ws.close(closeCode, closeReason);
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

      if (data.type === 'SIGNAL' && typeof data.targetParticipantId === 'string' && data.payload !== undefined) {
        // Relay WebRTC SDP/ICE signaling only (file bytes never touch the server)
        const roomSockets = socketsByRoom.get(authedRoomId);
        if (roomSockets) {
          const out = JSON.stringify({
            type: 'SIGNAL',
            roomId: authedRoomId,
            fromParticipantId: authedParticipantId,
            fromNickname: clientEntry.nickname,
            payload: data.payload,
          });
          for (const client of roomSockets) {
            if (client.participantId === data.targetParticipantId && client.ws !== ws) {
              safeSend(client.ws, out);
            }
          }
        }
        return;
      }

      if (externalRepo) {
        if (data.type === 'DELIVERED' && typeof data.messageId === 'string' && UUID_RE.test(data.messageId)) {
          let roomAcks = repoDeliveredByRoom.get(authedRoomId);
          if (!roomAcks) {
            roomAcks = new Map();
            repoDeliveredByRoom.set(authedRoomId, roomAcks);
          }
          let acks = roomAcks.get(data.messageId);
          if (!acks) {
            acks = new Set();
            roomAcks.set(data.messageId, acks);
          }
          const wasEmpty = acks.size === 0;
          acks.add(authedParticipantId);
          if (wasEmpty) {
            broadcastToRoom(authedRoomId, {
              type: 'MESSAGE_DELIVERED',
              roomId: authedRoomId,
              messageId: data.messageId,
            });
          }
          return;
        }
        if (data.type === 'TYPING') {
          const isTyping =
            typeof data.isTyping === 'boolean'
              ? data.isTyping
              : Array.isArray(data.typingUsers) && data.typingUsers.length > 0;
          let typingMap = repoTypingByRoom.get(authedRoomId);
          if (!typingMap) {
            typingMap = new Map();
            repoTypingByRoom.set(authedRoomId, typingMap);
          }
          if (isTyping) {
            typingMap.set(authedParticipantId, {
              participantId: authedParticipantId,
              nickname: clientEntry.nickname,
              lastTypingAt: Date.now(),
            });
          } else {
            typingMap.delete(authedParticipantId);
          }
          broadcastToRoom(
            authedRoomId,
            {
              type: 'TYPING',
              roomId: authedRoomId,
              typingUsers: Array.from(typingMap.values()),
            },
            ws
          );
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
      if (data.type === 'DELIVERED' && typeof data.messageId === 'string') {
        const msg = currentStore.messages.find((m) => m.id === data.messageId);
        if (msg && msg.participant_id !== authedParticipantId) {
          let acks = currentStore.deliveredByMessage.get(msg.id);
          if (!acks) {
            acks = new Set();
            currentStore.deliveredByMessage.set(msg.id, acks);
          }
          const wasEmpty = acks.size === 0;
          acks.add(authedParticipantId);
          msg.status = 'delivered';
          if (wasEmpty) {
            broadcastToRoom(authedRoomId, {
              type: 'MESSAGE_DELIVERED',
              roomId: authedRoomId,
              messageId: msg.id,
            });
          }
        }
        return;
      }
      if (data.type === 'TYPING') {
        if (currentStore.room.typing_enabled === false) {
          return;
        }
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

        broadcastToRoom(
          authedRoomId,
          {
            type: 'TYPING',
            roomId: authedRoomId,
            typingUsers: Array.from(currentStore.typingUsers.values()),
          },
          ws
        );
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
        persistenceMode: externalRepo ? 'repository' : 'memory',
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

    // Repository-backed REST dispatch (fail-closed; never falls back to in-memory)
    if (externalRepo) {
      const repo = externalRepo;
      try {
        // CREATE ROOM
        if (req.method === 'POST' && pathname === '/api/rooms') {
          if (!createRoomLimiter.allow(getClientIp(req, trustProxy))) {
            sendJson(req, res, 429, { error: 'Too many rooms created. Please wait a moment.' });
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
            sendJson(req, res, 400, { error: `Duration must be between ${minDurationMinutes} and ${maxDurationMinutes} minutes` });
            return true;
          }
          let passwordHash: string | null = null;
          if (typeof body.password === 'string' && body.password.length > 0) {
            if (body.password.length > MAX_PASSWORD_LENGTH) {
              sendJson(req, res, 400, { error: `Password must be ${MAX_PASSWORD_LENGTH} characters or fewer` });
              return true;
            }
            passwordHash = await hashPassword(body.password);
          }
          const token = generateRoomToken();
          const roomId = crypto.randomUUID();
          const participantId = crypto.randomUUID();
          const sessionToken = generateSessionToken();
          const expiresAt = new Date(Date.now() + duration * 60 * 1000).toISOString();
          const created = await repo.createRoom({
            roomId,
            roomToken: token,
            expiresAt,
            burnOnExit: typeof body.burnOnExit === 'boolean' ? body.burnOnExit : true,
            typingEnabled: typeof body.typingEnabled === 'boolean' ? body.typingEnabled : true,
            isLocked: typeof body.isLocked === 'boolean' ? body.isLocked : false,
            passwordHash,
            ownerId: participantId,
            ownerNickname: nickname,
            ownerTokenHash: hashSessionToken(sessionToken),
          });
          sendJson(req, res, 201, {
            room: created.room,
            participant: { ...created.participant, session_token: sessionToken },
          });
          return true;
        }

        // JOIN ROOM
        const joinM = req.method === 'POST' ? pathname.match(ROUTE_ROOM_JOIN) : null;
        if (joinM) {
          if (!joinRoomLimiter.allow(getClientIp(req, trustProxy))) {
            sendJson(req, res, 429, { error: 'Too many join attempts. Please wait a moment.' });
            return true;
          }
          const token = normalizeServerToken(decodeURIComponent(joinM[1]));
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
          const lookup = await repo.getRoomByToken(token, true);
          if (!lookup) {
            sendJson(req, res, 404, { error: 'Room expired or not found' });
            return true;
          }
          if (lookup.room.is_locked) {
            sendJson(req, res, 403, { error: 'This room is locked by the owner' });
            return true;
          }
          if (lookup.passwordHash) {
            const pwKey = `${getClientIp(req, trustProxy)}:${token}`;
            const inFlight = inFlightPasswordChecks.get(pwKey) || 0;
            if (passwordFailLimiter.activeCount(pwKey) + inFlight >= PASSWORD_FAIL_LIMIT) {
              sendJson(req, res, 429, { error: 'Too many incorrect password attempts. Please wait a minute.' });
              return true;
            }
            const supplied = typeof body.password === 'string' ? body.password : '';
            if (!supplied) {
              passwordFailLimiter.allow(pwKey);
              sendJson(req, res, 401, { error: 'Incorrect room password' });
              return true;
            }
            inFlightPasswordChecks.set(pwKey, inFlight + 1);
            let ok = false;
            try {
              ok = await verifyPassword(supplied, lookup.passwordHash);
            } finally {
              const next = (inFlightPasswordChecks.get(pwKey) || 1) - 1;
              if (next <= 0) inFlightPasswordChecks.delete(pwKey);
              else inFlightPasswordChecks.set(pwKey, next);
            }
            if (!ok) {
              passwordFailLimiter.allow(pwKey);
              sendJson(req, res, 401, { error: 'Incorrect room password' });
              return true;
            }
          }
          const sessionToken = generateSessionToken();
          const tokenHash = hashSessionToken(sessionToken);
          const joined = await repo.joinRoom({
            roomToken: token,
            participantId: crypto.randomUUID(),
            nickname,
            tokenHash,
            maxParticipants: maxParticipantsPerRoom,
          });
          broadcastToRoom(joined.room.id, { type: 'SYSTEM', roomId: joined.room.id, text: `${nickname} joined the room` });
          const list = await repo.listParticipants(joined.room.id, tokenHash);
          broadcastToRoom(joined.room.id, {
            type: 'PARTICIPANTS',
            roomId: joined.room.id,
            participants: list.map((p) => ({ ...p, online: (activeParticipantSockets.get(p.id) || 0) > 0 })),
          });
          sendJson(req, res, 200, {
            room: joined.room,
            participant: { ...joined.participant, session_token: sessionToken },
          });
          return true;
        }

        // GET MESSAGES
        const gMsgM = req.method === 'GET' ? pathname.match(ROUTE_ROOM_MESSAGES) : null;
        if (gMsgM) {
          const roomId = gMsgM[1];
          if (!UUID_RE.test(roomId)) {
            sendJson(req, res, 404, { error: 'Room expired or not found' });
            return true;
          }
          const rawLimit = Number(searchParams.get('limit'));
          const msgs = await repo.getMessages(roomId, hashSessionToken(getHeaderToken(req)), {
            since: searchParams.get('since'),
            before: searchParams.get('before'),
            beforeId: searchParams.get('beforeId'),
            limit: Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 50,
          });
          sendJson(req, res, 200, msgs);
          return true;
        }

        // POST MESSAGE
        const pMsgM = req.method === 'POST' ? pathname.match(ROUTE_ROOM_MESSAGES) : null;
        if (pMsgM) {
          const roomId = pMsgM[1];
          if (!UUID_RE.test(roomId)) {
            sendJson(req, res, 404, { error: 'Room expired or not found' });
            return true;
          }
          const body = await parseJsonBody(req, maxBodyBytes);
          const sessionToken = getHeaderToken(req) || (typeof body.sessionToken === 'string' ? body.sessionToken : '');
          const tokenHash = hashSessionToken(sessionToken);
          const participantId = typeof body.participantId === 'string' ? body.participantId : '';
          if (!messageLimiter.allow(participantId)) {
            sendJson(req, res, 429, { error: 'Please wait a moment before sending another message' });
            return true;
          }
          const content = sanitizeText(body.content, 2000);
          if (!content) {
            sendJson(req, res, 400, { error: 'Message cannot be empty' });
            return true;
          }
          let expiresAt: string | null = null;
          if (body.ttlSeconds !== undefined && body.ttlSeconds !== null) {
            const ttl = body.ttlSeconds;
            if (typeof ttl !== 'number' || !Number.isInteger(ttl) || ttl < MIN_MSG_TTL_SECONDS || ttl > MAX_MSG_TTL_SECONDS) {
              sendJson(req, res, 400, { error: `Message TTL must be an integer between ${MIN_MSG_TTL_SECONDS} and ${MAX_MSG_TTL_SECONDS} seconds` });
              return true;
            }
            expiresAt = new Date(Date.now() + ttl * 1000).toISOString();
          }
          const replyToId = typeof body.replyToId === 'string' && UUID_RE.test(body.replyToId) ? body.replyToId : null;
          let replyPreviewText: string | null = null;
          if (replyToId) {
            const recent = await repo.getMessages(roomId, tokenHash, { limit: 200 });
            const target = recent.find((m) => m.id === replyToId);
            if (target && !target.deleted_at && !target.view_once) {
              replyPreviewText = sliceGraphemes(target.content, 60);
            }
          }
          const message = await repo.sendMessage({
            messageId: crypto.randomUUID(),
            roomId,
            participantId,
            tokenHash,
            content,
            clientId: typeof body.clientId === 'string' ? sanitizeText(body.clientId, 64) : null,
            replyToId,
            replyPreviewText,
            expiresAt,
            viewOnce: body.viewOnce === true,
          });
          broadcastToRoom(roomId, { type: 'MESSAGE', roomId, message });
          sendJson(req, res, 201, message);
          return true;
        }

        // EDIT MESSAGE
        const eMsgM = req.method === 'PATCH' ? pathname.match(ROUTE_ROOM_MESSAGE_ID) : null;
        if (eMsgM) {
          const [, roomId, messageId] = eMsgM;
          const body = await parseJsonBody(req, maxBodyBytes);
          const sessionToken = getHeaderToken(req) || (typeof body.sessionToken === 'string' ? body.sessionToken : '');
          const tokenHash = hashSessionToken(sessionToken);
          const clientIp = getClientIp(req, trustProxy);
          if (!editLimiter.allow(tokenHash) || !editLimiter.allow(`ip:${clientIp}`)) {
            sendJson(req, res, 429, { error: 'Too many edits. Please wait a moment.' });
            return true;
          }
          const content = sanitizeText(body.content, 2000);
          if (!content) {
            sendJson(req, res, 400, { error: 'Message cannot be empty' });
            return true;
          }
          const msg = await repo.editMessage(roomId, messageId, tokenHash, content);
          broadcastToRoom(roomId, { type: 'MESSAGE_UPDATED', roomId, message: msg });
          sendJson(req, res, 200, msg);
          return true;
        }

        // DELETE MESSAGE
        const dMsgM = req.method === 'DELETE' ? pathname.match(ROUTE_ROOM_MESSAGE_ID) : null;
        if (dMsgM) {
          const [, roomId, messageId] = dMsgM;
          const tokenHash = hashSessionToken(getHeaderToken(req));
          const clientIp = getClientIp(req, trustProxy);
          if (!deleteMsgLimiter.allow(tokenHash) || !deleteMsgLimiter.allow(`ip:${clientIp}`)) {
            sendJson(req, res, 429, { error: 'Too many deletions. Please wait a moment.' });
            return true;
          }
          const del = await repo.deleteMessage(roomId, messageId, tokenHash);
          broadcastToRoom(roomId, { type: 'MESSAGE_DELETED', roomId, messageId: del.messageId, deleted_at: del.deleted_at });
          sendJson(req, res, 200, { success: true, messageId: del.messageId, deleted_at: del.deleted_at });
          return true;
        }

        // VIEW ONCE
        const vMsgM = req.method === 'POST' ? pathname.match(ROUTE_ROOM_MESSAGE_VIEW) : null;
        if (vMsgM) {
          const [, roomId, messageId] = vMsgM;
          const tokenHash = hashSessionToken(getHeaderToken(req));
          const clientIp = getClientIp(req, trustProxy);
          if (!viewOnceLimiter.allow(tokenHash) || !viewOnceLimiter.allow(`ip:${clientIp}`)) {
            sendJson(req, res, 429, { error: 'Too many view requests. Please wait a moment.' });
            return true;
          }
          const revealed = await repo.consumeViewOnce(roomId, messageId, tokenHash);
          broadcastToRoom(roomId, { type: 'MESSAGE_VIEWED', roomId, messageId: revealed.messageId, viewed_at: revealed.viewed_at });
          sendJson(req, res, 200, revealed);
          return true;
        }

        // REACTIONS
        const rMsgM = req.method === 'POST' ? pathname.match(ROUTE_ROOM_MESSAGE_REACTIONS) : null;
        if (rMsgM) {
          const [, roomId, messageId] = rMsgM;
          const body = await parseJsonBody(req, maxBodyBytes);
          const sessionToken = getHeaderToken(req) || (typeof body.sessionToken === 'string' ? body.sessionToken : '');
          const tokenHash = hashSessionToken(sessionToken);
          const clientIp = getClientIp(req, trustProxy);
          if (!reactionLimiter.allow(tokenHash) || !reactionLimiter.allow(`ip:${clientIp}`)) {
            sendJson(req, res, 429, { error: 'Too many reactions. Please wait a moment.' });
            return true;
          }
          if (!isValidEmojiReaction(body.emoji)) {
            sendJson(req, res, 400, { error: 'Invalid Unicode emoji reaction' });
            return true;
          }
          const updated = await repo.toggleReaction(roomId, messageId, tokenHash, String(body.emoji).trim());
          broadcastToRoom(roomId, { type: 'MESSAGE_UPDATED', roomId, message: updated });
          sendJson(req, res, 200, updated);
          return true;
        }

        // ROOM SETTINGS (lock/unlock)
        const sMatch = req.method === 'PATCH' ? pathname.match(ROUTE_ROOM_SETTINGS) : null;
        if (sMatch) {
          const roomId = sMatch[1];
          const body = await parseJsonBody(req, maxBodyBytes);
          const tokenHash = hashSessionToken(getHeaderToken(req));
          if (!moderationLimiter.allow(tokenHash)) {
            sendJson(req, res, 429, { error: 'Too many setting updates. Please wait a moment.' });
            return true;
          }
          const room = await repo.updateRoomLock(roomId, tokenHash, Boolean(body.isLocked));
          broadcastToRoom(roomId, { type: 'ROOM_SETTINGS', roomId, is_locked: room.is_locked });
          sendJson(req, res, 200, room);
          return true;
        }

        // REMOVE PARTICIPANT
        const rmM = req.method === 'POST' ? pathname.match(ROUTE_ROOM_REMOVE_PARTICIPANT) : null;
        if (rmM) {
          const [, roomId, targetId] = rmM;
          const tokenHash = hashSessionToken(getHeaderToken(req));
          if (!moderationLimiter.allow(tokenHash)) {
            sendJson(req, res, 429, { error: 'Too many moderation actions. Please wait a moment.' });
            return true;
          }
          await repo.removeParticipant(roomId, tokenHash, targetId);
          closeParticipantSockets(roomId, targetId, WS_CLOSE_REMOVED, 'Removed by room owner');
          const list = await repo.listParticipants(roomId, tokenHash);
          broadcastToRoom(roomId, {
            type: 'PARTICIPANTS',
            roomId,
            participants: list.map((p) => ({ ...p, online: (activeParticipantSockets.get(p.id) || 0) > 0 })),
          });
          sendJson(req, res, 200, { success: true, removedParticipantId: targetId });
          return true;
        }

        // LEAVE ROOM
        const lvM = req.method === 'POST' ? pathname.match(ROUTE_ROOM_LEAVE) : null;
        if (lvM) {
          const roomId = lvM[1];
          const body = await parseJsonBody(req, maxBodyBytes);
          const participantId = typeof body.participantId === 'string' ? body.participantId : '';
          const tokenHash = hashSessionToken(getHeaderToken(req) || (typeof body.sessionToken === 'string' ? body.sessionToken : ''));
          const resLeave = await repo.leaveRoom(roomId, participantId, tokenHash);
          if (resLeave.roomDestroyed) {
            broadcastToRoom(roomId, { type: 'EXPIRED', roomId });
            clearRoomSockets(roomId, WS_CLOSE_EXPIRED, 'Room expired or deleted');
            repoTypingByRoom.delete(roomId);
            repoDeliveredByRoom.delete(roomId);
          } else if (resLeave.newOwnerId) {
            broadcastToRoom(roomId, { type: 'OWNER_CHANGED', roomId, ownerId: resLeave.newOwnerId });
          }
          sendJson(req, res, 200, { success: true });
          return true;
        }

        // GET ROOM BY TOKEN
        const grM = req.method === 'GET' ? pathname.match(ROUTE_ROOM_TOKEN) : null;
        if (grM) {
          const token = normalizeServerToken(decodeURIComponent(grM[1]));
          if (!ROOM_TOKEN_RE.test(token)) {
            sendJson(req, res, 404, { error: 'Room not found or expired' });
            return true;
          }
          const lookup = await repo.getRoomByToken(token, false);
          if (!lookup) {
            sendJson(req, res, 404, { error: 'Room not found or expired' });
            return true;
          }
          sendJson(req, res, 200, lookup.room);
          return true;
        }

        // DESTROY ROOM
        const drM = req.method === 'DELETE' ? pathname.match(ROUTE_ROOM_TOKEN) : null;
        if (drM) {
          const roomId = drM[1];
          if (!UUID_RE.test(roomId)) {
            sendJson(req, res, 404, { error: 'Room not found or expired' });
            return true;
          }
          const ok = await repo.destroyRoom(roomId, hashSessionToken(getHeaderToken(req)));
          if (!ok) {
            sendJson(req, res, 404, { error: 'Room not found or expired' });
            return true;
          }
          broadcastToRoom(roomId, { type: 'EXPIRED', roomId });
          clearRoomSockets(roomId, WS_CLOSE_EXPIRED, 'Room expired or deleted');
          repoTypingByRoom.delete(roomId);
          repoDeliveredByRoom.delete(roomId);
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
        if (err instanceof RepositoryError) {
          sendJson(req, res, err.httpStatus, { error: err.message });
          return true;
        }
        sendJson(req, res, 503, { error: 'Service temporarily unavailable' });
        return true;
      }
    }

    try {
      // CREATE ROOM: POST /api/rooms
      if (req.method === 'POST' && pathname === '/api/rooms') {
        if (!createRoomLimiter.allow(getClientIp(req, trustProxy))) {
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

        const burnOnExit = typeof body.burnOnExit === 'boolean' ? body.burnOnExit : true;
        const typingEnabled = typeof body.typingEnabled === 'boolean' ? body.typingEnabled : true;
        const isLocked = typeof body.isLocked === 'boolean' ? body.isLocked : false;

        let passwordHash: string | null = null;
        if (typeof body.password === 'string' && body.password.length > 0) {
          if (body.password.length > MAX_PASSWORD_LENGTH) {
            sendJson(req, res, 400, { error: `Password must be ${MAX_PASSWORD_LENGTH} characters or fewer` });
            return true;
          }
          passwordHash = await hashPassword(body.password);
        }

        const token = uniqueRoomToken();
        if (!token) {
          sendJson(req, res, 503, { error: 'Failed to allocate room code' });
          return true;
        }

        const id = crypto.randomUUID();
        const participantId = crypto.randomUUID();
        const now = new Date();
        const expiresAt = new Date(now.getTime() + duration * 60 * 1000);

        const room: Room = {
          id,
          room_token: token,
          expires_at: expiresAt.toISOString(),
          last_activity_at: now.toISOString(),
          created_at: now.toISOString(),
          owner_id: participantId,
          burn_on_exit: burnOnExit,
          typing_enabled: typingEnabled,
          requires_password: Boolean(passwordHash),
          is_locked: isLocked,
        };

        const participant: Participant = {
          id: participantId,
          room_id: id,
          nickname,
          session_token: generateSessionToken(),
          joined_at: now.toISOString(),
          last_seen_at: now.toISOString(),
        };

        rooms.set(id, {
          room,
          passwordHash,
          participants: new Map([[participant.id, participant]]),
          revokedSessionTokens: new Set(),
          messages: [],
          viewOnceContent: new Map(),
          deliveredByMessage: new Map(),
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
        if (!joinRoomLimiter.allow(getClientIp(req, trustProxy))) {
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

        if (targetStore.room.is_locked) {
          sendJson(req, res, 403, { error: 'This room is locked by the owner' });
          return true;
        }

        if (targetStore.passwordHash) {
          const pwKey = `${getClientIp(req, trustProxy)}:${token}`;
          const inFlight = inFlightPasswordChecks.get(pwKey) || 0;
          // Reserve capacity synchronously before async scrypt so parallel bursts cannot bypass 5/60s
          if (passwordFailLimiter.activeCount(pwKey) + inFlight >= PASSWORD_FAIL_LIMIT) {
            sendJson(req, res, 429, { error: 'Too many incorrect password attempts. Please wait a minute.' });
            return true;
          }
          const suppliedPassword = typeof body.password === 'string' ? body.password : '';
          if (!suppliedPassword) {
            passwordFailLimiter.allow(pwKey);
            sendJson(req, res, 401, { error: 'Incorrect room password' });
            return true;
          }
          inFlightPasswordChecks.set(pwKey, inFlight + 1);
          let passwordOk = false;
          try {
            passwordOk = await verifyPassword(suppliedPassword, targetStore.passwordHash);
          } finally {
            const next = (inFlightPasswordChecks.get(pwKey) || 1) - 1;
            if (next <= 0) {
              inFlightPasswordChecks.delete(pwKey);
            } else {
              inFlightPasswordChecks.set(pwKey, next);
            }
          }
          if (!passwordOk) {
            passwordFailLimiter.allow(pwKey);
            sendJson(req, res, 401, { error: 'Incorrect room password' });
            return true;
          }
        }

        // Revalidate synchronously after async verifyPassword() to close TOCTOU races
        if (rooms.get(targetStore.room.id) !== targetStore || isExpired(targetStore.room)) {
          if (rooms.get(targetStore.room.id) === targetStore) {
            destroyRoomInternal(targetStore.room.id, true);
          }
          sendJson(req, res, 404, { error: 'Room expired or not found' });
          return true;
        }
        if (targetStore.room.is_locked) {
          sendJson(req, res, 403, { error: 'This room is locked by the owner' });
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

        pruneExpiredMessages(store, Date.now(), true);

        const since = searchParams.get('since');
        if (since) {
          const sinceMs = Date.parse(since);
          if (Number.isFinite(sinceMs)) {
            const missed = store.messages.filter((m) => Date.parse(m.created_at) >= sinceMs);
            sendJson(req, res, 200, missed);
            return true;
          }
        }

        const before = searchParams.get('before');
        const beforeId = searchParams.get('beforeId');
        const rawLimit = Number(searchParams.get('limit'));
        if (before || (Number.isFinite(rawLimit) && rawLimit > 0)) {
          const limit = Math.min(200, Math.max(1, Number.isFinite(rawLimit) && rawLimit > 0 ? Math.floor(rawLimit) : 50));
          let list = store.messages;
          if (before) {
            const beforeMs = Date.parse(before);
            if (Number.isFinite(beforeMs)) {
              list = list.filter((m) => {
                const msgMs = Date.parse(m.created_at);
                if (msgMs < beforeMs) return true;
                if (msgMs === beforeMs && beforeId && UUID_RE.test(beforeId)) return m.id < beforeId;
                return false;
              });
            }
          }
          const page = list
            .slice()
            .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id.localeCompare(b.id))
            .slice(Math.max(0, list.length - limit));
          sendJson(req, res, 200, page);
          return true;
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

        const viewOnce = body.viewOnce === true;
        let msgExpiresAt: string | undefined;
        if (body.ttlSeconds !== undefined && body.ttlSeconds !== null) {
          const ttl = body.ttlSeconds;
          if (
            typeof ttl !== 'number' ||
            !Number.isInteger(ttl) ||
            ttl < MIN_MSG_TTL_SECONDS ||
            ttl > MAX_MSG_TTL_SECONDS
          ) {
            sendJson(req, res, 400, {
              error: `Message TTL must be an integer between ${MIN_MSG_TTL_SECONDS} and ${MAX_MSG_TTL_SECONDS} seconds`,
            });
            return true;
          }
          msgExpiresAt = new Date(Date.now() + ttl * 1000).toISOString();
        }

        const now = new Date();
        pruneExpiredMessages(store, now.getTime(), true);
        const clientId = typeof body.clientId === 'string' ? sanitizeText(body.clientId, 64) : undefined;
        const replyToId = typeof body.replyToId === 'string' && UUID_RE.test(body.replyToId) ? body.replyToId : undefined;
        let replyPreview: ReplyPreview | undefined;
        if (replyToId) {
          const target = store.messages.find((m) => m.id === replyToId);
          if (target) {
            replyPreview = {
              id: target.id,
              nickname: target.nickname,
              content: target.deleted_at
                ? 'This message was deleted'
                : target.view_once
                ? 'One-time message'
                : sliceGraphemes(target.content, 60),
              ...(target.deleted_at ? { deleted: true } : {}),
            };
          }
        }
        const msgId = crypto.randomUUID();
        // Never expose view-once plaintext on the Message object or broadcasts
        const message: Message = {
          id: msgId,
          room_id: roomId,
          participant_id: participant.id,
          nickname: participant.nickname,
          content: viewOnce ? '' : content,
          created_at: now.toISOString(),
          status: 'sent',
          ...(clientId ? { client_id: clientId } : {}),
          ...(replyPreview ? { reply_to_id: replyPreview.id, reply_to_preview: replyPreview } : {}),
          ...(msgExpiresAt ? { expires_at: msgExpiresAt } : {}),
          ...(viewOnce ? { view_once: true } : {}),
        };

        if (viewOnce) {
          store.viewOnceContent.set(msgId, content);
        }

        store.messages.push(message);
        if (store.messages.length > maxMessagesPerRoom) {
          const evicted = store.messages.splice(0, store.messages.length - maxMessagesPerRoom);
          for (const m of evicted) {
            store.deliveredByMessage.delete(m.id);
            store.viewOnceContent.delete(m.id);
          }
        }
        store.room.last_activity_at = now.toISOString();
        participant.last_seen_at = now.toISOString();

        broadcastToRoom(roomId, { type: 'MESSAGE', roomId, message });
        sendJson(req, res, 201, message);
        return true;
      }

      // EDIT MESSAGE: PATCH /api/rooms/:roomId/messages/:messageId
      const editMsgMatch = req.method === 'PATCH' ? pathname.match(ROUTE_ROOM_MESSAGE_ID) : null;
      if (editMsgMatch) {
        const [, roomId, messageId] = editMsgMatch;
        if (!UUID_RE.test(roomId) || !UUID_RE.test(messageId)) {
          sendJson(req, res, 404, { error: 'Message not found' });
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
        const clientIp = getClientIp(req, trustProxy);
        if (!editLimiter.allow(participant.id) || !editLimiter.allow(`ip:${clientIp}`)) {
          sendJson(req, res, 429, { error: 'Too many edits. Please wait a moment.' });
          return true;
        }
        const msg = store.messages.find((m) => m.id === messageId);
        if (!msg) {
          sendJson(req, res, 404, { error: 'Message not found' });
          return true;
        }
        if (msg.participant_id !== participant.id) {
          sendJson(req, res, 403, { error: 'You can only edit your own messages' });
          return true;
        }
        if (msg.deleted_at || msg.view_once) {
          sendJson(req, res, 400, { error: 'Cannot edit this message' });
          return true;
        }
        const content = sanitizeText(body.content, 2000);
        if (!content) {
          sendJson(req, res, 400, { error: 'Message cannot be empty' });
          return true;
        }
        msg.content = content;
        msg.edited_at = new Date().toISOString();
        broadcastToRoom(roomId, { type: 'MESSAGE_UPDATED', roomId, message: msg });
        sendJson(req, res, 200, msg);
        return true;
      }

      // DELETE MESSAGE (tombstone): DELETE /api/rooms/:roomId/messages/:messageId
      const delMsgMatch = req.method === 'DELETE' ? pathname.match(ROUTE_ROOM_MESSAGE_ID) : null;
      if (delMsgMatch) {
        const [, roomId, messageId] = delMsgMatch;
        if (!UUID_RE.test(roomId) || !UUID_RE.test(messageId)) {
          sendJson(req, res, 404, { error: 'Message not found' });
          return true;
        }
        const store = rooms.get(roomId);
        if (!store || isExpired(store.room)) {
          if (store) destroyRoomInternal(roomId, true);
          sendJson(req, res, 404, { error: 'Room expired or not found' });
          return true;
        }
        const sessionToken = getHeaderToken(req);
        const participant = verifyRoomSession(store, sessionToken);
        if (!participant) {
          sendJson(req, res, 401, { error: 'Valid participant session required' });
          return true;
        }
        const clientIp = getClientIp(req, trustProxy);
        if (!deleteMsgLimiter.allow(participant.id) || !deleteMsgLimiter.allow(`ip:${clientIp}`)) {
          sendJson(req, res, 429, { error: 'Too many deletions. Please wait a moment.' });
          return true;
        }
        const msg = store.messages.find((m) => m.id === messageId);
        if (!msg) {
          sendJson(req, res, 404, { error: 'Message not found' });
          return true;
        }
        if (msg.participant_id !== participant.id) {
          sendJson(req, res, 403, { error: 'You can only delete your own messages' });
          return true;
        }
        msg.content = '';
        msg.deleted_at = new Date().toISOString();
        delete msg.reactions;
        store.viewOnceContent.delete(msg.id);
        broadcastToRoom(roomId, { type: 'MESSAGE_DELETED', roomId, messageId: msg.id, deleted_at: msg.deleted_at });
        sendJson(req, res, 200, { success: true, messageId: msg.id, deleted_at: msg.deleted_at });
        return true;
      }

      // ATOMIC ONE-TIME-VIEW REVEAL: POST /api/rooms/:roomId/messages/:messageId/view
      const viewMatch = req.method === 'POST' ? pathname.match(ROUTE_ROOM_MESSAGE_VIEW) : null;
      if (viewMatch) {
        const [, roomId, messageId] = viewMatch;
        if (!UUID_RE.test(roomId) || !UUID_RE.test(messageId)) {
          sendJson(req, res, 404, { error: 'Message not found' });
          return true;
        }
        const store = rooms.get(roomId);
        if (!store || isExpired(store.room)) {
          if (store) destroyRoomInternal(roomId, true);
          sendJson(req, res, 404, { error: 'Room expired or not found' });
          return true;
        }
        pruneExpiredMessages(store, Date.now(), true);
        const caller = verifyRoomSession(store, getHeaderToken(req));
        if (!caller) {
          sendJson(req, res, 401, { error: 'Valid room session token required' });
          return true;
        }
        const clientIp = getClientIp(req, trustProxy);
        if (!viewOnceLimiter.allow(caller.id) || !viewOnceLimiter.allow(`ip:${clientIp}`)) {
          sendJson(req, res, 429, { error: 'Too many view requests. Please wait a moment.' });
          return true;
        }
        const msg = store.messages.find((m) => m.id === messageId);
        if (!msg || !msg.view_once) {
          sendJson(req, res, 404, { error: 'One-time message not found' });
          return true;
        }
        if (msg.participant_id === caller.id) {
          sendJson(req, res, 403, { error: 'Sender cannot consume their own one-time message' });
          return true;
        }
        // Atomic synchronous consume: zero awaits between check, read, and delete
        const secret = store.viewOnceContent.get(messageId);
        if (!secret || msg.viewed_at || msg.deleted_at) {
          sendJson(req, res, 410, { error: 'This one-time message has already been viewed or expired' });
          return true;
        }
        const nowIso = new Date().toISOString();
        store.viewOnceContent.delete(messageId);
        msg.viewed_at = nowIso;
        msg.deleted_at = nowIso;
        msg.content = '';
        delete msg.reactions;

        broadcastToRoom(roomId, {
          type: 'MESSAGE_VIEWED',
          roomId,
          messageId: msg.id,
          viewed_at: nowIso,
        });
        sendJson(req, res, 200, { messageId: msg.id, content: secret, viewed_at: nowIso });
        return true;
      }

      // TOGGLE EMOJI REACTION: POST /api/rooms/:roomId/messages/:messageId/reactions
      const reactMatch = req.method === 'POST' ? pathname.match(ROUTE_ROOM_MESSAGE_REACTIONS) : null;
      if (reactMatch) {
        const [, roomId, messageId] = reactMatch;
        if (!UUID_RE.test(roomId) || !UUID_RE.test(messageId)) {
          sendJson(req, res, 404, { error: 'Message not found' });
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
        const clientIp = getClientIp(req, trustProxy);
        if (!reactionLimiter.allow(participant.id) || !reactionLimiter.allow(`ip:${clientIp}`)) {
          sendJson(req, res, 429, { error: 'Too many reactions. Please wait a moment.' });
          return true;
        }
        const emoji = body.emoji;
        if (!isValidEmojiReaction(emoji)) {
          sendJson(req, res, 400, { error: 'Invalid Unicode emoji reaction' });
          return true;
        }
        pruneExpiredMessages(store, Date.now(), true);
        const msg = store.messages.find((m) => m.id === messageId);
        if (!msg || msg.deleted_at || msg.viewed_at) {
          sendJson(req, res, 404, { error: 'Message not found or deleted' });
          return true;
        }
        if (msg.view_once) {
          sendJson(req, res, 400, { error: 'Reactions are not supported on one-time messages' });
          return true;
        }
        const key = emoji.trim();
        const reactions: Record<string, string[]> = { ...(msg.reactions || {}) };
        const existing = reactions[key] || [];
        if (existing.includes(participant.id)) {
          const next = existing.filter((id) => id !== participant.id);
          if (next.length === 0) {
            delete reactions[key];
          } else {
            reactions[key] = next;
          }
        } else {
          if (!reactions[key] && Object.keys(reactions).length >= MAX_DISTINCT_REACTIONS_PER_MSG) {
            sendJson(req, res, 400, { error: 'Reaction limit reached for this message' });
            return true;
          }
          reactions[key] = [...existing, participant.id];
        }
        msg.reactions = Object.keys(reactions).length > 0 ? reactions : undefined;
        broadcastToRoom(roomId, { type: 'MESSAGE_UPDATED', roomId, message: msg });
        sendJson(req, res, 200, msg);
        return true;
      }

      // UPDATE ROOM SETTINGS (owner-only): PATCH /api/rooms/:roomId/settings
      const settingsMatch = req.method === 'PATCH' ? pathname.match(ROUTE_ROOM_SETTINGS) : null;
      if (settingsMatch) {
        const roomId = settingsMatch[1];
        if (!UUID_RE.test(roomId)) {
          sendJson(req, res, 404, { error: 'Room not found or expired' });
          return true;
        }
        // Parse and size-limit body BEFORE auth/mutation so no await sits between final checks and write
        const body = await parseJsonBody(req, maxBodyBytes);
        const store = rooms.get(roomId);
        if (!store || isExpired(store.room)) {
          if (store) destroyRoomInternal(roomId, true);
          sendJson(req, res, 404, { error: 'Room expired or not found' });
          return true;
        }
        const caller = verifyRoomSession(store, getHeaderToken(req));
        if (!caller) {
          sendJson(req, res, 401, { error: 'Valid room session token required' });
          return true;
        }
        if (!moderationLimiter.allow(caller.id)) {
          sendJson(req, res, 429, { error: 'Too many setting updates. Please wait a moment.' });
          return true;
        }
        if (caller.id !== store.creatorId) {
          sendJson(req, res, 403, { error: 'Only the room owner can change room settings' });
          return true;
        }
        if (typeof body.isLocked === 'boolean' && body.isLocked !== store.room.is_locked) {
          store.room.is_locked = body.isLocked;
          broadcastToRoom(roomId, {
            type: 'ROOM_SETTINGS',
            roomId,
            is_locked: store.room.is_locked,
          });
          broadcastToRoom(roomId, {
            type: 'SYSTEM',
            roomId,
            text: store.room.is_locked ? 'Room locked by the owner (invite-only)' : 'Room unlocked by the owner',
          });
        }
        sendJson(req, res, 200, store.room);
        return true;
      }

      // REMOVE / KICK PARTICIPANT (owner-only): POST /api/rooms/:roomId/participants/:participantId/remove
      const removeMatch = req.method === 'POST' ? pathname.match(ROUTE_ROOM_REMOVE_PARTICIPANT) : null;
      if (removeMatch) {
        const [, roomId, targetId] = removeMatch;
        if (!UUID_RE.test(roomId) || !UUID_RE.test(targetId)) {
          sendJson(req, res, 404, { error: 'Room or participant not found' });
          return true;
        }
        const store = rooms.get(roomId);
        if (!store || isExpired(store.room)) {
          if (store) destroyRoomInternal(roomId, true);
          sendJson(req, res, 404, { error: 'Room expired or not found' });
          return true;
        }
        const caller = verifyRoomSession(store, getHeaderToken(req));
        if (!caller) {
          sendJson(req, res, 401, { error: 'Valid room session token required' });
          return true;
        }
        if (!moderationLimiter.allow(caller.id)) {
          sendJson(req, res, 429, { error: 'Too many moderation actions. Please wait a moment.' });
          return true;
        }
        if (caller.id !== store.creatorId) {
          sendJson(req, res, 403, { error: 'Only the room owner can remove participants' });
          return true;
        }
        if (targetId === caller.id) {
          sendJson(req, res, 400, { error: 'Owner cannot remove themselves; leave or delete the room instead' });
          return true;
        }
        const target = store.participants.get(targetId);
        if (!target) {
          sendJson(req, res, 404, { error: 'Participant not found' });
          return true;
        }

        // Revoke session server-side BEFORE closing WebSocket
        store.revokedSessionTokens.add(target.session_token);
        closeParticipantSockets(roomId, targetId, WS_CLOSE_REMOVED, 'Removed by room owner');
        removeParticipant(roomId, targetId, `${target.nickname} was removed by the room owner`);

        sendJson(req, res, 200, { success: true, removedParticipantId: targetId });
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

      // DESTROY ROOM (owner-only): DELETE /api/rooms/:roomId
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

        const caller = verifyRoomSession(store, getHeaderToken(req));
        if (!caller) {
          sendJson(req, res, 401, { error: 'Valid room session token required' });
          return true;
        }

        if (caller.id !== store.creatorId) {
          sendJson(req, res, 403, { error: 'Only the room owner can delete this room' });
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
    editLimiter.clear();
    deleteMsgLimiter.clear();
    reactionLimiter.clear();
    moderationLimiter.clear();
    createRoomLimiter.clear();
    joinRoomLimiter.clear();
    passwordFailLimiter.clear();
    inFlightPasswordChecks.clear();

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
