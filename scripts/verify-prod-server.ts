import http from 'http';
import { spawn, type ChildProcess } from 'child_process';
import { WebSocket } from 'ws';
import { createTempChatCore, hashPassword, verifyPassword } from '../server/core.ts';

const PORT = Number(process.env.PORT) || 3847;
const BASE_URL = `http://127.0.0.1:${PORT}`;
const WS_URL = `ws://127.0.0.1:${PORT}`;

let passed = 0;
let failed = 0;

function assert(cond: boolean, name: string) {
  if (cond) {
    console.log(`  ✅ PASS: ${name}`);
    passed++;
  } else {
    console.error(`  ❌ FAIL: ${name}`);
    failed++;
  }
}

async function waitForServer(url: string, timeoutMs = 5000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${url}/api/health`);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('Production server did not become healthy in time');
}

function connectAuthedWs(
  roomId: string,
  participantId: string,
  sessionToken: string,
  baseWsUrl = WS_URL
): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    // No sessionToken in URL query string
    const ws = new WebSocket(`${baseWsUrl}/tempchat-ws`);
    const t = setTimeout(() => {
      ws.terminate();
      reject(new Error('WS auth timeout'));
    }, 4000);
    ws.once('open', () => {
      ws.send(JSON.stringify({ type: 'AUTH', roomId, participantId, sessionToken }));
    });
    const onMsg = (raw: Buffer) => {
      try {
        const d = JSON.parse(raw.toString());
        if (d.type === 'AUTH_OK') {
          clearTimeout(t);
          ws.off('message', onMsg);
          resolve(ws);
        }
      } catch {
        // ignore
      }
    };
    ws.on('message', onMsg);
    ws.once('close', (code) => {
      clearTimeout(t);
      reject(new Error(`WS closed before AUTH_OK (${code})`));
    });
    ws.once('error', (err) => {
      clearTimeout(t);
      reject(err);
    });
  });
}

function rawGet(path: string): Promise<{ status: number; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: PORT, path, method: 'GET' }, (res) => {
      let body = '';
      res.on('data', (c) => (body += c));
      res.on('end', () => resolve({ status: res.statusCode || 0, body }));
    });
    req.on('error', reject);
    req.end();
  });
}

async function verify() {
  console.log('====================================================');
  console.log(`🧪 TempChat Phase 1 Production Server Verification`);
  console.log('====================================================\n');

  const child: ChildProcess = spawn(process.execPath, ['dist-server/index.js'], {
    env: { ...process.env, PORT: String(PORT) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });

  try {
    await waitForServer(BASE_URL);

    // 1. Health, Headers, Compression, ETag, Cache-Control, SPA routing
    console.log('1. Static Serving, Compression, ETag & Security Headers...');
    const healthRes = await fetch(`${BASE_URL}/api/health`);
    assert(healthRes.status === 200, 'GET /api/health returns 200');
    const health = await healthRes.json();
    assert(health.status === 'ok' && typeof health.memory?.rssMB === 'number', `Health reports RSS=${health.memory?.rssMB}MB, heap=${health.memory?.heapUsedMB}MB`);

    const rootRes = await fetch(`${BASE_URL}/`, { headers: { 'Accept-Encoding': 'gzip' } });
    assert(rootRes.status === 200, 'GET / returned HTTP 200 OK');
    assert(rootRes.headers.get('cache-control') === 'no-cache', 'index.html Cache-Control is no-cache');
    assert(rootRes.headers.get('x-content-type-options') === 'nosniff', 'X-Content-Type-Options: nosniff set');
    assert(rootRes.headers.get('x-frame-options') === 'DENY', 'X-Frame-Options: DENY set');
    assert(rootRes.headers.get('referrer-policy') === 'no-referrer', 'Referrer-Policy: no-referrer set');
    const csp = rootRes.headers.get('content-security-policy') || '';
    assert(Boolean(csp) && !csp.includes('qrserver.com'), 'Content-Security-Policy set and excludes qrserver.com');
    const etag = rootRes.headers.get('etag');
    assert(Boolean(etag), 'index.html includes ETag');
    const rootHtml = await rootRes.text();
    assert(rootHtml.includes('<div id="root"></div>'), 'GET / delivers React SPA root');

    if (etag) {
      const notMod = await fetch(`${BASE_URL}/`, { headers: { 'If-None-Match': etag } });
      assert(notMod.status === 304, 'ETag If-None-Match returns 304 Not Modified');
    }

    const assetMatch = rootHtml.match(/\/assets\/[^"]+\.js/);
    if (assetMatch) {
      const assetRes = await new Promise<{ status: number; enc: string | undefined; cc: string | undefined }>((resolve, reject) => {
        http.get(
          { host: '127.0.0.1', port: PORT, path: assetMatch[0], headers: { 'Accept-Encoding': 'gzip' } },
          (res) => {
            res.resume();
            res.on('end', () =>
              resolve({
                status: res.statusCode || 0,
                enc: res.headers['content-encoding'],
                cc: res.headers['cache-control'],
              })
            );
          }
        ).on('error', reject);
      });
      assert(assetRes.status === 200 && assetRes.enc === 'gzip', `Hashed JS served with gzip (${assetMatch[0]})`);
      assert(Boolean(assetRes.cc?.includes('immutable')), 'Hashed JS cached as immutable');
    }

    const spaRes = await fetch(`${BASE_URL}/room/tc-demo-test`);
    assert(spaRes.status === 200 && (await spaRes.text()).includes('<div id="root"></div>'), 'SPA fallback works for /room/:token');

    const missingAsset = await fetch(`${BASE_URL}/assets/does-not-exist.js`);
    assert(missingAsset.status === 404, 'Missing static asset with extension returns 404 (not index.html)');

    // 2. Path Traversal Security
    console.log('\n2. Path Traversal Security...');
    const trav1 = await rawGet('/../../package.json');
    assert(trav1.status === 403 || trav1.status === 404, `Path traversal /../../package.json blocked (${trav1.status})`);
    const trav2 = await rawGet('/%2e%2e/%2e%2e/package.json');
    assert(trav2.status === 403 || trav2.status === 404, `Encoded traversal blocked (${trav2.status})`);
    const trav3 = await rawGet('/..\\..\\package.json');
    assert(trav3.status === 403 || trav3.status === 404, `Backslash traversal blocked (${trav3.status})`);
    assert(!trav1.body.includes('"dependencies"') && !trav2.body.includes('"dependencies"'), 'package.json contents never exposed');

    // 3. Input Validation & Body Limit
    console.log('\n3. Validation & Request Body Size Limits...');
    const badDur = await fetch(`${BASE_URL}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nickname: 'Alice', durationMinutes: -10 }),
    });
    assert(badDur.status === 400, 'Negative duration rejected with 400');

    const hugeDur = await fetch(`${BASE_URL}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nickname: 'Alice', durationMinutes: 999999 }),
    });
    assert(hugeDur.status === 400, 'Excessive duration (>1440m) rejected with 400');

    const bigBody = JSON.stringify({ nickname: 'Alice', pad: 'x'.repeat(25_000) });
    const bigRes = await fetch(`${BASE_URL}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: bigBody,
    });
    assert(bigRes.status === 413, `Oversized body (>16KB) rejected with 413 (got ${bigRes.status})`);

    // 4. Room Creation, Auth & Session Validation
    console.log('\n4. REST API Auth, Multi-Client WS Sync & Latency...');
    const createRes = await fetch(`${BASE_URL}/api/rooms`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nickname: 'Alice\u0000', durationMinutes: 30 }),
    });
    assert(createRes.status === 201, 'POST /api/rooms returned 201');
    const { room, participant: alice } = await createRes.json();
    assert(alice.nickname === 'Alice', 'Server sanitized control chars from nickname');

    const joinRes = await fetch(`${BASE_URL}/api/rooms/${room.room_token}/join`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ nickname: 'Bob' }),
    });
    assert(joinRes.status === 200, 'Bob joined room');
    const { participant: bob } = await joinRes.json();

    // Unauthenticated access blocked
    const unauthMsg = await fetch(`${BASE_URL}/api/rooms/${room.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ participantId: alice.id, nickname: 'Spoofed', content: 'hi' }),
    });
    assert(unauthMsg.status === 401, 'Unauthenticated POST /messages rejected with 401');

    const unauthGet = await fetch(`${BASE_URL}/api/rooms/${room.id}/messages`);
    assert(unauthGet.status === 401, 'Unauthenticated GET /messages rejected with 401');

    const unauthDel = await fetch(`${BASE_URL}/api/rooms/${room.id}`, { method: 'DELETE' });
    assert(unauthDel.status === 401, 'Unauthenticated DELETE /api/rooms/:id rejected with 401');

    const nonOwnerDel = await fetch(`${BASE_URL}/api/rooms/${room.id}`, {
      method: 'DELETE',
      headers: { 'X-Session-Token': bob.session_token },
    });
    assert(nonOwnerDel.status === 403, 'Non-owner DELETE /api/rooms/:id rejected with 403');

    // Cross-participant identity spoof blocked
    const spoofMsg = await fetch(`${BASE_URL}/api/rooms/${room.id}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Session-Token': bob.session_token,
      },
      body: JSON.stringify({ participantId: alice.id, content: 'I am Alice' }),
    });
    assert(spoofMsg.status === 401, 'Cross-participant spoofing rejected with 401');

    // First-frame WS auth rejects invalid token and non-AUTH messages
    const unauthWsCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${WS_URL}/tempchat-ws`);
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'AUTH', roomId: room.id, participantId: alice.id, sessionToken: 'bad' }));
      });
      ws.on('close', (code) => resolve(code));
      ws.on('error', () => {});
    });
    assert(unauthWsCode === 4001, `Unauthenticated WS AUTH rejected with close code 4001 (got ${unauthWsCode})`);

    const nonAuthWsCode = await new Promise<number>((resolve) => {
      const ws = new WebSocket(`${WS_URL}/tempchat-ws`);
      ws.on('open', () => {
        ws.send(JSON.stringify({ type: 'TYPING', isTyping: true }));
      });
      ws.on('close', (code) => resolve(code));
      ws.on('error', () => {});
    });
    assert(nonAuthWsCode === 4001, `Non-AUTH first WS frame rejected with close code 4001 (got ${nonAuthWsCode})`);

    // Valid first-frame WS connections for Alice & Bob (no token in URL)
    const wsAlice = await connectAuthedWs(room.id, alice.id, alice.session_token);
    let wsBob = await connectAuthedWs(room.id, bob.id, bob.session_token);

    // Typing merge check (Alice + Bob typing simultaneously; Alice stops -> Bob remains on Bob's view, no echo to sender)
    const bobTypingStates: any[] = [];
    const bobTypingPromise = new Promise<void>((resolve) => {
      wsBob.on('message', (raw) => {
        const d = JSON.parse(raw.toString());
        if (d.type === 'TYPING') {
          bobTypingStates.push(d.typingUsers);
          if (bobTypingStates.length >= 2) resolve();
        }
      });
    });

    wsAlice.send(JSON.stringify({ type: 'TYPING', isTyping: true }));
    await new Promise((r) => setTimeout(r, 30));
    wsBob.send(JSON.stringify({ type: 'TYPING', isTyping: true }));
    await new Promise((r) => setTimeout(r, 30));
    wsAlice.send(JSON.stringify({ type: 'TYPING', isTyping: false }));
    await Promise.race([bobTypingPromise, new Promise((r) => setTimeout(r, 500))]);
    const lastTyping = bobTypingStates[bobTypingStates.length - 1] || [];
    assert(
      lastTyping.length === 1 && lastTyping[0].participantId === bob.id,
      'Typing stop does not clobber another typing participant'
    );

    // Measure REST -> WS delivery latency & DELIVERED ack
    const receivedLatencies: number[] = [];
    let bobMsgCount = 0;
    let aliceGotDelivered = false;
    const deliveredPromise = new Promise<void>((resolve) => {
      wsAlice.on('message', (raw) => {
        const d = JSON.parse(raw.toString());
        if (d.type === 'MESSAGE_DELIVERED') {
          aliceGotDelivered = true;
          resolve();
        }
      });
    });
    const msgPromise = new Promise<void>((resolve) => {
      wsBob.on('message', (raw) => {
        const d = JSON.parse(raw.toString());
        if (d.type === 'MESSAGE') {
          bobMsgCount++;
          if (d.message?.content === 'Latency ping') {
            wsBob.send(JSON.stringify({ type: 'DELIVERED', messageId: d.message.id }));
            resolve();
          }
        }
      });
    });

    const sendStart = performance.now();
    const postRes = await fetch(`${BASE_URL}/api/rooms/${room.id}/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Session-Token': alice.session_token,
      },
      body: JSON.stringify({
        participantId: alice.id,
        nickname: 'ShouldBeIgnored',
        content: 'Latency ping',
        clientId: 'cli-test-1',
      }),
    });
    const sentMsg = await postRes.json();
    await msgPromise;
    receivedLatencies.push(performance.now() - sendStart);
    await Promise.race([deliveredPromise, new Promise((r) => setTimeout(r, 500))]);
    assert(postRes.status === 201 && bobMsgCount === 1, 'Bob received Alice message via WS');
    assert(sentMsg.client_id === 'cli-test-1', 'Server echoes client_id for optimistic reconciliation');
    assert(aliceGotDelivered, 'Alice received real DELIVERED ack from Bob via WS');
    assert(sentMsg.nickname === 'Alice', 'Server enforces stored nickname (prevents spoofing)');
    console.log(`  ℹ️  Measured REST->WS delivery latency: ${receivedLatencies[0].toFixed(2)} ms`);

    // 5. WebSocket Reconnect + Missed Message Catch-up
    console.log('\n5. WebSocket Reconnect & Missed Message Catch-up...');
    const sinceIso = sentMsg.created_at;
    wsBob.close(1000, 'Simulated drop');
    await new Promise((r) => setTimeout(r, 100));

    const missedMsgRes = await fetch(`${BASE_URL}/api/rooms/${room.id}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': alice.session_token },
      body: JSON.stringify({ participantId: alice.id, content: 'Missed while offline', replyToId: sentMsg.id }),
    });
    const missedMsg = await missedMsgRes.json();
    assert(
      missedMsg.reply_to_id === sentMsg.id && missedMsg.reply_to_preview?.content === 'Latency ping',
      'Server reply includes reply_to_preview'
    );

    wsBob = await connectAuthedWs(room.id, bob.id, bob.session_token);
    const missedRes = await fetch(`${BASE_URL}/api/rooms/${room.id}/messages?since=${encodeURIComponent(sinceIso)}`, {
      headers: { 'X-Session-Token': bob.session_token },
    });
    const missed = await missedRes.json();
    assert(
      Array.isArray(missed) && missed.some((m: any) => m.content === 'Missed while offline'),
      'Missed message recovered via ?since= catch-up after reconnect'
    );

    // 5b. Phase 2: Reactions (Full Unicode), Edit/Delete Ownership & Pagination
    console.log('\n5b. Phase 2 Reactions, Edit/Delete Auth & Pagination...');
    const badEmoji = await fetch(`${BASE_URL}/api/rooms/${room.id}/messages/${sentMsg.id}/reactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': bob.session_token },
      body: JSON.stringify({ participantId: bob.id, emoji: '<img onerror=1>' }),
    });
    assert(badEmoji.status === 400, 'HTML payload rejected as emoji reaction (400)');

    const multiEmoji = await fetch(`${BASE_URL}/api/rooms/${room.id}/messages/${sentMsg.id}/reactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': bob.session_token },
      body: JSON.stringify({ participantId: bob.id, emoji: '😀😀' }),
    });
    assert(multiEmoji.status === 400, 'Multi-emoji payload rejected as single reaction (400)');

    const zwjReact = await fetch(`${BASE_URL}/api/rooms/${room.id}/messages/${sentMsg.id}/reactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': bob.session_token },
      body: JSON.stringify({ participantId: bob.id, emoji: '👨‍👩‍👧‍👦' }),
    });
    const zwjData = await zwjReact.json();
    assert(zwjReact.status === 200 && zwjData.reactions?.['👨‍👩‍👧‍👦']?.includes(bob.id), 'Full Unicode ZWJ reaction accepted');

    const flagReact = await fetch(`${BASE_URL}/api/rooms/${room.id}/messages/${sentMsg.id}/reactions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': alice.session_token },
      body: JSON.stringify({ participantId: alice.id, emoji: '🇮🇳' }),
    });
    const flagData = await flagReact.json();
    assert(flagReact.status === 200 && flagData.reactions?.['🇮🇳']?.includes(alice.id), 'Regional flag reaction accepted');

    const crossEdit = await fetch(`${BASE_URL}/api/rooms/${room.id}/messages/${sentMsg.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': bob.session_token },
      body: JSON.stringify({ participantId: bob.id, content: 'Hacked' }),
    });
    assert(crossEdit.status === 403, 'Editing another participant message rejected with 403');

    const ownEdit = await fetch(`${BASE_URL}/api/rooms/${room.id}/messages/${missedMsg.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json', 'X-Session-Token': alice.session_token },
      body: JSON.stringify({ participantId: alice.id, content: 'Edited offline message' }),
    });
    const ownEditData = await ownEdit.json();
    assert(ownEdit.status === 200 && ownEditData.content === 'Edited offline message' && Boolean(ownEditData.edited_at), 'Author can edit own message');

    const crossDel = await fetch(`${BASE_URL}/api/rooms/${room.id}/messages/${sentMsg.id}`, {
      method: 'DELETE',
      headers: { 'X-Session-Token': bob.session_token },
    });
    assert(crossDel.status === 403, 'Deleting another participant message rejected with 403');

    const ownDel = await fetch(`${BASE_URL}/api/rooms/${room.id}/messages/${missedMsg.id}`, {
      method: 'DELETE',
      headers: { 'X-Session-Token': alice.session_token },
    });
    const ownDelData = await ownDel.json();
    assert(ownDel.status === 200 && Boolean(ownDelData.deleted_at), 'Author can soft-delete own message');

    const pagedRes = await fetch(`${BASE_URL}/api/rooms/${room.id}/messages?limit=1`, {
      headers: { 'X-Session-Token': bob.session_token },
    });
    const paged = await pagedRes.json();
    assert(Array.isArray(paged) && paged.length === 1, 'Cursor pagination ?limit=1 returns 1 latest message');

    // 6. Server-side Rate Limiting (5 messages / 3s)
    console.log('\n6. Server-Side Rate Limiting...');
    let hit429 = false;
    for (let i = 0; i < 6; i++) {
      const r = await fetch(`${BASE_URL}/api/rooms/${room.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': bob.session_token },
        body: JSON.stringify({ participantId: bob.id, content: `rate test ${i}` }),
      });
      if (r.status === 429) hit429 = true;
    }
    assert(hit429, 'Server rate limiter returned 429 after burst');

    // 7. Room Delete closes all sockets
    console.log('\n7. Room Deletion & Socket Cleanup...');
    const bobClosedOnDel = new Promise<number>((resolve) => {
      wsBob.once('close', (code) => resolve(code));
    });
    const delRes = await fetch(`${BASE_URL}/api/rooms/${room.id}`, {
      method: 'DELETE',
      headers: { 'X-Session-Token': alice.session_token },
    });
    assert(delRes.status === 200, 'Authenticated DELETE /api/rooms/:id succeeded');
    const delCode = await bobClosedOnDel;
    assert(delCode === 4000, `Room delete closed active WS with code 4000 (got ${delCode})`);
    wsAlice.close();

    // 8. Core Heartbeat, Expiry, Ownership Transfer, Kick, Burn on Exit & Rate Limits
    console.log('\n8. Core Heartbeat, Ownership Transfer, Kick, Burn on Exit & Rate Limits...');
    const core = createTempChatCore({
      heartbeatIntervalMs: 80,
      disconnectGraceMs: 120,
      cleanupIntervalMs: 60,
      minDurationMinutes: 0.005, // ~300ms for test only
      trustProxy: false,
    });
    const testSrv = http.createServer(async (req, res) => {
      await core.handleApiRequest(req, res);
    });
    testSrv.on('upgrade', (req, socket, head) => {
      if (!core.handleUpgrade(req, socket, head)) socket.destroy();
    });
    await new Promise<void>((resolve) => testSrv.listen(0, '127.0.0.1', resolve));
    const addr = testSrv.address() as { port: number };
    const tBase = `http://127.0.0.1:${addr.port}`;
    const tWs = `ws://127.0.0.1:${addr.port}`;

    try {
      const c1 = await (await fetch(`${tBase}/api/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nickname: 'HB', durationMinutes: 10, burnOnExit: false }),
      })).json();
      const s1 = await connectAuthedWs(c1.room.id, c1.participant.id, c1.participant.session_token, tWs);
      let pingReceived = false;
      s1.on('ping', () => {
        pingReceived = true;
      });
      await new Promise((r) => setTimeout(r, 200));
      assert(pingReceived, 'WebSocket heartbeat ping received from server');

      // Disconnect grace cleanup (burnOnExit=false keeps room)
      s1.close();
      await new Promise((r) => setTimeout(r, 40));
      assert(core.stats().rooms === 1, 'Room still active immediately after disconnect');
      await new Promise((r) => setTimeout(r, 200));
      const checkAfterGrace = await fetch(`${tBase}/api/rooms/${c1.room.id}/messages`, {
        headers: { 'X-Session-Token': c1.participant.session_token },
      });
      assert(checkAfterGrace.status === 401, 'Participant removed after disconnect grace period elapsed');

      // Burn on Exit: last participant disconnects unexpectedly -> room destroyed after grace
      const cBurn = await (await fetch(`${tBase}/api/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nickname: 'Solo', durationMinutes: 10, burnOnExit: true }),
      })).json();
      const sBurn = await connectAuthedWs(cBurn.room.id, cBurn.participant.id, cBurn.participant.session_token, tWs);
      sBurn.close();
      await new Promise((r) => setTimeout(r, 220));
      const burnLookup = await fetch(`${tBase}/api/rooms/${cBurn.room.room_token}`);
      assert(burnLookup.status === 404, 'burnOnExit destroyed room after last participant grace expiry');

      // Owner kick + session revocation + WS 4003 + ownership transfer + manual leave burn
      const cMod = await (await fetch(`${tBase}/api/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nickname: 'Owner', durationMinutes: 10, burnOnExit: true, typingEnabled: false }),
      })).json();
      const jGuest1 = await (await fetch(`${tBase}/api/rooms/${cMod.room.room_token}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nickname: 'Guest1' }),
      })).json();
      const jGuest2 = await (await fetch(`${tBase}/api/rooms/${cMod.room.room_token}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nickname: 'Guest2' }),
      })).json();

      const wsOwner = await connectAuthedWs(cMod.room.id, cMod.participant.id, cMod.participant.session_token, tWs);
      const wsG1 = await connectAuthedWs(cMod.room.id, jGuest1.participant.id, jGuest1.participant.session_token, tWs);
      const wsG2 = await connectAuthedWs(cMod.room.id, jGuest2.participant.id, jGuest2.participant.session_token, tWs);

      // Typing suppressed when typingEnabled: false
      let gotSuppressedTyping = false;
      wsG2.on('message', (raw) => {
        if (JSON.parse(raw.toString()).type === 'TYPING') gotSuppressedTyping = true;
      });
      wsOwner.send(JSON.stringify({ type: 'TYPING', isTyping: true }));
      await new Promise((r) => setTimeout(r, 80));
      assert(!gotSuppressedTyping, 'typingEnabled: false suppresses typing broadcasts');

      // Non-owner kick blocked (403)
      const badKick = await fetch(`${tBase}/api/rooms/${cMod.room.id}/participants/${jGuest2.participant.id}/remove`, {
        method: 'POST',
        headers: { 'X-Session-Token': jGuest1.participant.session_token },
      });
      assert(badKick.status === 403, 'Non-owner kick rejected with 403');

      // Owner kicks Guest1 -> WS closes 4003, REST & WS reuse blocked
      const g1Closed = new Promise<number>((resolve) => wsG1.once('close', (code) => resolve(code)));
      const kickRes = await fetch(`${tBase}/api/rooms/${cMod.room.id}/participants/${jGuest1.participant.id}/remove`, {
        method: 'POST',
        headers: { 'X-Session-Token': cMod.participant.session_token },
      });
      assert(kickRes.status === 200, 'Owner kick succeeded');
      const g1Code = await g1Closed;
      assert(g1Code === 4003, `Kicked participant WS closed with 4003 (got ${g1Code})`);

      const kickedRest = await fetch(`${tBase}/api/rooms/${cMod.room.id}/messages`, {
        headers: { 'X-Session-Token': jGuest1.participant.session_token },
      });
      assert(kickedRest.status === 401, 'Kicked participant session revoked for REST (401)');

      const kickedWsCode = await new Promise<number>((resolve) => {
        const ws = new WebSocket(`${tWs}/tempchat-ws`);
        ws.on('open', () => {
          ws.send(JSON.stringify({
            type: 'AUTH',
            roomId: cMod.room.id,
            participantId: jGuest1.participant.id,
            sessionToken: jGuest1.participant.session_token,
          }));
        });
        ws.on('close', (code) => resolve(code));
      });
      assert(kickedWsCode === 4003, `Kicked participant WS re-auth blocked with 4003 (got ${kickedWsCode})`);

      // Owner leaves while Guest2 remains -> room stays active & ownership transfers to Guest2
      let transferredOwnerId = '';
      wsG2.on('message', (raw) => {
        const d = JSON.parse(raw.toString());
        if (d.type === 'OWNER_CHANGED') transferredOwnerId = d.ownerId;
      });
      await fetch(`${tBase}/api/rooms/${cMod.room.id}/leave`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': cMod.participant.session_token },
        body: JSON.stringify({ participantId: cMod.participant.id }),
      });
      await new Promise((r) => setTimeout(r, 60));
      assert(transferredOwnerId === jGuest2.participant.id, 'Ownership transferred to oldest remaining participant');

      // Mutation rate limits (edit & reactions) + spoofed X-Forwarded-For ignored
      const modMsg = await (await fetch(`${tBase}/api/rooms/${cMod.room.id}/messages`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': jGuest2.participant.session_token },
        body: JSON.stringify({ participantId: jGuest2.participant.id, content: 'Rate test' }),
      })).json();
      let hitEdit429 = false;
      for (let i = 0; i < 12; i++) {
        const r = await fetch(`${tBase}/api/rooms/${cMod.room.id}/messages/${modMsg.id}`, {
          method: 'PATCH',
          headers: {
            'Content-Type': 'application/json',
            'X-Session-Token': jGuest2.participant.session_token,
            'X-Forwarded-For': `1.2.3.${i}`,
          },
          body: JSON.stringify({ participantId: jGuest2.participant.id, content: `Edit ${i}` }),
        });
        if (r.status === 429) hitEdit429 = true;
      }
      assert(hitEdit429, 'Edit endpoint rate-limited (429) even with spoofed X-Forwarded-For');

      // New owner (Guest2) can delete room
      const g2Del = await fetch(`${tBase}/api/rooms/${cMod.room.id}`, {
        method: 'DELETE',
        headers: { 'X-Session-Token': jGuest2.participant.session_token },
      });
      assert(g2Del.status === 200, 'New owner after transfer can delete room');
      wsOwner.close();
      wsG2.close();

      // Slice 3B: Room passwords, scrypt hashing, failed-attempt 429, invite-only lock & unlock
      console.log('\n8b. Slice 3B Passwords, Lock (Invite-Only) & Custom Duration...');
      const cPw = await (await fetch(`${tBase}/api/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nickname: 'SecOwner', durationMinutes: 17, password: 'correct-horse-battery' }),
      })).json();
      assert(cPw.room.requires_password === true && !('passwordHash' in cPw.room) && !('password' in cPw.room), 'Password room sets requires_password without leaking hash');

      const getPwRoom = await (await fetch(`${tBase}/api/rooms/${cPw.room.room_token}`)).json();
      assert(getPwRoom.requires_password === true && !('passwordHash' in getPwRoom), 'GET room exposes requires_password only');

      const wrongPw = await fetch(`${tBase}/api/rooms/${cPw.room.room_token}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nickname: 'Intruder', password: 'wrong' }),
      });
      assert(wrongPw.status === 401, 'Wrong room password rejected with 401');

      const rightPw = await fetch(`${tBase}/api/rooms/${cPw.room.room_token}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nickname: 'Allowed', password: 'correct-horse-battery' }),
      });
      assert(rightPw.status === 200, 'Correct room password allows join (200)');
      const allowedData = await rightPw.json();

      // Non-owner cannot lock room
      const badLock = await fetch(`${tBase}/api/rooms/${cPw.room.id}/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': allowedData.participant.session_token },
        body: JSON.stringify({ isLocked: true }),
      });
      assert(badLock.status === 403, 'Non-owner room lock rejected with 403');

      // Owner locks room -> new joins blocked (403)
      const okLock = await fetch(`${tBase}/api/rooms/${cPw.room.id}/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': cPw.participant.session_token },
        body: JSON.stringify({ isLocked: true }),
      });
      assert(okLock.status === 200 && (await okLock.json()).is_locked === true, 'Owner can lock room');

      const lockedJoin = await fetch(`${tBase}/api/rooms/${cPw.room.room_token}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nickname: 'Late', password: 'correct-horse-battery' }),
      });
      assert(lockedJoin.status === 403, 'Locked room blocks new join even with right password (403)');

      // Unlock + password brute-force 429
      await fetch(`${tBase}/api/rooms/${cPw.room.id}/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': cPw.participant.session_token },
        body: JSON.stringify({ isLocked: false }),
      });

      // Server hashPassword / verifyPassword malformed hash checks
      const validHash = await hashPassword('pw-check-123');
      assert(await verifyPassword('pw-check-123', validHash), 'verifyPassword accepts valid scrypt hash');
      assert(!(await verifyPassword('wrong', validHash)), 'verifyPassword rejects wrong password');
      assert(!(await verifyPassword('pw-check-123', 'not-a-hash')), 'verifyPassword rejects malformed hash');
      assert(!(await verifyPassword('pw-check-123', 'zzzz:abcd')), 'verifyPassword rejects non-hex salt/key');
      assert(!(await verifyPassword('pw-check-123', `${'0'.repeat(32)}:${'0'.repeat(16)}`)), 'verifyPassword rejects wrong-length key');

      // Successful password attempts must not consume failure budget
      let allSuccessOk = true;
      for (let i = 0; i < 6; i++) {
        const okRes = await fetch(`${tBase}/api/rooms/${cPw.room.room_token}/join`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ nickname: `Ok${i}`, password: 'correct-horse-battery' }),
        });
        if (okRes.status !== 200) allSuccessOk = false;
      }
      assert(allSuccessOk, 'Successful password joins do not consume failure budget');

      // Concurrent wrong-password burst capped at 5 via in-flight reservation
      const burstResults = await Promise.all(
        Array.from({ length: 10 }, (_, i) =>
          fetch(`${tBase}/api/rooms/${cPw.room.room_token}/join`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ nickname: `Burst${i}`, password: `bad-${i}` }),
          }).then((r) => r.status)
        )
      );
      const count401 = burstResults.filter((s) => s === 401).length;
      const count429 = burstResults.filter((s) => s === 429).length;
      assert(count401 <= 5 && count429 >= 5, `Concurrent wrong-password burst capped (401=${count401}, 429=${count429})`);

      // Independent password failure limits across two rooms
      const cPw2 = await (await fetch(`${tBase}/api/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nickname: 'OtherOwner', durationMinutes: 10, password: 'other-password' }),
      })).json();
      const otherRoomJoin = await fetch(`${tBase}/api/rooms/${cPw2.room.room_token}/join`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nickname: 'OtherGuest', password: 'other-password' }),
      });
      assert(otherRoomJoin.status === 200, 'Password limit on room A does not block room B');

      // TOCTOU race check: join + immediate lock on room B
      const [raceJoin, raceLock] = await Promise.all([
        fetch(`${tBase}/api/rooms/${cPw2.room.room_token}/join`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ nickname: 'Racer', password: 'other-password' }),
        }),
        fetch(`${tBase}/api/rooms/${cPw2.room.id}/settings`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'X-Session-Token': cPw2.participant.session_token },
          body: JSON.stringify({ isLocked: true }),
        }),
      ]);
      assert(raceLock.status === 200 && (raceJoin.status === 403 || raceJoin.status === 200), `Join/lock race handled cleanly (join=${raceJoin.status})`);

      // Old owner cannot change settings after ownership transfer
      await fetch(`${tBase}/api/rooms/${cPw2.room.id}/leave`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': cPw2.participant.session_token },
        body: JSON.stringify({ participantId: cPw2.participant.id }),
      });
      const oldOwnerSettings = await fetch(`${tBase}/api/rooms/${cPw2.room.id}/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json', 'X-Session-Token': cPw2.participant.session_token },
        body: JSON.stringify({ isLocked: false }),
      });
      assert(oldOwnerSettings.status === 401 || oldOwnerSettings.status === 403, 'Old owner cannot change settings after leaving/transfer');

      // TOCTOU race check: join + immediate delete leaves zero detached rooms
      const cRaceDel = await (await fetch(`${tBase}/api/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nickname: 'DelOwner', durationMinutes: 10, password: 'del-password' }),
      })).json();
      await Promise.all([
        fetch(`${tBase}/api/rooms/${cRaceDel.room.room_token}/join`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ nickname: 'DelRacer', password: 'del-password' }),
        }),
        fetch(`${tBase}/api/rooms/${cRaceDel.room.id}`, {
          method: 'DELETE',
          headers: { 'X-Session-Token': cRaceDel.participant.session_token },
        }),
      ]);
      const checkDelGone = await fetch(`${tBase}/api/rooms/${cRaceDel.room.room_token}`);
      assert(checkDelGone.status === 404, 'Join/delete race leaves deleted room gone (404)');

      await fetch(`${tBase}/api/rooms/${cPw2.room.id}`, {
        method: 'DELETE',
        headers: { 'X-Session-Token': (await otherRoomJoin.json()).participant.session_token },
      });
      await fetch(`${tBase}/api/rooms/${cPw.room.id}`, {
        method: 'DELETE',
        headers: { 'X-Session-Token': cPw.participant.session_token },
      });

      // Slice 3C: Disappearing messages & atomic one-time-view (uses fresh core to avoid editLimiter bleed)
      console.log('\n8c. Slice 3C Disappearing Messages & Atomic One-Time-View...');
      const coreEph = createTempChatCore({ minDurationMinutes: 1, cleanupIntervalMs: 60_000 });
      const ephSrv = http.createServer(async (req, res) => {
        await coreEph.handleApiRequest(req, res);
      });
      await new Promise<void>((resolve) => ephSrv.listen(0, '127.0.0.1', resolve));
      const ephPort = (ephSrv.address() as { port: number }).port;
      const ephBase = `http://127.0.0.1:${ephPort}`;

      try {
        const cEph = await (await fetch(`${ephBase}/api/rooms`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ nickname: 'EphOwner', durationMinutes: 10 }),
        })).json();
        const jEph1 = await (await fetch(`${ephBase}/api/rooms/${cEph.room.room_token}/join`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ nickname: 'Viewer1' }),
        })).json();
        const jEph2 = await (await fetch(`${ephBase}/api/rooms/${cEph.room.room_token}/join`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ nickname: 'Viewer2' }),
        })).json();

        const badTtl = await fetch(`${ephBase}/api/rooms/${cEph.room.id}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Session-Token': cEph.participant.session_token },
          body: JSON.stringify({ participantId: cEph.participant.id, content: 'Bad TTL', ttlSeconds: 2 }),
        });
        assert(badTtl.status === 400, 'Invalid message TTL (<10s) rejected with 400');

        const ttlMsg = await (await fetch(`${ephBase}/api/rooms/${cEph.room.id}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Session-Token': cEph.participant.session_token },
          body: JSON.stringify({ participantId: cEph.participant.id, content: 'Vanishes soon', ttlSeconds: 15 }),
        })).json();
        assert(Boolean(ttlMsg.expires_at), 'Disappearing message sets server-authoritative expires_at');

        const voMsg = await (await fetch(`${ephBase}/api/rooms/${cEph.room.id}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Session-Token': cEph.participant.session_token },
          body: JSON.stringify({ participantId: cEph.participant.id, content: 'Top secret once', viewOnce: true }),
        })).json();
        assert(voMsg.view_once === true && voMsg.content === '', 'View-once message hides plaintext from send response');

        const listCheck = await (await fetch(`${ephBase}/api/rooms/${cEph.room.id}/messages`, {
          headers: { 'X-Session-Token': jEph1.participant.session_token },
        })).json();
        const voInList = listCheck.find((m: any) => m.id === voMsg.id);
        assert(Boolean(voInList) && voInList.content === '', 'GET /messages never leaks unviewed view-once plaintext');

        const senderView = await fetch(`${ephBase}/api/rooms/${cEph.room.id}/messages/${voMsg.id}/view`, {
          method: 'POST',
          headers: { 'X-Session-Token': cEph.participant.session_token },
        });
        assert(senderView.status === 403, 'Sender cannot consume own view-once message (403)');

        const editVo = await fetch(`${ephBase}/api/rooms/${cEph.room.id}/messages/${voMsg.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json', 'X-Session-Token': cEph.participant.session_token },
          body: JSON.stringify({ participantId: cEph.participant.id, content: 'Edited secret' }),
        });
        assert(editVo.status === 400, 'Editing view-once message rejected (400)');

        const reactVo = await fetch(`${ephBase}/api/rooms/${cEph.room.id}/messages/${voMsg.id}/reactions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Session-Token': jEph1.participant.session_token },
          body: JSON.stringify({ participantId: jEph1.participant.id, emoji: '👍' }),
        });
        assert(reactVo.status === 400, 'Reacting to unviewed view-once message rejected (400)');

        // Concurrent reveals: EXACTLY ONE recipient gets 200 + plaintext, the other gets 410
        const [rev1, rev2] = await Promise.all([
          fetch(`${ephBase}/api/rooms/${cEph.room.id}/messages/${voMsg.id}/view`, {
            method: 'POST',
            headers: { 'X-Session-Token': jEph1.participant.session_token },
          }),
          fetch(`${ephBase}/api/rooms/${cEph.room.id}/messages/${voMsg.id}/view`, {
            method: 'POST',
            headers: { 'X-Session-Token': jEph2.participant.session_token },
          }),
        ]);
        const statuses = [rev1.status, rev2.status].sort();
        const winner = rev1.status === 200 ? await rev1.json() : await rev2.json();
        assert(statuses[0] === 200 && statuses[1] === 410 && winner.content === 'Top secret once', `Concurrent view-once reveals atomic (statuses=${statuses.join(',')})`);

        const reView = await fetch(`${ephBase}/api/rooms/${cEph.room.id}/messages/${voMsg.id}/view`, {
          method: 'POST',
          headers: { 'X-Session-Token': jEph1.participant.session_token },
        });
        assert(reView.status === 410, 'Subsequent view-once reveal rejected with 410');

        const reactConsumedVo = await fetch(`${ephBase}/api/rooms/${cEph.room.id}/messages/${voMsg.id}/reactions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Session-Token': jEph1.participant.session_token },
          body: JSON.stringify({ participantId: jEph1.participant.id, emoji: '👍' }),
        });
        assert(reactConsumedVo.status === 404, 'Reacting to consumed view-once message rejected (404)');

        // TTL validation: strict integer 10..3600 seconds (use fresh participants to stay under 5/3s messageLimiter)
        const jTtl1 = await (await fetch(`${ephBase}/api/rooms/${cEph.room.room_token}/join`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ nickname: 'TtlTester1' }),
        })).json();
        const jTtl2 = await (await fetch(`${ephBase}/api/rooms/${cEph.room.room_token}/join`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ nickname: 'TtlTester2' }),
        })).json();
        const badTtls: unknown[] = [9, 3601, 10.5, '30', -5];
        for (let idx = 0; idx < badTtls.length; idx++) {
          const badTtl = badTtls[idx];
          const sender = idx < 3 ? jTtl1 : jTtl2;
          const badRes = await fetch(`${ephBase}/api/rooms/${cEph.room.id}/messages`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-Session-Token': sender.participant.session_token },
            body: JSON.stringify({ participantId: sender.participant.id, content: 'Bad TTL', ttlSeconds: badTtl }),
          });
          assert(badRes.status === 400, `Malformed/out-of-range ttlSeconds (${JSON.stringify(badTtl)}) rejected (400)`);
        }

        const ttl10Msg = await (await fetch(`${ephBase}/api/rooms/${cEph.room.id}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Session-Token': jTtl2.participant.session_token },
          body: JSON.stringify({ participantId: jTtl2.participant.id, content: 'Ephemeral 10s secret', ttlSeconds: 10 }),
        })).json();
        assert(Boolean(ttl10Msg.expires_at), 'Valid minimum ttlSeconds (10) accepted (201)');

        const ttl3600Res = await fetch(`${ephBase}/api/rooms/${cEph.room.id}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Session-Token': jTtl2.participant.session_token },
          body: JSON.stringify({ participantId: jTtl2.participant.id, content: 'Valid max TTL', ttlSeconds: 3600 }),
        });
        assert(ttl3600Res.status === 201, 'Valid maximum ttlSeconds (3600) accepted (201)');

        // Wait past 10s TTL (cleanupIntervalMs=60s so periodic sweep has NOT run yet)
        await new Promise((r) => setTimeout(r, 10_200));

        const reactExpired = await fetch(`${ephBase}/api/rooms/${cEph.room.id}/messages/${ttl10Msg.id}/reactions`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Session-Token': jEph1.participant.session_token },
          body: JSON.stringify({ participantId: jEph1.participant.id, emoji: '🔥' }),
        });
        assert(reactExpired.status === 404, 'Reacting to expired message before sweep rejected (404)');

        const replyExpired = await (await fetch(`${ephBase}/api/rooms/${cEph.room.id}/messages`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Session-Token': jEph1.participant.session_token },
          body: JSON.stringify({ participantId: jEph1.participant.id, content: 'Reply after expiry', replyToId: ttl10Msg.id }),
        })).json();
        assert(
          replyExpired.reply_to_preview?.deleted === true &&
            replyExpired.reply_to_preview?.content === 'This message was deleted',
          'Reply preview does not leak expired message content before sweep'
        );

        // Dedicated view-once rate limiter returns 429 on burst (>15/min)
        let sawView429 = false;
        for (let i = 0; i < 18; i++) {
          const r = await fetch(`${ephBase}/api/rooms/${cEph.room.id}/messages/00000000-0000-4000-8000-000000000000/view`, {
            method: 'POST',
            headers: { 'X-Session-Token': jEph2.participant.session_token },
          });
          if (r.status === 429) {
            sawView429 = true;
            break;
          }
        }
        assert(sawView429, 'View-once endpoint rate limiter enforces 429 on burst');

        await fetch(`${ephBase}/api/rooms/${cEph.room.id}`, {
          method: 'DELETE',
          headers: { 'X-Session-Token': cEph.participant.session_token },
        });
      } finally {
        await coreEph.close();
        await new Promise<void>((resolve) => ephSrv.close(() => resolve()));
      }

      // Auto-expiry closes WS & cleans maps
      const c2 = await (await fetch(`${tBase}/api/rooms`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nickname: 'Exp', durationMinutes: 0.005 }),
      })).json();
      const s2 = await connectAuthedWs(c2.room.id, c2.participant.id, c2.participant.session_token, tWs);
      let gotExpired = false;
      const closedExpired = new Promise<number>((resolve) => {
        s2.on('message', (raw) => {
          if (JSON.parse(raw.toString()).type === 'EXPIRED') gotExpired = true;
        });
        s2.on('close', (code) => resolve(code));
      });
      const expCode = await closedExpired;
      assert(gotExpired && expCode === 4000, `Room expiry broadcast EXPIRED and closed socket (${expCode})`);
      // c1 is still active (10m TTL); c2, cBurn, cMod must all be purged
      assert(core.stats().rooms === 1 && core.stats().tokens === 1 && core.stats().socketRooms === 0, 'Expired room/token/socket maps cleaned immediately');
    } finally {
      await core.close();
      await new Promise<void>((resolve) => testSrv.close(() => resolve()));
    }

    // Final health check memory
    const endHealth = await (await fetch(`${BASE_URL}/api/health`)).json();
    console.log(`  ℹ️  Server after tests: rooms=${endHealth.rooms}, sockets=${endHealth.sockets}, rss=${endHealth.memory.rssMB}MB, heap=${endHealth.memory.heapUsedMB}MB`);

    console.log('\n====================================================');
    console.log(`📊 Phase 1 Server Verification: ${passed} Passed, ${failed} Failed`);
    console.log('====================================================');
  } finally {
    child.kill('SIGTERM');
    await new Promise<void>((resolve) => child.once('exit', () => resolve()));
  }

  if (failed > 0) process.exit(1);
}

verify().catch((err) => {
  console.error('❌ Verification failed with error:', err);
  process.exit(1);
});
