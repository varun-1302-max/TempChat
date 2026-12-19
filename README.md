# TempChat

> **Ephemeral, privacy-focused real-time messaging built with React, TypeScript, Node.js, WebSockets, and PostgreSQL.**

TempChat lets users spin up disposable private chat rooms with no accounts or sign-ups. Share a cryptographically random room code (`tc-xxxx-xxxx`) or locally generated QR code, chat in real time across devices, and let rooms and messages self-destruct automatically.

---

## Key Features

- **Zero accounts:** Create or join rooms instantly with a display nickname and room code.
- **Real-time messaging:** Authenticated WebSocket transport with optimistic sends, real `DELIVERED` receipts, typing indicators, online/away presence, exponential-backoff reconnect, and `?since=` catch-up.
- **Rich messaging experience:** Replies with masked previews, author-only message editing and tombstone deletion, full Unicode emoji picker (`emojibase-data` lazy-loaded), grapheme-safe reactions, in-room search, and deterministic `(created_at, id)` cursor pagination.
- **Room privacy & moderation controls:**
  - Server-enforced room ownership with deterministic ownership transfer on owner exit.
  - Owner-only room destruction and participant removal (immediate session revocation + WS close `4003`).
  - Optional room passwords (`crypto.scrypt` with per-room random salt and concurrency-capped brute-force protection).
  - Invite-only room locking (`is_locked`) and custom room durations (`1–1440` minutes).
  - Burn-on-exit when the last active participant leaves.
- **Ephemeral messaging:**
  - Disappearing messages with server-authoritative TTLs (`10–3600` seconds).
  - One-time-view messages with atomic single-consumer semantics and AES-256-GCM encryption at rest in PostgreSQL mode.
- **Privacy-preserving QR codes:** Generated locally as inline SVG data URIs (room invite URLs are never sent to third-party QR services).
- **Dual persistence modes:** Runs out-of-the-box in **in-memory mode** for local dev/demos, or durably via **Supabase PostgreSQL** through server-only `service_role` RPCs.

---

## Tech Stack

- **Frontend:** React 19, TypeScript, Vite, Tailwind CSS, Lucide Icons, `qrcode`, `emojibase-data`
- **Backend:** Node.js HTTP + `ws` WebSockets, shared `server/core.ts` & `server/repository.ts`
- **Database (optional durable mode):** Supabase PostgreSQL (`@supabase/supabase-js` server-side only, 17 `service_role`-only `SECURITY DEFINER` RPCs)
- **Testing:** Custom E2E, production server, repository contract, Supabase adapter, and real PostgreSQL 16 integration suites

---

## Architecture Overview

```mermaid
flowchart LR
  Client["React + Vite Client"] -- "REST (X-Session-Token) & WS AUTH" --> Node["Node.js Server (server/core.ts)"]
  Node --> Repo["TempChatRepository (server/repository.ts)"]
  Repo -- "Mode 1 (default)" --> Mem["InMemoryRepository"]
  Repo -- "Mode 2 (env configured)" --> PG["PostgresRepository (@supabase/supabase-js)"]
  PG -- "service_role RPCs (TLS)" --> DB["Supabase PostgreSQL (17 tc_srv_* RPCs)"]
```

See [docs/architecture.md](docs/architecture.md) for the complete architecture, message lifecycle, and pagination design, and [docs/security.md](docs/security.md) for threat assumptions and security controls.

---

## Local Development

```bash
npm install
npm run dev
```

Open `http://localhost:5173`. Without Supabase credentials, TempChat runs in **in-memory mode** (plus browser `BroadcastChannel` local fallback when no server is reachable).

### Production Build & Start (In-Memory Mode)

```bash
npm run build
npm start
```

---

## Persistence Modes & Configuration

Copy `.env.example` to `.env` (never commit `.env`):

### Mode 1: In-Memory (Default)
Leave `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` unset. Fast and zero-config, **data does not survive server restarts**.

### Mode 2: Supabase PostgreSQL (Durable)
1. Apply `supabase/schema.sql` and `supabase/migrations/20261219_phase3d_additive_schema.sql` to a dedicated Supabase project (staging first).
2. Generate a 32-byte encryption key for persisted view-once messages:
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
   ```
3. Configure server-only environment variables:
   ```env
   SUPABASE_URL=https://your-project-id.supabase.co
   SUPABASE_SERVICE_ROLE_KEY=your-service-role-key
   VIEW_ONCE_ENC_KEYS={"k1":"your-base64-32-byte-key"}
   VIEW_ONCE_ACTIVE_KID=k1
   ```
4. **Fail-closed behavior:** When PostgreSQL mode is configured, database failures return HTTP `503` — the server never silently falls back to in-memory storage.

> **Do not** expose `SUPABASE_SERVICE_ROLE_KEY` or `VIEW_ONCE_ENC_KEYS` in frontend (`VITE_*`) variables.

---

## Testing

```bash
npm run build                  # Client + server TypeScript builds
npm run lint                   # oxlint
npm run test:e2e               # Core engine & local fallback tests
npm run test:server            # Production HTTP/WS, auth, security & Slice 3A-3C tests
npx tsx scripts/verify-supabase-adapter.ts   # Isolated mocked PostgREST adapter tests
npm audit --omit=dev           # Production dependency vulnerability check
```

With a disposable local PostgreSQL 16 Docker container (`tempchat-3d-val`):
```bash
npx tsx scripts/verify-repository.ts      # InMemory + PostgresRepository contract tests
npx tsx scripts/verify-core-postgres.ts   # Full HTTP/WS server backed by Postgres 16
```

---

## Known Limitations

- **Not end-to-end encrypted:** Standard messages are protected in transit (TLS/WSS) and by server-side access controls, not client-held E2E keys. Only persisted one-time-view secrets are additionally AES-256-GCM encrypted at rest in PostgreSQL mode.
- **Single-instance real-time state:** WebSocket fan-out, typing indicators, delivery receipts, and rate-limit windows live in Node process memory; horizontal scaling requires shared pub/sub.
- **Hosted Supabase not yet verified:** PostgreSQL integration tests have been executed against an isolated local `postgres:16-alpine` container, not a live hosted Supabase project.
- **Existing `participants.session_token` column:** Retained as a `''` placeholder during the additive schema phase until a future lockdown migration drops it.

---

## Portfolio Highlights & Demo Flow

**Suggested screenshots:**
1. Create Room dialog with custom duration, room password, and burn-on-exit toggle.
2. Active chat room showing live countdown timer, typing indicator, delivery checkmarks, and full Unicode emoji picker/reactions.
3. Disappearing message TTL selector + one-time-view reveal state.
4. Owner controls (lock room, kick participant, delete room) + offline QR invite modal.

**Suggested 60-second demo sequence:**
1. Create a password-protected room in Tab 1 (desktop) and open the local QR invite modal.
2. Join from Tab 2, send a message with reply + ZWJ emoji reaction, and show real-time delivery + typing.
3. Send a one-time-view message and reveal it once from Tab 2 (confirm Tab 1 shows viewed/consumed).
4. Lock the room, attempt a third join (blocked), then kick Tab 2 (WS closes `4003`).
