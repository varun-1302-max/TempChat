import http from 'node:http';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';
import { createTempChatCore } from '../server/core.ts';
import {
  PostgresRepository,
  type DbAdapter,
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

function sqlVal(v: unknown): string {
  if (v === null || v === undefined) return 'NULL';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  if (typeof v === 'number') return String(v);
  return `'${String(v).replace(/'/g, "''")}'`;
}

function createPsqlDbAdapter(): DbAdapter {
  return {
    async rpc<T = unknown>(fn: string, params: Record<string, unknown>) {
      const order = RPC_PARAM_ORDER[fn];
      if (!order) return { data: null, error: { message: `Unknown RPC: ${fn}` } };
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
          if (!out) return resolve({ data: null, error: null });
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

function connectWs(wsUrl: string, roomId: string, participantId: string, sessionToken: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl);
    ws.once('open', () => {
      ws.send(JSON.stringify({ type: 'AUTH', roomId, participantId, sessionToken }));
    });
    ws.once('message', (raw) => {
      const msg = JSON.parse(raw.toString());
      if (msg.type === 'AUTH_OK') resolve(ws);
      else reject(new Error(`Unexpected first WS msg: ${raw.toString()}`));
    });
    ws.once('error', reject);
  });
}

async function main() {
  console.log('====================================================');
  console.log('🧪 TempChat Phase E: Full Core + Postgres 16 Test');
  console.log('====================================================');

  const keyring: ViewOnceKeyring = {
    activeKid: 'k1',
    keys: { k1: crypto.randomBytes(32).toString('base64') },
  };
  const pgRepo = new PostgresRepository(createPsqlDbAdapter(), keyring);
  const core = createTempChatCore({ repository: pgRepo });
  const srv = http.createServer(async (req, res) => {
    await core.handleApiRequest(req, res);
  });
  srv.on('upgrade', (req, socket, head) => {
    if (!core.handleUpgrade(req, socket, head)) socket.destroy();
  });
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const port = (srv.address() as { port: number }).port;
  const base = `http://127.0.0.1:${port}`;
  const wsUrl = `ws://127.0.0.1:${port}/tempchat-ws`;

  try {
    // 1. Health reports repository mode
    const health = await (await fetch(`${base}/api/health`)).json();
    assert(health.status === 'ok' && health.persistenceMode === 'repository', 'GET /api/health reports persistenceMode=repository');

    // 2. Create password-protected room & verify no secret leakage
    const cRes = await fetch(`${base}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nickname: 'Alice', durationMinutes: 30, password: 'pw-secret' }),
    });
    const created = await cRes.json();
    assert(
      cRes.status === 201 &&
        created.room.requires_password === true &&
        !('password_hash' in created.room) &&
        !('session_token_hash' in created.participant),
      'POST /api/rooms persists password room without leaking hashes'
    );

    // 3. Wrong password 401, right password 200
    const badJoin = await fetch(`${base}/api/rooms/${created.room.room_token}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nickname: 'Bob', password: 'wrong' }),
    });
    assert(badJoin.status === 401, 'Wrong password returns 401 in repository mode');

    const jRes = await fetch(`${base}/api/rooms/${created.room.room_token}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nickname: 'Bob', password: 'pw-secret' }),
    });
    const bob = await jRes.json();
    assert(jRes.status === 200 && Boolean(bob.participant.session_token), 'Correct password join succeeds (200)');

    // 4. WebSocket AUTH against PostgreSQL session_token_hash
    const aliceWs = await connectWs(wsUrl, created.room.id, created.participant.id, created.participant.session_token);
    const bobWs = await connectWs(wsUrl, created.room.id, bob.participant.id, bob.participant.session_token);
    assert(aliceWs.readyState === WebSocket.OPEN && bobWs.readyState === WebSocket.OPEN, 'WS AUTH succeeds via Postgres verifySession');

    // 5. Real-time send -> WS broadcast + persist
    const bobGotMsg = new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => resolve(false), 3000);
      const handler = (raw: Buffer) => {
        const evt = JSON.parse(raw.toString());
        if (evt.type === 'MESSAGE' && evt.message.content === 'Hello Postgres WS') {
          clearTimeout(timer);
          bobWs.off('message', handler);
          resolve(true);
        }
      };
      bobWs.on('message', handler);
    });
    const mRes = await fetch(`${base}/api/rooms/${created.room.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': created.participant.session_token },
      body: JSON.stringify({ participantId: created.participant.id, content: 'Hello Postgres WS', clientId: 'pg-c1' }),
    });
    const msg = await mRes.json();
    assert(mRes.status === 201 && (await bobGotMsg), 'REST send persists to Postgres & broadcasts over WS');

    // 6. Edit, react, view-once atomic consume
    const eRes = await fetch(`${base}/api/rooms/${created.room.id}/messages/${msg.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': created.participant.session_token },
      body: JSON.stringify({ participantId: created.participant.id, content: 'Edited PG msg' }),
    });
    assert(eRes.status === 200 && (await eRes.json()).content === 'Edited PG msg', 'Edit persists via PostgresRepository');

    const rRes = await fetch(`${base}/api/rooms/${created.room.id}/messages/${msg.id}/reactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': bob.participant.session_token },
      body: JSON.stringify({ participantId: bob.participant.id, emoji: '🚀' }),
    });
    assert(rRes.status === 200, 'Reaction toggle persists via PostgresRepository');

    const voRes = await fetch(`${base}/api/rooms/${created.room.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': created.participant.session_token },
      body: JSON.stringify({ participantId: created.participant.id, content: 'PG encrypted once', viewOnce: true }),
    });
    const voMsg = await voRes.json();
    assert(voRes.status === 201 && voMsg.content === '' && voMsg.view_once === true, 'View-once encrypted in Postgres & masked in response');

    const [v1, v2] = await Promise.all([
      fetch(`${base}/api/rooms/${created.room.id}/messages/${voMsg.id}/view`, {
        method: 'POST',
        headers: { 'X-Session-Token': bob.participant.session_token },
      }),
      fetch(`${base}/api/rooms/${created.room.id}/messages/${voMsg.id}/view`, {
        method: 'POST',
        headers: { 'X-Session-Token': bob.participant.session_token },
      }),
    ]);
    const st = [v1.status, v2.status].sort();
    const winner = v1.status === 200 ? await v1.json() : await v2.json();
    assert(st[0] === 200 && st[1] === 410 && winner.content === 'PG encrypted once', `Concurrent HTTP view-once atomic via Postgres (${st.join(',')})`);

    // 7. Kick closes WS with 4003 & revokes REST
    const bobKicked = new Promise<number>((resolve) => {
      bobWs.once('close', (code) => resolve(code));
    });
    const kickRes = await fetch(`${base}/api/rooms/${created.room.id}/participants/${bob.participant.id}/remove`, {
      method: 'POST',
      headers: { 'X-Session-Token': created.participant.session_token },
    });
    assert(kickRes.status === 200 && (await bobKicked) === 4003, 'Owner kick revokes Postgres session & closes WS (4003)');

    const postKick = await fetch(`${base}/api/rooms/${created.room.id}/messages`, {
      method: 'GET',
      headers: { 'X-Session-Token': bob.participant.session_token },
    });
    assert(postKick.status === 401, 'Kicked participant REST access denied (401)');

    // 8. Owner destroy closes remaining WS with 4000
    const aliceClosed = new Promise<number>((resolve) => {
      aliceWs.once('close', (code) => resolve(code));
    });
    const delRes = await fetch(`${base}/api/rooms/${created.room.id}`, {
      method: 'DELETE',
      headers: { 'X-Session-Token': created.participant.session_token },
    });
    assert(delRes.status === 200 && (await aliceClosed) === 4000, 'Owner DELETE destroys Postgres room & closes WS (4000)');

    // 9. Fail-closed test: broken repository never falls back to in-memory
    const brokenCore = createTempChatCore({
      repository: new PostgresRepository({ async rpc() { return { data: null, error: { message: 'db down' } }; } }, null),
    });
    const brokenSrv = http.createServer(async (req, res) => {
      await brokenCore.handleApiRequest(req, res);
    });
    await new Promise<void>((resolve) => brokenSrv.listen(0, '127.0.0.1', resolve));
    const bPort = (brokenSrv.address() as { port: number }).port;
    try {
      const bRes = await fetch(`http://127.0.0.1:${bPort}/api/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nickname: 'Alice', durationMinutes: 10 }),
      });
      assert(bRes.status === 503, 'Broken PostgresRepository fails closed with 503 (no silent in-memory fallback)');
    } finally {
      await brokenCore.close();
      await new Promise<void>((resolve) => brokenSrv.close(() => resolve()));
    }
  } finally {
    await core.close();
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }

  console.log('\n====================================================');
  console.log(`📊 Core + Postgres 16 Integration: ${passed} Passed, ${failed} Failed`);
  console.log('====================================================');
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
