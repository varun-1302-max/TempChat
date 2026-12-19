-- ==============================================================================
-- TempChat Migration: Slice 3D Additive Durable Schema & Server-Only RPCs
-- File: supabase/migrations/20261219_phase3d_additive_schema.sql
--
-- STATUS: LOCAL DRAFT ONLY — DO NOT EXECUTE AGAINST PRODUCTION WITHOUT APPROVAL.
--
-- GUARANTEES:
--   1. Strictly ADDITIVE: does NOT drop existing tables, columns, data, or
--      legacy RLS policies.
--   2. Safe to re-run (uses IF NOT EXISTS / CREATE OR REPLACE).
--   3. New private tables (room_secrets, revoked_sessions, view_once_secrets)
--      immediately enable RLS with deny-all policies for anon/authenticated.
--   4. All tc_srv_* RPCs are granted exclusively to service_role (Node backend).
--      Browser clients must never call them or hold SUPABASE_SERVICE_ROLE_KEY.
-- ==============================================================================

-- 1. Additive columns on public.rooms
ALTER TABLE public.rooms
  ADD COLUMN IF NOT EXISTS owner_id UUID,
  ADD COLUMN IF NOT EXISTS burn_on_exit BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS typing_enabled BOOLEAN NOT NULL DEFAULT true,
  ADD COLUMN IF NOT EXISTS is_locked BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS requires_password BOOLEAN NOT NULL DEFAULT false;

-- 2. Private table: public.room_secrets (Node crypto.scrypt hashes only)
CREATE TABLE IF NOT EXISTS public.room_secrets (
  room_id UUID PRIMARY KEY REFERENCES public.rooms(id) ON DELETE CASCADE,
  password_hash TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

ALTER TABLE public.room_secrets ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "deny_direct_room_secrets" ON public.room_secrets;
CREATE POLICY "deny_direct_room_secrets"
  ON public.room_secrets FOR ALL TO anon, authenticated
  USING (false) WITH CHECK (false);

-- 3. Additive SHA-256 session token hash column on public.participants
ALTER TABLE public.participants
  ADD COLUMN IF NOT EXISTS session_token_hash TEXT;

CREATE INDEX IF NOT EXISTS idx_participants_room_token_hash
  ON public.participants(room_id, session_token_hash)
  WHERE session_token_hash IS NOT NULL;

-- 4. Private table: public.revoked_sessions (SHA-256 digests of kicked tokens)
CREATE TABLE IF NOT EXISTS public.revoked_sessions (
  room_id UUID NOT NULL REFERENCES public.rooms(id) ON DELETE CASCADE,
  session_token_hash TEXT NOT NULL,
  revoked_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (room_id, session_token_hash)
);

ALTER TABLE public.revoked_sessions ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "deny_direct_revoked_sessions" ON public.revoked_sessions;
CREATE POLICY "deny_direct_revoked_sessions"
  ON public.revoked_sessions FOR ALL TO anon, authenticated
  USING (false) WITH CHECK (false);

-- 5. Additive columns on public.messages (Phases 2 & 3C)
ALTER TABLE public.messages
  ADD COLUMN IF NOT EXISTS client_id TEXT,
  ADD COLUMN IF NOT EXISTS edited_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS deleted_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS reply_to_id UUID REFERENCES public.messages(id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS reply_to_preview JSONB,
  ADD COLUMN IF NOT EXISTS reactions JSONB,
  ADD COLUMN IF NOT EXISTS expires_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS view_once BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS viewed_at TIMESTAMPTZ;

CREATE INDEX IF NOT EXISTS idx_messages_room_created_desc
  ON public.messages(room_id, created_at DESC);

CREATE INDEX IF NOT EXISTS idx_messages_room_created_id_desc
  ON public.messages(room_id, created_at DESC, id DESC);

CREATE INDEX IF NOT EXISTS idx_messages_expires_at_active
  ON public.messages(expires_at)
  WHERE expires_at IS NOT NULL AND deleted_at IS NULL;

CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_room_participant_client_id
  ON public.messages(room_id, participant_id, client_id)
  WHERE client_id IS NOT NULL;

-- 6. Private table: public.view_once_secrets (AES-256-GCM ciphertext only)
CREATE TABLE IF NOT EXISTS public.view_once_secrets (
  message_id UUID PRIMARY KEY REFERENCES public.messages(id) ON DELETE CASCADE,
  room_id UUID NOT NULL REFERENCES public.rooms(id) ON DELETE CASCADE,
  ciphertext TEXT NOT NULL,
  key_version TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_view_once_secrets_room_id
  ON public.view_once_secrets(room_id);

ALTER TABLE public.view_once_secrets ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS "deny_direct_view_once_secrets" ON public.view_once_secrets;
CREATE POLICY "deny_direct_view_once_secrets"
  ON public.view_once_secrets FOR ALL TO anon, authenticated
  USING (false) WITH CHECK (false);

-- 7. Helper: prune expired messages inside a room and return tombstoned IDs
CREATE OR REPLACE FUNCTION public.tc_srv_prune_expired_messages(p_room_id UUID)
RETURNS UUID[]
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_pruned UUID[];
BEGIN
  WITH expired AS (
    UPDATE public.messages
    SET content = '',
        deleted_at = now(),
        reactions = NULL
    WHERE room_id = p_room_id
      AND deleted_at IS NULL
      AND expires_at IS NOT NULL
      AND expires_at <= now()
    RETURNING id
  ),
  del_secrets AS (
    DELETE FROM public.view_once_secrets
    WHERE room_id = p_room_id
      AND message_id IN (SELECT id FROM expired)
  )
  SELECT coalesce(array_agg(id), '{}'::UUID[]) INTO v_pruned FROM expired;

  RETURN v_pruned;
END;
$$;

-- 8. Atomic room creation (owner + optional password hash)
CREATE OR REPLACE FUNCTION public.tc_srv_create_room(
  p_room_id UUID,
  p_room_token TEXT,
  p_expires_at TIMESTAMPTZ,
  p_burn_on_exit BOOLEAN,
  p_typing_enabled BOOLEAN,
  p_is_locked BOOLEAN,
  p_password_hash TEXT,
  p_owner_id UUID,
  p_owner_nickname TEXT,
  p_owner_token_hash TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_token TEXT := lower(btrim(coalesce(p_room_token, '')));
  v_nick TEXT := btrim(coalesce(p_owner_nickname, ''));
  v_room public.rooms;
  v_part public.participants;
BEGIN
  IF v_token !~ '^tc-[a-z0-9]{4}-[a-z0-9]{4}$' THEN
    RAISE EXCEPTION 'invalid_room_token';
  END IF;
  IF v_nick = '' OR char_length(v_nick) > 120 THEN
    RAISE EXCEPTION 'invalid_nickname';
  END IF;
  IF p_owner_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid_session_token_hash';
  END IF;
  IF p_expires_at IS NULL OR p_expires_at <= now() OR p_expires_at > now() + interval '1441 minutes' THEN
    RAISE EXCEPTION 'invalid_expiration';
  END IF;

  INSERT INTO public.rooms (
    id, room_token, expires_at, last_activity_at, created_at,
    owner_id, burn_on_exit, typing_enabled, is_locked, requires_password
  )
  VALUES (
    p_room_id, v_token, p_expires_at, now(), now(),
    p_owner_id, coalesce(p_burn_on_exit, true), coalesce(p_typing_enabled, true),
    coalesce(p_is_locked, false), (p_password_hash IS NOT NULL AND length(p_password_hash) > 0)
  )
  RETURNING * INTO v_room;

  IF p_password_hash IS NOT NULL AND length(p_password_hash) > 0 THEN
    INSERT INTO public.room_secrets (room_id, password_hash)
    VALUES (v_room.id, p_password_hash);
  END IF;

  -- Legacy session_token column is NOT NULL in schema.sql; populated with '' until lockdown drops it
  INSERT INTO public.participants (id, room_id, nickname, session_token, session_token_hash, joined_at, last_seen_at)
  VALUES (p_owner_id, v_room.id, v_nick, '', p_owner_token_hash, now(), now())
  RETURNING * INTO v_part;

  RETURN jsonb_build_object(
    'status', 'ok',
    'room', to_jsonb(v_room),
    'participant', to_jsonb(v_part) - 'session_token' - 'session_token_hash'
  );
END;
$$;

-- 9. Atomic room join (row-locked to close join-vs-lock/delete/expiry TOCTOU)
CREATE OR REPLACE FUNCTION public.tc_srv_join_room(
  p_room_token TEXT,
  p_participant_id UUID,
  p_nickname TEXT,
  p_token_hash TEXT,
  p_max_participants INTEGER DEFAULT 100
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_token TEXT := lower(btrim(coalesce(p_room_token, '')));
  v_nick TEXT := btrim(coalesce(p_nickname, ''));
  v_room public.rooms;
  v_part public.participants;
  v_count INTEGER;
BEGIN
  IF v_token !~ '^tc-[a-z0-9]{4}-[a-z0-9]{4}$' THEN
    RAISE EXCEPTION 'room_not_found';
  END IF;
  IF v_nick = '' OR char_length(v_nick) > 120 THEN
    RAISE EXCEPTION 'invalid_nickname';
  END IF;
  IF p_max_participants IS NULL OR p_max_participants < 1 OR p_max_participants > 1000 THEN
    RAISE EXCEPTION 'invalid_capacity';
  END IF;
  IF p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'invalid_session_token_hash';
  END IF;

  SELECT * INTO v_room
  FROM public.rooms
  WHERE room_token = v_token
  FOR UPDATE;

  IF NOT FOUND OR v_room.expires_at <= now() THEN
    IF FOUND THEN
      DELETE FROM public.rooms WHERE id = v_room.id;
    END IF;
    -- Return structured status so DELETE of expired room commits instead of rolling back
    RETURN jsonb_build_object('status', 'room_not_found');
  END IF;

  IF v_room.is_locked THEN
    RAISE EXCEPTION 'room_locked';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.revoked_sessions
    WHERE room_id = v_room.id AND session_token_hash = p_token_hash
  ) THEN
    RAISE EXCEPTION 'session_revoked';
  END IF;

  SELECT count(*) INTO v_count FROM public.participants WHERE room_id = v_room.id;
  IF v_count >= p_max_participants THEN
    RAISE EXCEPTION 'room_full';
  END IF;

  INSERT INTO public.participants (id, room_id, nickname, session_token, session_token_hash, joined_at, last_seen_at)
  VALUES (p_participant_id, v_room.id, v_nick, '', p_token_hash, now(), now())
  RETURNING * INTO v_part;

  UPDATE public.rooms SET last_activity_at = now() WHERE id = v_room.id;

  RETURN jsonb_build_object(
    'status', 'ok',
    'room', to_jsonb(v_room),
    'participant', to_jsonb(v_part) - 'session_token' - 'session_token_hash'
  );
END;
$$;

-- 10. Atomic message send (handles optional reply preview, idempotency, + encrypted view-once secret)
-- Node MUST compute p_reply_preview_text using Intl.Segmenter grapheme truncation from server-fetched target text;
-- SQL still enforces deleted/view_once masking and rejects untrusted oversized previews.
CREATE OR REPLACE FUNCTION public.tc_srv_send_message(
  p_message_id UUID,
  p_room_id UUID,
  p_participant_id UUID,
  p_token_hash TEXT,
  p_content TEXT,
  p_client_id TEXT DEFAULT NULL,
  p_reply_to_id UUID DEFAULT NULL,
  p_reply_preview_text TEXT DEFAULT NULL,
  p_expires_at TIMESTAMPTZ DEFAULT NULL,
  p_view_once BOOLEAN DEFAULT false,
  p_ciphertext TEXT DEFAULT NULL,
  p_key_version TEXT DEFAULT NULL
)
RETURNS public.messages
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_room public.rooms;
  v_part public.participants;
  v_target public.messages;
  v_preview JSONB := NULL;
  v_msg public.messages;
  v_clean_content TEXT := btrim(coalesce(p_content, ''));
  v_clean_client_id TEXT := nullif(btrim(coalesce(p_client_id, '')), '');
  v_view_once BOOLEAN := coalesce(p_view_once, false);
BEGIN
  IF p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;
  IF NOT v_view_once AND (char_length(v_clean_content) = 0 OR char_length(v_clean_content) > 2000) THEN
    RAISE EXCEPTION 'invalid_message_content';
  END IF;
  IF p_expires_at IS NOT NULL AND (p_expires_at <= now() OR p_expires_at > now() + interval '3605 seconds') THEN
    RAISE EXCEPTION 'invalid_ttl';
  END IF;
  IF p_reply_preview_text IS NOT NULL AND char_length(p_reply_preview_text) > 300 THEN
    RAISE EXCEPTION 'invalid_reply_preview';
  END IF;
  IF v_view_once AND (p_ciphertext IS NULL OR p_ciphertext = '' OR p_key_version IS NULL OR p_key_version = '') THEN
    RAISE EXCEPTION 'missing_view_once_ciphertext';
  END IF;
  IF NOT v_view_once AND (p_ciphertext IS NOT NULL OR p_key_version IS NOT NULL) THEN
    RAISE EXCEPTION 'unexpected_view_once_ciphertext';
  END IF;

  SELECT * INTO v_room FROM public.rooms WHERE id = p_room_id FOR UPDATE;
  IF NOT FOUND OR v_room.expires_at <= now() THEN
    RAISE EXCEPTION 'room_not_found';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.revoked_sessions
    WHERE room_id = p_room_id AND session_token_hash = p_token_hash
  ) THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;

  SELECT * INTO v_part
  FROM public.participants
  WHERE id = p_participant_id AND room_id = p_room_id AND session_token_hash = p_token_hash;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;

  PERFORM public.tc_srv_prune_expired_messages(p_room_id);

  -- Idempotency fast path for retried client_id
  IF v_clean_client_id IS NOT NULL THEN
    SELECT * INTO v_msg
    FROM public.messages
    WHERE room_id = p_room_id
      AND participant_id = v_part.id
      AND client_id = v_clean_client_id;
    IF FOUND THEN
      RETURN v_msg;
    END IF;
  END IF;

  IF p_reply_to_id IS NOT NULL THEN
    SELECT * INTO v_target FROM public.messages WHERE id = p_reply_to_id AND room_id = p_room_id;
    IF FOUND THEN
      v_preview := jsonb_build_object(
        'id', v_target.id,
        'nickname', v_target.nickname,
        'content', CASE
          WHEN v_target.deleted_at IS NOT NULL THEN 'This message was deleted'
          WHEN v_target.view_once THEN 'One-time message'
          ELSE coalesce(nullif(btrim(coalesce(p_reply_preview_text, '')), ''), v_target.content)
        END
      );
      IF v_target.deleted_at IS NOT NULL THEN
        v_preview := v_preview || jsonb_build_object('deleted', true);
      END IF;
    END IF;
  END IF;

  BEGIN
    INSERT INTO public.messages (
      id, room_id, participant_id, nickname, content, created_at,
      client_id, reply_to_id, reply_to_preview, expires_at, view_once
    )
    VALUES (
      p_message_id, p_room_id, v_part.id, v_part.nickname,
      CASE WHEN v_view_once THEN '' ELSE v_clean_content END,
      now(), v_clean_client_id,
      CASE WHEN v_preview IS NOT NULL THEN p_reply_to_id ELSE NULL END,
      v_preview, p_expires_at, v_view_once
    )
    RETURNING * INTO v_msg;

    IF v_view_once THEN
      INSERT INTO public.view_once_secrets (message_id, room_id, ciphertext, key_version)
      VALUES (v_msg.id, p_room_id, p_ciphertext, p_key_version);
    END IF;
  EXCEPTION WHEN unique_violation THEN
    IF v_clean_client_id IS NOT NULL THEN
      SELECT * INTO v_msg
      FROM public.messages
      WHERE room_id = p_room_id
        AND participant_id = v_part.id
        AND client_id = v_clean_client_id;
      IF FOUND THEN
        RETURN v_msg;
      END IF;
    END IF;
    RAISE;
  END;

  UPDATE public.rooms SET last_activity_at = now() WHERE id = p_room_id;
  UPDATE public.participants SET last_seen_at = now() WHERE id = v_part.id;

  RETURN v_msg;
END;
$$;

-- 10b. Atomic author-only message edit (rejects deleted, expired, and view-once messages)
CREATE OR REPLACE FUNCTION public.tc_srv_edit_message(
  p_room_id UUID,
  p_message_id UUID,
  p_caller_token_hash TEXT,
  p_content TEXT
)
RETURNS public.messages
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_room public.rooms;
  v_caller public.participants;
  v_msg public.messages;
  v_clean_content TEXT := btrim(coalesce(p_content, ''));
BEGIN
  IF p_caller_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;
  IF char_length(v_clean_content) = 0 OR char_length(v_clean_content) > 2000 THEN
    RAISE EXCEPTION 'invalid_message_content';
  END IF;

  SELECT * INTO v_room FROM public.rooms WHERE id = p_room_id FOR UPDATE;
  IF NOT FOUND OR v_room.expires_at <= now() THEN
    RAISE EXCEPTION 'room_not_found';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.revoked_sessions
    WHERE room_id = p_room_id AND session_token_hash = p_caller_token_hash
  ) THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;

  SELECT * INTO v_caller
  FROM public.participants
  WHERE room_id = p_room_id AND session_token_hash = p_caller_token_hash;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;

  PERFORM public.tc_srv_prune_expired_messages(p_room_id);

  SELECT * INTO v_msg
  FROM public.messages
  WHERE id = p_message_id AND room_id = p_room_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF v_msg.participant_id IS DISTINCT FROM v_caller.id THEN
    RAISE EXCEPTION 'forbidden_not_author';
  END IF;
  IF v_msg.deleted_at IS NOT NULL OR v_msg.viewed_at IS NOT NULL OR v_msg.view_once THEN
    RAISE EXCEPTION 'cannot_edit_message';
  END IF;

  UPDATE public.messages
  SET content = v_clean_content,
      edited_at = now()
  WHERE id = p_message_id
  RETURNING * INTO v_msg;

  RETURN v_msg;
END;
$$;

-- 10c. Atomic author-only message tombstone delete (also purges view_once_secrets)
CREATE OR REPLACE FUNCTION public.tc_srv_delete_message(
  p_room_id UUID,
  p_message_id UUID,
  p_caller_token_hash TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_room public.rooms;
  v_caller public.participants;
  v_msg public.messages;
  v_now TIMESTAMPTZ := now();
BEGIN
  IF p_caller_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;

  SELECT * INTO v_room FROM public.rooms WHERE id = p_room_id FOR UPDATE;
  IF NOT FOUND OR v_room.expires_at <= v_now THEN
    RAISE EXCEPTION 'room_not_found';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.revoked_sessions
    WHERE room_id = p_room_id AND session_token_hash = p_caller_token_hash
  ) THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;

  SELECT * INTO v_caller
  FROM public.participants
  WHERE room_id = p_room_id AND session_token_hash = p_caller_token_hash;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;

  PERFORM public.tc_srv_prune_expired_messages(p_room_id);

  SELECT * INTO v_msg
  FROM public.messages
  WHERE id = p_message_id AND room_id = p_room_id
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF v_msg.participant_id IS DISTINCT FROM v_caller.id THEN
    RAISE EXCEPTION 'forbidden_not_author';
  END IF;

  DELETE FROM public.view_once_secrets
  WHERE message_id = p_message_id AND room_id = p_room_id;

  UPDATE public.messages
  SET content = '',
      deleted_at = coalesce(deleted_at, v_now),
      reactions = NULL
  WHERE id = p_message_id
  RETURNING * INTO v_msg;

  RETURN jsonb_build_object(
    'message_id', v_msg.id,
    'deleted_at', v_msg.deleted_at
  );
END;
$$;

-- 11. Atomic one-time-view consume (single winner, returns encrypted envelope)
CREATE OR REPLACE FUNCTION public.tc_srv_consume_view_once(
  p_room_id UUID,
  p_message_id UUID,
  p_caller_token_hash TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_room public.rooms;
  v_caller public.participants;
  v_msg public.messages;
  v_secret public.view_once_secrets;
  v_now TIMESTAMPTZ := now();
BEGIN
  SELECT * INTO v_room FROM public.rooms WHERE id = p_room_id FOR UPDATE;
  IF NOT FOUND OR v_room.expires_at <= v_now THEN
    RAISE EXCEPTION 'room_not_found';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.revoked_sessions
    WHERE room_id = p_room_id AND session_token_hash = p_caller_token_hash
  ) THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;

  SELECT * INTO v_caller
  FROM public.participants
  WHERE room_id = p_room_id AND session_token_hash = p_caller_token_hash;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;

  -- Prune only after caller auth so unauthorized requests cannot trigger mutations
  PERFORM public.tc_srv_prune_expired_messages(p_room_id);

  SELECT * INTO v_msg
  FROM public.messages
  WHERE id = p_message_id AND room_id = p_room_id AND view_once = true
  FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  IF v_msg.participant_id = v_caller.id THEN
    RAISE EXCEPTION 'forbidden_sender';
  END IF;

  IF v_msg.viewed_at IS NOT NULL OR v_msg.deleted_at IS NOT NULL THEN
    -- Return structured status so inline pruning of expired secrets commits instead of rolling back
    RETURN jsonb_build_object(
      'status', 'already_consumed',
      'message_id', p_message_id
    );
  END IF;

  DELETE FROM public.view_once_secrets
  WHERE message_id = p_message_id AND room_id = p_room_id
  RETURNING * INTO v_secret;

  IF NOT FOUND THEN
    RETURN jsonb_build_object(
      'status', 'already_consumed',
      'message_id', p_message_id
    );
  END IF;

  UPDATE public.messages
  SET viewed_at = v_now,
      deleted_at = v_now,
      content = '',
      reactions = NULL
  WHERE id = p_message_id;

  RETURN jsonb_build_object(
    'status', 'ok',
    'message_id', p_message_id,
    'ciphertext', v_secret.ciphertext,
    'key_version', v_secret.key_version,
    'viewed_at', v_now
  );
END;
$$;

-- 12. Atomic reaction toggle (prunes expired, blocks view_once/deleted/consumed)
CREATE OR REPLACE FUNCTION public.tc_srv_toggle_reaction(
  p_room_id UUID,
  p_message_id UUID,
  p_caller_token_hash TEXT,
  p_emoji TEXT
)
RETURNS public.messages
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_caller public.participants;
  v_msg public.messages;
  v_reactions JSONB;
  v_list JSONB;
  v_next JSONB;
BEGIN
  IF EXISTS (
    SELECT 1 FROM public.revoked_sessions
    WHERE room_id = p_room_id AND session_token_hash = p_caller_token_hash
  ) THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;

  SELECT p.* INTO v_caller
  FROM public.participants p
  JOIN public.rooms r ON r.id = p.room_id
  WHERE p.room_id = p_room_id AND p.session_token_hash = p_caller_token_hash AND r.expires_at > now();
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;

  PERFORM public.tc_srv_prune_expired_messages(p_room_id);

  SELECT * INTO v_msg
  FROM public.messages
  WHERE id = p_message_id AND room_id = p_room_id
  FOR UPDATE;
  IF NOT FOUND OR v_msg.deleted_at IS NOT NULL OR v_msg.viewed_at IS NOT NULL THEN
    RAISE EXCEPTION 'not_found';
  END IF;
  IF v_msg.view_once THEN
    RAISE EXCEPTION 'view_once_disallowed';
  END IF;

  v_reactions := coalesce(v_msg.reactions, '{}'::JSONB);
  v_list := coalesce(v_reactions -> p_emoji, '[]'::JSONB);

  IF v_list ? v_caller.id::TEXT THEN
    SELECT coalesce(jsonb_agg(elem), '[]'::JSONB) INTO v_next
    FROM jsonb_array_elements_text(v_list) AS elem
    WHERE elem <> v_caller.id::TEXT;
    IF jsonb_array_length(v_next) = 0 THEN
      v_reactions := v_reactions - p_emoji;
    ELSE
      v_reactions := jsonb_set(v_reactions, ARRAY[p_emoji], v_next);
    END IF;
  ELSE
    v_reactions := jsonb_set(v_reactions, ARRAY[p_emoji], v_list || to_jsonb(v_caller.id::TEXT));
  END IF;

  UPDATE public.messages
  SET reactions = CASE WHEN v_reactions = '{}'::JSONB THEN NULL ELSE v_reactions END
  WHERE id = p_message_id
  RETURNING * INTO v_msg;

  RETURN v_msg;
END;
$$;

-- 13. Owner-only lock toggle
CREATE OR REPLACE FUNCTION public.tc_srv_update_room_lock(
  p_room_id UUID,
  p_caller_token_hash TEXT,
  p_is_locked BOOLEAN
)
RETURNS public.rooms
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_room public.rooms;
  v_caller public.participants;
BEGIN
  SELECT * INTO v_room FROM public.rooms WHERE id = p_room_id FOR UPDATE;
  IF NOT FOUND OR v_room.expires_at <= now() THEN
    RAISE EXCEPTION 'room_not_found';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.revoked_sessions
    WHERE room_id = p_room_id AND session_token_hash = p_caller_token_hash
  ) THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;

  SELECT * INTO v_caller FROM public.participants
  WHERE room_id = p_room_id AND session_token_hash = p_caller_token_hash;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;

  IF v_room.owner_id IS DISTINCT FROM v_caller.id THEN
    RAISE EXCEPTION 'forbidden_not_owner';
  END IF;

  UPDATE public.rooms SET is_locked = p_is_locked WHERE id = p_room_id RETURNING * INTO v_room;
  RETURN v_room;
END;
$$;

-- 14. Owner-only participant removal + revocation
CREATE OR REPLACE FUNCTION public.tc_srv_remove_participant(
  p_room_id UUID,
  p_caller_token_hash TEXT,
  p_target_id UUID
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_room public.rooms;
  v_caller public.participants;
  v_target public.participants;
BEGIN
  SELECT * INTO v_room FROM public.rooms WHERE id = p_room_id FOR UPDATE;
  IF NOT FOUND OR v_room.expires_at <= now() THEN
    RAISE EXCEPTION 'room_not_found';
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.revoked_sessions
    WHERE room_id = p_room_id AND session_token_hash = p_caller_token_hash
  ) THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;

  SELECT * INTO v_caller FROM public.participants
  WHERE room_id = p_room_id AND session_token_hash = p_caller_token_hash;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;
  IF v_room.owner_id IS DISTINCT FROM v_caller.id THEN
    RAISE EXCEPTION 'forbidden_not_owner';
  END IF;
  IF p_target_id = v_caller.id THEN
    RAISE EXCEPTION 'cannot_remove_self';
  END IF;

  SELECT * INTO v_target FROM public.participants WHERE id = p_target_id AND room_id = p_room_id;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found';
  END IF;

  IF v_target.session_token_hash IS NOT NULL THEN
    INSERT INTO public.revoked_sessions (room_id, session_token_hash)
    VALUES (p_room_id, v_target.session_token_hash)
    ON CONFLICT DO NOTHING;
  END IF;

  DELETE FROM public.participants WHERE id = p_target_id AND room_id = p_room_id;
  RETURN true;
END;
$$;

-- 15. Atomic leave room (burn-on-exit + deterministic ownership transfer)
CREATE OR REPLACE FUNCTION public.tc_srv_leave_room(
  p_room_id UUID,
  p_participant_id UUID,
  p_token_hash TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_room public.rooms;
  v_remaining INTEGER;
  v_next_owner UUID := NULL;
BEGIN
  SELECT * INTO v_room FROM public.rooms WHERE id = p_room_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('room_destroyed', true, 'new_owner_id', NULL);
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.revoked_sessions
    WHERE room_id = p_room_id AND session_token_hash = p_token_hash
  ) THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;

  DELETE FROM public.participants
  WHERE id = p_participant_id AND room_id = p_room_id AND session_token_hash = p_token_hash;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;

  SELECT count(*) INTO v_remaining FROM public.participants WHERE room_id = p_room_id;
  IF v_remaining = 0 AND v_room.burn_on_exit THEN
    DELETE FROM public.rooms WHERE id = p_room_id;
    RETURN jsonb_build_object('room_destroyed', true, 'new_owner_id', NULL);
  END IF;

  IF v_room.owner_id = p_participant_id AND v_remaining > 0 THEN
    SELECT id INTO v_next_owner
    FROM public.participants
    WHERE room_id = p_room_id
    ORDER BY joined_at ASC, id ASC
    LIMIT 1;
    UPDATE public.rooms SET owner_id = v_next_owner WHERE id = p_room_id;
  END IF;

  RETURN jsonb_build_object('room_destroyed', false, 'new_owner_id', v_next_owner);
END;
$$;

-- 16. Owner-only room destruction
CREATE OR REPLACE FUNCTION public.tc_srv_destroy_room(
  p_room_id UUID,
  p_caller_token_hash TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_room public.rooms;
  v_caller public.participants;
BEGIN
  SELECT * INTO v_room FROM public.rooms WHERE id = p_room_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.revoked_sessions
    WHERE room_id = p_room_id AND session_token_hash = p_caller_token_hash
  ) THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;

  SELECT * INTO v_caller FROM public.participants
  WHERE room_id = p_room_id AND session_token_hash = p_caller_token_hash;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;
  IF v_room.owner_id IS DISTINCT FROM v_caller.id THEN
    RAISE EXCEPTION 'forbidden_not_owner';
  END IF;

  DELETE FROM public.rooms WHERE id = p_room_id;
  RETURN true;
END;
$$;

-- 16b. Read RPC: get room by token (password hash returned ONLY when p_include_password_hash = true)
CREATE OR REPLACE FUNCTION public.tc_srv_get_room_by_token(
  p_room_token TEXT,
  p_include_password_hash BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_token TEXT := lower(btrim(coalesce(p_room_token, '')));
  v_room public.rooms;
  v_pw_hash TEXT;
BEGIN
  IF v_token !~ '^tc-[a-z0-9]{4}-[a-z0-9]{4}$' THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;

  SELECT * INTO v_room FROM public.rooms WHERE room_token = v_token FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;

  IF v_room.expires_at <= now() THEN
    DELETE FROM public.rooms WHERE id = v_room.id;
    RETURN jsonb_build_object('status', 'not_found');
  END IF;

  IF coalesce(p_include_password_hash, false) THEN
    SELECT password_hash INTO v_pw_hash FROM public.room_secrets WHERE room_id = v_room.id;
    RETURN jsonb_build_object(
      'status', 'ok',
      'room', to_jsonb(v_room),
      'password_hash', v_pw_hash
    );
  END IF;

  RETURN jsonb_build_object(
    'status', 'ok',
    'room', to_jsonb(v_room)
  );
END;
$$;

-- 16c. Read RPC: get room by ID (password hash returned ONLY when p_include_password_hash = true)
CREATE OR REPLACE FUNCTION public.tc_srv_get_room_by_id(
  p_room_id UUID,
  p_include_password_hash BOOLEAN DEFAULT false
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_room public.rooms;
  v_pw_hash TEXT;
BEGIN
  IF p_room_id IS NULL THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;

  SELECT * INTO v_room FROM public.rooms WHERE id = p_room_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'not_found');
  END IF;

  IF v_room.expires_at <= now() THEN
    DELETE FROM public.rooms WHERE id = v_room.id;
    RETURN jsonb_build_object('status', 'not_found');
  END IF;

  IF coalesce(p_include_password_hash, false) THEN
    SELECT password_hash INTO v_pw_hash FROM public.room_secrets WHERE room_id = v_room.id;
    RETURN jsonb_build_object(
      'status', 'ok',
      'room', to_jsonb(v_room),
      'password_hash', v_pw_hash
    );
  END IF;

  RETURN jsonb_build_object(
    'status', 'ok',
    'room', to_jsonb(v_room)
  );
END;
$$;

-- 16d. Read RPC: verify room session token hash (membership + revoked check)
CREATE OR REPLACE FUNCTION public.tc_srv_verify_session(
  p_room_id UUID,
  p_token_hash TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_room public.rooms;
  v_part public.participants;
BEGIN
  IF p_room_id IS NULL OR p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN jsonb_build_object('status', 'unauthorized');
  END IF;

  SELECT * INTO v_room FROM public.rooms WHERE id = p_room_id;
  IF NOT FOUND OR v_room.expires_at <= now() THEN
    RETURN jsonb_build_object('status', 'room_not_found');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.revoked_sessions
    WHERE room_id = p_room_id AND session_token_hash = p_token_hash
  ) THEN
    RETURN jsonb_build_object('status', 'revoked');
  END IF;

  SELECT * INTO v_part
  FROM public.participants
  WHERE room_id = p_room_id AND session_token_hash = p_token_hash;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('status', 'unauthorized');
  END IF;

  RETURN jsonb_build_object(
    'status', 'ok',
    'participant', jsonb_build_object(
      'id', v_part.id,
      'room_id', v_part.room_id,
      'nickname', v_part.nickname,
      'joined_at', v_part.joined_at,
      'last_seen_at', v_part.last_seen_at
    )
  );
END;
$$;

-- 16e. Read RPC: list public participants (id & nickname only — never tokens/hashes)
CREATE OR REPLACE FUNCTION public.tc_srv_list_participants(
  p_room_id UUID,
  p_caller_token_hash TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_room public.rooms;
  v_list JSONB;
BEGIN
  IF p_room_id IS NULL OR p_caller_token_hash IS NULL OR p_caller_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;

  SELECT * INTO v_room FROM public.rooms WHERE id = p_room_id;
  IF NOT FOUND OR v_room.expires_at <= now() THEN
    RETURN jsonb_build_object('status', 'room_not_found');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.revoked_sessions
    WHERE room_id = p_room_id AND session_token_hash = p_caller_token_hash
  ) THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.participants
    WHERE room_id = p_room_id AND session_token_hash = p_caller_token_hash
  ) THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;

  SELECT coalesce(
    jsonb_agg(
      jsonb_build_object('id', p.id, 'nickname', p.nickname)
      ORDER BY p.joined_at ASC, p.id ASC
    ),
    '[]'::JSONB
  ) INTO v_list
  FROM public.participants p
  WHERE p.room_id = p_room_id;

  RETURN jsonb_build_object('status', 'ok', 'participants', v_list);
END;
$$;

-- 16f. Read RPC: paginated messages (supports since, composite (before, before_id), limit; never joins view_once_secrets)
DROP FUNCTION IF EXISTS public.tc_srv_get_messages(UUID, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, INTEGER);
CREATE OR REPLACE FUNCTION public.tc_srv_get_messages(
  p_room_id UUID,
  p_caller_token_hash TEXT,
  p_since TIMESTAMPTZ DEFAULT NULL,
  p_before TIMESTAMPTZ DEFAULT NULL,
  p_before_id UUID DEFAULT NULL,
  p_limit INTEGER DEFAULT 50
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_room public.rooms;
  v_limit INTEGER := least(200, greatest(1, coalesce(p_limit, 50)));
  v_messages JSONB;
BEGIN
  IF p_room_id IS NULL OR p_caller_token_hash IS NULL OR p_caller_token_hash !~ '^[0-9a-f]{64}$' THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;

  SELECT * INTO v_room FROM public.rooms WHERE id = p_room_id;
  IF NOT FOUND OR v_room.expires_at <= now() THEN
    RETURN jsonb_build_object('status', 'room_not_found');
  END IF;

  IF EXISTS (
    SELECT 1 FROM public.revoked_sessions
    WHERE room_id = p_room_id AND session_token_hash = p_caller_token_hash
  ) THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.participants
    WHERE room_id = p_room_id AND session_token_hash = p_caller_token_hash
  ) THEN
    RAISE EXCEPTION 'unauthorized';
  END IF;

  -- Prune expired messages AFTER auth so unauthorized callers cannot mutate state
  PERFORM public.tc_srv_prune_expired_messages(p_room_id);

  IF p_since IS NOT NULL THEN
    SELECT coalesce(jsonb_agg(to_jsonb(sub) ORDER BY sub.created_at ASC, sub.id ASC), '[]'::JSONB)
    INTO v_messages
    FROM (
      SELECT
        m.id, m.room_id, m.participant_id, m.nickname,
        CASE WHEN m.view_once OR m.deleted_at IS NOT NULL THEN '' ELSE m.content END AS content,
        m.created_at, m.client_id, m.edited_at, m.deleted_at,
        m.reply_to_id, m.reply_to_preview, m.reactions,
        m.expires_at, m.view_once, m.viewed_at
      FROM public.messages m
      WHERE m.room_id = p_room_id
        AND m.created_at >= p_since
      ORDER BY m.created_at ASC, m.id ASC
      LIMIT 200
    ) sub;
  ELSE
    SELECT coalesce(jsonb_agg(to_jsonb(sub) ORDER BY sub.created_at ASC, sub.id ASC), '[]'::JSONB)
    INTO v_messages
    FROM (
      SELECT
        m.id, m.room_id, m.participant_id, m.nickname,
        CASE WHEN m.view_once OR m.deleted_at IS NOT NULL THEN '' ELSE m.content END AS content,
        m.created_at, m.client_id, m.edited_at, m.deleted_at,
        m.reply_to_id, m.reply_to_preview, m.reactions,
        m.expires_at, m.view_once, m.viewed_at
      FROM public.messages m
      WHERE m.room_id = p_room_id
        AND (
          p_before IS NULL
          OR (p_before_id IS NOT NULL AND (m.created_at, m.id) < (p_before, p_before_id))
          OR (p_before_id IS NULL AND m.created_at < p_before)
        )
      ORDER BY m.created_at DESC, m.id DESC
      LIMIT v_limit
    ) sub;
  END IF;

  RETURN jsonb_build_object('status', 'ok', 'messages', v_messages);
END;
$$;

-- 17. Lockdown: restrict all tc_srv_* RPCs strictly to service_role
REVOKE ALL ON FUNCTION public.tc_srv_prune_expired_messages(UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.tc_srv_create_room(UUID, TEXT, TIMESTAMPTZ, BOOLEAN, BOOLEAN, BOOLEAN, TEXT, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.tc_srv_join_room(TEXT, UUID, TEXT, TEXT, INTEGER) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.tc_srv_send_message(UUID, UUID, UUID, TEXT, TEXT, TEXT, UUID, TEXT, TIMESTAMPTZ, BOOLEAN, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.tc_srv_edit_message(UUID, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.tc_srv_delete_message(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.tc_srv_consume_view_once(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.tc_srv_toggle_reaction(UUID, UUID, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.tc_srv_update_room_lock(UUID, TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.tc_srv_remove_participant(UUID, TEXT, UUID) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.tc_srv_leave_room(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.tc_srv_destroy_room(UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.tc_srv_get_room_by_token(TEXT, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.tc_srv_get_room_by_id(UUID, BOOLEAN) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.tc_srv_verify_session(UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.tc_srv_list_participants(UUID, TEXT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.tc_srv_get_messages(UUID, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, UUID, INTEGER) FROM PUBLIC, anon, authenticated;

GRANT EXECUTE ON FUNCTION public.tc_srv_prune_expired_messages(UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.tc_srv_create_room(UUID, TEXT, TIMESTAMPTZ, BOOLEAN, BOOLEAN, BOOLEAN, TEXT, UUID, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.tc_srv_join_room(TEXT, UUID, TEXT, TEXT, INTEGER) TO service_role;
GRANT EXECUTE ON FUNCTION public.tc_srv_send_message(UUID, UUID, UUID, TEXT, TEXT, TEXT, UUID, TEXT, TIMESTAMPTZ, BOOLEAN, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.tc_srv_edit_message(UUID, UUID, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.tc_srv_delete_message(UUID, UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.tc_srv_consume_view_once(UUID, UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.tc_srv_toggle_reaction(UUID, UUID, TEXT, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.tc_srv_update_room_lock(UUID, TEXT, BOOLEAN) TO service_role;
GRANT EXECUTE ON FUNCTION public.tc_srv_remove_participant(UUID, TEXT, UUID) TO service_role;
GRANT EXECUTE ON FUNCTION public.tc_srv_leave_room(UUID, UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.tc_srv_destroy_room(UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.tc_srv_get_room_by_token(TEXT, BOOLEAN) TO service_role;
GRANT EXECUTE ON FUNCTION public.tc_srv_get_room_by_id(UUID, BOOLEAN) TO service_role;
GRANT EXECUTE ON FUNCTION public.tc_srv_verify_session(UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.tc_srv_list_participants(UUID, TEXT) TO service_role;
GRANT EXECUTE ON FUNCTION public.tc_srv_get_messages(UUID, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, UUID, INTEGER) TO service_role;
