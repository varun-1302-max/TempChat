import crypto from 'crypto';
import { createClient } from '@supabase/supabase-js';
import type { Room, Message, ReplyPreview } from './core.js';

// ==============================================================================
// TYPES, ERRORS & CRYPTO HELPERS
// ==============================================================================

export type RepositoryErrorCode =
  | 'room_not_found'
  | 'not_found'
  | 'unauthorized'
  | 'revoked'
  | 'session_revoked'
  | 'forbidden_not_owner'
  | 'forbidden_not_author'
  | 'forbidden_sender'
  | 'room_locked'
  | 'room_full'
  | 'already_consumed'
  | 'cannot_edit_message'
  | 'view_once_disallowed'
  | 'cannot_remove_self'
  | 'invalid_input'
  | 'encryption_unavailable'
  | 'db_error';

const ERROR_STATUS_MAP: Record<RepositoryErrorCode, number> = {
  room_not_found: 404,
  not_found: 404,
  unauthorized: 401,
  revoked: 401,
  session_revoked: 401,
  forbidden_not_owner: 403,
  forbidden_not_author: 403,
  forbidden_sender: 403,
  room_locked: 403,
  room_full: 403,
  already_consumed: 410,
  cannot_edit_message: 400,
  view_once_disallowed: 400,
  cannot_remove_self: 400,
  invalid_input: 400,
  encryption_unavailable: 503,
  db_error: 503,
};

export class RepositoryError extends Error {
  readonly code: RepositoryErrorCode;
  readonly httpStatus: number;

  constructor(code: RepositoryErrorCode, message?: string) {
    super(message || code);
    this.name = 'RepositoryError';
    this.code = code;
    this.httpStatus = ERROR_STATUS_MAP[code] ?? 500;
  }
}

export function hashSessionToken(sessionToken: string): string {
  return crypto.createHash('sha256').update(sessionToken, 'utf8').digest('hex');
}

const graphemeSegmenter = new Intl.Segmenter('en', { granularity: 'grapheme' });

function sliceGraphemes(text: string, max: number): string {
  const segments = Array.from(graphemeSegmenter.segment(text), (s) => s.segment);
  return segments.slice(0, max).join('');
}

// ==============================================================================
// AES-256-GCM VIEW-ONCE ENCRYPTION KEYRING (server-only)
// Format: v1:<kid>:<iv_b64>:<authTag_b64>:<ciphertext_b64>
// AAD:    `${roomId}:${messageId}`
// ==============================================================================

export interface ViewOnceKeyring {
  activeKid: string;
  keys: Record<string, string>;
}

export function loadViewOnceKeyringFromEnv(env: NodeJS.ProcessEnv = process.env): ViewOnceKeyring | null {
  const rawKeys = env.VIEW_ONCE_ENC_KEYS;
  const activeKid = env.VIEW_ONCE_ACTIVE_KID;
  if (!rawKeys || !activeKid) return null;
  try {
    const parsed = JSON.parse(rawKeys) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const keys: Record<string, string> = {};
    for (const [kid, val] of Object.entries(parsed)) {
      if (typeof val === 'string' && Buffer.from(val, 'base64').length === 32) {
        keys[kid] = val;
      }
    }
    if (!keys[activeKid]) return null;
    return { activeKid, keys };
  } catch {
    return null;
  }
}

export function encryptViewOnce(
  plaintext: string,
  roomId: string,
  messageId: string,
  keyring: ViewOnceKeyring | null
): { ciphertext: string; keyVersion: string } {
  if (!keyring || !keyring.keys[keyring.activeKid]) {
    throw new RepositoryError('encryption_unavailable', 'One-time message encryption key is not configured');
  }
  const key = Buffer.from(keyring.keys[keyring.activeKid], 'base64');
  if (key.length !== 32) {
    throw new RepositoryError('encryption_unavailable', 'Invalid encryption key length');
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(`${roomId}:${messageId}`, 'utf8'));
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return {
    ciphertext: `v1:${keyring.activeKid}:${iv.toString('base64')}:${authTag.toString('base64')}:${encrypted.toString('base64')}`,
    keyVersion: keyring.activeKid,
  };
}

export function decryptViewOnce(
  envelope: string,
  roomId: string,
  messageId: string,
  keyring: ViewOnceKeyring | null
): string {
  if (!keyring) {
    throw new RepositoryError('encryption_unavailable', 'One-time message encryption key is not configured');
  }
  const parts = envelope.split(':');
  if (parts.length !== 5 || parts[0] !== 'v1') {
    throw new RepositoryError('encryption_unavailable', 'Invalid encrypted message envelope');
  }
  const [, kid, ivB64, tagB64, ctB64] = parts;
  const keyB64 = keyring.keys[kid];
  if (!keyB64) {
    throw new RepositoryError('encryption_unavailable', 'Encryption key version not available');
  }
  const key = Buffer.from(keyB64, 'base64');
  if (key.length !== 32) {
    throw new RepositoryError('encryption_unavailable', 'Invalid encryption key length');
  }
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, Buffer.from(ivB64, 'base64'));
    decipher.setAAD(Buffer.from(`${roomId}:${messageId}`, 'utf8'));
    decipher.setAuthTag(Buffer.from(tagB64, 'base64'));
    return Buffer.concat([decipher.update(Buffer.from(ctB64, 'base64')), decipher.final()]).toString('utf8');
  } catch {
    throw new RepositoryError('encryption_unavailable', 'Failed to decrypt one-time message');
  }
}

// ==============================================================================
// REPOSITORY & DB ADAPTER INTERFACES
// ==============================================================================

export interface PublicParticipant {
  id: string;
  nickname: string;
}

export interface VerifiedParticipant {
  id: string;
  room_id: string;
  nickname: string;
  joined_at: string;
  last_seen_at: string;
}

export interface RoomLookupResult {
  room: Room;
  passwordHash?: string | null;
}

export interface CreateRoomInput {
  roomId: string;
  roomToken: string;
  expiresAt: string;
  burnOnExit: boolean;
  typingEnabled: boolean;
  isLocked: boolean;
  passwordHash: string | null;
  ownerId: string;
  ownerNickname: string;
  ownerTokenHash: string;
}

export interface JoinRoomInput {
  roomToken: string;
  participantId: string;
  nickname: string;
  tokenHash: string;
  maxParticipants?: number;
}

export interface SendMessageInput {
  messageId: string;
  roomId: string;
  participantId: string;
  tokenHash: string;
  content: string;
  clientId?: string | null;
  replyToId?: string | null;
  replyPreviewText?: string | null;
  expiresAt?: string | null;
  viewOnce?: boolean;
}

export interface GetMessagesOptions {
  since?: string | null;
  before?: string | null;
  beforeId?: string | null;
  limit?: number;
}

export interface TempChatRepository {
  createRoom(input: CreateRoomInput): Promise<{ room: Room; participant: VerifiedParticipant }>;
  getRoomByToken(roomToken: string, includePasswordHash?: boolean): Promise<RoomLookupResult | null>;
  getRoomById(roomId: string, includePasswordHash?: boolean): Promise<RoomLookupResult | null>;
  joinRoom(input: JoinRoomInput): Promise<{ room: Room; participant: VerifiedParticipant }>;
  verifySession(roomId: string, tokenHash: string): Promise<{ status: 'ok'; participant: VerifiedParticipant } | { status: 'revoked' | 'unauthorized' | 'room_not_found' }>;
  listParticipants(roomId: string, callerTokenHash: string): Promise<PublicParticipant[]>;
  getMessages(roomId: string, callerTokenHash: string, opts?: GetMessagesOptions): Promise<Message[]>;
  sendMessage(input: SendMessageInput): Promise<Message>;
  editMessage(roomId: string, messageId: string, callerTokenHash: string, content: string): Promise<Message>;
  deleteMessage(roomId: string, messageId: string, callerTokenHash: string): Promise<{ messageId: string; deleted_at: string }>;
  consumeViewOnce(roomId: string, messageId: string, callerTokenHash: string): Promise<{ messageId: string; content: string; viewed_at: string }>;
  toggleReaction(roomId: string, messageId: string, callerTokenHash: string, emoji: string): Promise<Message>;
  updateRoomLock(roomId: string, callerTokenHash: string, isLocked: boolean): Promise<Room>;
  removeParticipant(roomId: string, callerTokenHash: string, targetId: string): Promise<boolean>;
  leaveRoom(roomId: string, participantId: string, tokenHash: string): Promise<{ roomDestroyed: boolean; newOwnerId: string | null }>;
  destroyRoom(roomId: string, callerTokenHash: string): Promise<boolean>;
  pruneExpiredMessages(roomId: string): Promise<string[]>;
}

export interface DbAdapter {
  rpc<T = unknown>(
    fn: string,
    params: Record<string, unknown>
  ): Promise<{ data: T | null; error: { message: string; code?: string } | null }>;
}

export function createSupabaseDbAdapter(url: string, serviceRoleKey: string): DbAdapter {
  const client = createClient(url, serviceRoleKey, {
    auth: {
      persistSession: false,
      autoRefreshToken: false,
    },
  });
  return {
    async rpc<T = unknown>(fn: string, params: Record<string, unknown>) {
      const { data, error } = await client.rpc(fn, params);
      if (error) {
        return { data: null, error: { message: error.message, code: error.code } };
      }
      return { data: data as T, error: null };
    },
  };
}

// ==============================================================================
// ERROR MAPPING & PUBLIC SANITIZATION
// ==============================================================================

const KNOWN_PG_ERRORS = new Set<RepositoryErrorCode>([
  'room_not_found',
  'not_found',
  'unauthorized',
  'session_revoked',
  'revoked',
  'forbidden_not_owner',
  'forbidden_not_author',
  'forbidden_sender',
  'room_locked',
  'room_full',
  'already_consumed',
  'cannot_edit_message',
  'view_once_disallowed',
  'cannot_remove_self',
]);

function mapDbError(message: string): RepositoryError {
  const trimmed = (message || '').trim();
  for (const code of KNOWN_PG_ERRORS) {
    if (trimmed.includes(code)) {
      return new RepositoryError(code);
    }
  }
  if (trimmed.startsWith('invalid_') || trimmed.includes('missing_view_once') || trimmed.includes('unexpected_view_once')) {
    return new RepositoryError('invalid_input', trimmed);
  }
  // Fail closed without exposing internal DB details
  return new RepositoryError('db_error', 'Database operation failed');
}

function sanitizeRoom(raw: Record<string, unknown>): Room {
  return {
    id: String(raw.id),
    room_token: String(raw.room_token),
    expires_at: String(raw.expires_at),
    last_activity_at: String(raw.last_activity_at),
    created_at: String(raw.created_at),
    owner_id: typeof raw.owner_id === 'string' ? raw.owner_id : undefined,
    burn_on_exit: typeof raw.burn_on_exit === 'boolean' ? raw.burn_on_exit : true,
    typing_enabled: typeof raw.typing_enabled === 'boolean' ? raw.typing_enabled : true,
    is_locked: typeof raw.is_locked === 'boolean' ? raw.is_locked : false,
    requires_password: typeof raw.requires_password === 'boolean' ? raw.requires_password : false,
  };
}

function sanitizeVerifiedParticipant(raw: Record<string, unknown>): VerifiedParticipant {
  return {
    id: String(raw.id),
    room_id: String(raw.room_id),
    nickname: String(raw.nickname),
    joined_at: String(raw.joined_at),
    last_seen_at: String(raw.last_seen_at),
  };
}

function sanitizeMessage(raw: Record<string, unknown>): Message {
  const deletedAt = typeof raw.deleted_at === 'string' ? raw.deleted_at : undefined;
  const viewOnce = raw.view_once === true;
  return {
    id: String(raw.id),
    room_id: String(raw.room_id),
    participant_id: String(raw.participant_id),
    nickname: String(raw.nickname),
    // Never expose plaintext content for view-once or deleted messages
    content: viewOnce || deletedAt ? '' : String(raw.content ?? ''),
    created_at: String(raw.created_at),
    ...(typeof raw.client_id === 'string' ? { client_id: raw.client_id } : {}),
    ...(typeof raw.edited_at === 'string' ? { edited_at: raw.edited_at } : {}),
    ...(deletedAt ? { deleted_at: deletedAt } : {}),
    ...(typeof raw.reply_to_id === 'string' ? { reply_to_id: raw.reply_to_id } : {}),
    ...(raw.reply_to_preview && typeof raw.reply_to_preview === 'object'
      ? { reply_to_preview: raw.reply_to_preview as ReplyPreview }
      : {}),
    ...(raw.reactions && typeof raw.reactions === 'object'
      ? { reactions: raw.reactions as Record<string, string[]> }
      : {}),
    ...(typeof raw.expires_at === 'string' ? { expires_at: raw.expires_at } : {}),
    ...(viewOnce ? { view_once: true } : {}),
    ...(typeof raw.viewed_at === 'string' ? { viewed_at: raw.viewed_at } : {}),
  };
}

// ==============================================================================
// POSTGRES REPOSITORY (uses the 17 validated tc_srv_* RPCs)
// ==============================================================================

export class PostgresRepository implements TempChatRepository {
  private readonly db: DbAdapter;
  private readonly keyring: ViewOnceKeyring | null;

  constructor(db: DbAdapter, keyring: ViewOnceKeyring | null = null) {
    this.db = db;
    this.keyring = keyring;
  }

  private async callRpc<T>(fn: string, params: Record<string, unknown>): Promise<T> {
    const { data, error } = await this.db.rpc<T>(fn, params);
    if (error) {
      throw mapDbError(error.message);
    }
    if (data === null || data === undefined) {
      throw new RepositoryError('db_error', 'Empty response from database');
    }
    return data;
  }

  async createRoom(input: CreateRoomInput): Promise<{ room: Room; participant: VerifiedParticipant }> {
    const res = await this.callRpc<{ room: Record<string, unknown>; participant: Record<string, unknown> }>(
      'tc_srv_create_room',
      {
        p_room_id: input.roomId,
        p_room_token: input.roomToken,
        p_expires_at: input.expiresAt,
        p_burn_on_exit: input.burnOnExit,
        p_typing_enabled: input.typingEnabled,
        p_is_locked: input.isLocked,
        p_password_hash: input.passwordHash,
        p_owner_id: input.ownerId,
        p_owner_nickname: input.ownerNickname,
        p_owner_token_hash: input.ownerTokenHash,
      }
    );
    return {
      room: sanitizeRoom(res.room),
      participant: sanitizeVerifiedParticipant(res.participant),
    };
  }

  async getRoomByToken(roomToken: string, includePasswordHash = false): Promise<RoomLookupResult | null> {
    const res = await this.callRpc<{
      status: string;
      room?: Record<string, unknown>;
      password_hash?: string | null;
    }>('tc_srv_get_room_by_token', {
      p_room_token: roomToken,
      p_include_password_hash: includePasswordHash,
    });
    if (res.status === 'not_found' || !res.room) return null;
    if (res.status !== 'ok') throw new RepositoryError('db_error');
    return {
      room: sanitizeRoom(res.room),
      ...(includePasswordHash ? { passwordHash: res.password_hash ?? null } : {}),
    };
  }

  async getRoomById(roomId: string, includePasswordHash = false): Promise<RoomLookupResult | null> {
    const res = await this.callRpc<{
      status: string;
      room?: Record<string, unknown>;
      password_hash?: string | null;
    }>('tc_srv_get_room_by_id', {
      p_room_id: roomId,
      p_include_password_hash: includePasswordHash,
    });
    if (res.status === 'not_found' || !res.room) return null;
    if (res.status !== 'ok') throw new RepositoryError('db_error');
    return {
      room: sanitizeRoom(res.room),
      ...(includePasswordHash ? { passwordHash: res.password_hash ?? null } : {}),
    };
  }

  async joinRoom(input: JoinRoomInput): Promise<{ room: Room; participant: VerifiedParticipant }> {
    const res = await this.callRpc<{
      status: string;
      room?: Record<string, unknown>;
      participant?: Record<string, unknown>;
    }>('tc_srv_join_room', {
      p_room_token: input.roomToken,
      p_participant_id: input.participantId,
      p_nickname: input.nickname,
      p_token_hash: input.tokenHash,
      p_max_participants: input.maxParticipants ?? 100,
    });
    if (res.status === 'room_not_found' || !res.room || !res.participant) {
      throw new RepositoryError('room_not_found', 'Room expired or not found');
    }
    if (res.status !== 'ok') {
      throw new RepositoryError('db_error');
    }
    return {
      room: sanitizeRoom(res.room),
      participant: sanitizeVerifiedParticipant(res.participant),
    };
  }

  async verifySession(
    roomId: string,
    tokenHash: string
  ): Promise<{ status: 'ok'; participant: VerifiedParticipant } | { status: 'revoked' | 'unauthorized' | 'room_not_found' }> {
    const res = await this.callRpc<{
      status: string;
      participant?: Record<string, unknown>;
    }>('tc_srv_verify_session', {
      p_room_id: roomId,
      p_token_hash: tokenHash,
    });
    if (res.status === 'revoked') return { status: 'revoked' };
    if (res.status === 'room_not_found') return { status: 'room_not_found' };
    if (res.status === 'unauthorized' || !res.participant) return { status: 'unauthorized' };
    if (res.status !== 'ok') throw new RepositoryError('db_error');
    return { status: 'ok', participant: sanitizeVerifiedParticipant(res.participant) };
  }

  async listParticipants(roomId: string, callerTokenHash: string): Promise<PublicParticipant[]> {
    const res = await this.callRpc<{
      status: string;
      participants?: Array<{ id: string; nickname: string }>;
    }>('tc_srv_list_participants', {
      p_room_id: roomId,
      p_caller_token_hash: callerTokenHash,
    });
    if (res.status === 'room_not_found') {
      throw new RepositoryError('room_not_found', 'Room expired or not found');
    }
    if (res.status !== 'ok' || !Array.isArray(res.participants)) {
      throw new RepositoryError('db_error');
    }
    return res.participants.map((p) => ({ id: String(p.id), nickname: String(p.nickname) }));
  }

  async getMessages(roomId: string, callerTokenHash: string, opts: GetMessagesOptions = {}): Promise<Message[]> {
    const res = await this.callRpc<{
      status: string;
      messages?: Array<Record<string, unknown>>;
    }>('tc_srv_get_messages', {
      p_room_id: roomId,
      p_caller_token_hash: callerTokenHash,
      p_since: opts.since ?? null,
      p_before: opts.before ?? null,
      p_before_id: opts.beforeId ?? null,
      p_limit: opts.limit ?? 50,
    });
    if (res.status === 'room_not_found') {
      throw new RepositoryError('room_not_found', 'Room expired or not found');
    }
    if (res.status !== 'ok' || !Array.isArray(res.messages)) {
      throw new RepositoryError('db_error');
    }
    return res.messages.map(sanitizeMessage);
  }

  async sendMessage(input: SendMessageInput): Promise<Message> {
    const viewOnce = input.viewOnce === true;
    let encrypted: { ciphertext: string; keyVersion: string } | null = null;
    if (viewOnce) {
      encrypted = encryptViewOnce(input.content, input.roomId, input.messageId, this.keyring);
    }
    const res = await this.callRpc<Record<string, unknown>>('tc_srv_send_message', {
      p_message_id: input.messageId,
      p_room_id: input.roomId,
      p_participant_id: input.participantId,
      p_token_hash: input.tokenHash,
      p_content: viewOnce ? '' : input.content,
      p_client_id: input.clientId ?? null,
      p_reply_to_id: input.replyToId ?? null,
      p_reply_preview_text: input.replyPreviewText ? sliceGraphemes(input.replyPreviewText, 60) : null,
      p_expires_at: input.expiresAt ?? null,
      p_view_once: viewOnce,
      p_ciphertext: encrypted ? encrypted.ciphertext : null,
      p_key_version: encrypted ? encrypted.keyVersion : null,
    });
    return sanitizeMessage(res);
  }

  async editMessage(roomId: string, messageId: string, callerTokenHash: string, content: string): Promise<Message> {
    // Separate committed prune so expired-message cleanup persists even if edit throws
    await this.pruneExpiredMessages(roomId);
    const res = await this.callRpc<Record<string, unknown>>('tc_srv_edit_message', {
      p_room_id: roomId,
      p_message_id: messageId,
      p_caller_token_hash: callerTokenHash,
      p_content: content,
    });
    return sanitizeMessage(res);
  }

  async deleteMessage(
    roomId: string,
    messageId: string,
    callerTokenHash: string
  ): Promise<{ messageId: string; deleted_at: string }> {
    const res = await this.callRpc<{ message_id: string; deleted_at: string }>('tc_srv_delete_message', {
      p_room_id: roomId,
      p_message_id: messageId,
      p_caller_token_hash: callerTokenHash,
    });
    return { messageId: String(res.message_id), deleted_at: String(res.deleted_at) };
  }

  async consumeViewOnce(
    roomId: string,
    messageId: string,
    callerTokenHash: string
  ): Promise<{ messageId: string; content: string; viewed_at: string }> {
    const res = await this.callRpc<{
      status: string;
      message_id?: string;
      ciphertext?: string;
      key_version?: string;
      viewed_at?: string;
    }>('tc_srv_consume_view_once', {
      p_room_id: roomId,
      p_message_id: messageId,
      p_caller_token_hash: callerTokenHash,
    });
    if (res.status === 'already_consumed') {
      throw new RepositoryError('already_consumed', 'This one-time message has already been viewed or expired');
    }
    if (res.status !== 'ok' || !res.ciphertext || !res.viewed_at) {
      throw new RepositoryError('db_error');
    }
    const plaintext = decryptViewOnce(res.ciphertext, roomId, messageId, this.keyring);
    return {
      messageId: String(res.message_id || messageId),
      content: plaintext,
      viewed_at: String(res.viewed_at),
    };
  }

  async toggleReaction(
    roomId: string,
    messageId: string,
    callerTokenHash: string,
    emoji: string
  ): Promise<Message> {
    // Separate committed prune so expired-message cleanup persists even if reaction throws
    await this.pruneExpiredMessages(roomId);
    const res = await this.callRpc<Record<string, unknown>>('tc_srv_toggle_reaction', {
      p_room_id: roomId,
      p_message_id: messageId,
      p_caller_token_hash: callerTokenHash,
      p_emoji: emoji,
    });
    return sanitizeMessage(res);
  }

  async updateRoomLock(roomId: string, callerTokenHash: string, isLocked: boolean): Promise<Room> {
    const res = await this.callRpc<Record<string, unknown>>('tc_srv_update_room_lock', {
      p_room_id: roomId,
      p_caller_token_hash: callerTokenHash,
      p_is_locked: isLocked,
    });
    return sanitizeRoom(res);
  }

  async removeParticipant(roomId: string, callerTokenHash: string, targetId: string): Promise<boolean> {
    return this.callRpc<boolean>('tc_srv_remove_participant', {
      p_room_id: roomId,
      p_caller_token_hash: callerTokenHash,
      p_target_id: targetId,
    });
  }

  async leaveRoom(
    roomId: string,
    participantId: string,
    tokenHash: string
  ): Promise<{ roomDestroyed: boolean; newOwnerId: string | null }> {
    const res = await this.callRpc<{ room_destroyed: boolean; new_owner_id: string | null }>('tc_srv_leave_room', {
      p_room_id: roomId,
      p_participant_id: participantId,
      p_token_hash: tokenHash,
    });
    return {
      roomDestroyed: res.room_destroyed === true,
      newOwnerId: typeof res.new_owner_id === 'string' ? res.new_owner_id : null,
    };
  }

  async destroyRoom(roomId: string, callerTokenHash: string): Promise<boolean> {
    return this.callRpc<boolean>('tc_srv_destroy_room', {
      p_room_id: roomId,
      p_caller_token_hash: callerTokenHash,
    });
  }

  async pruneExpiredMessages(roomId: string): Promise<string[]> {
    return this.callRpc<string[]>('tc_srv_prune_expired_messages', {
      p_room_id: roomId,
    });
  }
}

// ==============================================================================
// IN-MEMORY REPOSITORY (contract-compatible fallback for dev/tests)
// ==============================================================================

interface MemoryParticipant extends VerifiedParticipant {
  tokenHash: string;
}

interface MemoryRoomStore {
  room: Room;
  passwordHash: string | null;
  participants: Map<string, MemoryParticipant>;
  revokedHashes: Set<string>;
  messages: Message[];
  viewOnceSecrets: Map<string, { ciphertext: string; keyVersion: string }>;
}

export class InMemoryRepository implements TempChatRepository {
  private rooms = new Map<string, MemoryRoomStore>();
  private tokenIndex = new Map<string, string>();
  private readonly keyring: ViewOnceKeyring | null;

  constructor(keyring: ViewOnceKeyring | null = null) {
    this.keyring = keyring;
  }

  private isExpired(room: Room, now = Date.now()): boolean {
    return Date.parse(room.expires_at) <= now;
  }

  private requireActiveRoom(roomId: string): MemoryRoomStore {
    const store = this.rooms.get(roomId);
    if (!store || this.isExpired(store.room)) {
      if (store) {
        this.tokenIndex.delete(store.room.room_token);
        this.rooms.delete(roomId);
      }
      throw new RepositoryError('room_not_found', 'Room expired or not found');
    }
    return store;
  }

  private requireMember(store: MemoryRoomStore, tokenHash: string): MemoryParticipant {
    if (!/^[0-9a-f]{64}$/.test(tokenHash) || store.revokedHashes.has(tokenHash)) {
      throw new RepositoryError('unauthorized');
    }
    for (const p of store.participants.values()) {
      if (p.tokenHash === tokenHash) return p;
    }
    throw new RepositoryError('unauthorized');
  }

  async createRoom(input: CreateRoomInput): Promise<{ room: Room; participant: VerifiedParticipant }> {
    const nowIso = new Date().toISOString();
    const token = input.roomToken.trim().toLowerCase();
    const room: Room = {
      id: input.roomId,
      room_token: token,
      expires_at: input.expiresAt,
      last_activity_at: nowIso,
      created_at: nowIso,
      owner_id: input.ownerId,
      burn_on_exit: input.burnOnExit,
      typing_enabled: input.typingEnabled,
      is_locked: input.isLocked,
      requires_password: Boolean(input.passwordHash),
    };
    const owner: MemoryParticipant = {
      id: input.ownerId,
      room_id: input.roomId,
      nickname: input.ownerNickname.trim(),
      joined_at: nowIso,
      last_seen_at: nowIso,
      tokenHash: input.ownerTokenHash,
    };
    this.rooms.set(room.id, {
      room,
      passwordHash: input.passwordHash,
      participants: new Map([[owner.id, owner]]),
      revokedHashes: new Set(),
      messages: [],
      viewOnceSecrets: new Map(),
    });
    this.tokenIndex.set(token, room.id);
    return { room: { ...room }, participant: sanitizeVerifiedParticipant(owner as unknown as Record<string, unknown>) };
  }

  async getRoomByToken(roomToken: string, includePasswordHash = false): Promise<RoomLookupResult | null> {
    const id = this.tokenIndex.get(roomToken.trim().toLowerCase());
    if (!id) return null;
    return this.getRoomById(id, includePasswordHash);
  }

  async getRoomById(roomId: string, includePasswordHash = false): Promise<RoomLookupResult | null> {
    const store = this.rooms.get(roomId);
    if (!store) return null;
    if (this.isExpired(store.room)) {
      this.tokenIndex.delete(store.room.room_token);
      this.rooms.delete(roomId);
      return null;
    }
    return {
      room: { ...store.room },
      ...(includePasswordHash ? { passwordHash: store.passwordHash } : {}),
    };
  }

  async joinRoom(input: JoinRoomInput): Promise<{ room: Room; participant: VerifiedParticipant }> {
    const id = this.tokenIndex.get(input.roomToken.trim().toLowerCase());
    if (!id) throw new RepositoryError('room_not_found', 'Room expired or not found');
    const store = this.requireActiveRoom(id);
    if (store.room.is_locked) throw new RepositoryError('room_locked');
    if (store.revokedHashes.has(input.tokenHash)) throw new RepositoryError('session_revoked');
    if (store.participants.size >= (input.maxParticipants ?? 100)) throw new RepositoryError('room_full');
    const nowIso = new Date().toISOString();
    const p: MemoryParticipant = {
      id: input.participantId,
      room_id: store.room.id,
      nickname: input.nickname.trim(),
      joined_at: nowIso,
      last_seen_at: nowIso,
      tokenHash: input.tokenHash,
    };
    store.participants.set(p.id, p);
    store.room.last_activity_at = nowIso;
    return { room: { ...store.room }, participant: sanitizeVerifiedParticipant(p as unknown as Record<string, unknown>) };
  }

  async verifySession(
    roomId: string,
    tokenHash: string
  ): Promise<{ status: 'ok'; participant: VerifiedParticipant } | { status: 'revoked' | 'unauthorized' | 'room_not_found' }> {
    if (!/^[0-9a-f]{64}$/.test(tokenHash)) return { status: 'unauthorized' };
    const store = this.rooms.get(roomId);
    if (!store || this.isExpired(store.room)) return { status: 'room_not_found' };
    if (store.revokedHashes.has(tokenHash)) return { status: 'revoked' };
    for (const p of store.participants.values()) {
      if (p.tokenHash === tokenHash) {
        return { status: 'ok', participant: sanitizeVerifiedParticipant(p as unknown as Record<string, unknown>) };
      }
    }
    return { status: 'unauthorized' };
  }

  async listParticipants(roomId: string, callerTokenHash: string): Promise<PublicParticipant[]> {
    const store = this.requireActiveRoom(roomId);
    this.requireMember(store, callerTokenHash);
    return Array.from(store.participants.values())
      .sort((a, b) => Date.parse(a.joined_at) - Date.parse(b.joined_at) || a.id.localeCompare(b.id))
      .map((p) => ({ id: p.id, nickname: p.nickname }));
  }

  async pruneExpiredMessages(roomId: string): Promise<string[]> {
    const store = this.rooms.get(roomId);
    if (!store) return [];
    const now = Date.now();
    const pruned: string[] = [];
    for (const msg of store.messages) {
      if (!msg.deleted_at && msg.expires_at && Date.parse(msg.expires_at) <= now) {
        msg.content = '';
        msg.deleted_at = new Date(now).toISOString();
        delete msg.reactions;
        store.viewOnceSecrets.delete(msg.id);
        pruned.push(msg.id);
      }
    }
    return pruned;
  }

  async getMessages(roomId: string, callerTokenHash: string, opts: GetMessagesOptions = {}): Promise<Message[]> {
    const store = this.requireActiveRoom(roomId);
    this.requireMember(store, callerTokenHash);
    await this.pruneExpiredMessages(roomId);
    const limit = Math.min(200, Math.max(1, opts.limit ?? 50));
    let list = store.messages;
    if (opts.since) {
      const sinceMs = Date.parse(opts.since);
      list = list.filter((m) => Date.parse(m.created_at) >= sinceMs).slice(0, 200);
    } else {
      if (opts.before) {
        const beforeMs = Date.parse(opts.before);
        const beforeId = opts.beforeId || null;
        list = list.filter((m) => {
          const msgMs = Date.parse(m.created_at);
          if (msgMs < beforeMs) return true;
          if (msgMs === beforeMs && beforeId) return m.id < beforeId;
          return false;
        });
      }
      list = list.slice().sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at) || a.id.localeCompare(b.id));
      list = list.slice(Math.max(0, list.length - limit));
    }
    return list.map((m) => sanitizeMessage(m as unknown as Record<string, unknown>));
  }

  async sendMessage(input: SendMessageInput): Promise<Message> {
    const store = this.requireActiveRoom(input.roomId);
    const caller = this.requireMember(store, input.tokenHash);
    if (caller.id !== input.participantId) throw new RepositoryError('unauthorized');
    await this.pruneExpiredMessages(input.roomId);

    if (input.clientId) {
      const dup = store.messages.find((m) => m.participant_id === caller.id && m.client_id === input.clientId);
      if (dup) return sanitizeMessage(dup as unknown as Record<string, unknown>);
    }

    const viewOnce = input.viewOnce === true;
    const encrypted = viewOnce
      ? encryptViewOnce(input.content, input.roomId, input.messageId, this.keyring)
      : null;

    let replyPreview: ReplyPreview | undefined;
    if (input.replyToId) {
      const target = store.messages.find((m) => m.id === input.replyToId);
      if (target) {
        replyPreview = {
          id: target.id,
          nickname: target.nickname,
          content: target.deleted_at
            ? 'This message was deleted'
            : target.view_once
            ? 'One-time message'
            : input.replyPreviewText
            ? sliceGraphemes(input.replyPreviewText, 60)
            : sliceGraphemes(target.content, 60),
          ...(target.deleted_at ? { deleted: true } : {}),
        };
      }
    }

    const nowIso = new Date().toISOString();
    const msg: Message = {
      id: input.messageId,
      room_id: input.roomId,
      participant_id: caller.id,
      nickname: caller.nickname,
      content: viewOnce ? '' : input.content.trim(),
      created_at: nowIso,
      ...(input.clientId ? { client_id: input.clientId } : {}),
      ...(replyPreview ? { reply_to_id: replyPreview.id, reply_to_preview: replyPreview } : {}),
      ...(input.expiresAt ? { expires_at: input.expiresAt } : {}),
      ...(viewOnce ? { view_once: true } : {}),
    };
    if (encrypted) {
      store.viewOnceSecrets.set(msg.id, encrypted);
    }
    store.messages.push(msg);
    store.room.last_activity_at = nowIso;
    caller.last_seen_at = nowIso;
    return sanitizeMessage(msg as unknown as Record<string, unknown>);
  }

  async editMessage(roomId: string, messageId: string, callerTokenHash: string, content: string): Promise<Message> {
    const store = this.requireActiveRoom(roomId);
    const caller = this.requireMember(store, callerTokenHash);
    await this.pruneExpiredMessages(roomId);
    const msg = store.messages.find((m) => m.id === messageId);
    if (!msg) throw new RepositoryError('not_found');
    if (msg.participant_id !== caller.id) throw new RepositoryError('forbidden_not_author');
    if (msg.deleted_at || msg.viewed_at || msg.view_once) throw new RepositoryError('cannot_edit_message');
    msg.content = content.trim();
    msg.edited_at = new Date().toISOString();
    return sanitizeMessage(msg as unknown as Record<string, unknown>);
  }

  async deleteMessage(
    roomId: string,
    messageId: string,
    callerTokenHash: string
  ): Promise<{ messageId: string; deleted_at: string }> {
    const store = this.requireActiveRoom(roomId);
    const caller = this.requireMember(store, callerTokenHash);
    await this.pruneExpiredMessages(roomId);
    const msg = store.messages.find((m) => m.id === messageId);
    if (!msg) throw new RepositoryError('not_found');
    if (msg.participant_id !== caller.id) throw new RepositoryError('forbidden_not_author');
    store.viewOnceSecrets.delete(messageId);
    msg.content = '';
    msg.deleted_at = msg.deleted_at || new Date().toISOString();
    delete msg.reactions;
    return { messageId: msg.id, deleted_at: msg.deleted_at };
  }

  async consumeViewOnce(
    roomId: string,
    messageId: string,
    callerTokenHash: string
  ): Promise<{ messageId: string; content: string; viewed_at: string }> {
    const store = this.requireActiveRoom(roomId);
    const caller = this.requireMember(store, callerTokenHash);
    await this.pruneExpiredMessages(roomId);
    const msg = store.messages.find((m) => m.id === messageId && m.view_once === true);
    if (!msg) throw new RepositoryError('not_found');
    if (msg.participant_id === caller.id) throw new RepositoryError('forbidden_sender');
    if (msg.viewed_at || msg.deleted_at) throw new RepositoryError('already_consumed');
    const secret = store.viewOnceSecrets.get(messageId);
    if (!secret) throw new RepositoryError('already_consumed');
    store.viewOnceSecrets.delete(messageId);
    const nowIso = new Date().toISOString();
    msg.viewed_at = nowIso;
    msg.deleted_at = nowIso;
    msg.content = '';
    delete msg.reactions;
    return {
      messageId: msg.id,
      content: decryptViewOnce(secret.ciphertext, roomId, messageId, this.keyring),
      viewed_at: nowIso,
    };
  }

  async toggleReaction(
    roomId: string,
    messageId: string,
    callerTokenHash: string,
    emoji: string
  ): Promise<Message> {
    const store = this.requireActiveRoom(roomId);
    const caller = this.requireMember(store, callerTokenHash);
    await this.pruneExpiredMessages(roomId);
    const msg = store.messages.find((m) => m.id === messageId);
    if (!msg || msg.deleted_at || msg.viewed_at) throw new RepositoryError('not_found');
    if (msg.view_once) throw new RepositoryError('view_once_disallowed');
    const reactions: Record<string, string[]> = { ...(msg.reactions || {}) };
    const existing = reactions[emoji] || [];
    if (existing.includes(caller.id)) {
      const next = existing.filter((id) => id !== caller.id);
      if (next.length === 0) delete reactions[emoji];
      else reactions[emoji] = next;
    } else {
      reactions[emoji] = [...existing, caller.id];
    }
    if (Object.keys(reactions).length === 0) delete msg.reactions;
    else msg.reactions = reactions;
    return sanitizeMessage(msg as unknown as Record<string, unknown>);
  }

  async updateRoomLock(roomId: string, callerTokenHash: string, isLocked: boolean): Promise<Room> {
    const store = this.requireActiveRoom(roomId);
    const caller = this.requireMember(store, callerTokenHash);
    if (store.room.owner_id !== caller.id) throw new RepositoryError('forbidden_not_owner');
    store.room.is_locked = isLocked;
    return { ...store.room };
  }

  async removeParticipant(roomId: string, callerTokenHash: string, targetId: string): Promise<boolean> {
    const store = this.requireActiveRoom(roomId);
    const caller = this.requireMember(store, callerTokenHash);
    if (store.room.owner_id !== caller.id) throw new RepositoryError('forbidden_not_owner');
    if (targetId === caller.id) throw new RepositoryError('cannot_remove_self');
    const target = store.participants.get(targetId);
    if (!target) throw new RepositoryError('not_found');
    store.revokedHashes.add(target.tokenHash);
    store.participants.delete(targetId);
    return true;
  }

  async leaveRoom(
    roomId: string,
    participantId: string,
    tokenHash: string
  ): Promise<{ roomDestroyed: boolean; newOwnerId: string | null }> {
    const store = this.rooms.get(roomId);
    if (!store) return { roomDestroyed: true, newOwnerId: null };
    const caller = this.requireMember(store, tokenHash);
    if (caller.id !== participantId) throw new RepositoryError('unauthorized');
    store.participants.delete(participantId);
    if (store.participants.size === 0 && store.room.burn_on_exit) {
      this.tokenIndex.delete(store.room.room_token);
      this.rooms.delete(roomId);
      return { roomDestroyed: true, newOwnerId: null };
    }
    let newOwnerId: string | null = null;
    if (store.room.owner_id === participantId && store.participants.size > 0) {
      const next = Array.from(store.participants.values()).sort(
        (a, b) => Date.parse(a.joined_at) - Date.parse(b.joined_at) || a.id.localeCompare(b.id)
      )[0];
      newOwnerId = next.id;
      store.room.owner_id = newOwnerId;
    }
    return { roomDestroyed: false, newOwnerId };
  }

  async destroyRoom(roomId: string, callerTokenHash: string): Promise<boolean> {
    const store = this.rooms.get(roomId);
    if (!store) return false;
    const caller = this.requireMember(store, callerTokenHash);
    if (store.room.owner_id !== caller.id) throw new RepositoryError('forbidden_not_owner');
    this.tokenIndex.delete(store.room.room_token);
    this.rooms.delete(roomId);
    return true;
  }
}

export function createRepositoryFromEnv(env: NodeJS.ProcessEnv = process.env): TempChatRepository {
  const url = env.SUPABASE_URL?.trim() || '';
  const serviceRoleKey = env.SUPABASE_SERVICE_ROLE_KEY?.trim() || '';
  if (Boolean(url) !== Boolean(serviceRoleKey)) {
    throw new Error(
      'Invalid Supabase configuration: both SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY must be set together (or leave both unset for in-memory mode).'
    );
  }
  const keyring = loadViewOnceKeyringFromEnv(env);
  if (url && serviceRoleKey) {
    return new PostgresRepository(createSupabaseDbAdapter(url, serviceRoleKey), keyring);
  }
  return new InMemoryRepository(keyring);
}
