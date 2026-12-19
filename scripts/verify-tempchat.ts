/**
 * Verification test suite for TempChat Core Engine & Real-Time Functionality
 */

// Polyfill minimal browser globals for Node.js test execution
class StorageMock {
  private store = new Map<string, string>();
  getItem(key: string) { return this.store.get(key) || null; }
  setItem(key: string, value: string) { this.store.set(key, value); }
  removeItem(key: string) { this.store.delete(key); }
  clear() { this.store.clear(); }
}

const mockLocalStorage = new StorageMock();
let currentTabSessionStorage = new StorageMock();

(globalThis as any).window = globalThis;
(globalThis as any).localStorage = mockLocalStorage;
Object.defineProperty(globalThis, 'sessionStorage', {
  get: () => currentTabSessionStorage,
  configurable: true,
});

// Polyfill standard BroadcastChannel for cross-tab multi-client communication
class NodeBroadcastChannel {
  name: string;
  onmessage: ((event: { data: any }) => void) | null = null;
  private static registry = new Map<string, Set<NodeBroadcastChannel>>();

  constructor(name: string) {
    this.name = name;
    if (!NodeBroadcastChannel.registry.has(name)) {
      NodeBroadcastChannel.registry.set(name, new Set());
    }
    NodeBroadcastChannel.registry.get(name)!.add(this);
  }

  postMessage(data: any) {
    const list = NodeBroadcastChannel.registry.get(this.name);
    if (!list) return;
    for (const target of list) {
      if (target.onmessage) {
        // BroadcastChannel delivers asynchronously in event loop
        setTimeout(() => target.onmessage!({ data }), 0);
      }
    }
  }

  close() {
    NodeBroadcastChannel.registry.get(this.name)?.delete(this);
  }
}

(globalThis as any).BroadcastChannel = NodeBroadcastChannel;

async function runTests() {
  // Dynamically import chatService after globals are ready
  const { ChatService } = await import('../src/services/chatService.ts');
  const { generateRoomToken, formatTimeRemaining, sanitizeMessage, isValidEmojiReaction, sliceGraphemes } = await import('../src/services/crypto.ts');
  const { generateQrSvgUri } = await import('../src/services/qr.ts');

  console.log('==============================================');
  console.log('🧪 Starting TempChat Core Engine Tests');
  console.log('==============================================\n');

  let passed = 0;
  let failed = 0;

  function assert(condition: boolean, testName: string) {
    if (condition) {
      console.log(`  ✅ PASS: ${testName}`);
      passed++;
    } else {
      console.error(`  ❌ FAIL: ${testName}`);
      failed++;
    }
  }

  // 1. Room Token Generation
  const token = generateRoomToken();
  assert(token.startsWith('tc-') && token.length === 12, `Room token format valid: ${token}`);

  // 2. Message Sanitization & Normalization
  const clean = sanitizeMessage('  \u0000Hello world! <3  ');
  assert(clean === 'Hello world! <3', 'Control characters stripped and whitespace trimmed');

  // Token Normalization
  assert(
    ChatService.normalizeToken('http://localhost:5173/?room=tc-a4b2-9x1z') === 'tc-a4b2-9x1z',
    'Full URL normalized to room token'
  );
  assert(
    ChatService.normalizeToken('  #TC-A4B2-9X1Z  ') === 'tc-a4b2-9x1z',
    'Hash and uppercase normalized to lowercase room token'
  );

  // 3. Countdown Formatter
  const timer1 = formatTimeRemaining(10 * 60 * 1000); // 10 minutes
  assert(timer1.formatted === '10:00' && !timer1.isUrgent && !timer1.isExpired, `Timer 10m: ${timer1.formatted}`);

  const timer2 = formatTimeRemaining(45 * 1000); // 45 seconds (urgent)
  assert(timer2.formatted === '00:45' && timer2.isUrgent && !timer2.isExpired, `Timer urgent: ${timer2.formatted}`);

  const timer3 = formatTimeRemaining(-100); // Expired
  assert(timer3.isExpired, 'Timer correctly detects expired state');

  // --- TAB 1: Alice creates room ---
  console.log('\n--- [Tab 1: Alice] Room Creation ---');
  const aliceSessionStorage = new StorageMock();
  currentTabSessionStorage = aliceSessionStorage;

  const { room, participant: alice } = await ChatService.createRoom('Alice', 10);
  assert(room.room_token.startsWith('tc-'), `Created room token: ${room.room_token}`);
  assert(alice.nickname === 'Alice', 'Creator registered as Alice');

  // Alice subscribes to room events
  let aliceReceivedMessages: any[] = [];
  let aliceSystemEvents: string[] = [];
  const unsubAlice = ChatService.subscribeToRoom(room, alice, {
    onMessage: (msg) => aliceReceivedMessages.push(msg),
    onParticipantsUpdate: () => {},
    onSystemEvent: (text) => aliceSystemEvents.push(text),
    onTyping: () => {},
    onRoomExpired: () => {},
  });

  // Verify room lookup
  const foundRoom = await ChatService.getRoomByToken(room.room_token);
  assert(foundRoom !== null && foundRoom.id === room.id, 'Room successfully resolved by token');

  // --- TAB 2: Bob opens invite link ---
  console.log('\n--- [Tab 2: Bob] Joins via Invite Link ---');
  const bobSessionStorage = new StorageMock();
  currentTabSessionStorage = bobSessionStorage;

  const { participant: bob } = await ChatService.joinRoom(room.room_token, 'Bob');
  assert(bob.nickname === 'Bob' && bob.id !== alice.id, 'Bob joined room with unique participant ID');

  // Bob subscribes to room events
  let bobReceivedMessages: any[] = [];
  let bobSystemEvents: string[] = [];
  const unsubBob = ChatService.subscribeToRoom(room, bob, {
    onMessage: (msg) => bobReceivedMessages.push(msg),
    onParticipantsUpdate: () => {},
    onSystemEvent: (text) => bobSystemEvents.push(text),
    onTyping: () => {},
    onRoomExpired: () => {},
  });

  // Wait 20ms for event loop broadcast delivery
  await new Promise(r => setTimeout(r, 25));
  assert(aliceSystemEvents.some(e => e.includes('Bob joined')), 'Alice notified that Bob joined the room');

  // --- TAB 1: Alice sends message to Bob ---
  console.log('\n--- Testing Real-Time Messaging Sync ---');
  currentTabSessionStorage = aliceSessionStorage;
  const msg1 = await ChatService.sendMessage(room, alice, 'Hello Bob! Welcome to TempChat.');
  assert(msg1.content === 'Hello Bob! Welcome to TempChat.', 'Message sent by Alice');

  await new Promise(r => setTimeout(r, 25));
  assert(
    bobReceivedMessages.some(m => m.content.includes('Hello Bob')),
    'Bob received Alice\'s message in real time'
  );

  // --- TAB 2: Bob replies to Alice ---
  currentTabSessionStorage = bobSessionStorage;
  const msg2 = await ChatService.sendMessage(room, bob, 'Hey Alice! Real-time sync works instantly.');
  assert(msg2.content === 'Hey Alice! Real-time sync works instantly.', 'Message sent by Bob');

  await new Promise(r => setTimeout(r, 25));
  assert(
    aliceReceivedMessages.some(m => m.content.includes('Real-time sync')),
    'Alice received Bob\'s reply in real time'
  );

  // --- Room History ---
  const history = await ChatService.getMessages(room.id);
  assert(history.length === 2, `Room message history contains ${history.length} messages`);

  // --- Phase 2: Full Unicode Emoji, Reply, Edit, Reaction & Delete ---
  console.log('\n--- Testing Phase 2 Messaging Features (Local Engine) ---');
  assert(isValidEmojiReaction('👍'), 'Accepts standard emoji reaction');
  assert(isValidEmojiReaction('👋🏽'), 'Accepts skin-tone emoji reaction');
  assert(isValidEmojiReaction('🇮🇳'), 'Accepts regional flag emoji reaction');
  assert(isValidEmojiReaction('👨‍👩‍👧‍👦'), 'Accepts ZWJ compound family emoji reaction');
  assert(!isValidEmojiReaction('<script>alert(1)</script>'), 'Rejects HTML/script as emoji');
  assert(!isValidEmojiReaction('hello'), 'Rejects plain text as emoji');
  assert(!isValidEmojiReaction('😀😀'), 'Rejects multiple emojis as single reaction');
  assert(sliceGraphemes('👋🏽🇮🇳👨‍👩‍👧‍👦', 2) === '👋🏽🇮🇳…', 'Grapheme truncation keeps compound emojis intact');

  currentTabSessionStorage = bobSessionStorage;
  const replyMsg = await ChatService.sendMessage(room, bob, 'Replying with emoji 👨‍👩‍👧‍👦', undefined, msg1.id);
  assert(replyMsg.reply_to_id === msg1.id && Boolean(replyMsg.reply_to_preview?.content.includes('Hello Bob')), 'Local reply stores preview');

  const reacted = await ChatService.toggleReaction(room, bob, msg1.id, '👋🏽');
  assert(Boolean(reacted.reactions?.['👋🏽']?.includes(bob.id)), 'Local Unicode skin-tone reaction added');
  const unReacted = await ChatService.toggleReaction(room, bob, msg1.id, '👋🏽');
  assert(!unReacted.reactions?.['👋🏽'], 'Local Unicode reaction toggles off');

  const edited = await ChatService.editMessage(room, bob, replyMsg.id, 'Edited reply text');
  assert(edited.content === 'Edited reply text' && Boolean(edited.edited_at), 'Local message edit updates content & edited_at');

  const deleted = await ChatService.deleteMessage(room, bob, replyMsg.id);
  assert(deleted.messageId === replyMsg.id && Boolean(deleted.deleted_at), 'Local message delete creates tombstone');

  // --- Rate Limiting Test ---
  console.log('\n--- Testing Rate Limiting & Security ---');
  let rateLimitHit = false;
  try {
    for (let i = 0; i < 7; i++) {
      await ChatService.sendMessage(room, alice, `Spam test ${i}`);
    }
  } catch (err: any) {
    if (err.message.includes('wait a moment before sending')) {
      rateLimitHit = true;
    }
  }
  assert(rateLimitHit, 'Rate limiter prevented rapid message spam');

  // Empty Message Validation
  let emptyRejected = false;
  try {
    await ChatService.sendMessage(room, alice, '    ');
  } catch {
    emptyRejected = true;
  }
  assert(emptyRejected, 'Empty message rejected');

  // --- TAB 2: Bob leaves room ---
  console.log('\n--- Testing Room Leave & Auto-Destruction ---');
  currentTabSessionStorage = bobSessionStorage;
  await ChatService.leaveRoom(room, bob);

  await new Promise(r => setTimeout(r, 25));
  assert(aliceSystemEvents.some(e => e.includes('Bob left')), 'Alice notified that Bob left the room');

  // Destroy / Expire Room (as owner)
  await ChatService.destroyRoom(room, alice.session_token);
  const afterDestroy = await ChatService.getRoomByToken(room.room_token);
  assert(afterDestroy === null, 'Room and records permanently purged upon destruction');

  const historyAfterDestroy = await ChatService.getMessages(room.id);
  assert(historyAfterDestroy.length === 0, 'All room messages permanently erased');

  // --- Slice 3A Final Fixes Regression Tests ---
  console.log('\n--- Testing Slice 3A Local Kick, Owner Auth & Session Preservation ---');
  const ownerTab = new StorageMock();
  const targetTab = new StorageMock();
  const bystanderTab = new StorageMock();

  currentTabSessionStorage = ownerTab;
  const { room: s3Room, participant: s3Owner } = await ChatService.createRoom('Owner3A', 10);
  currentTabSessionStorage = targetTab;
  const { participant: s3Target } = await ChatService.joinRoom(s3Room.room_token, 'Target3A');
  currentTabSessionStorage = bystanderTab;
  const { participant: s3Bystander } = await ChatService.joinRoom(s3Room.room_token, 'Bystander3A');

  let ownerRemoved = false;
  let targetRemoved = false;
  let bystanderRemoved = false;

  const uO = ChatService.subscribeToRoom(s3Room, s3Owner, {
    onMessage: () => {},
    onParticipantsUpdate: () => {},
    onSystemEvent: () => {},
    onTyping: () => {},
    onOwnerChanged: () => {},
    onRemoved: () => { ownerRemoved = true; },
    onRoomExpired: () => {},
  });
  const uT = ChatService.subscribeToRoom(s3Room, s3Target, {
    onMessage: () => {},
    onParticipantsUpdate: () => {},
    onSystemEvent: () => {},
    onTyping: () => {},
    onOwnerChanged: () => {},
    onRemoved: () => { targetRemoved = true; },
    onRoomExpired: () => {},
  });
  const uB = ChatService.subscribeToRoom(s3Room, s3Bystander, {
    onMessage: () => {},
    onParticipantsUpdate: () => {},
    onSystemEvent: () => {},
    onTyping: () => {},
    onOwnerChanged: () => {},
    onRemoved: () => { bystanderRemoved = true; },
    onRoomExpired: () => {},
  });

  currentTabSessionStorage = targetTab;
  await ChatService.removeParticipant(s3Room, s3Owner, s3Target.id);
  await new Promise(r => setTimeout(r, 25));
  assert(targetRemoved && !ownerRemoved && !bystanderRemoved, 'Local fallback kick affects only target participant');

  // Non-owner cannot destroy local fallback room (even with spoofed room.owner_id)
  let nonOwnerBlocked = false;
  currentTabSessionStorage = bystanderTab;
  try {
    await ChatService.destroyRoom({ ...s3Room, owner_id: s3Bystander.id }, s3Bystander.session_token);
  } catch (err: any) {
    if (err.message.includes('Only the room owner')) nonOwnerBlocked = true;
  }
  assert(nonOwnerBlocked, 'Non-owner cannot destroy local fallback room even with spoofed owner_id');
  assert((await ChatService.getRoomByToken(s3Room.room_token)) !== null, 'Room survives unauthorized local destroy attempt');

  // Legacy room without owner_id rejects deletion (does not grant everyone permission)
  const rawRooms = JSON.parse(localStorage.getItem('tempchat_local_rooms') || '[]');
  const legacyRoom = { id: 'legacy-room-1', room_token: 'tc-lgcy-0001', expires_at: new Date(Date.now() + 600_000).toISOString(), last_activity_at: new Date().toISOString(), created_at: new Date().toISOString() };
  rawRooms.push(legacyRoom);
  localStorage.setItem('tempchat_local_rooms', JSON.stringify(rawRooms));
  let legacyBlocked = false;
  try {
    await ChatService.destroyRoom(legacyRoom, s3Owner.session_token);
  } catch (err: any) {
    if (err.message.includes('Only the room owner')) legacyBlocked = true;
  }
  assert(legacyBlocked, 'Legacy local room without owner_id rejects deletion');

  // Owner can destroy local fallback room
  currentTabSessionStorage = ownerTab;
  await ChatService.destroyRoom(s3Room, s3Owner.session_token);
  assert((await ChatService.getRoomByToken(s3Room.room_token)) === null, 'Owner can destroy local fallback room');

  uO();
  uT();
  uB();

  // Slice 3B local fallback: password & invite-only lock
  const pwOwnerTab = new StorageMock();
  const pwGuestTab = new StorageMock();
  currentTabSessionStorage = pwOwnerTab;
  const { room: pwRoom, participant: pwOwner } = await ChatService.createRoom('PwOwner', 15, {
    password: 'secret-pass',
  });
  assert(pwRoom.requires_password === true, 'Local password room sets requires_password');

  currentTabSessionStorage = pwGuestTab;
  let localBadPw = false;
  try {
    await ChatService.joinRoom(pwRoom.room_token, 'PwGuest', 'wrong');
  } catch (err: any) {
    if (err.message.includes('password')) localBadPw = true;
  }
  assert(localBadPw, 'Local fallback rejects wrong room password');

  await ChatService.updateRoomSettings(pwRoom, pwOwner, { isLocked: true });
  let localLocked = false;
  try {
    await ChatService.joinRoom(pwRoom.room_token, 'PwGuest', 'secret-pass');
  } catch (err: any) {
    if (err.message.includes('locked')) localLocked = true;
  }
  assert(localLocked, 'Local fallback locked room blocks join even with right password');

  await ChatService.updateRoomSettings(pwRoom, pwOwner, { isLocked: false });
  const { participant: pwGuest } = await ChatService.joinRoom(pwRoom.room_token, 'PwGuest', 'secret-pass');
  assert(pwGuest.nickname === 'PwGuest', 'Local fallback allows join when unlocked with right password');

  // Verify PBKDF2 metadata format stored locally (not plaintext / not bare SHA-256)
  const localSecrets = JSON.parse(localStorage.getItem('tempchat_local_room_secrets') || '{}');
  assert(
    typeof localSecrets[pwRoom.id] === 'string' && localSecrets[pwRoom.id].startsWith('pbkdf2-sha256:100000:'),
    'Local fallback stores explicit PBKDF2 SHA-256 100k-iteration hash'
  );

  // Local updateRoomSettings rejects invalid session token
  let localBadSettingsToken = false;
  try {
    await ChatService.updateRoomSettings(pwRoom, { ...pwOwner, session_token: 'spoofed-token' }, { isLocked: true });
  } catch (err: any) {
    if (err.message.includes('session token')) localBadSettingsToken = true;
  }
  assert(localBadSettingsToken, 'Local updateRoomSettings rejects invalid session token');

  // Expired local room secret purged while active room secret retained
  const { room: expPwRoom } = await ChatService.createRoom('ExpPwOwner', 10, { password: 'exp-secret' });
  const localRoomsAll = JSON.parse(localStorage.getItem('tempchat_local_rooms') || '[]');
  const expIdx = localRoomsAll.findIndex((r: any) => r.id === expPwRoom.id);
  if (expIdx >= 0) {
    localRoomsAll[expIdx].expires_at = new Date(Date.now() - 1000).toISOString();
    localStorage.setItem('tempchat_local_rooms', JSON.stringify(localRoomsAll));
  }
  await ChatService.getRoomByToken(expPwRoom.room_token);
  const secretsAfterExp = JSON.parse(localStorage.getItem('tempchat_local_room_secrets') || '{}');
  assert(!(expPwRoom.id in secretsAfterExp) && pwRoom.id in secretsAfterExp, 'Expired local room purges its password secret while keeping active secrets');

  await ChatService.destroyRoom(pwRoom, pwOwner.session_token);

  // Slice 3C local fallback: one-time-view atomic reveal
  const voOwnerTab = new StorageMock();
  const voGuestTab = new StorageMock();
  currentTabSessionStorage = voOwnerTab;
  const { room: voRoom, participant: voOwner } = await ChatService.createRoom('VoOwner', 10);
  const voSent = await ChatService.sendMessage(voRoom, voOwner, 'One-time local secret', undefined, undefined, { viewOnce: true });
  assert(voSent.view_once === true && voSent.content === '', 'Local view-once hides plaintext from stored message');
  const rawStoredMsgs = localStorage.getItem('tempchat_local_messages') || '';
  const rawStoredSecrets = localStorage.getItem('tempchat_local_room_secrets') || '';
  assert(
    !rawStoredMsgs.includes('One-time local secret') && !rawStoredSecrets.includes('One-time local secret'),
    'Local view-once plaintext is never persisted to localStorage'
  );
  currentTabSessionStorage = voGuestTab;
  const { participant: voGuest } = await ChatService.joinRoom(voRoom.room_token, 'VoGuest');
  let senderBlocked = false;
  try {
    await ChatService.revealViewOnceMessage(voRoom, voOwner, voSent.id);
  } catch {
    senderBlocked = true;
  }
  assert(senderBlocked, 'Local view-once blocks sender from consuming own message');
  const firstReveal = await ChatService.revealViewOnceMessage(voRoom, voGuest, voSent.id);
  assert(firstReveal.content === 'One-time local secret', 'Local view-once returns plaintext once to recipient');
  let secondBlocked = false;
  try {
    await ChatService.revealViewOnceMessage(voRoom, voGuest, voSent.id);
  } catch {
    secondBlocked = true;
  }
  assert(secondBlocked, 'Local view-once rejects second reveal');

  // Verify destroyRoom clears unviewed localViewOnceSecrets for that room
  currentTabSessionStorage = voOwnerTab;
  const voUnviewed = await ChatService.sendMessage(voRoom, voOwner, 'Destroy-me secret', undefined, undefined, { viewOnce: true });
  await ChatService.destroyRoom(voRoom, voOwner.session_token);
  const localRoomsAfterDestroy = JSON.parse(localStorage.getItem('tempchat_local_rooms') || '[]');
  const localMsgsAfterDestroy = JSON.parse(localStorage.getItem('tempchat_local_messages') || '[]');
  assert(
    !localRoomsAfterDestroy.some((r: any) => r.id === voRoom.id) &&
      !localMsgsAfterDestroy.some((m: any) => m.id === voUnviewed.id),
    'Local destroyRoom cleans up unviewed view-once message and room records'
  );
  let destroyedRevealBlocked = false;
  try {
    await ChatService.revealViewOnceMessage(voRoom, voGuest, voUnviewed.id);
  } catch {
    destroyedRevealBlocked = true;
  }
  assert(destroyedRevealBlocked, 'Destroyed local room view-once secret cannot be revealed');

  // Server 403 and network failure preserve local sessionStorage state
  const origWindowLocation = (globalThis as any).location;
  const origFetchForDestroy = globalThis.fetch;
  try {
    const sessTab = new StorageMock();
    currentTabSessionStorage = sessTab;
    (globalThis as any).location = { host: 'localhost:3000', origin: 'http://localhost:3000', protocol: 'http:' };

    const srvRoom = { id: '11111111-1111-1111-1111-111111111111', room_token: 'tc-srv1-0001', expires_at: new Date(Date.now() + 600_000).toISOString(), last_activity_at: new Date().toISOString(), created_at: new Date().toISOString() };
    const srvPart = { id: '22222222-2222-2222-2222-222222222222', room_id: srvRoom.id, nickname: 'Guest', session_token: 'tok-guest-123', joined_at: new Date().toISOString(), last_seen_at: new Date().toISOString() };
    sessTab.setItem(`tempchat_session_${srvRoom.id}`, JSON.stringify(srvPart));

    globalThis.fetch = (async () => ({
      ok: false,
      status: 403,
      json: async () => ({ error: 'Only the room owner can delete this room' }),
    })) as unknown as typeof fetch;

    let got403 = false;
    try {
      await ChatService.destroyRoom(srvRoom, srvPart.session_token);
    } catch (err: any) {
      if (err.message.includes('Only the room owner')) got403 = true;
    }
    assert(got403 && sessTab.getItem(`tempchat_session_${srvRoom.id}`) !== null, 'Server 403 preserves local sessionStorage state');

    // Network failure also preserves local sessionStorage state
    globalThis.fetch = (async () => {
      throw new Error('Network down');
    }) as unknown as typeof fetch;

    // Seed room as server-backed via a mock 200 GET
    const origFetch2 = globalThis.fetch;
    globalThis.fetch = (async () => ({
      ok: true,
      status: 200,
      json: async () => srvRoom,
    })) as unknown as typeof fetch;
    await ChatService.getRoomByToken(srvRoom.room_token);
    globalThis.fetch = origFetch2;

    let gotNetErr = false;
    try {
      await ChatService.destroyRoom(srvRoom, srvPart.session_token);
    } catch (err: any) {
      if (err.message.includes('Unable to reach server')) gotNetErr = true;
    }
    assert(gotNetErr && sessTab.getItem(`tempchat_session_${srvRoom.id}`) !== null, 'Network failure preserves local sessionStorage state');
  } finally {
    (globalThis as any).location = origWindowLocation;
    globalThis.fetch = origFetchForDestroy;
  }

  // Unauthorized & Expired Room Tests
  console.log('\n--- Testing Unauthorized & Expired Room Access ---');
  const fakeTokenLookup = await ChatService.getRoomByToken('tc-fake-token');
  assert(fakeTokenLookup === null, 'Non-existent room token safely returns null');

  let fakeJoinFailed = false;
  try {
    await ChatService.joinRoom('tc-fake-token', 'Eve');
  } catch (err: any) {
    if (err.message.includes('expired or not found')) {
      fakeJoinFailed = true;
    }
  }
  assert(fakeJoinFailed, 'Unauthorized join to fake room blocked with expired/not found');

  // Offline QR Privacy Test (confirm zero external network calls)
  console.log('\n--- Testing Offline Local QR Code Generation ---');
  const originalFetch = globalThis.fetch;
  let fetchCalled = false;
  globalThis.fetch = (async () => {
    fetchCalled = true;
    throw new Error('Unexpected network request during QR generation');
  }) as typeof fetch;
  try {
    const inviteUrl = 'https://tempchat.example/?room=tc-a4b2-9x1z';
    const qrUri = generateQrSvgUri(inviteUrl);
    const decodedSvg = decodeURIComponent(qrUri.replace('data:image/svg+xml;charset=utf-8,', ''));
    assert(qrUri.startsWith('data:image/svg+xml;charset=utf-8,'), 'QR generated as local SVG data URI');
    assert(!qrUri.includes('qrserver.com') && !/^https?:/.test(qrUri), 'QR contains no external URL');
    assert(decodedSvg.includes('<svg') && decodedSvg.includes('<path d="M'), 'QR SVG contains valid vector path modules');
    assert(!fetchCalled, 'QR generation made zero network requests');
  } finally {
    globalThis.fetch = originalFetch;
  }

  // Clean subscriptions
  unsubBob();
  unsubAlice();

  console.log('\n==============================================');
  console.log(`📊 Test Results: ${passed} Passed, ${failed} Failed`);
  console.log('==============================================');

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch(err => {
  console.error('Fatal test error:', err);
  process.exit(1);
});
