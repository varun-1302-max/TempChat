# TempChat — Slice 3D Architecture & Migration Specification

> **Status:** Design & local SQL deliverables only. **No SQL has been executed**, no live Supabase resources modified, no Render deployment performed, and no existing legacy RLS policies removed.

---

## 1. Final Architecture (Option 1)

Node.js (`server/core.ts`) remains the **single authoritative backend**. Browser clients never hold Supabase credentials or query Postgres tables directly.

```mermaid
flowchart LR
  Browser["Browser Client"] -- "REST + X-Session-Token / WS AUTH" --> Node["Node.js Backend (server/core.ts)"]
  Node -- "Repository Interface" --> Repo["PostgresRepository (server-only)"]
  Repo -- "SUPABASE_SERVICE_ROLE_KEY (TLS)" --> PG["Supabase PostgreSQL"]
  Node --> Crypto["scrypt (passwords) + SHA-256 (sessions) + AES-256-GCM (view-once)"]
  Cron["Edge Function / pg_cron"] -- "cleanup_expired_rooms()" --> PG
```

### Boundaries
- **Browser clients:** Talk exclusively to existing Node REST and authenticated WebSocket endpoints. Direct browser access to Supabase tables remains denied once lockdown runs.
- **Node.js backend:** Owns authentication, `crypto.scrypt` password hashing/verification, SHA-256 session-token hashing, AES-256-GCM view-once encryption/decryption, rate limiting, WS heartbeat/delivery/presence, and broadcast fan-out.
- **Supabase PostgreSQL:** Owns durable state (`rooms`, `room_secrets`, `participants`, `revoked_sessions`, `messages`, `view_once_secrets`), foreign-key cascades, and atomic row-locked RPCs for multi-step mutations.
- **Credentials:** `SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, and `VIEW_ONCE_ENC_KEYS` exist **only** in server environment variables. Never prefix them with `VITE_` or return them in HTTP/WS responses.
- **Realtime:** Existing authenticated Node WebSocket remains the realtime transport. No Supabase Auth JWTs are introduced for Realtime Broadcast.

---

## 2. Entity Relationship Specification

```mermaid
erDiagram
  rooms ||--o| room_secrets : "has optional scrypt hash"
  rooms ||--o{ participants : "contains"
  rooms ||--o{ revoked_sessions : "blocks"
  rooms ||--o{ messages : "stores"
  messages ||--o| view_once_secrets : "isolates ciphertext"
  participants ||--o{ messages : "authors (optional cascade)"

  rooms {
    uuid id PK
    text room_token UK
    timestamptz expires_at
    timestamptz last_activity_at
    timestamptz created_at
    uuid owner_id
    boolean burn_on_exit
    boolean typing_enabled
    boolean is_locked
    boolean requires_password
  }

  room_secrets {
    uuid room_id PK,FK
    text password_hash
    timestamptz created_at
  }

  participants {
    uuid id PK
    uuid room_id FK
    varchar nickname
    text session_token "legacy column (phased out in lockdown)"
    text session_token_hash "SHA-256 hex digest"
    timestamptz joined_at
    timestamptz last_seen_at
  }

  revoked_sessions {
    uuid room_id PK,FK
    text session_token_hash PK
    timestamptz revoked_at
  }

  messages {
    uuid id PK
    uuid room_id FK
    uuid participant_id FK
    varchar nickname
    text content
    timestamptz created_at
    text client_id
    timestamptz edited_at
    timestamptz deleted_at
    uuid reply_to_id FK
    jsonb reply_to_preview
    jsonb reactions
    timestamptz expires_at
    boolean view_once
    timestamptz viewed_at
  }

  view_once_secrets {
    uuid message_id PK,FK
    uuid room_id FK
    text ciphertext "AES-256-GCM envelope v1:kid:iv:tag:ct"
    text key_version
    timestamptz created_at
  }
```

---

## 3. Table & Index Specification

All changes in `20261219_phase3d_additive_schema.sql` are **additive** (`ADD COLUMN IF NOT EXISTS`, `CREATE TABLE IF NOT EXISTS`, `CREATE INDEX IF NOT EXISTS`). Existing legacy data and policies remain untouched until a separately approved lockdown migration.

### `public.rooms` (additive columns)
| Column | Type | Default / Constraint | Purpose |
|---|---|---|---|
| `owner_id` | `UUID` | Nullable during additive phase | Authoritative current room owner |
| `burn_on_exit` | `BOOLEAN` | `NOT NULL DEFAULT true` | Destroy room when last participant leaves |
| `typing_enabled` | `BOOLEAN` | `NOT NULL DEFAULT true` | Server-enforced typing indicator setting |
| `is_locked` | `BOOLEAN` | `NOT NULL DEFAULT false` | Invite-only lock blocking new joins |
| `requires_password` | `BOOLEAN` | `NOT NULL DEFAULT false` | Public flag only; hash lives in `room_secrets` |

### `public.room_secrets` (new private table)
| Column | Type | Constraint | Purpose |
|---|---|---|---|
| `room_id` | `UUID` | `PRIMARY KEY REFERENCES public.rooms(id) ON DELETE CASCADE` | 1:1 with room |
| `password_hash` | `TEXT` | `NOT NULL` | Node `crypto.scrypt` `saltHex:keyHex` string |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | Audit metadata |

### `public.participants` (additive column)
| Column | Type | Constraint | Purpose |
|---|---|---|---|
| `session_token_hash` | `TEXT` | Nullable until backfill/lockdown | Lowercase 64-char SHA-256 hex digest of bearer `session_token` |

- Index: `idx_participants_room_token_hash` on `(room_id, session_token_hash) WHERE session_token_hash IS NOT NULL`

### `public.revoked_sessions` (new private table)
| Column | Type | Constraint | Purpose |
|---|---|---|---|
| `room_id` | `UUID` | `REFERENCES public.rooms(id) ON DELETE CASCADE` | Scoped to room |
| `session_token_hash` | `TEXT` | `NOT NULL` | SHA-256 hex digest of revoked token |
| `revoked_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | Timestamp of kick/revocation |
- Primary key: `(room_id, session_token_hash)`

### `public.messages` (additive columns)
| Column | Type | Default / Constraint | Purpose |
|---|---|---|---|
| `client_id` | `TEXT` | Nullable | Optimistic reconciliation ID |
| `edited_at` | `TIMESTAMPTZ` | Nullable | Last author edit timestamp |
| `deleted_at` | `TIMESTAMPTZ` | Nullable | Soft-delete / expiry / consumed tombstone |
| `reply_to_id` | `UUID` | `REFERENCES public.messages(id) ON DELETE SET NULL` | Parent message link |
| `reply_to_preview` | `JSONB` | Nullable | Masked snippet (`One-time message` / deleted) |
| `reactions` | `JSONB` | Nullable | Map of Unicode emoji → `participant_id[]` |
| `expires_at` | `TIMESTAMPTZ` | Nullable | Disappearing message expiration (server time) |
| `view_once` | `BOOLEAN` | `NOT NULL DEFAULT false` | Flags isolated one-time-view message |
| `viewed_at` | `TIMESTAMPTZ` | Nullable | Consumption timestamp |

- Indexes:
  - `idx_messages_room_created_desc` on `(room_id, created_at DESC)`
  - `idx_messages_expires_at_active` on `(expires_at) WHERE expires_at IS NOT NULL AND deleted_at IS NULL`
  - `idx_messages_room_participant_client_id` UNIQUE on `(room_id, participant_id, client_id) WHERE client_id IS NOT NULL` (idempotency for retried sends)

### `public.view_once_secrets` (new private table)
| Column | Type | Constraint | Purpose |
|---|---|---|---|
| `message_id` | `UUID` | `PRIMARY KEY REFERENCES public.messages(id) ON DELETE CASCADE` | 1:1 with message |
| `room_id` | `UUID` | `NOT NULL REFERENCES public.rooms(id) ON DELETE CASCADE` | Fast room-level cleanup & AAD binding |
| `ciphertext` | `TEXT` | `NOT NULL` | Versioned AES-256-GCM envelope (never plaintext) |
| `key_version` | `TEXT` | `NOT NULL` | Key ID (`kid`) used to encrypt |
| `created_at` | `TIMESTAMPTZ` | `NOT NULL DEFAULT now()` | Creation timestamp |

- Index: `idx_view_once_secrets_room_id` on `(room_id)`

### Row Level Security on New Private Tables
`room_secrets`, `revoked_sessions`, and `view_once_secrets` immediately have `ENABLE ROW LEVEL SECURITY` with explicit deny-all policies (`FOR ALL TO anon, authenticated USING (false) WITH CHECK (false)`). Only `service_role` (Node backend) and `SECURITY DEFINER` RPCs can access them.

---

## 4. RPC & Transaction Contracts (`service_role` ONLY)

All RPCs below are granted exclusively to `service_role` (`REVOKE ALL ... FROM PUBLIC, anon, authenticated; GRANT EXECUTE ... TO service_role;`). Node performs HTTP auth, rate limiting, `scrypt` password checks, input sanitization, and encryption/decryption; Postgres guarantees atomicity and row-level locking.

| RPC | Arguments | Atomicity & Behavior |
|---|---|---|
| `tc_srv_create_room` | `p_room_id`, `p_room_token`, `p_expires_at`, `p_burn_on_exit`, `p_typing_enabled`, `p_is_locked`, `p_password_hash`, `p_owner_id`, `p_owner_nickname`, `p_owner_token_hash` | Single transaction inserts `rooms`, optional `room_secrets`, and owner `participants` row, setting `rooms.owner_id`. Returns `{ room, participant }` without `password_hash`. |
| `tc_srv_join_room` | `p_room_token`, `p_participant_id`, `p_nickname`, `p_token_hash`, `p_max_participants` | `SELECT ... FROM rooms WHERE room_token = ... FOR UPDATE`. Returns structured JSONB (`status: 'room_not_found'` so expired room deletion commits, or `status: 'ok'` with `room` & `participant`). Rejects locked, revoked, or full room atomically after Node's async `scrypt` verification. |
| `tc_srv_prune_expired_messages` | `p_room_id` | Tombstones expired messages (`content=''`, `deleted_at=now()`, `reactions=NULL`) and deletes matching `view_once_secrets` rows in one transaction. Returns array of pruned `message_id`s for WS broadcast. |
| `tc_srv_send_message` | `p_message_id`, `p_room_id`, `p_participant_id`, `p_token_hash`, `p_content`, `p_client_id`, `p_reply_to_id`, `p_reply_preview_text`, `p_expires_at`, `p_view_once`, `p_ciphertext`, `p_key_version` | Verifies active room + valid non-revoked session, prunes expired messages, returns existing row on duplicate `client_id` (fast-path + `23505` handler), uses Node's `Intl.Segmenter`-truncated `p_reply_preview_text` only when SQL confirms target is neither deleted nor `view_once`, stores `content=''` if `view_once`, inserts `view_once_secrets` ciphertext atomically. |
| `tc_srv_edit_message` | `p_room_id`, `p_message_id`, `p_caller_token_hash`, `p_content` | Locks room & message `FOR UPDATE`, rejects revoked/expired/non-author/deleted/`view_once`, validates content 1–2000, sets `edited_at=now()`. |
| `tc_srv_delete_message` | `p_room_id`, `p_message_id`, `p_caller_token_hash` | Locks room & message `FOR UPDATE`, rejects revoked/expired/non-author, deletes any `view_once_secrets` row and tombstones (`content=''`, `deleted_at=now()`, `reactions=NULL`) in one transaction. |
| `tc_srv_consume_view_once` | `p_room_id`, `p_message_id`, `p_caller_token_hash` | Locks room `FOR UPDATE`, verifies caller auth **before** pruning expired messages, locks message `FOR UPDATE`, rejects sender (`forbidden_sender`), deletes from `view_once_secrets ... RETURNING ciphertext, key_version`, sets `viewed_at=now()`, `deleted_at=now()`, `content=''`, `reactions=NULL`. Returns structured JSONB (`status: 'ok'` with ciphertext or `status: 'already_consumed'` so inline expired-secret pruning commits instead of rolling back). Strictly one concurrent caller receives ciphertext. |
| `tc_srv_toggle_reaction` | `p_room_id`, `p_message_id`, `p_caller_token_hash`, `p_emoji` | Prunes expired messages, locks message `FOR UPDATE`, rejects deleted/expired/consumed (`not_found`) and `view_once` (`view_once_disallowed`), toggles caller ID inside `reactions` JSONB. |
| `tc_srv_update_room_lock` | `p_room_id`, `p_caller_token_hash`, `p_is_locked` | Locks room `FOR UPDATE`, verifies caller is current `owner_id`, updates `is_locked`. |
| `tc_srv_remove_participant` | `p_room_id`, `p_caller_token_hash`, `p_target_id` | Locks room `FOR UPDATE`, rejects revoked caller, verifies caller is `owner_id`, prevents self-kick, inserts target's `session_token_hash` into `revoked_sessions`, deletes target participant row. |
| `tc_srv_leave_room` | `p_room_id`, `p_participant_id`, `p_token_hash` | Locks room `FOR UPDATE`, rejects revoked caller, deletes participant and raises `unauthorized` if `NOT FOUND` (prevents unauthorized ownership transfer); if `0` remain and `burn_on_exit = true`, deletes room; else if departing was `owner_id`, transfers `owner_id` to oldest remaining participant (`ORDER BY joined_at ASC, id ASC LIMIT 1`). |
| `tc_srv_get_room_by_token` | `p_room_token`, `p_include_password_hash` | Returns `{ status: 'ok', room }` (plus private `password_hash` only when `p_include_password_hash = true`), or deletes expired room and returns `{ status: 'not_found' }`. |
| `tc_srv_get_room_by_id` | `p_room_id`, `p_include_password_hash` | Same as above, looked up by `room_id`. |
| `tc_srv_verify_session` | `p_room_id`, `p_token_hash` | Returns `{ status: 'ok', participant }` (no token/hash), `'revoked'`, `'room_not_found'`, or `'unauthorized'`. |
| `tc_srv_list_participants` | `p_room_id`, `p_caller_token_hash` | Authenticated member only; returns `{ status: 'ok', participants: [{ id, nickname }] }` (no tokens/hashes/private metadata). |
| `tc_srv_get_messages` | `p_room_id`, `p_caller_token_hash`, `p_since`, `p_before`, `p_limit` | Authenticated member only; prunes expired messages after auth; supports `since` catch-up and `before`/`limit` cursor pagination (1–200, latest-N ordered ascending); never joins `view_once_secrets` and forces `content=''` for `view_once`/deleted rows. |
| `tc_srv_destroy_room` | `p_room_id`, `p_caller_token_hash` | Locks room `FOR UPDATE`, rejects revoked caller, verifies caller is current `owner_id`, deletes room (cascades secrets, participants, revocations, messages, view-once ciphertexts). |
| `cleanup_expired_rooms` *(unchanged legacy)* | *(none)* | **Preserved as-is** (returns `INTEGER`) for compatibility with `supabase/functions/cleanup-rooms/index.ts`. An extended cleanup RPC that also prunes expired messages in active rooms is deferred to a separate future migration. |

---

## 5. Session Security, Restart Recovery & Expiry

- **Hashing:** Node computes `sha256(session_token)` as lowercase 64-char hex before every DB read/write. Raw bearer tokens are returned **once** on create/join and never persisted in Postgres.
- **Comparison:** Node verifies caller session tokens with `crypto.timingSafeEqual` against the hashed digest; Postgres compares equality on indexed `session_token_hash` inside `SECURITY DEFINER` RPCs.
- **Session expiry:** A participant session is valid only while its parent room exists, `rooms.expires_at > now()`, the participant row exists, and `(room_id, session_token_hash)` is absent from `revoked_sessions`.
- **Restart recovery:** On Render restart, Node reconnects with `SUPABASE_SERVICE_ROLE_KEY`. Active rooms, owners, locks, password hashes, revocations, messages, and encrypted view-once secrets remain intact in Postgres. Clients reconnect via existing WS exponential backoff, send first-frame `AUTH` (validated against Postgres), and fetch missed messages via `?since=`.
- **Legacy `session_token` column:** Existing `schema.sql` declares `participants.session_token TEXT NOT NULL`. During the additive phase, new rows insert `''` (empty placeholder — never a real bearer token) until the lockdown migration drops the column.

---

## 6. View-Once Encryption & Key-Management Specification

- **Algorithm:** Authenticated encryption using Node built-in `crypto` **AES-256-GCM** (32-byte key, 12-byte random CSPRNG IV per message, 16-byte authentication tag).
- **Envelope format (versioned):**
  ```text
  v1:<kid>:<iv_b64>:<authTag_b64>:<ciphertext_b64>
  ```
- **Associated Authenticated Data (AAD):** `Buffer.from(\`${roomId}:${messageId}\`, 'utf8')`. Prevents ciphertext relocation/swapping across rooms or messages even with database write access.
- **Keyring environment variables (server-only):**
  - `VIEW_ONCE_ENC_KEYS`: JSON map of `{ "<kid>": "<base64-encoded-32-byte-key>" }` (e.g., `{"k1":"...","k2":"..."}`).
  - `VIEW_ONCE_ACTIVE_KID`: Key ID used for all new encryptions (e.g., `"k2"`).
- **Fail-closed startup:** If persistence is enabled and `VIEW_ONCE_ACTIVE_KID` is missing or its decoded key length is not exactly 32 bytes, refuse to accept view-once messages (return `503`) rather than falling back to plaintext.
- **Key rotation (zero-downtime):**
  1. Add new key `k2` to `VIEW_ONCE_ENC_KEYS` (keep `k1`).
  2. Switch `VIEW_ONCE_ACTIVE_KID=k2` and restart Node.
  3. New view-once messages encrypt with `k2`; existing unviewed messages still decrypt with `k1` until consumed or expired (max room TTL is 24h).
  4. After >24h (or once `SELECT count(*) FROM view_once_secrets WHERE key_version = 'k1'` is `0`), remove `k1` from `VIEW_ONCE_ENC_KEYS`.
- **Deletion:** On consume, expiry, message tombstone delete, or room destruction, the `view_once_secrets` row is permanently deleted in the same transaction. Decrypted plaintext exists solely in memory for the single winning HTTP `200` response.

---

## 7. Server Persistence Repository Design

To keep `server/core.ts` maintainable and preserve all existing in-memory tests, introduce a minimal repository interface (planned for the next implementation slice — **not** implemented yet):

```ts
export interface TempChatRepository {
  createRoom(input: CreateRoomRecord): Promise<{ room: Room; participant: Participant }>;
  getRoomByToken(token: string): Promise<{ room: Room; passwordHash: string | null } | null>;
  getRoomById(roomId: string): Promise<{ room: Room; passwordHash: string | null } | null>;
  joinRoom(input: JoinRoomRecord): Promise<{ room: Room; participant: Participant }>;
  getMessages(roomId: string, opts: { since?: string; before?: string; limit?: number }): Promise<Message[]>;
  sendMessage(input: SendMessageRecord): Promise<Message>;
  editMessage(input: EditMessageRecord): Promise<Message>;
  deleteMessage(input: DeleteMessageRecord): Promise<{ messageId: string; deleted_at: string }>;
  consumeViewOnce(roomId: string, messageId: string, tokenHash: string): Promise<{ ciphertext: string; keyVersion: string; viewedAt: string }>;
  toggleReaction(roomId: string, messageId: string, tokenHash: string, emoji: string): Promise<Message>;
  updateRoomLock(roomId: string, tokenHash: string, isLocked: boolean): Promise<Room>;
  removeParticipant(roomId: string, callerTokenHash: string, targetId: string): Promise<void>;
  leaveRoom(roomId: string, participantId: string, tokenHash: string): Promise<{ roomDestroyed: boolean; newOwnerId?: string }>;
  destroyRoom(roomId: string, tokenHash: string): Promise<void>;
  verifySession(roomId: string, tokenHash: string): Promise<Participant | null>;
  pruneExpiredMessages(roomId: string): Promise<string[]>;
}
```

- **Default fallback:** When `SUPABASE_URL` / `SUPABASE_SERVICE_ROLE_KEY` are unset, `createTempChatCore()` uses `InMemoryRepository` (current behavior, zero breaking change to local dev or tests).
- **Durable mode:** When configured, `PostgresRepository` uses `@supabase/supabase-js` with `persistSession: false`, `autoRefreshToken: false`, and calls only the `tc_srv_*` RPCs + server-side `scrypt`/AES-256-GCM helpers.

---

## 8. Migration Ordering & Rollback Plan

1. **Step 1 — Additive schema (non-breaking):** Run `supabase/migrations/20261219_phase3d_additive_schema.sql` against **staging** first. Existing policies and tables keep working.
2. **Step 2 — Repository & staging rollout:** Implement `server/repository.ts` (`InMemoryRepository` + `PostgresRepository`), configure staging env vars (`SUPABASE_URL`, `SUPABASE_SERVICE_ROLE_KEY`, `VIEW_ONCE_ENC_KEYS`, `VIEW_ONCE_ACTIVE_KID`), and run full staging verification.
3. **Step 3 — Production additive migration & Node deploy:** Apply `20261219_phase3d_additive_schema.sql` to production, deploy Node with durable store enabled, monitor `/api/health`, latency, and error rates.
4. **Step 4 — Lockdown migration (separate approval required):** Drop legacy permissive RLS policies, enforce `deny_direct_*` on `rooms`/`participants`/`messages`, drop legacy raw `participants.session_token` column once no active rooms use it, and update `cleanup-rooms` Edge Function if needed.
5. **Rollback:**
   - **Before Step 4:** Switch Node env to disable durable mode or revert Node deploy; run `supabase/migrations/20261219_phase3d_additive_rollback.sql` only if removing unused additive schema/RPCs is desired (note: rollback drops new private tables and additive columns).
   - **After Step 4:** Revert lockdown policies using a separate pre-lockdown snapshot script before dropping additive columns.

---

## 9. Staging Test Strategy

Before touching production:
1. Apply `20261219_phase3d_additive_schema.sql` to a dedicated staging Supabase project and verify RLS denies `anon` access to `room_secrets`, `revoked_sessions`, and `view_once_secrets`.
2. Verify `anon` / `authenticated` receive permission denied on every `tc_srv_*` RPC.
3. Run the full `verify-prod-server.ts` suite against Node backed by staging Postgres (passwords, join-vs-lock/delete/expiry races, kick revocation, ownership transfer, burn-on-exit, disappearing messages, concurrent view-once reveals, TTL boundaries, `/view` rate limiting).
4. **Restart durability test:** Create a password room, send normal + disappearing + unviewed view-once messages, kick a participant, restart the Node process, and confirm:
   - Rooms, settings, password verification, messages, and unviewed view-once secrets survive restart.
   - Kicked participant's token stays rejected (`401`/`4003`).
   - Reconnecting clients catch up via `?since=` without duplicates.
5. **Key rotation test:** Encrypt a view-once message under `k1`, switch `VIEW_ONCE_ACTIVE_KID=k2`, send a second message, and verify both decrypt cleanly; verify corrupted AAD (`roomId`/`messageId` mismatch) fails GCM auth.
6. Verify `20261219_phase3d_additive_rollback.sql` executes cleanly on a disposable staging clone.

---

## 10. Unresolved Design Risks

1. **Multi-instance rate limiting & WS fan-out:** In-memory `SlidingWindowLimiter` and `socketsByRoom` work on a single Render instance, but horizontal scaling across 2+ Node instances requires shared pub/sub (Postgres `LISTEN/NOTIFY` or Redis) and shared rate-limit state.
2. **Disconnect grace timer across restarts:** The 15-second participant disconnect grace timer lives in Node memory; a restart mid-grace skips that pending removal until the next heartbeat/reconnect.
3. **Existing `participants.session_token` column:** During the additive phase, the old raw-token column still exists for backward compatibility. It must be nulled/dropped in the lockdown migration after active rooms expire.
4. **Plaintext in client `localStorage` fallback:** Offline local mode (when no server is reachable) remains browser-local only and cannot enforce cryptographic secrecy against DevTools on the same device.
5. **Supabase Edge Function `cleanup-rooms` schedule:** Needs confirmation of active `pg_cron` or external cron trigger in production so expired rooms/messages are pruned even during zero-traffic periods.
6. **Live encryption key backup:** Losing `VIEW_ONCE_ENC_KEYS` renders unviewed persisted view-once messages permanently unreadable (acceptable for ephemeral chat, but worth documenting for ops).
