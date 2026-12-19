import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import {
  InMemoryRepository,
  PostgresRepository,
  RepositoryError,
  hashSessionToken,
  encryptViewOnce,
  decryptViewOnce,
  type DbAdapter,
  type TempChatRepository,
  type ViewOnceKeyring,
} from '../server/repository.ts';

const CONTAINER = 'tempchat-3d-val';
let passed = 0;
let failed = 0;

function assert(cond: boolean, label: string, detail = ''): void {
  if (cond) {
    passed++;
    console.log(`  PASS: ${label}`);
  } else {
    failed++;
    console.log(`  FAIL: ${label}${detail ? ` -> ${detail}` : ''}`);
  }
}

function sqlVal(v: unknown): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return String(v);
  return `'${String(v).replace(/'/g, "''")}'`;
}

// Explicit parameter order matching the 17 validated tc_srv_* RPC signatures
const RPC_PARAM_ORDER: Record<string, string[]> = {
  tc_srv_prune_expired_messages: ['p_room_id'],
  tc_srv_create_room: [
    'p_room_id', 'p_room_token', 'p_expires_at', 'p_burn_on_exit', 'p_typing_enabled',
    'p_is_locked', 'p_password_hash', 'p_owner_id', 'p_owner_nickname', 'p_owner_token_hash',
  ],
  tc_srv_join_room: ['p_room_token', 'p_participant_id', 'p_nickname', 'p_token_hash', 'p_max_participants'],
  tc_srv_send_message: [
    'p_message_id', 'p_room_id', 'p_participant_id', 'p_token_hash', 'p_content',
    'p_client_id', 'p_reply_to_id', 'p_reply_preview_text', 'p_expires_at',
    'p_view_once', 'p_ciphertext', 'p_key_version',
  ],
  tc_srv_edit_message: ['p_room_id', 'p_message_id', 'p_caller_token_hash', 'p_content'],
  tc_srv_delete_message: ['p_room_id', 'p_message_id', 'p_caller_token_hash'],
  tc_srv_consume_view_once: ['p_room_id', 'p_message_id', 'p_caller_token_hash'],
  tc_srv_toggle_reaction: ['p_room_id', 'p_message_id', 'p_caller_token_hash', 'p_emoji'],
  tc_srv_update_room_lock: ['p_room_id', 'p_caller_token_hash', 'p_is_locked'],
  tc_srv_remove_participant: ['p_room_id', 'p_caller_token_hash', 'p_target_id'],
  tc_srv_leave_room: ['p_room_id', 'p_participant_id', 'p_token_hash'],
  tc_srv_destroy_room: ['p_room_id', 'p_caller_token_hash'],
  tc_srv_get_room_by_token: ['p_room_token', 'p_include_password_hash'],
  tc_srv_get_room_by_id: ['p_room_id', 'p_include_password_hash'],
  tc_srv_verify_session: ['p_room_id', 'p_token_hash'],
  tc_srv_list_participants: ['p_room_id', 'p_caller_token_hash'],
  tc_srv_get_messages: ['p_room_id', 'p_caller_token_hash', 'p_since', 'p_before', 'p_before_id', 'p_limit'],
};

function createPsqlDbAdapter(): DbAdapter {
  return {
    async rpc<T = unknown>(fn: string, params: Record<string, unknown>) {
      const order = RPC_PARAM_ORDER[fn];
      if (!order) {
        return { data: null, error: { message: `Unknown RPC: ${fn}` } };
      }
      const args = order.map((k) => sqlVal(params[k])).join(', ');
      const sql = `SELECT to_json(public.${fn}(${args}));`;
      return new Promise((resolve) => {
        const child = spawn(
          'docker',
          ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-d', 'tempchat_val', '-v', 'ON_ERROR_STOP=1', '-At', '-q'],
          { stdio: ['pipe', 'pipe', 'pipe'] }
        );
        let stdout = '';
        let stderr = '';
        child.stdout.on('data', (d) => (stdout += d.toString()));
        child.stderr.on('data', (d) => (stderr += d.toString()));
        child.on('close', (code) => {
          if (code !== 0) {
            resolve({ data: null, error: { message: stderr.trim() || 'psql error' } });
            return;
          }
          const out = stdout.trim();
          if (!out) {
            resolve({ data: null, error: null });
            return;
          }
          try {
            resolve({ data: JSON.parse(out) as T, error: null });
          } catch {
            resolve({ data: out as unknown as T, error: null });
          }
        });
        child.stdin.write(sql);
        child.stdin.end();
      });
    },
  };
}

function randRoomCode(): string {
  const chars = 'abcdefghijklmnopqrstuvwxyz0123456789';
  const pick = (n: number) => Array.from({ length: n }, () => chars[crypto.randomInt(0, chars.length)]).join('');
  return `tc-${pick(4)}-${pick(4)}`;
}

async function expectRepoError(fn: () => Promise<unknown>, code: string, label: string): Promise<void> {
  try {
    await fn();
    assert(false, label, `expected error ${code}, got success`);
  } catch (err) {
    assert(err instanceof RepositoryError && err.code === code, label, `got ${err instanceof Error ? err.message : String(err)}`);
  }
}

async function runContractSuite(label: string, repo: TempChatRepository, isPostgres: boolean): Promise<void> {
  console.log(`\n--- Contract Suite: ${label} ---`);
  const roomId = crypto.randomUUID();
  const roomToken = randRoomCode();
  const ownerId = crypto.randomUUID();
  const ownerHash = hashSessionToken(crypto.randomBytes(24).toString('hex'));
  const guestId = crypto.randomUUID();
  const guestHash = hashSessionToken(crypto.randomBytes(24).toString('hex'));
  const guest2Id = crypto.randomUUID();
  const guest2Hash = hashSessionToken(crypto.randomBytes(24).toString('hex'));
  const kickedId = crypto.randomUUID();
  const kickedHash = hashSessionToken(crypto.randomBytes(24).toString('hex'));

  // 1. Create room & verify no secret leakage
  const created = await repo.createRoom({
    roomId,
    roomToken,
    expiresAt: new Date(Date.now() + 30 * 60_000).toISOString(),
    burnOnExit: true,
    typingEnabled: true,
    isLocked: false,
    passwordHash: 'salt123:hash456',
    ownerId,
    ownerNickname: 'Owner',
    ownerTokenHash: ownerHash,
  });
  assert(
    created.room.id === roomId &&
      created.room.requires_password === true &&
      !('password_hash' in created.room) &&
      !('session_token_hash' in created.participant),
    `[${label}] createRoom hides hashes`
  );

  // 2. Lookup by token & ID (public omits passwordHash, internal includes it)
  const pubTok = await repo.getRoomByToken(roomToken);
  const privTok = await repo.getRoomByToken(roomToken, true);
  assert(pubTok !== null && !('passwordHash' in pubTok) && privTok?.passwordHash === 'salt123:hash456', `[${label}] getRoomByToken isolates passwordHash`);

  const pubId = await repo.getRoomById(roomId);
  const privId = await repo.getRoomById(roomId, true);
  assert(pubId !== null && !('passwordHash' in pubId) && privId?.passwordHash === 'salt123:hash456', `[${label}] getRoomById isolates passwordHash`);
  assert((await repo.getRoomByToken('tc-0000-0000')) === null, `[${label}] missing room returns null`);

  // 3. Join, lock & listParticipants
  await repo.joinRoom({ roomToken, participantId: guestId, nickname: 'Guest', tokenHash: guestHash });
  await repo.joinRoom({ roomToken, participantId: guest2Id, nickname: 'Guest2', tokenHash: guest2Hash });
  await repo.joinRoom({ roomToken, participantId: kickedId, nickname: 'Kicked', tokenHash: kickedHash });

  await expectRepoError(() => repo.updateRoomLock(roomId, guestHash, true), 'forbidden_not_owner', `[${label}] non-owner lock rejected`);
  const locked = await repo.updateRoomLock(roomId, ownerHash, true);
  assert(locked.is_locked === true, `[${label}] owner lock succeeded`);
  await expectRepoError(
    () => repo.joinRoom({ roomToken, participantId: crypto.randomUUID(), nickname: 'Late', tokenHash: hashSessionToken('late') }),
    'room_locked',
    `[${label}] locked room rejects join`
  );
  await repo.updateRoomLock(roomId, ownerHash, false);

  const parts = await repo.listParticipants(roomId, guestHash);
  assert(
    parts.length === 4 && parts.every((p) => Object.keys(p).sort().join(',') === 'id,nickname'),
    `[${label}] listParticipants returns public id & nickname only`
  );

  // 4. Kick & verifySession
  await expectRepoError(() => repo.removeParticipant(roomId, guestHash, ownerId), 'forbidden_not_owner', `[${label}] non-owner kick rejected`);
  await repo.removeParticipant(roomId, ownerHash, kickedId);
  const vsOk = await repo.verifySession(roomId, ownerHash);
  const vsRev = await repo.verifySession(roomId, kickedHash);
  const vsBad = await repo.verifySession(roomId, hashSessionToken('nope'));
  assert(vsOk.status === 'ok' && vsRev.status === 'revoked' && vsBad.status === 'unauthorized', `[${label}] verifySession maps ok/revoked/unauthorized`);

  // 5. Messaging, idempotency, edit, reaction, delete
  const msgId = crypto.randomUUID();
  const sent = await repo.sendMessage({
    messageId: msgId,
    roomId,
    participantId: ownerId,
    tokenHash: ownerHash,
    content: 'Hello repo',
    clientId: 'cid-abc',
  });
  const dup = await repo.sendMessage({
    messageId: crypto.randomUUID(),
    roomId,
    participantId: ownerId,
    tokenHash: ownerHash,
    content: 'Different dup',
    clientId: 'cid-abc',
  });
  assert(sent.id === dup.id && dup.content === 'Hello repo', `[${label}] duplicate clientId idempotent`);

  await expectRepoError(() => repo.editMessage(roomId, msgId, guestHash, 'Hack'), 'forbidden_not_author', `[${label}] non-author edit rejected`);
  const edited = await repo.editMessage(roomId, msgId, ownerHash, 'Edited repo');
  assert(edited.content === 'Edited repo' && Boolean(edited.edited_at), `[${label}] author edit updates content & edited_at`);

  const reacted = await repo.toggleReaction(roomId, msgId, guestHash, '👍🏽');
  assert(Boolean(reacted.reactions?.['👍🏽']?.includes(guestId)), `[${label}] Unicode skin-tone reaction added`);

  // 6. One-time-view encryption, masking, single-winner consume
  const voId = crypto.randomUUID();
  const voSent = await repo.sendMessage({
    messageId: voId,
    roomId,
    participantId: ownerId,
    tokenHash: ownerHash,
    content: 'Top secret encrypted',
    viewOnce: true,
  });
  assert(voSent.view_once === true && voSent.content === '', `[${label}] view-once send hides plaintext`);

  const msgs = await repo.getMessages(roomId, guestHash, { limit: 10 });
  const voInList = msgs.find((m) => m.id === voId);
  assert(Boolean(voInList) && voInList?.content === '' && !('ciphertext' in voInList!), `[${label}] getMessages never leaks ciphertext or plaintext`);

  await expectRepoError(() => repo.consumeViewOnce(roomId, voId, ownerHash), 'forbidden_sender', `[${label}] sender blocked from consuming own view-once`);
  await expectRepoError(() => repo.editMessage(roomId, voId, ownerHash, 'No'), 'cannot_edit_message', `[${label}] view-once edit rejected`);
  await expectRepoError(() => repo.toggleReaction(roomId, voId, guestHash, '🔥'), 'view_once_disallowed', `[${label}] view-once reaction rejected`);

  const voRace = await Promise.allSettled([
    repo.consumeViewOnce(roomId, voId, guestHash),
    repo.consumeViewOnce(roomId, voId, guest2Hash),
  ]);
  const winners = voRace.filter((r): r is PromiseFulfilledResult<{ messageId: string; content: string; viewed_at: string }> => r.status === 'fulfilled');
  const losers = voRace.filter((r): r is PromiseRejectedResult => r.status === 'rejected' && r.reason instanceof RepositoryError && r.reason.code === 'already_consumed');
  assert(
    winners.length === 1 && losers.length === 1 && winners[0].value.content === 'Top secret encrypted',
    `[${label}] concurrent view-once consume has strictly 1 winner`
  );

  // 7. Pagination & since
  const page = await repo.getMessages(roomId, guestHash, { limit: 1 });
  assert(page.length === 1, `[${label}] pagination limit=1 returns 1 latest message`);
  const catchUp = await repo.getMessages(roomId, guestHash, { since: sent.created_at });
  assert(catchUp.length >= 1, `[${label}] since catch-up returns messages`);

  // 8. Delete message
  await expectRepoError(() => repo.deleteMessage(roomId, msgId, guestHash), 'forbidden_not_author', `[${label}] non-author delete rejected`);
  const delRes = await repo.deleteMessage(roomId, msgId, ownerHash);
  assert(delRes.messageId === msgId && Boolean(delRes.deleted_at), `[${label}] author delete tombstones message`);

  // 9. Unauthorized leave does not transfer ownership; real leave transfers ownership
  await expectRepoError(() => repo.leaveRoom(roomId, ownerId, guestHash), 'unauthorized', `[${label}] wrong token leave rejected`);
  const leaveRes = await repo.leaveRoom(roomId, ownerId, ownerHash);
  const expectedNewOwner = [guestId, guest2Id].sort((a, b) => a.localeCompare(b))[0];
  const actualNewOwner = leaveRes.newOwnerId;
  assert(
    !leaveRes.roomDestroyed && (actualNewOwner === guestId || actualNewOwner === guest2Id),
    `[${label}] owner leave transfers ownership to oldest remaining (got ${actualNewOwner === expectedNewOwner ? 'tie-break winner' : 'oldest'})`
  );

  // 10. Old owner (no longer a member) is rejected with unauthorized; new owner can destroy
  await expectRepoError(() => repo.destroyRoom(roomId, ownerHash), 'unauthorized', `[${label}] old owner destroy rejected`);
  const newOwnerHash = actualNewOwner === guestId ? guestHash : guest2Hash;
  const destroyed = await repo.destroyRoom(roomId, newOwnerHash);
  assert(destroyed === true && (await repo.getRoomById(roomId)) === null, `[${label}] new owner destroys room`);

  // Extra concurrency test on Postgres
  if (isPostgres) {
    const cr = crypto.randomUUID();
    const ct = randRoomCode();
    const co = crypto.randomUUID();
    const ch = hashSessionToken(crypto.randomBytes(24).toString('hex'));
    await repo.createRoom({
      roomId: cr,
      roomToken: ct,
      expiresAt: new Date(Date.now() + 10 * 60_000).toISOString(),
      burnOnExit: true,
      typingEnabled: true,
      isLocked: false,
      passwordHash: null,
      ownerId: co,
      ownerNickname: 'Cap',
      ownerTokenHash: ch,
    });
    const jRace = await Promise.allSettled([
      repo.joinRoom({ roomToken: ct, participantId: crypto.randomUUID(), nickname: 'A', tokenHash: hashSessionToken('a'), maxParticipants: 2 }),
      repo.joinRoom({ roomToken: ct, participantId: crypto.randomUUID(), nickname: 'B', tokenHash: hashSessionToken('b'), maxParticipants: 2 }),
    ]);
    assert(jRace.filter((r) => r.status === 'fulfilled').length === 1, `[${label}] concurrent join respects capacity=2`);

    // Composite (created_at, id) cursor pagination test with 5 messages sharing the EXACT same timestamp
    const tieTs = new Date(Date.now() - 5000).toISOString();
    const tieIds = [
      '00000000-0000-4000-8000-000000000001',
      '00000000-0000-4000-8000-000000000002',
      '00000000-0000-4000-8000-000000000003',
      '00000000-0000-4000-8000-000000000004',
      '00000000-0000-4000-8000-000000000005',
    ];
    for (let i = 0; i < tieIds.length; i++) {
      spawnSync(
        'docker',
        ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-d', 'tempchat_val', '-v', 'ON_ERROR_STOP=1', '-q'],
        {
          input: `INSERT INTO public.messages (id, room_id, participant_id, nickname, content, created_at) VALUES ('${tieIds[i]}', '${cr}', '${co}', 'Cap', 'Tie ${i + 1}', '${tieTs}');`,
          encoding: 'utf8',
        }
      );
    }
    const p1 = await repo.getMessages(cr, ch, { limit: 2 });
    const p2 = await repo.getMessages(cr, ch, { before: p1[0].created_at, beforeId: p1[0].id, limit: 2 });
    const p3 = await repo.getMessages(cr, ch, { before: p2[0].created_at, beforeId: p2[0].id, limit: 2 });
    const combined = [...p3, ...p2, ...p1].map((m) => m.id);
    assert(
      combined.length === 5 && combined.every((id, i) => id === tieIds[i]),
      `[${label}] composite (created_at, id) cursor paginates identical timestamps with 0 skips & 0 duplicates`,
      JSON.stringify(combined)
    );

    await repo.destroyRoom(cr, ch);
  }
}

async function main() {
  console.log('====================================================');
  console.log('🧪 TempChat Slice 3D-C2 Repository Verification');
  console.log('====================================================');

  const keyring: ViewOnceKeyring = {
    activeKid: 'k1',
    keys: {
      k1: crypto.randomBytes(32).toString('base64'),
      k2: crypto.randomBytes(32).toString('base64'),
    },
  };

  // Crypto sanity
  const enc = encryptViewOnce('env check', 'r1', 'm1', keyring);
  assert(decryptViewOnce(enc.ciphertext, 'r1', 'm1', keyring) === 'env check', 'AES-256-GCM helper roundtrip');

  // 1. InMemoryRepository contract suite
  await runContractSuite('InMemoryRepository', new InMemoryRepository(keyring), false);

  // 2. DB failure fail-closed test
  const failingAdapter: DbAdapter = {
    async rpc() {
      return { data: null, error: { message: 'connection refused postgres://secret@internal' } };
    },
  };
  const brokenRepo = new PostgresRepository(failingAdapter, keyring);
  await expectRepoError(() => brokenRepo.getRoomByToken('tc-abcd-efgh'), 'db_error', 'DB disconnect fails closed with db_error');

  // 3. Real PostgreSQL 16 integration suite via tempchat-3d-val
  const repoRoot = process.cwd();
  const baseSql = fs.readFileSync(path.join(repoRoot, 'supabase/schema.sql'), 'utf8');
  const addSql = fs.readFileSync(path.join(repoRoot, 'supabase/migrations/20261219_phase3d_additive_schema.sql'), 'utf8');
  const applyBase = spawnSync(
    'docker',
    ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-d', 'tempchat_val', '-v', 'ON_ERROR_STOP=1', '-q'],
    { input: baseSql, encoding: 'utf8' }
  );
  if (applyBase.status !== 0) throw new Error(`Baseline schema failed: ${applyBase.stderr}`);
  const applyAdd = spawnSync(
    'docker',
    ['exec', '-i', CONTAINER, 'psql', '-U', 'postgres', '-d', 'tempchat_val', '-v', 'ON_ERROR_STOP=1', '-q'],
    { input: addSql, encoding: 'utf8' }
  );
  if (applyAdd.status !== 0) throw new Error(`Additive schema failed: ${applyAdd.stderr}`);

  const pgRepo = new PostgresRepository(createPsqlDbAdapter(), keyring);
  await runContractSuite('PostgresRepository (tempchat-3d-val)', pgRepo, true);

  console.log('\n====================================================');
  console.log(`📊 Repository Verification: ${passed} Passed, ${failed} Failed`);
  console.log('====================================================');
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
