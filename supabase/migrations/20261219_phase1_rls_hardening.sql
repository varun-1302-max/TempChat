-- ==============================================================================
-- TempChat Migration: Phase 1 RLS & Session Security Hardening
-- File: supabase/migrations/20261219_phase1_rls_hardening.sql
--
-- IMPORTANT — BREAKING CHANGE NOTICE:
-- 1. This migration revokes open anon SELECT/INSERT/UPDATE/DELETE policies so
--    callers can NO LONGER enumerate rooms, read arbitrary messages, spoof
--    participant nicknames, or delete arbitrary rooms/participants.
-- 2. All reads/writes must go through the SECURITY DEFINER RPC functions below,
--    which verify room expiry, duration bounds (1-1440 min), participant
--    membership, and session_token.
-- 3. Because Supabase Realtime `postgres_changes` evaluates table SELECT RLS
--    without custom HTTP headers, once this migration is applied, switch the
--    Supabase client message delivery from `postgres_changes` to Realtime
--    Broadcast (same channel pattern already used for typing indicators) and
--    call these RPCs from ChatService.
--
-- HOW TO APPLY:
-- 1. Open your Supabase project -> SQL Editor.
-- 2. Run this script once against an existing TempChat database.
-- 3. Verify policies under Authentication -> Policies.
-- 4. Do NOT expose SUPABASE_SERVICE_ROLE_KEY to the browser.
-- ==============================================================================

-- 1. Drop permissive legacy policies (safe to re-run)
DROP POLICY IF EXISTS "Allow view non-expired rooms" ON public.rooms;
DROP POLICY IF EXISTS "Allow create room" ON public.rooms;
DROP POLICY IF EXISTS "Allow update active room activity" ON public.rooms;
DROP POLICY IF EXISTS "Allow delete room" ON public.rooms;
DROP POLICY IF EXISTS "view_rooms" ON public.rooms;
DROP POLICY IF EXISTS "insert_rooms" ON public.rooms;
DROP POLICY IF EXISTS "update_rooms" ON public.rooms;
DROP POLICY IF EXISTS "delete_rooms" ON public.rooms;

DROP POLICY IF EXISTS "Allow view participants of active room" ON public.participants;
DROP POLICY IF EXISTS "Allow join active room" ON public.participants;
DROP POLICY IF EXISTS "Allow update participant presence" ON public.participants;
DROP POLICY IF EXISTS "Allow delete participant" ON public.participants;
DROP POLICY IF EXISTS "view_participants" ON public.participants;
DROP POLICY IF EXISTS "insert_participants" ON public.participants;
DROP POLICY IF EXISTS "delete_participants" ON public.participants;

DROP POLICY IF EXISTS "Allow view messages in active room" ON public.messages;
DROP POLICY IF EXISTS "Allow insert message into active room" ON public.messages;
DROP POLICY IF EXISTS "view_messages" ON public.messages;
DROP POLICY IF EXISTS "insert_messages" ON public.messages;

-- 2. Ensure RLS is enabled and deny all direct anon/authenticated table access
ALTER TABLE public.rooms ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.participants ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.messages ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "deny_direct_rooms" ON public.rooms;
CREATE POLICY "deny_direct_rooms" ON public.rooms FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

DROP POLICY IF EXISTS "deny_direct_participants" ON public.participants;
CREATE POLICY "deny_direct_participants" ON public.participants FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

DROP POLICY IF EXISTS "deny_direct_messages" ON public.messages;
CREATE POLICY "deny_direct_messages" ON public.messages FOR ALL TO anon, authenticated USING (false) WITH CHECK (false);

-- 3. Helpful composite indexes for room message lookups
CREATE INDEX IF NOT EXISTS idx_messages_room_created ON public.messages(room_id, created_at);
CREATE INDEX IF NOT EXISTS idx_participants_room_session ON public.participants(room_id, session_token);

-- 4. Lock down cleanup_expired_rooms so only service_role can call it directly
REVOKE ALL ON FUNCTION public.cleanup_expired_rooms() FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.cleanup_expired_rooms() TO service_role;

-- 5. Hardened RPCs (session-token & expiry checked inside Postgres)

CREATE OR REPLACE FUNCTION public.tc_create_room(
    p_room_token TEXT,
    p_nickname TEXT,
    p_session_token TEXT,
    p_duration_minutes INTEGER DEFAULT 60
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_nick TEXT := btrim(left(coalesce(p_nickname, ''), 30));
    v_token TEXT := lower(btrim(coalesce(p_room_token, '')));
    v_room public.rooms;
    v_part public.participants;
BEGIN
    IF v_nick = '' THEN
        RAISE EXCEPTION 'Nickname is required';
    END IF;
    IF v_token !~ '^tc-[a-z0-9]{4}-[a-z0-9]{4}$' THEN
        RAISE EXCEPTION 'Invalid room token format';
    END IF;
    IF p_duration_minutes IS NULL OR p_duration_minutes < 1 OR p_duration_minutes > 1440 THEN
        RAISE EXCEPTION 'Duration must be between 1 and 1440 minutes';
    END IF;
    IF length(coalesce(p_session_token, '')) < 24 THEN
        RAISE EXCEPTION 'Invalid session token';
    END IF;

    INSERT INTO public.rooms (room_token, expires_at, last_activity_at, created_at)
    VALUES (v_token, now() + make_interval(mins => p_duration_minutes), now(), now())
    RETURNING * INTO v_room;

    INSERT INTO public.participants (room_id, nickname, session_token, joined_at, last_seen_at)
    VALUES (v_room.id, v_nick, p_session_token, now(), now())
    RETURNING * INTO v_part;

    RETURN jsonb_build_object('room', to_jsonb(v_room), 'participant', to_jsonb(v_part));
END;
$$;

CREATE OR REPLACE FUNCTION public.tc_get_room_by_token(p_room_token TEXT)
RETURNS public.rooms
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_token TEXT := lower(btrim(coalesce(p_room_token, '')));
    v_room public.rooms;
BEGIN
    SELECT * INTO v_room FROM public.rooms WHERE room_token = v_token;
    IF NOT FOUND THEN
        RETURN NULL;
    END IF;
    IF v_room.expires_at <= now() THEN
        DELETE FROM public.rooms WHERE id = v_room.id;
        RETURN NULL;
    END IF;
    RETURN v_room;
END;
$$;

CREATE OR REPLACE FUNCTION public.tc_join_room(
    p_room_token TEXT,
    p_nickname TEXT,
    p_session_token TEXT
)
RETURNS JSONB
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_nick TEXT := btrim(left(coalesce(p_nickname, ''), 30));
    v_room public.rooms;
    v_part public.participants;
BEGIN
    IF v_nick = '' THEN
        RAISE EXCEPTION 'Nickname is required';
    END IF;
    IF length(coalesce(p_session_token, '')) < 24 THEN
        RAISE EXCEPTION 'Invalid session token';
    END IF;

    SELECT * INTO v_room FROM public.rooms
    WHERE room_token = lower(btrim(coalesce(p_room_token, '')))
      AND expires_at > now();

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Room expired or not found';
    END IF;

    INSERT INTO public.participants (room_id, nickname, session_token, joined_at, last_seen_at)
    VALUES (v_room.id, v_nick, p_session_token, now(), now())
    RETURNING * INTO v_part;

    UPDATE public.rooms SET last_activity_at = now() WHERE id = v_room.id;

    RETURN jsonb_build_object('room', to_jsonb(v_room), 'participant', to_jsonb(v_part));
END;
$$;

CREATE OR REPLACE FUNCTION public.tc_get_messages(
    p_room_id UUID,
    p_session_token TEXT
)
RETURNS SETOF public.messages
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1
        FROM public.participants p
        JOIN public.rooms r ON r.id = p.room_id
        WHERE p.room_id = p_room_id
          AND p.session_token = p_session_token
          AND r.expires_at > now()
    ) THEN
        RAISE EXCEPTION 'Unauthorized or expired room';
    END IF;

    RETURN QUERY
    SELECT * FROM public.messages
    WHERE room_id = p_room_id
    ORDER BY created_at ASC
    LIMIT 150;
END;
$$;

CREATE OR REPLACE FUNCTION public.tc_send_message(
    p_room_id UUID,
    p_participant_id UUID,
    p_session_token TEXT,
    p_content TEXT
)
RETURNS public.messages
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
    v_content TEXT := btrim(coalesce(p_content, ''));
    v_part public.participants;
    v_msg public.messages;
BEGIN
    IF char_length(v_content) = 0 OR char_length(v_content) > 2000 THEN
        RAISE EXCEPTION 'Message must be between 1 and 2000 characters';
    END IF;

    SELECT p.* INTO v_part
    FROM public.participants p
    JOIN public.rooms r ON r.id = p.room_id
    WHERE p.id = p_participant_id
      AND p.room_id = p_room_id
      AND p.session_token = p_session_token
      AND r.expires_at > now();

    IF NOT FOUND THEN
        RAISE EXCEPTION 'Unauthorized or expired room';
    END IF;

    INSERT INTO public.messages (room_id, participant_id, nickname, content, created_at)
    VALUES (p_room_id, v_part.id, v_part.nickname, v_content, now())
    RETURNING * INTO v_msg;

    UPDATE public.rooms SET last_activity_at = now() WHERE id = p_room_id;
    UPDATE public.participants SET last_seen_at = now() WHERE id = v_part.id;

    RETURN v_msg;
END;
$$;

CREATE OR REPLACE FUNCTION public.tc_leave_room(
    p_room_id UUID,
    p_participant_id UUID,
    p_session_token TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    DELETE FROM public.participants
    WHERE id = p_participant_id
      AND room_id = p_room_id
      AND session_token = p_session_token;
    RETURN FOUND;
END;
$$;

CREATE OR REPLACE FUNCTION public.tc_destroy_room(
    p_room_id UUID,
    p_session_token TEXT
)
RETURNS BOOLEAN
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM public.participants
        WHERE room_id = p_room_id AND session_token = p_session_token
    ) THEN
        RAISE EXCEPTION 'Unauthorized';
    END IF;

    DELETE FROM public.rooms WHERE id = p_room_id;
    RETURN FOUND;
END;
$$;

REVOKE ALL ON FUNCTION public.tc_create_room(TEXT, TEXT, TEXT, INTEGER) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.tc_get_room_by_token(TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.tc_join_room(TEXT, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.tc_get_messages(UUID, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.tc_send_message(UUID, UUID, TEXT, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.tc_leave_room(UUID, UUID, TEXT) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.tc_destroy_room(UUID, TEXT) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION public.tc_create_room(TEXT, TEXT, TEXT, INTEGER) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tc_get_room_by_token(TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tc_join_room(TEXT, TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tc_get_messages(UUID, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tc_send_message(UUID, UUID, TEXT, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tc_leave_room(UUID, UUID, TEXT) TO anon, authenticated;
GRANT EXECUTE ON FUNCTION public.tc_destroy_room(UUID, TEXT) TO anon, authenticated;
