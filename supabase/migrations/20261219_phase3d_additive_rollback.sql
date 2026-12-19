-- ==============================================================================
-- TempChat Rollback: Slice 3D Additive Durable Schema & Server-Only RPCs
-- File: supabase/migrations/20261219_phase3d_additive_rollback.sql
--
-- STATUS: LOCAL DRAFT ONLY — DO NOT EXECUTE WITHOUT EXPLICIT APPROVAL.
-- WARNING: DO NOT run this destructive rollback after persistent production data
--          has been written to room_secrets, revoked_sessions, view_once_secrets,
--          or any Phase 2/3C message/room metadata columns — it permanently
--          deletes that data. Use application-level rollback (revert Node env/deploy)
--          to preserve production data.
--          Legacy tables, data, and RLS policies are untouched.
-- ==============================================================================

-- 1. Drop server-only RPCs (reverse order)
DROP FUNCTION IF EXISTS public.tc_srv_get_messages(UUID, TEXT, TIMESTAMPTZ, TIMESTAMPTZ, UUID, INTEGER);
DROP FUNCTION IF EXISTS public.tc_srv_list_participants(UUID, TEXT);
DROP FUNCTION IF EXISTS public.tc_srv_verify_session(UUID, TEXT);
DROP FUNCTION IF EXISTS public.tc_srv_get_room_by_id(UUID, BOOLEAN);
DROP FUNCTION IF EXISTS public.tc_srv_get_room_by_token(TEXT, BOOLEAN);
DROP FUNCTION IF EXISTS public.tc_srv_destroy_room(UUID, TEXT);
DROP FUNCTION IF EXISTS public.tc_srv_leave_room(UUID, UUID, TEXT);
DROP FUNCTION IF EXISTS public.tc_srv_remove_participant(UUID, TEXT, UUID);
DROP FUNCTION IF EXISTS public.tc_srv_update_room_lock(UUID, TEXT, BOOLEAN);
DROP FUNCTION IF EXISTS public.tc_srv_toggle_reaction(UUID, UUID, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.tc_srv_consume_view_once(UUID, UUID, TEXT);
DROP FUNCTION IF EXISTS public.tc_srv_delete_message(UUID, UUID, TEXT);
DROP FUNCTION IF EXISTS public.tc_srv_edit_message(UUID, UUID, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.tc_srv_send_message(UUID, UUID, UUID, TEXT, TEXT, TEXT, UUID, TEXT, TIMESTAMPTZ, BOOLEAN, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.tc_srv_join_room(TEXT, UUID, TEXT, TEXT, INTEGER);
DROP FUNCTION IF EXISTS public.tc_srv_create_room(UUID, TEXT, TIMESTAMPTZ, BOOLEAN, BOOLEAN, BOOLEAN, TEXT, UUID, TEXT, TEXT);
DROP FUNCTION IF EXISTS public.tc_srv_prune_expired_messages(UUID);

-- 2. Drop new private tables
DROP TABLE IF EXISTS public.view_once_secrets;
DROP TABLE IF EXISTS public.revoked_sessions;
DROP TABLE IF EXISTS public.room_secrets;

-- 3. Drop new indexes
DROP INDEX IF EXISTS public.idx_messages_room_participant_client_id;
DROP INDEX IF EXISTS public.idx_messages_expires_at_active;
DROP INDEX IF EXISTS public.idx_messages_room_created_id_desc;
DROP INDEX IF EXISTS public.idx_messages_room_created_desc;
DROP INDEX IF EXISTS public.idx_participants_room_token_hash;

-- 4. Drop additive columns
ALTER TABLE public.messages
  DROP COLUMN IF EXISTS viewed_at,
  DROP COLUMN IF EXISTS view_once,
  DROP COLUMN IF EXISTS expires_at,
  DROP COLUMN IF EXISTS reactions,
  DROP COLUMN IF EXISTS reply_to_preview,
  DROP COLUMN IF EXISTS reply_to_id,
  DROP COLUMN IF EXISTS deleted_at,
  DROP COLUMN IF EXISTS edited_at,
  DROP COLUMN IF EXISTS client_id;

ALTER TABLE public.participants
  DROP COLUMN IF EXISTS session_token_hash;

ALTER TABLE public.rooms
  DROP COLUMN IF EXISTS requires_password,
  DROP COLUMN IF EXISTS is_locked,
  DROP COLUMN IF EXISTS typing_enabled,
  DROP COLUMN IF EXISTS burn_on_exit,
  DROP COLUMN IF EXISTS owner_id;
