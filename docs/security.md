# TempChat — Security Model & Known Limitations

## Honest Security Scope

TempChat is a **privacy-focused ephemeral messaging app**, **not** an end-to-end encrypted (E2EE) messenger. Standard messages are protected in transit (HTTPS/WSS) and by server-side authentication, authorization, and expiration. Persisted one-time-view secrets receive an extra layer of server-side AES-256-GCM encryption at rest in PostgreSQL mode.

## Implemented Controls

- **Room-scoped session tokens:** Generated with `crypto.randomBytes(24)`. In PostgreSQL mode, only the SHA-256 hex digest (`session_token_hash`) is persisted. Tokens are sent via `X-Session-Token` headers and first-frame WebSocket `AUTH` payloads — never in URL query strings.
- **Session revocation:** Removing (kicking) a participant inserts their token hash into `revoked_sessions` and immediately closes active sockets with code `4003`. Subsequent REST and WS attempts fail with `401`/`4003`.
- **Owner-only authorization:** Room destruction, locking, and participant removal verify the caller's authenticated identity against authoritative server-side `owner_id`. Unauthorized leave requests cannot trigger ownership transfer.
- **Room password hashing:** Server-side `crypto.scrypt` with random 16-byte salt, strict hex/length validation, and `crypto.timingSafeEqual`. Password hashes are stored in private `room_secrets` and never returned in public room JSON. Brute-force protection uses a 5-failure/60s window with synchronous in-flight reservation so concurrent bursts cannot bypass it.
- **One-time-view encryption at rest (PostgreSQL mode):** AES-256-GCM with 32-byte keys (`VIEW_ONCE_ENC_KEYS`), random 12-byte IV per message, 16-byte authentication tag, AAD bound to `${roomId}:${messageId}`, and versioned envelope `v1:<kid>:<iv>:<tag>:<ct>` supporting zero-downtime key rotation. Fails closed (`503`) if keys are missing or invalid.
- **Database isolation:** Private tables (`room_secrets`, `revoked_sessions`, `view_once_secrets`) enforce deny-all RLS for `anon` and `authenticated`. All 17 `tc_srv_*` RPCs use `SECURITY DEFINER`, fixed `search_path = public`, explicit `REVOKE ALL ... FROM PUBLIC, anon, authenticated`, and `GRANT EXECUTE ... TO service_role`.
- **Abuse & transport hardening:** Separate rate limiters for room creation, joins, messages, edits, deletes, reactions, moderation, and one-time-view reveals; `TRUST_PROXY`-guarded IP extraction; 16 KB body/WS payload caps; strict integer TTL bounds (`10–3600s`); path traversal boundary checks; CSP and security headers (`nosniff`, `DENY`, `no-referrer`).
- **Fail-closed persistence:** In PostgreSQL mode, DB errors map to HTTP `503` without exposing DSNs, credentials, or internal errors, and never silently fall back to in-memory storage.

## Known Limitations

- The Node.js server can observe plaintext of normal messages and of one-time-view messages at the moment of encryption/decryption.
- Rate limiters and WebSocket socket maps live in single-instance process memory.
- Hosted Supabase PostgREST behavior and Render production deployments have not yet been live-verified in this workspace.
- Browser offline fallback (`localStorage` + `BroadcastChannel`) is for local/offline demos only and cannot defend against DevTools on the same device.
- Legacy `participants.session_token` remains a `NOT NULL` empty-string placeholder until the separately approved lockdown migration drops it.
