# TempChat — Architecture Overview

TempChat uses a single authoritative Node.js backend (`server/core.ts`) that serves static assets, REST APIs, and authenticated WebSockets. Browser clients never connect directly to protected PostgreSQL tables.

## System Diagram

```mermaid
flowchart TB
  Browser["React 19 + TypeScript Client"]
  HTTP["Node.js HTTP Server (server/index.ts)"]
  Core["Shared App Core (server/core.ts)"]
  WS["Authenticated WebSocket (/tempchat-ws)"]
  Repo["TempChatRepository (server/repository.ts)"]
  Mem["InMemoryRepository"]
  PG["PostgresRepository (@supabase/supabase-js)"]
  DB["Supabase PostgreSQL (17 tc_srv_* RPCs)"]

  Browser -- "REST + X-Session-Token" --> HTTP
  Browser -- "WSS First-Frame AUTH" --> WS
  HTTP --> Core
  WS --> Core
  Core --> Repo
  Repo -- "No DB env vars" --> Mem
  Repo -- "SUPABASE_URL + SERVICE_ROLE_KEY" --> PG
  PG -- "TLS / service_role only" --> DB
```

## Key Layers

### Frontend (`src/`)
- `App.tsx`, `HomeView.tsx`, `ChatRoomView.tsx`, `MessageInput.tsx`, `MessageList.tsx`, lazy-loaded `EmojiPicker.tsx` and `ShareModal.tsx`.
- Isolated countdown timer component avoids re-rendering the message list every second.
- Offline local QR generation via `qrcode` inline SVG data URIs (`src/services/qr.ts`).
- `src/services/chatService.ts` connects to Node REST/WS endpoints and falls back to browser `BroadcastChannel` + `localStorage` only when no server is reachable (never on explicit server `4xx`/`5xx` errors).

### Backend (`server/`)
- `server/core.ts`: Reusable HTTP/WS core shared by Vite dev (`server/tempchatPlugin.ts`) and production (`server/index.ts`). Owns security headers, CSP, rate limiting, `crypto.scrypt` password hashing, WebSocket heartbeat, typing indicators, delivery acks, and broadcast fan-out.
- `server/repository.ts`: Clean `TempChatRepository` interface with `InMemoryRepository`, `PostgresRepository` (using `DbAdapter` + `@supabase/supabase-js`), SHA-256 `hashSessionToken()`, AES-256-GCM view-once encryption/decryption, and fail-closed `RepositoryError` HTTP status mapping.

### Persistence & Pagination
- **Tables (additive schema):** `rooms`, `room_secrets`, `participants`, `revoked_sessions`, `messages`, `view_once_secrets`.
- **17 server-only RPCs (`tc_srv_*`):** All use `SECURITY DEFINER`, fixed `SET search_path = public`, fully qualified `public.*` objects, `REVOKE ALL ... FROM PUBLIC, anon, authenticated`, and `GRANT EXECUTE ... TO service_role`.
- **Deterministic cursor pagination:** `tc_srv_get_messages` orders by `(created_at DESC, id DESC)` and filters older pages using the composite tuple `(m.created_at, m.id) < (p_before, p_before_id)` (indexed by `idx_messages_room_created_id_desc`), preventing skips or duplicates when multiple messages share the exact same timestamp. Existing timestamp-only `before` callers remain backward-compatible.

## One-Time-View Message Lifecycle

1. Sender submits `POST /api/rooms/:roomId/messages` with `viewOnce: true`.
2. Node encrypts plaintext with AES-256-GCM (random 12-byte IV, 16-byte tag, AAD = `${roomId}:${messageId}`, versioned envelope `v1:<kid>:<iv>:<tag>:<ct>`).
3. `tc_srv_send_message` stores `content = ''` in `public.messages` and the ciphertext in private `public.view_once_secrets` within one transaction.
4. `GET /messages` and WS `MESSAGE` events never contain plaintext or ciphertext.
5. Recipient calls `POST /api/rooms/:roomId/messages/:messageId/view`.
6. `tc_srv_consume_view_once` acquires `FOR UPDATE` locks on room and message, checks caller auth **before** pruning expired messages, rejects the sender (`403`), atomically `DELETE`s the ciphertext row, marks `viewed_at`/`deleted_at`, and returns structured JSONB (`status: 'ok'` or `'already_consumed'` so inline pruning commits instead of rolling back).
7. Node decrypts the single winning ciphertext in memory and returns HTTP `200`; all concurrent or subsequent callers receive HTTP `410`.

## Expiry & Cleanup
- Every read/write path checks room expiry (`rooms.expires_at > now()`) and prunes expired messages inline (`tc_srv_prune_expired_messages`).
- Background sweep (`cleanup_expired_rooms()`, preserved returning `INTEGER`) removes expired rooms and cascades all child records.
