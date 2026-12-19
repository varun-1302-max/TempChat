import type { Room, Participant, Message, TypingUser, RoomOptions } from '../types';
import {
  generateRoomToken,
  generateSessionToken,
  generateUuid,
  isValidEmojiReaction,
  sanitizeMessage,
  sliceGraphemes,
} from './crypto';
import { ensureSupabaseClient, getSupabaseClient, getSupabaseConfig } from './supabase';
import type { RealtimeChannel } from '@supabase/supabase-js';

export type ConnectionStatus = 'connected' | 'reconnecting' | 'disconnected';

export interface RoomSubscriptionCallbacks {
  onMessage: (message: Message) => void;
  onMessageDelivered?: (messageId: string) => void;
  onMessageUpdated?: (message: Message) => void;
  onMessageDeleted?: (messageId: string, deletedAt: string) => void;
  onMessageViewed?: (messageId: string, viewedAt: string) => void;
  onParticipantsUpdate: (participants: { id: string; nickname: string; online?: boolean }[]) => void;
  onSystemEvent: (text: string) => void;
  onTyping: (typingUsers: TypingUser[]) => void;
  onOwnerChanged?: (ownerId: string) => void;
  onRoomSettings?: (settings: { is_locked: boolean }) => void;
  onRemoved?: () => void;
  onRoomExpired: () => void;
  onConnectionStatus?: (status: ConnectionStatus) => void;
  onSignal?: (fromParticipantId: string, fromNickname: string, payload: unknown) => void;
}

// Rate limiter helper: max 5 messages per 3 seconds per participant, with periodic pruning
class MessageRateLimiter {
  private userTimestamps = new Map<string, number[]>();
  private limit = 5;
  private windowMs = 3000;
  private ops = 0;

  canSend(participantId: string): boolean {
    const now = Date.now();
    const list = this.userTimestamps.get(participantId);
    const timestamps = list ? list.filter((t) => now - t < this.windowMs) : [];
    if (timestamps.length >= this.limit) {
      this.userTimestamps.set(participantId, timestamps);
      return false;
    }
    timestamps.push(now);
    this.userTimestamps.set(participantId, timestamps);

    if (++this.ops % 50 === 0) {
      this.prune(now);
    }
    return true;
  }

  private prune(now: number): void {
    for (const [id, list] of this.userTimestamps) {
      const active = list.filter((t) => now - t < this.windowMs);
      if (active.length === 0) {
        this.userTimestamps.delete(id);
      } else {
        this.userTimestamps.set(id, active);
      }
    }
  }
}

const rateLimiter = new MessageRateLimiter();

// ==============================================================================
// LOCAL STORAGE & BROADCAST ENGINE (offline / Node test fallback)
// ==============================================================================

const LOCAL_ROOMS_KEY = 'tempchat_local_rooms';
const LOCAL_ROOM_SECRETS_KEY = 'tempchat_local_room_secrets';
const LOCAL_PARTICIPANTS_KEY = 'tempchat_local_participants';
const LOCAL_MESSAGES_KEY = 'tempchat_local_messages';

const PBKDF2_ALGO = 'pbkdf2-sha256';
const PBKDF2_MIN_ITERATIONS = 100_000;
const HEX_32_RE = /^[0-9a-f]{32}$/i;
const HEX_64_RE = /^[0-9a-f]{64}$/i;

function bytesToHex(bytes: Uint8Array): string {
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function hexToBytes(hex: string): Uint8Array {
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function constantTimeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

async function derivePbkdf2Key(password: string, salt: Uint8Array, iterations: number): Promise<Uint8Array> {
  const keyMaterial = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(password),
    'PBKDF2',
    false,
    ['deriveBits']
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: salt as BufferSource, iterations, hash: 'SHA-256' },
    keyMaterial,
    256
  );
  return new Uint8Array(bits);
}

async function hashLocalPassword(password: string): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const derived = await derivePbkdf2Key(password, salt, PBKDF2_MIN_ITERATIONS);
  return `${PBKDF2_ALGO}:${PBKDF2_MIN_ITERATIONS}:${bytesToHex(salt)}:${bytesToHex(derived)}`;
}

async function verifyLocalPassword(password: string, stored: string): Promise<boolean> {
  if (typeof password !== 'string' || typeof stored !== 'string') return false;
  try {
    const parts = stored.split(':');
    if (parts.length !== 4) return false;
    const [algo, iterRaw, saltHex, keyHex] = parts;
    if (algo !== PBKDF2_ALGO) return false;
    const iterations = Number(iterRaw);
    if (!Number.isInteger(iterations) || iterations < PBKDF2_MIN_ITERATIONS || iterations > 1_000_000) {
      return false;
    }
    if (!HEX_32_RE.test(saltHex) || !HEX_64_RE.test(keyHex)) return false;
    const salt = hexToBytes(saltHex);
    const expected = hexToBytes(keyHex);
    const derived = await derivePbkdf2Key(password, salt, iterations);
    return constantTimeEqualBytes(derived, expected);
  } catch {
    return false;
  }
}

function getLocalSecrets(): Record<string, string> {
  try {
    const raw = localStorage.getItem(LOCAL_ROOM_SECRETS_KEY);
    return raw ? JSON.parse(raw) : {};
  } catch {
    return {};
  }
}

function setLocalSecrets(secrets: Record<string, string>): void {
  try {
    localStorage.setItem(LOCAL_ROOM_SECRETS_KEY, JSON.stringify(secrets));
  } catch {
    // ignore storage errors
  }
}
const MAX_RECONNECT_ATTEMPTS = 12;
const WS_CLOSE_EXPIRED = 4000;
const WS_CLOSE_UNAUTHORIZED = 4001;
const WS_CLOSE_REMOVED = 4003;

function getLocalData<T>(key: string): T[] {
  try {
    const raw = localStorage.getItem(key);
    return raw ? JSON.parse(raw) : [];
  } catch {
    return [];
  }
}

function setLocalData<T>(key: string, data: T[]): void {
  try {
    localStorage.setItem(key, JSON.stringify(data));
  } catch (err) {
    console.error(`Error saving ${key}:`, err);
  }
}

const localViewOnceSecrets = new Map<string, { roomId: string; content: string }>();

function clearLocalViewOnceSecretsForRoom(roomId: string): void {
  for (const [msgId, entry] of localViewOnceSecrets) {
    if (entry.roomId === roomId) {
      localViewOnceSecrets.delete(msgId);
    }
  }
}

function cleanupLocalExpired(): void {
  const now = new Date().toISOString();
  const rooms = getLocalData<Room>(LOCAL_ROOMS_KEY);
  const validRooms = rooms.filter((r) => r.expires_at > now);
  const expiredRoomIds = new Set(rooms.filter((r) => r.expires_at <= now).map((r) => r.id));

  if (expiredRoomIds.size > 0) {
    setLocalData(LOCAL_ROOMS_KEY, validRooms);
    setLocalData(
      LOCAL_PARTICIPANTS_KEY,
      getLocalData<Participant>(LOCAL_PARTICIPANTS_KEY).filter((p) => !expiredRoomIds.has(p.room_id))
    );
    setLocalData(
      LOCAL_MESSAGES_KEY,
      getLocalData<Message>(LOCAL_MESSAGES_KEY).filter((m) => !expiredRoomIds.has(m.room_id))
    );
    const secrets = getLocalSecrets();
    let secretsChanged = false;
    for (const id of expiredRoomIds) {
      clearLocalViewOnceSecretsForRoom(id);
      if (id in secrets) {
        delete secrets[id];
        secretsChanged = true;
      }
    }
    if (secretsChanged) {
      setLocalSecrets(secrets);
    }
  }
}

let localBroadcastChannel: BroadcastChannel | null = null;
try {
  if (typeof window !== 'undefined' && 'BroadcastChannel' in window) {
    localBroadcastChannel = new BroadcastChannel('tempchat_local_hub');
  }
} catch {
  localBroadcastChannel = null;
}

interface LocalSubscriptionEntry {
  participantId: string;
  sessionToken: string;
  callbacks: RoomSubscriptionCallbacks;
}

const activeLocalSubscriptions = new Map<string, Set<LocalSubscriptionEntry>>();
const activeLocalTyping = new Map<string, Map<string, TypingUser>>();
const activeSupabaseChannels = new Map<string, RealtimeChannel>();
const activeWebSockets = new Map<string, WebSocket>();
const serverBackedRooms = new Set<string>();
const roomLastMessageAt = new Map<string, string>();

if (localBroadcastChannel) {
  localBroadcastChannel.onmessage = (event) => {
    const data = event.data;
    if (!data || !data.roomId) return;

    const listeners = activeLocalSubscriptions.get(data.roomId);
    if (!listeners) return;

    if (data.type === 'MESSAGE' && data.message) {
      listeners.forEach((e) => e.callbacks.onMessage(data.message));
    } else if (data.type === 'MESSAGE_UPDATED' && data.message) {
      listeners.forEach((e) => e.callbacks.onMessageUpdated?.(data.message));
    } else if (data.type === 'MESSAGE_DELETED' && data.messageId) {
      listeners.forEach((e) => e.callbacks.onMessageDeleted?.(data.messageId, data.deleted_at || new Date().toISOString()));
    } else if (data.type === 'MESSAGE_VIEWED' && data.messageId) {
      listeners.forEach((e) => e.callbacks.onMessageViewed?.(data.messageId, data.viewed_at || new Date().toISOString()));
    } else if (data.type === 'SYSTEM' && data.text) {
      listeners.forEach((e) => e.callbacks.onSystemEvent(data.text));
    } else if (data.type === 'PARTICIPANTS' && data.participants) {
      listeners.forEach((e) => e.callbacks.onParticipantsUpdate(data.participants));
    } else if (data.type === 'TYPING' && data.typingUsers) {
      listeners.forEach((e) => e.callbacks.onTyping(data.typingUsers));
    } else if (data.type === 'OWNER_CHANGED' && data.ownerId) {
      listeners.forEach((e) => e.callbacks.onOwnerChanged?.(data.ownerId));
    } else if (data.type === 'ROOM_SETTINGS' && typeof data.is_locked === 'boolean') {
      listeners.forEach((e) => e.callbacks.onRoomSettings?.({ is_locked: data.is_locked }));
    } else if (data.type === 'REMOVED' && typeof data.participantId === 'string' && data.participantId) {
      // Only kick the matching participant if their record was actually removed from local store
      const stillPresent = getLocalData<Participant>(LOCAL_PARTICIPANTS_KEY).some(
        (p) => p.room_id === data.roomId && p.id === data.participantId
      );
      if (stillPresent) return;
      listeners.forEach((e) => {
        if (e.participantId === data.participantId) {
          removeStoredSession(data.roomId);
          e.callbacks.onRemoved?.();
        }
      });
    } else if (data.type === 'SIGNAL' && typeof data.fromParticipantId === 'string' && data.payload !== undefined) {
      listeners.forEach((e) => {
        if (e.participantId === data.targetParticipantId) {
          e.callbacks.onSignal?.(data.fromParticipantId, data.fromNickname || 'Peer', data.payload);
        }
      });
    } else if (data.type === 'EXPIRED') {
      listeners.forEach((e) => e.callbacks.onRoomExpired());
    }
  };
}

// ==============================================================================
// SERVER API HTTP CLIENT HELPER
// ==============================================================================

interface ServerResponse<T = any> {
  reachable: boolean;
  ok: boolean;
  status: number;
  data: T | null;
  error?: string;
}

function canReachHttpServer(): boolean {
  return (
    typeof window !== 'undefined' &&
    Boolean(window.location?.host) &&
    typeof fetch === 'function'
  );
}

async function fetchServer<T = any>(
  path: string,
  options?: RequestInit,
  sessionToken?: string
): Promise<ServerResponse<T>> {
  if (!canReachHttpServer()) {
    return { reachable: false, ok: false, status: 0, data: null };
  }

  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...((options?.headers as Record<string, string>) || {}),
    };
    if (sessionToken) {
      headers['X-Session-Token'] = sessionToken;
    }

    const res = await fetch(path, { ...options, headers });

    if (res.status === 204) {
      return { reachable: true, ok: true, status: 204, data: null };
    }

    const json = await res.json().catch(() => null);

    if (!res.ok) {
      return {
        reachable: true,
        ok: false,
        status: res.status,
        data: null,
        error: (json && typeof json.error === 'string' && json.error) || `Server error ${res.status}`,
      };
    }

    return { reachable: true, ok: true, status: res.status, data: json as T };
  } catch {
    return { reachable: false, ok: false, status: 0, data: null };
  }
}

function readStoredSession(roomId: string): Participant | null {
  try {
    const raw = sessionStorage.getItem(`tempchat_session_${roomId}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Participant;
    return parsed && parsed.room_id === roomId && parsed.session_token ? parsed : null;
  } catch {
    return null;
  }
}

function saveStoredSession(roomId: string, participant: Participant): void {
  try {
    sessionStorage.setItem(`tempchat_session_${roomId}`, JSON.stringify(participant));
  } catch {
    // Ignore sessionStorage errors
  }
}

function removeStoredSession(roomId: string): void {
  try {
    sessionStorage.removeItem(`tempchat_session_${roomId}`);
  } catch {
    // Ignore sessionStorage errors
  }
}

// ==============================================================================
// UNIFIED CHAT SERVICE IMPLEMENTATION
// ==============================================================================

export class ChatService {
  /**
   * Normalize room token from code, URL, path, or hash
   */
  static normalizeToken(raw: string): string {
    let t = raw.trim().toLowerCase();
    if (t.includes('room=')) {
      try {
        const url = new URL(t, typeof window !== 'undefined' && window.location?.origin ? window.location.origin : 'http://localhost');
        const param = url.searchParams.get('room');
        if (param) t = param.trim().toLowerCase();
      } catch {
        const match = t.match(/room=([a-z0-9_-]+)/i);
        if (match) t = match[1].toLowerCase();
      }
    } else if (t.includes('/room/')) {
      const parts = t.split('/room/');
      if (parts[1]) t = parts[1].split(/[?#]/)[0].trim().toLowerCase();
    } else if (t.startsWith('#')) {
      t = t.replace(/^#+/, '').trim().toLowerCase();
    }

    t = t.replace(/[^a-z0-9_-]/g, '');

    if (!t.startsWith('tc-')) {
      if (t.startsWith('tc')) {
        const rest = t.slice(2).replace(/[^a-z0-9]/g, '');
        if (rest.length === 8) {
          return `tc-${rest.slice(0, 4)}-${rest.slice(4)}`;
        }
      }
      const cleanChars = t.replace(/[^a-z0-9]/g, '');
      if (cleanChars.length === 8) {
        return `tc-${cleanChars.slice(0, 4)}-${cleanChars.slice(4)}`;
      }
    }

    return t;
  }

  /**
   * Create a new temporary chat room
   */
  static async createRoom(
    nickname: string,
    durationMinutes: number,
    options?: RoomOptions
  ): Promise<{ room: Room; participant: Participant }> {
    const cleanNick = sanitizeMessage(nickname).slice(0, 30);
    if (!cleanNick) throw new Error('Nickname is required');
    const burnOnExit = options?.burnOnExit ?? true;
    const typingEnabled = options?.typingEnabled ?? true;
    const isLocked = options?.isLocked ?? false;
    const password = typeof options?.password === 'string' && options.password.length > 0 ? options.password : undefined;
    if (password && password.length > 128) {
      throw new Error('Password must be 128 characters or fewer');
    }

    const supabase = await ensureSupabaseClient();

    // 1. SUPABASE CLOUD (If configured)
    if (supabase) {
      const token = generateRoomToken();
      const sessionToken = generateSessionToken();
      const now = new Date();
      const expiresAt = new Date(now.getTime() + durationMinutes * 60 * 1000);

      const { data: roomData, error: roomError } = await supabase
        .from('rooms')
        .insert({
          room_token: token,
          expires_at: expiresAt.toISOString(),
          last_activity_at: now.toISOString(),
          created_at: now.toISOString(),
        })
        .select()
        .single();

      if (roomError || !roomData) {
        throw new Error(roomError?.message || 'Failed to create room in database');
      }

      const { data: partData, error: partError } = await supabase
        .from('participants')
        .insert({
          room_id: roomData.id,
          nickname: cleanNick,
          session_token: sessionToken,
          joined_at: now.toISOString(),
          last_seen_at: now.toISOString(),
        })
        .select()
        .single();

      if (partError || !partData) {
        throw new Error(partError?.message || 'Failed to register participant');
      }

      saveStoredSession(roomData.id, partData as Participant);
      return { room: roomData as Room, participant: partData as Participant };
    }

    // 2. BUILT-IN BACKEND SERVER
    const serverRes = await fetchServer<{ room: Room; participant: Participant }>('/api/rooms', {
      method: 'POST',
      body: JSON.stringify({
        nickname: cleanNick,
        durationMinutes,
        burnOnExit,
        typingEnabled,
        isLocked,
        ...(password ? { password } : {}),
      }),
    });

    if (serverRes.reachable) {
      if (!serverRes.ok || !serverRes.data?.room || !serverRes.data?.participant) {
        throw new Error(serverRes.error || 'Failed to create room');
      }
      serverBackedRooms.add(serverRes.data.room.id);
      saveStoredSession(serverRes.data.room.id, serverRes.data.participant);
      return serverRes.data;
    }

    // 3. OFFLINE / NODE TEST FALLBACK
    cleanupLocalExpired();
    const token = generateRoomToken();
    const sessionToken = generateSessionToken();
    const now = new Date();
    const expiresAt = new Date(now.getTime() + durationMinutes * 60 * 1000);

    const newPartId = generateUuid();
    const newRoom: Room = {
      id: generateUuid(),
      room_token: token,
      expires_at: expiresAt.toISOString(),
      last_activity_at: now.toISOString(),
      created_at: now.toISOString(),
      owner_id: newPartId,
      burn_on_exit: burnOnExit,
      typing_enabled: typingEnabled,
      requires_password: Boolean(password),
      is_locked: isLocked,
    };

    if (password) {
      const secrets = getLocalSecrets();
      secrets[newRoom.id] = await hashLocalPassword(password);
      setLocalSecrets(secrets);
    }

    const newPart: Participant = {
      id: newPartId,
      room_id: newRoom.id,
      nickname: cleanNick,
      session_token: sessionToken,
      joined_at: now.toISOString(),
      last_seen_at: now.toISOString(),
    };

    const rooms = getLocalData<Room>(LOCAL_ROOMS_KEY);
    rooms.push(newRoom);
    setLocalData(LOCAL_ROOMS_KEY, rooms);

    const parts = getLocalData<Participant>(LOCAL_PARTICIPANTS_KEY);
    parts.push(newPart);
    setLocalData(LOCAL_PARTICIPANTS_KEY, parts);

    saveStoredSession(newRoom.id, newPart);
    return { room: newRoom, participant: newPart };
  }

  /**
   * Find an active room by token
   */
  static async getRoomByToken(token: string): Promise<Room | null> {
    const cleanToken = this.normalizeToken(token);
    if (!cleanToken) return null;

    const supabase = await ensureSupabaseClient();

    // 1. SUPABASE CLOUD
    if (supabase) {
      const { data, error } = await supabase
        .from('rooms')
        .select('*')
        .eq('room_token', cleanToken)
        .maybeSingle();

      if (error || !data) return null;

      if (new Date(data.expires_at).getTime() <= Date.now()) {
        await supabase.from('rooms').delete().eq('id', data.id);
        return null;
      }

      return data as Room;
    }

    // 2. BUILT-IN BACKEND SERVER (never fall back to localStorage on explicit server 404/error)
    const serverRes = await fetchServer<Room>(`/api/rooms/${encodeURIComponent(cleanToken)}`);
    if (serverRes.reachable) {
      if (serverRes.ok && serverRes.data?.id) {
        serverBackedRooms.add(serverRes.data.id);
        return serverRes.data;
      }
      if (serverRes.status === 404) return null;
      throw new Error(serverRes.error || 'Failed to look up room');
    }

    // 3. OFFLINE / NODE TEST FALLBACK
    cleanupLocalExpired();
    const rooms = getLocalData<Room>(LOCAL_ROOMS_KEY);
    const found = rooms.find((r) => r.room_token.toLowerCase() === cleanToken);
    if (!found) return null;
    if (new Date(found.expires_at).getTime() <= Date.now()) {
      cleanupLocalExpired();
      return null;
    }
    return found;
  }

  /**
   * Join an existing active room
   */
  static async joinRoom(
    roomToken: string,
    nickname: string,
    password?: string
  ): Promise<{ room: Room; participant: Participant }> {
    const cleanNick = sanitizeMessage(nickname).slice(0, 30);
    if (!cleanNick) throw new Error('Nickname is required');

    const cleanToken = this.normalizeToken(roomToken);
    const room = await this.getRoomByToken(cleanToken);
    if (!room) {
      throw new Error('Room expired or not found');
    }

    const saved = readStoredSession(room.id);
    if (saved) {
      return { room, participant: saved };
    }

    const supabase = await ensureSupabaseClient();

    // 1. SUPABASE CLOUD
    if (supabase) {
      const sessionToken = generateSessionToken();
      const now = new Date();

      const { data: partData, error: partError } = await supabase
        .from('participants')
        .insert({
          room_id: room.id,
          nickname: cleanNick,
          session_token: sessionToken,
          joined_at: now.toISOString(),
          last_seen_at: now.toISOString(),
        })
        .select()
        .single();

      if (partError || !partData) {
        throw new Error(partError?.message || 'Failed to join room');
      }

      void supabase
        .from('rooms')
        .update({ last_activity_at: now.toISOString() })
        .eq('id', room.id)
        .then(() => undefined, () => undefined);

      saveStoredSession(room.id, partData as Participant);
      return { room, participant: partData as Participant };
    }

    // 2. BUILT-IN BACKEND SERVER
    const serverRes = await fetchServer<{ room: Room; participant: Participant }>(
      `/api/rooms/${encodeURIComponent(cleanToken)}/join`,
      {
        method: 'POST',
        body: JSON.stringify({
          nickname: cleanNick,
          ...(password ? { password } : {}),
        }),
      }
    );

    if (serverRes.reachable) {
      if (!serverRes.ok || !serverRes.data?.room || !serverRes.data?.participant) {
        throw new Error(serverRes.error || 'Room expired or not found');
      }
      serverBackedRooms.add(serverRes.data.room.id);
      saveStoredSession(serverRes.data.room.id, serverRes.data.participant);
      return serverRes.data;
    }

    // 3. OFFLINE / NODE TEST FALLBACK
    if (room.is_locked) {
      throw new Error('This room is locked by the owner');
    }
    if (room.requires_password) {
      const secrets = getLocalSecrets();
      const storedHash = secrets[room.id];
      if (!password || !storedHash || !(await verifyLocalPassword(password, storedHash))) {
        throw new Error('Incorrect room password');
      }
    }
    const sessionToken = generateSessionToken();
    const now = new Date();

    const newPart: Participant = {
      id: generateUuid(),
      room_id: room.id,
      nickname: cleanNick,
      session_token: sessionToken,
      joined_at: now.toISOString(),
      last_seen_at: now.toISOString(),
    };

    const parts = getLocalData<Participant>(LOCAL_PARTICIPANTS_KEY);
    parts.push(newPart);
    setLocalData(LOCAL_PARTICIPANTS_KEY, parts);

    const rooms = getLocalData<Room>(LOCAL_ROOMS_KEY);
    const rIdx = rooms.findIndex((r) => r.id === room.id);
    if (rIdx >= 0) {
      rooms[rIdx].last_activity_at = now.toISOString();
      setLocalData(LOCAL_ROOMS_KEY, rooms);
    }

    saveStoredSession(room.id, newPart);

    if (localBroadcastChannel) {
      localBroadcastChannel.postMessage({
        roomId: room.id,
        type: 'SYSTEM',
        text: `${cleanNick} joined the room`,
      });
    }

    return { room, participant: newPart };
  }

  /**
   * Load existing messages for a room (supports reconnect ?since= or cursor pagination ?limit=&before=)
   */
  static async getMessages(
    roomId: string,
    sessionToken?: string,
    since?: string,
    options?: { limit?: number; before?: string }
  ): Promise<Message[]> {
    const supabase = await ensureSupabaseClient();
    if (supabase) {
      const limit = options?.limit ?? 150;
      let query = supabase
        .from('messages')
        .select('*')
        .eq('room_id', roomId)
        .order('created_at', { ascending: false })
        .limit(limit);

      if (since) {
        query = query.gte('created_at', since);
      }
      if (options?.before) {
        query = query.lt('created_at', options.before);
      }

      const { data, error } = await query;
      if (error || !data) return [];
      // Reverse DESC page back to chronological ASC order
      return (data as Message[]).reverse();
    }

    const token = sessionToken || readStoredSession(roomId)?.session_token;
    const params = new URLSearchParams();
    if (since) params.set('since', since);
    if (options?.limit) params.set('limit', String(options.limit));
    if (options?.before) params.set('before', options.before);
    const qs = params.toString() ? `?${params.toString()}` : '';
    const serverRes = await fetchServer<Message[]>(
      `/api/rooms/${encodeURIComponent(roomId)}/messages${qs}`,
      undefined,
      token
    );

    if (serverRes.reachable) {
      if (serverRes.ok && Array.isArray(serverRes.data)) {
        if (serverRes.data.length > 0) {
          const newest = serverRes.data[serverRes.data.length - 1].created_at;
          const prev = roomLastMessageAt.get(roomId);
          if (!prev || newest > prev) roomLastMessageAt.set(roomId, newest);
        }
        return serverRes.data;
      }
      if (serverRes.status === 404 || serverRes.status === 401) {
        return [];
      }
      throw new Error(serverRes.error || 'Failed to load messages');
    }

    // Offline / Node fallback
    const messages = getLocalData<Message>(LOCAL_MESSAGES_KEY).filter((m) => m.room_id === roomId);
    if (since) {
      const sinceMs = Date.parse(since);
      if (Number.isFinite(sinceMs)) {
        return messages.filter((m) => Date.parse(m.created_at) >= sinceMs);
      }
    }
    return messages;
  }

  /**
   * Send a chat message
   */
  static async sendMessage(
    room: Room,
    participant: Participant,
    content: string,
    clientId?: string,
    replyToId?: string,
    options?: { ttlSeconds?: number; viewOnce?: boolean }
  ): Promise<Message> {
    const cleanContent = sanitizeMessage(content);
    if (!cleanContent) {
      throw new Error('Message cannot be empty');
    }
    if (cleanContent.length > 2000) {
      throw new Error('Message exceeds 2000 characters limit');
    }
    if (new Date(room.expires_at).getTime() <= Date.now()) {
      throw new Error('Room has expired');
    }
    if (!rateLimiter.canSend(participant.id)) {
      throw new Error('Please wait a moment before sending another message');
    }

    const now = new Date();
    const supabase = await ensureSupabaseClient();

    // 1. SUPABASE CLOUD
    if (supabase) {
      const { data, error } = await supabase
        .from('messages')
        .insert({
          room_id: room.id,
          participant_id: participant.id,
          nickname: participant.nickname,
          content: cleanContent,
          created_at: now.toISOString(),
        })
        .select()
        .single();

      if (error || !data) {
        throw new Error(error?.message || 'Failed to send message');
      }

      // Non-blocking activity timestamp update
      void supabase
        .from('rooms')
        .update({ last_activity_at: now.toISOString() })
        .eq('id', room.id)
        .then(() => undefined, () => undefined);

      return data as Message;
    }

    const viewOnce = options?.viewOnce === true;
    const ttlSeconds = options?.ttlSeconds;
    // 2. BUILT-IN BACKEND SERVER (never fall back to localStorage on server rejection)
    const serverRes = await fetchServer<Message>(
      `/api/rooms/${encodeURIComponent(room.id)}/messages`,
      {
        method: 'POST',
        body: JSON.stringify({
          participantId: participant.id,
          content: cleanContent,
          ...(clientId ? { clientId } : {}),
          ...(replyToId ? { replyToId } : {}),
          ...(typeof ttlSeconds === 'number' ? { ttlSeconds } : {}),
          ...(viewOnce ? { viewOnce: true } : {}),
        }),
      },
      participant.session_token
    );

    if (serverRes.reachable) {
      if (!serverRes.ok || !serverRes.data?.id) {
        throw new Error(serverRes.error || 'Failed to send message');
      }
      const prev = roomLastMessageAt.get(room.id);
      if (!prev || serverRes.data.created_at > prev) {
        roomLastMessageAt.set(room.id, serverRes.data.created_at);
      }
      return serverRes.data;
    }

    if (serverBackedRooms.has(room.id)) {
      throw new Error('Unable to reach server. Please check your connection.');
    }

    // 3. OFFLINE / NODE TEST FALLBACK
    const messages = getLocalData<Message>(LOCAL_MESSAGES_KEY);
    const replyTarget = replyToId ? messages.find((m) => m.room_id === room.id && m.id === replyToId) : undefined;
    const msgId = generateUuid();
    const expiresAt = typeof ttlSeconds === 'number' && ttlSeconds >= 10 && ttlSeconds <= 3600
      ? new Date(Date.now() + ttlSeconds * 1000).toISOString()
      : undefined;
    const newMsg: Message = {
      id: msgId,
      room_id: room.id,
      participant_id: participant.id,
      nickname: participant.nickname,
      content: viewOnce ? '' : cleanContent,
      created_at: now.toISOString(),
      status: 'sent',
      ...(clientId ? { client_id: clientId } : {}),
      ...(expiresAt ? { expires_at: expiresAt } : {}),
      ...(viewOnce ? { view_once: true } : {}),
      ...(replyTarget
        ? {
            reply_to_id: replyTarget.id,
            reply_to_preview: {
              id: replyTarget.id,
              nickname: replyTarget.nickname,
              content: replyTarget.deleted_at
                ? 'This message was deleted'
                : replyTarget.view_once
                ? 'One-time message'
                : sliceGraphemes(replyTarget.content, 60),
              ...(replyTarget.deleted_at ? { deleted: true } : {}),
            },
          }
        : {}),
    };

    if (viewOnce) {
      localViewOnceSecrets.set(msgId, { roomId: room.id, content: cleanContent });
    }

    messages.push(newMsg);
    setLocalData(LOCAL_MESSAGES_KEY, messages);

    const rooms = getLocalData<Room>(LOCAL_ROOMS_KEY);
    const rIdx = rooms.findIndex((r) => r.id === room.id);
    if (rIdx >= 0) {
      rooms[rIdx].last_activity_at = now.toISOString();
      setLocalData(LOCAL_ROOMS_KEY, rooms);
    }

    if (localBroadcastChannel) {
      localBroadcastChannel.postMessage({
        roomId: room.id,
        type: 'MESSAGE',
        message: newMsg,
      });
    }

    return newMsg;
  }

  /**
   * Subscribe to real-time room events (messages, presence, typing, expiry, connection status)
   */
  static subscribeToRoom(
    room: Room,
    participant: Participant,
    callbacks: RoomCallbacks
  ): () => void {
    let disposed = false;
    let expiredFired = false;

    const fireExpired = () => {
      if (expiredFired || disposed) return;
      expiredFired = true;
      clearInterval(expiryInterval);
      callbacks.onRoomExpired();
    };

    const expiryInterval = setInterval(() => {
      if (new Date(room.expires_at).getTime() <= Date.now()) {
        fireExpired();
      }
    }, 1000);

    // 1. SUPABASE REALTIME
    const useSupabase = getSupabaseConfig().isConfigured;
    if (useSupabase) {
      let presenceChannel: RealtimeChannel | null = null;
      const typingMap = new Map<string, TypingUser>();

      const attachSupabase = async () => {
        const supabase = getSupabaseClient() || (await ensureSupabaseClient());
        if (!supabase || disposed) return;

        try {
          presenceChannel = supabase.channel(`tempchat:${room.id}`, {
            config: {
              presence: { key: participant.id },
              broadcast: { self: false },
            },
          });

          presenceChannel.on(
            'postgres_changes',
            {
              event: 'INSERT',
              schema: 'public',
              table: 'messages',
              filter: `room_id=eq.${room.id}`,
            },
            (payload) => {
              if (payload.new) {
                callbacks.onMessage(payload.new as Message);
              }
            }
          );

          // Per-participant typing state (avoids one user clobbering another)
          presenceChannel.on('broadcast', { event: 'typing_state' }, (event) => {
            const p = event.payload as {
              participantId?: string;
              nickname?: string;
              isTyping?: boolean;
              lastTypingAt?: number;
            } | undefined;
            if (!p?.participantId) return;
            if (p.isTyping) {
              typingMap.set(p.participantId, {
                participantId: p.participantId,
                nickname: p.nickname || 'Someone',
                lastTypingAt: p.lastTypingAt || Date.now(),
              });
            } else {
              typingMap.delete(p.participantId);
            }
            callbacks.onTyping(Array.from(typingMap.values()));
          });

          // Backwards compatibility for legacy typing broadcast format
          presenceChannel.on('broadcast', { event: 'typing' }, (event) => {
            if (event.payload && Array.isArray(event.payload.typingUsers)) {
              callbacks.onTyping(event.payload.typingUsers);
            }
          });

          presenceChannel.on('presence', { event: 'sync' }, () => {
            if (!presenceChannel) return;
            const state = presenceChannel.presenceState();
            const onlineList: { id: string; nickname: string }[] = [];
            Object.values(state).forEach((presences: any) => {
              presences.forEach((p: any) => {
                if (p && p.participantId && p.nickname) {
                  onlineList.push({ id: p.participantId, nickname: p.nickname });
                }
              });
            });
            callbacks.onParticipantsUpdate(onlineList);
          });

          presenceChannel.on('presence', { event: 'join' }, ({ newPresences }) => {
            newPresences.forEach((p: any) => {
              if (p.participantId !== participant.id) {
                callbacks.onSystemEvent(`${p.nickname || 'Someone'} joined the room`);
              }
            });
          });

          presenceChannel.on('presence', { event: 'leave' }, ({ leftPresences }) => {
            leftPresences.forEach((p: any) => {
              if (p.participantId !== participant.id) {
                typingMap.delete(p.participantId);
                callbacks.onTyping(Array.from(typingMap.values()));
                callbacks.onSystemEvent(`${p.nickname || 'Someone'} left the room`);
              }
            });
          });

          presenceChannel.subscribe(async (status) => {
            if (disposed) return;
            if (status === 'SUBSCRIBED' && presenceChannel) {
              callbacks.onConnectionStatus?.('connected');
              await presenceChannel.track({
                participantId: participant.id,
                nickname: participant.nickname,
                onlineAt: new Date().toISOString(),
              });
            } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT') {
              callbacks.onConnectionStatus?.('reconnecting');
            } else if (status === 'CLOSED') {
              callbacks.onConnectionStatus?.('disconnected');
            }
          });

          activeSupabaseChannels.set(room.id, presenceChannel);
        } catch (err) {
          console.error('Error establishing Supabase Realtime channel:', err);
          callbacks.onConnectionStatus?.('disconnected');
        }
      };

      void attachSupabase();

      return () => {
        disposed = true;
        clearInterval(expiryInterval);
        activeSupabaseChannels.delete(room.id);
        if (presenceChannel) {
          const client = getSupabaseClient();
          void presenceChannel.untrack();
          if (client) {
            void client.removeChannel(presenceChannel);
          }
        }
      };
    }

    // 2. BUILT-IN SERVER WEBSOCKET with exponential backoff reconnect + missed message sync
    let ws: WebSocket | null = null;
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectAttempts = 0;
    let hasConnectedOnce = false;
    let lastMessageAt: string | undefined;

    const closeExisting = (target: WebSocket | null) => {
      if (!target) return;
      target.onopen = null;
      target.onmessage = null;
      target.onclose = null;
      target.onerror = null;
      if (target.readyState === WebSocket.OPEN || target.readyState === WebSocket.CONNECTING) {
        try {
          target.close(1000, 'Client cleanup');
        } catch {
          // Ignore close error
        }
      }
    };

    const syncMissedMessages = async () => {
      try {
        const cursor = lastMessageAt || roomLastMessageAt.get(room.id);
        const missed = await ChatService.getMessages(room.id, participant.session_token, cursor);
        if (disposed) return;
        for (const msg of missed) {
          if (!lastMessageAt || msg.created_at > lastMessageAt) {
            lastMessageAt = msg.created_at;
            roomLastMessageAt.set(room.id, msg.created_at);
          }
          callbacks.onMessage(msg);
        }
      } catch {
        // Ignore transient sync error; next reconnect will retry
      }
    };

    const connectWebSocket = () => {
      if (disposed || expiredFired) return;
      if (typeof window === 'undefined' || !('WebSocket' in window) || !window.location?.host) {
        return;
      }

      const prev = activeWebSockets.get(room.id);
      if (prev && prev !== ws) {
        closeExisting(prev);
        activeWebSockets.delete(room.id);
      }

      try {
        const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
        // Never pass sessionToken in query string (avoids URL/proxy log exposure)
        const wsUrl = `${protocol}//${window.location.host}/tempchat-ws`;
        const socket = new WebSocket(wsUrl);
        ws = socket;
        activeWebSockets.set(room.id, socket);

        socket.onopen = () => {
          if (disposed || socket !== ws) return;
          socket.send(JSON.stringify({
            type: 'AUTH',
            roomId: room.id,
            participantId: participant.id,
            sessionToken: participant.session_token,
          }));
        };

        socket.onmessage = (event) => {
          if (disposed) return;
          try {
            const data = JSON.parse(event.data);
            if (data.type === 'AUTH_OK') {
              const wasReconnect = hasConnectedOnce;
              hasConnectedOnce = true;
              reconnectAttempts = 0;
              callbacks.onConnectionStatus?.('connected');
              if (wasReconnect) {
                void syncMissedMessages();
              }
            } else if (data.type === 'MESSAGE' && data.message) {
              const msg = data.message as Message;
              if (!lastMessageAt || msg.created_at > lastMessageAt) {
                lastMessageAt = msg.created_at;
                roomLastMessageAt.set(room.id, msg.created_at);
              }
              callbacks.onMessage(msg);
              if (msg.participant_id && msg.participant_id !== participant.id && socket.readyState === WebSocket.OPEN) {
                socket.send(JSON.stringify({ type: 'DELIVERED', messageId: msg.id }));
              }
            } else if (data.type === 'MESSAGE_DELIVERED' && data.messageId) {
              callbacks.onMessageDelivered?.(data.messageId);
            } else if (data.type === 'MESSAGE_UPDATED' && data.message) {
              callbacks.onMessageUpdated?.(data.message as Message);
            } else if (data.type === 'MESSAGE_DELETED' && data.messageId) {
              callbacks.onMessageDeleted?.(data.messageId, data.deleted_at || new Date().toISOString());
            } else if (data.type === 'MESSAGE_VIEWED' && data.messageId) {
              callbacks.onMessageViewed?.(data.messageId, data.viewed_at || new Date().toISOString());
            } else if (data.type === 'SYSTEM' && data.text) {
              callbacks.onSystemEvent(data.text);
            } else if (data.type === 'PARTICIPANTS' && data.participants) {
              callbacks.onParticipantsUpdate(data.participants);
            } else if (data.type === 'TYPING' && data.typingUsers) {
              callbacks.onTyping(data.typingUsers);
            } else if (data.type === 'OWNER_CHANGED' && data.ownerId) {
              callbacks.onOwnerChanged?.(data.ownerId);
            } else if (data.type === 'ROOM_SETTINGS' && typeof data.is_locked === 'boolean') {
              callbacks.onRoomSettings?.({ is_locked: data.is_locked });
            } else if (data.type === 'SIGNAL' && typeof data.fromParticipantId === 'string' && data.payload !== undefined) {
              callbacks.onSignal?.(data.fromParticipantId, data.fromNickname || 'Peer', data.payload);
            } else if (data.type === 'EXPIRED') {
              fireExpired();
            }
          } catch {
            // Ignore malformed message
          }
        };

        socket.onclose = (event) => {
          if (activeWebSockets.get(room.id) === socket) {
            activeWebSockets.delete(room.id);
          }
          if (disposed || expiredFired) return;

          if (event.code === WS_CLOSE_REMOVED) {
            expiredFired = true;
            clearInterval(expiryInterval);
            removeStoredSession(room.id);
            callbacks.onConnectionStatus?.('disconnected');
            callbacks.onRemoved?.();
            return;
          }

          if (event.code === WS_CLOSE_EXPIRED || event.code === WS_CLOSE_UNAUTHORIZED) {
            callbacks.onConnectionStatus?.('disconnected');
            fireExpired();
            return;
          }

          if (reconnectAttempts >= MAX_RECONNECT_ATTEMPTS) {
            callbacks.onConnectionStatus?.('disconnected');
            return;
          }

          callbacks.onConnectionStatus?.('reconnecting');
          const exp = Math.min(15_000, 500 * Math.pow(2, reconnectAttempts));
          const jitter = Math.floor(Math.random() * 350);
          reconnectAttempts += 1;
          reconnectTimer = setTimeout(connectWebSocket, exp + jitter);
        };

        socket.onerror = () => {
          // Close handler manages reconnect
        };
      } catch {
        callbacks.onConnectionStatus?.('disconnected');
      }
    };

    const isServerRoom = serverBackedRooms.has(room.id) || canReachHttpServer();
    if (isServerRoom) {
      connectWebSocket();
    }

    const handleOnline = () => {
      if (!isServerRoom || disposed || expiredFired) return;
      if (!ws || ws.readyState === WebSocket.CLOSED || ws.readyState === WebSocket.CLOSING) {
        if (reconnectTimer) {
          clearTimeout(reconnectTimer);
          reconnectTimer = null;
        }
        reconnectAttempts = 0;
        callbacks.onConnectionStatus?.('reconnecting');
        connectWebSocket();
      }
    };

    const handleOffline = () => {
      if (!isServerRoom || disposed || expiredFired) return;
      callbacks.onConnectionStatus?.('reconnecting');
    };

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('online', handleOnline);
      window.addEventListener('offline', handleOffline);
    }

    // 3. LOCAL BROADCAST CHANNEL (Offline / Node test fallback only)
    let roomSubs: Set<LocalSubscriptionEntry> | null = null;
    let subEntry: LocalSubscriptionEntry | null = null;
    if (!isServerRoom) {
      if (!activeLocalSubscriptions.has(room.id)) {
        activeLocalSubscriptions.set(room.id, new Set());
      }
      roomSubs = activeLocalSubscriptions.get(room.id)!;
      subEntry = {
        participantId: participant.id,
        sessionToken: participant.session_token,
        callbacks,
      };
      roomSubs.add(subEntry);

      const parts = getLocalData<Participant>(LOCAL_PARTICIPANTS_KEY).filter(
        (p) => p.room_id === room.id
      );
      if (parts.length > 0) {
        callbacks.onParticipantsUpdate(parts.map((p) => ({ id: p.id, nickname: p.nickname })));
      }
      if (localBroadcastChannel) {
        localBroadcastChannel.postMessage({
          roomId: room.id,
          type: 'PARTICIPANTS',
          participants: parts.map((p) => ({ id: p.id, nickname: p.nickname })),
        });
      }
    }

    return () => {
      disposed = true;
      clearInterval(expiryInterval);
      if (typeof window !== 'undefined' && typeof window.removeEventListener === 'function') {
        window.removeEventListener('online', handleOnline);
        window.removeEventListener('offline', handleOffline);
      }
      if (reconnectTimer) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      if (ws) {
        closeExisting(ws);
        if (activeWebSockets.get(room.id) === ws) {
          activeWebSockets.delete(room.id);
        }
        ws = null;
      }
      if (roomSubs && subEntry) {
        roomSubs.delete(subEntry);
        if (roomSubs.size === 0) {
          activeLocalSubscriptions.delete(room.id);
          activeLocalTyping.delete(room.id);
        }
      }
    };
  }

  /**
   * Relay WebRTC SDP/ICE signaling for direct P2P file transfers (bytes never touch the server)
   */
  static sendSignal(
    room: Room,
    fromParticipant: Participant,
    targetParticipantId: string,
    payload: unknown
  ): void {
    const ws = activeWebSockets.get(room.id);
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'SIGNAL', targetParticipantId, payload }));
      return;
    }
    if (serverBackedRooms.has(room.id)) return;
    if (localBroadcastChannel) {
      localBroadcastChannel.postMessage({
        roomId: room.id,
        type: 'SIGNAL',
        fromParticipantId: fromParticipant.id,
        fromNickname: fromParticipant.nickname,
        targetParticipantId,
        payload,
      });
    }
  }

  /**
   * Broadcast typing status to the room
   */
  static sendTyping(
    room: Room,
    participant: Participant,
    isTyping: boolean
  ): void {
    if (room.typing_enabled === false) return;
    const supabase = getSupabaseClient();
    if (supabase) {
      const channel = activeSupabaseChannels.get(room.id);
      if (!channel) return;
      void channel.send({
        type: 'broadcast',
        event: 'typing_state',
        payload: {
          participantId: participant.id,
          nickname: participant.nickname,
          isTyping,
          lastTypingAt: Date.now(),
        },
      });
      return;
    }

    const ws = activeWebSockets.get(room.id);
    if (ws && ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify({ type: 'TYPING', isTyping }));
      return;
    }

    if (serverBackedRooms.has(room.id)) return;

    // Local broadcast fallback
    if (!activeLocalTyping.has(room.id)) {
      activeLocalTyping.set(room.id, new Map());
    }
    const roomTyping = activeLocalTyping.get(room.id)!;

    if (isTyping) {
      roomTyping.set(participant.id, {
        participantId: participant.id,
        nickname: participant.nickname,
        lastTypingAt: Date.now(),
      });
    } else {
      roomTyping.delete(participant.id);
    }

    const typingArray = Array.from(roomTyping.values());
    if (localBroadcastChannel) {
      localBroadcastChannel.postMessage({
        roomId: room.id,
        type: 'TYPING',
        typingUsers: typingArray,
      });
    }

    const listeners = activeLocalSubscriptions.get(room.id);
    if (listeners) {
      listeners.forEach((e) => e.callbacks.onTyping(typingArray));
    }
  }

  /**
   * Edit an existing message sent by the current participant
   */
  static async editMessage(
    room: Room,
    participant: Participant,
    messageId: string,
    newContent: string
  ): Promise<Message> {
    const cleanContent = sanitizeMessage(newContent);
    if (!cleanContent) throw new Error('Message cannot be empty');
    if (cleanContent.length > 2000) throw new Error('Message exceeds 2000 characters limit');

    const serverRes = await fetchServer<Message>(
      `/api/rooms/${encodeURIComponent(room.id)}/messages/${encodeURIComponent(messageId)}`,
      {
        method: 'PATCH',
        body: JSON.stringify({
          participantId: participant.id,
          content: cleanContent,
        }),
      },
      participant.session_token
    );

    if (serverRes.reachable) {
      if (!serverRes.ok || !serverRes.data?.id) {
        throw new Error(serverRes.error || 'Failed to edit message');
      }
      return serverRes.data;
    }

    if (serverBackedRooms.has(room.id)) {
      throw new Error('Unable to reach server.');
    }

    const messages = getLocalData<Message>(LOCAL_MESSAGES_KEY);
    const msg = messages.find((m) => m.room_id === room.id && m.id === messageId);
    if (!msg) throw new Error('Message not found');
    if (msg.participant_id !== participant.id) throw new Error('You can only edit your own messages');
    if (msg.deleted_at) throw new Error('Cannot edit a deleted message');

    msg.content = cleanContent;
    msg.edited_at = new Date().toISOString();
    setLocalData(LOCAL_MESSAGES_KEY, messages);

    if (localBroadcastChannel) {
      localBroadcastChannel.postMessage({ roomId: room.id, type: 'MESSAGE_UPDATED', message: msg });
    }
    return msg;
  }

  /**
   * Atomically reveal a one-time-view message (sender cannot consume own message)
   */
  static async revealViewOnceMessage(
    room: Room,
    caller: Participant,
    messageId: string
  ): Promise<{ messageId: string; content: string; viewed_at: string }> {
    const serverRes = await fetchServer<{ messageId: string; content: string; viewed_at: string }>(
      `/api/rooms/${encodeURIComponent(room.id)}/messages/${encodeURIComponent(messageId)}/view`,
      { method: 'POST' },
      caller.session_token
    );

    if (serverRes.reachable) {
      if (!serverRes.ok || !serverRes.data?.messageId) {
        throw new Error(serverRes.error || 'One-time message already viewed or expired');
      }
      return serverRes.data;
    }

    if (serverBackedRooms.has(room.id)) {
      throw new Error('Unable to reach server.');
    }

    const messages = getLocalData<Message>(LOCAL_MESSAGES_KEY);
    const msg = messages.find((m) => m.room_id === room.id && m.id === messageId);
    if (!msg || !msg.view_once) throw new Error('One-time message not found');
    if (msg.participant_id === caller.id) {
      throw new Error('Sender cannot consume their own one-time message');
    }
    const secretEntry = localViewOnceSecrets.get(messageId);
    if (!secretEntry || secretEntry.roomId !== room.id || msg.viewed_at || msg.deleted_at) {
      throw new Error('This one-time message has already been viewed or expired');
    }
    const secret = secretEntry.content;
    const nowIso = new Date().toISOString();
    localViewOnceSecrets.delete(messageId);
    msg.viewed_at = nowIso;
    msg.deleted_at = nowIso;
    msg.content = '';
    delete msg.reactions;
    setLocalData(LOCAL_MESSAGES_KEY, messages);

    if (localBroadcastChannel) {
      localBroadcastChannel.postMessage({
        roomId: room.id,
        type: 'MESSAGE_VIEWED',
        messageId: msg.id,
        viewed_at: nowIso,
      });
    }
    return { messageId: msg.id, content: secret, viewed_at: nowIso };
  }

  /**
   * Soft-delete (tombstone) a message sent by the current participant
   */
  static async deleteMessage(
    room: Room,
    participant: Participant,
    messageId: string
  ): Promise<{ messageId: string; deleted_at: string }> {
    const serverRes = await fetchServer<{ success: boolean; messageId: string; deleted_at: string }>(
      `/api/rooms/${encodeURIComponent(room.id)}/messages/${encodeURIComponent(messageId)}`,
      { method: 'DELETE' },
      participant.session_token
    );

    if (serverRes.reachable) {
      if (!serverRes.ok || !serverRes.data?.messageId) {
        throw new Error(serverRes.error || 'Failed to delete message');
      }
      return { messageId: serverRes.data.messageId, deleted_at: serverRes.data.deleted_at };
    }

    if (serverBackedRooms.has(room.id)) {
      throw new Error('Unable to reach server.');
    }

    const messages = getLocalData<Message>(LOCAL_MESSAGES_KEY);
    const msg = messages.find((m) => m.room_id === room.id && m.id === messageId);
    if (!msg) throw new Error('Message not found');
    if (msg.participant_id !== participant.id) throw new Error('You can only delete your own messages');

    msg.content = '';
    msg.deleted_at = new Date().toISOString();
    delete msg.reactions;
    setLocalData(LOCAL_MESSAGES_KEY, messages);

    if (localBroadcastChannel) {
      localBroadcastChannel.postMessage({
        roomId: room.id,
        type: 'MESSAGE_DELETED',
        messageId: msg.id,
        deleted_at: msg.deleted_at,
      });
    }
    return { messageId: msg.id, deleted_at: msg.deleted_at };
  }

  /**
   * Toggle any valid Unicode emoji reaction on a message
   */
  static async toggleReaction(
    room: Room,
    participant: Participant,
    messageId: string,
    emoji: string
  ): Promise<Message> {
    if (!isValidEmojiReaction(emoji)) {
      throw new Error('Invalid Unicode emoji reaction');
    }
    const cleanEmoji = emoji.trim();

    const serverRes = await fetchServer<Message>(
      `/api/rooms/${encodeURIComponent(room.id)}/messages/${encodeURIComponent(messageId)}/reactions`,
      {
        method: 'POST',
        body: JSON.stringify({
          participantId: participant.id,
          emoji: cleanEmoji,
        }),
      },
      participant.session_token
    );

    if (serverRes.reachable) {
      if (!serverRes.ok || !serverRes.data?.id) {
        throw new Error(serverRes.error || 'Failed to update reaction');
      }
      return serverRes.data;
    }

    if (serverBackedRooms.has(room.id)) {
      throw new Error('Unable to reach server.');
    }

    const messages = getLocalData<Message>(LOCAL_MESSAGES_KEY);
    const msg = messages.find((m) => m.room_id === room.id && m.id === messageId);
    if (!msg || msg.deleted_at) throw new Error('Message not found or deleted');

    const reactions: Record<string, string[]> = { ...(msg.reactions || {}) };
    const existing = reactions[cleanEmoji] || [];
    if (existing.includes(participant.id)) {
      const next = existing.filter((id) => id !== participant.id);
      if (next.length === 0) delete reactions[cleanEmoji];
      else reactions[cleanEmoji] = next;
    } else {
      reactions[cleanEmoji] = [...existing, participant.id];
    }
    msg.reactions = Object.keys(reactions).length > 0 ? reactions : undefined;
    setLocalData(LOCAL_MESSAGES_KEY, messages);

    if (localBroadcastChannel) {
      localBroadcastChannel.postMessage({ roomId: room.id, type: 'MESSAGE_UPDATED', message: msg });
    }
    return msg;
  }

  /**
   * Owner-only: update room access settings (invite-only lock)
   */
  static async updateRoomSettings(
    room: Room,
    caller: Participant,
    settings: { isLocked: boolean }
  ): Promise<Room> {
    const serverRes = await fetchServer<Room>(
      `/api/rooms/${encodeURIComponent(room.id)}/settings`,
      {
        method: 'PATCH',
        body: JSON.stringify({ isLocked: settings.isLocked }),
      },
      caller.session_token
    );

    if (serverRes.reachable) {
      if (!serverRes.ok || !serverRes.data?.id) {
        throw new Error(serverRes.error || 'Failed to update room settings');
      }
      return serverRes.data;
    }

    if (serverBackedRooms.has(room.id)) {
      throw new Error('Unable to reach server.');
    }

    const allRooms = getLocalData<Room>(LOCAL_ROOMS_KEY);
    const stored = allRooms.find((r) => r.id === room.id);
    if (!stored) throw new Error('Room expired or not found');
    const allParts = getLocalData<Participant>(LOCAL_PARTICIPANTS_KEY);
    const verifiedCaller = caller.session_token
      ? allParts.find((p) => p.room_id === room.id && p.session_token === caller.session_token)
      : undefined;
    if (!verifiedCaller) {
      throw new Error('Valid room session token required');
    }
    if (!stored.owner_id || stored.owner_id !== verifiedCaller.id) {
      throw new Error('Only the room owner can change room settings');
    }

    stored.is_locked = settings.isLocked;
    setLocalData(LOCAL_ROOMS_KEY, allRooms);
    if (localBroadcastChannel) {
      localBroadcastChannel.postMessage({ roomId: room.id, type: 'ROOM_SETTINGS', is_locked: stored.is_locked });
      localBroadcastChannel.postMessage({
        roomId: room.id,
        type: 'SYSTEM',
        text: stored.is_locked ? 'Room locked by the owner (invite-only)' : 'Room unlocked by the owner',
      });
    }
    return stored;
  }

  /**
   * Owner-only: remove a participant and revoke their session
   */
  static async removeParticipant(
    room: Room,
    caller: Participant,
    targetParticipantId: string
  ): Promise<void> {
    const serverRes = await fetchServer(
      `/api/rooms/${encodeURIComponent(room.id)}/participants/${encodeURIComponent(targetParticipantId)}/remove`,
      { method: 'POST' },
      caller.session_token
    );

    if (serverRes.reachable) {
      if (!serverRes.ok) {
        throw new Error(serverRes.error || 'Failed to remove participant');
      }
      return;
    }

    if (serverBackedRooms.has(room.id)) {
      throw new Error('Unable to reach server.');
    }

    if (room.owner_id && room.owner_id !== caller.id) {
      throw new Error('Only the room owner can remove participants');
    }
    const parts = getLocalData<Participant>(LOCAL_PARTICIPANTS_KEY);
    const target = parts.find((p) => p.room_id === room.id && p.id === targetParticipantId);
    if (!target) return;
    const remaining = parts.filter((p) => p.id !== targetParticipantId);
    setLocalData(LOCAL_PARTICIPANTS_KEY, remaining);
    if (localBroadcastChannel) {
      localBroadcastChannel.postMessage({ roomId: room.id, type: 'REMOVED', participantId: targetParticipantId });
      localBroadcastChannel.postMessage({
        roomId: room.id,
        type: 'SYSTEM',
        text: `${target.nickname} was removed by the room owner`,
      });
      localBroadcastChannel.postMessage({
        roomId: room.id,
        type: 'PARTICIPANTS',
        participants: remaining.filter((p) => p.room_id === room.id).map((p) => ({ id: p.id, nickname: p.nickname })),
      });
    }
  }

  /**
   * Leave a chat room
   */
  static async leaveRoom(room: Room, participant: Participant): Promise<void> {
    removeStoredSession(room.id);
    const supabase = await ensureSupabaseClient();

    if (supabase) {
      await supabase
        .from('participants')
        .delete()
        .eq('id', participant.id)
        .eq('session_token', participant.session_token);
      return;
    }

    const serverRes = await fetchServer(
      `/api/rooms/${encodeURIComponent(room.id)}/leave`,
      {
        method: 'POST',
        body: JSON.stringify({ participantId: participant.id }),
      },
      participant.session_token
    );

    if (serverRes.reachable) {
      return;
    }

    // Local storage cleanup
    const parts = getLocalData<Participant>(LOCAL_PARTICIPANTS_KEY).filter(
      (p) => p.id !== participant.id
    );
    setLocalData(LOCAL_PARTICIPANTS_KEY, parts);

    const roomTyping = activeLocalTyping.get(room.id);
    if (roomTyping) roomTyping.delete(participant.id);

    const remainingInRoom = parts.filter((p) => p.room_id === room.id);
    if (remainingInRoom.length === 0 && room.burn_on_exit) {
      await this.destroyRoom(room, participant.session_token);
      return;
    }

    if (room.owner_id === participant.id && remainingInRoom.length > 0) {
      const nextOwner = remainingInRoom.sort(
        (a, b) => Date.parse(a.joined_at) - Date.parse(b.joined_at)
      )[0];
      const rooms = getLocalData<Room>(LOCAL_ROOMS_KEY);
      const rIdx = rooms.findIndex((r) => r.id === room.id);
      if (rIdx >= 0) {
        rooms[rIdx].owner_id = nextOwner.id;
        setLocalData(LOCAL_ROOMS_KEY, rooms);
      }
      if (localBroadcastChannel) {
        localBroadcastChannel.postMessage({ roomId: room.id, type: 'OWNER_CHANGED', ownerId: nextOwner.id });
      }
    }

    if (localBroadcastChannel) {
      localBroadcastChannel.postMessage({
        roomId: room.id,
        type: 'SYSTEM',
        text: `${participant.nickname} left the room`,
      });
      localBroadcastChannel.postMessage({
        roomId: room.id,
        type: 'PARTICIPANTS',
        participants: remainingInRoom.map((p) => ({ id: p.id, nickname: p.nickname })),
      });
    }
  }

  /**
   * Delete room and all its records immediately (owner-only)
   */
  static async destroyRoom(room: Room, sessionToken?: string): Promise<void> {
    const token = sessionToken || readStoredSession(room.id)?.session_token;
    const supabase = await ensureSupabaseClient();
    if (supabase) {
      await supabase.from('rooms').delete().eq('id', room.id);
      removeStoredSession(room.id);
      return;
    }

    const serverRes = await fetchServer(
      `/api/rooms/${encodeURIComponent(room.id)}`,
      { method: 'DELETE' },
      token
    );

    if (serverRes.reachable) {
      if (!serverRes.ok && serverRes.status !== 404) {
        throw new Error(serverRes.error || 'Failed to delete room');
      }
      serverBackedRooms.delete(room.id);
      removeStoredSession(room.id);
      return;
    }

    if (serverBackedRooms.has(room.id)) {
      throw new Error('Unable to reach server.');
    }

    // Local fallback: enforce authoritative owner_id against stored room & caller session
    const allRooms = getLocalData<Room>(LOCAL_ROOMS_KEY);
    const storedRoom = allRooms.find((r) => r.id === room.id);
    if (!storedRoom) {
      removeStoredSession(room.id);
      return;
    }

    const allParts = getLocalData<Participant>(LOCAL_PARTICIPANTS_KEY);
    const caller = token
      ? allParts.find((p) => p.room_id === room.id && p.session_token === token)
      : undefined;

    if (!caller || !storedRoom.owner_id || storedRoom.owner_id !== caller.id) {
      throw new Error('Only the room owner can delete this room');
    }

    removeStoredSession(room.id);
    setLocalData(
      LOCAL_ROOMS_KEY,
      allRooms.filter((r) => r.id !== room.id)
    );
    setLocalData(
      LOCAL_PARTICIPANTS_KEY,
      allParts.filter((p) => p.room_id !== room.id)
    );
    setLocalData(
      LOCAL_MESSAGES_KEY,
      getLocalData<Message>(LOCAL_MESSAGES_KEY).filter((m) => m.room_id !== room.id)
    );
    const secrets = getLocalSecrets();
    if (room.id in secrets) {
      delete secrets[room.id];
      setLocalSecrets(secrets);
    }
    clearLocalViewOnceSecretsForRoom(room.id);
    activeLocalTyping.delete(room.id);

    if (localBroadcastChannel) {
      localBroadcastChannel.postMessage({
        roomId: room.id,
        type: 'EXPIRED',
      });
    }
  }
}

export type RoomCallbacks = RoomSubscriptionCallbacks;
