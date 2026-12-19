import crypto from 'node:crypto';
import {
  createSupabaseDbAdapter,
  createRepositoryFromEnv,
  InMemoryRepository,
  PostgresRepository,
  RepositoryError,
  hashSessionToken,
  loadViewOnceKeyringFromEnv,
  type DbAdapter,
} from '../server/repository.ts';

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

async function main() {
  console.log('====================================================');
  console.log('🧪 TempChat Phase C: Isolated Supabase Adapter Tests');
  console.log('====================================================');

  // 1. Mock fetch to test createSupabaseDbAdapter HTTP RPC contract WITHOUT touching hosted Supabase
  const captured: Array<{ url: string; method: string; headers: Record<string, string>; body: string }> = [];
  const origFetch = globalThis.fetch;
  const fakeSecret = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.fake-service-role-secret-do-not-leak';
  const fakeUrl = 'https://mock-project.local.invalid';

  try {
    let mockMode: 'ok' | 'pg_error' | 'network_fail' | 'null_body' = 'ok';
    globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const hdrs: Record<string, string> = {};
      if (init?.headers) {
        new Headers(init.headers).forEach((v, k) => {
          hdrs[k.toLowerCase()] = v;
        });
      }
      captured.push({
        url,
        method: init?.method || 'GET',
        headers: hdrs,
        body: typeof init?.body === 'string' ? init.body : '',
      });
      if (mockMode === 'network_fail') {
        throw new Error(`fetch failed connecting with key=${fakeSecret}`);
      }
      if (mockMode === 'pg_error') {
        return new Response(
          JSON.stringify({ code: 'P0001', message: 'forbidden_not_owner', details: null, hint: null }),
          { status: 400, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (mockMode === 'null_body') {
        return new Response('null', { status: 200, headers: { 'Content-Type': 'application/json' } });
      }
      return new Response(
        JSON.stringify({ status: 'ok', room: { id: 'r1', room_token: 'tc-abcd-efgh', expires_at: '2099-01-01T00:00:00Z', last_activity_at: '2099-01-01T00:00:00Z', created_at: '2099-01-01T00:00:00Z' } }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    }) as typeof fetch;

    const adapter = createSupabaseDbAdapter(fakeUrl, fakeSecret);
    const okRes = await adapter.rpc('tc_srv_get_room_by_token', {
      p_room_token: 'tc-abcd-efgh',
      p_include_password_hash: false,
    });
    assert(okRes.error === null && (okRes.data as { status: string })?.status === 'ok', 'Adapter returns parsed RPC JSON response');
    assert(
      captured[0].url === `${fakeUrl}/rest/v1/rpc/tc_srv_get_room_by_token` &&
        captured[0].method === 'POST' &&
        captured[0].headers['apikey'] === fakeSecret,
      'Adapter sends POST to exact PostgREST /rest/v1/rpc/<fn> path with apikey header'
    );
    const sentBody = JSON.parse(captured[0].body);
    assert(
      sentBody.p_room_token === 'tc-abcd-efgh' && sentBody.p_include_password_hash === false,
      'Adapter sends exact RPC parameter names and values'
    );

    // Error mapping
    mockMode = 'pg_error';
    const pgErrRes = await adapter.rpc('tc_srv_destroy_room', { p_room_id: 'r1', p_caller_token_hash: hashSessionToken('x') });
    assert(pgErrRes.data === null && pgErrRes.error?.message === 'forbidden_not_owner', 'Adapter surfaces structured PostgREST RPC error');

    // Network failure never leaks service-role key through PostgresRepository error mapping
    mockMode = 'network_fail';
    const repo = new PostgresRepository(adapter, null);
    let leaked = false;
    let gotDbError = false;
    try {
      await repo.getRoomByToken('tc-abcd-efgh');
    } catch (err) {
      if (err instanceof RepositoryError && err.code === 'db_error' && err.httpStatus === 503) gotDbError = true;
      if (err instanceof Error && err.message.includes(fakeSecret)) leaked = true;
    }
    assert(gotDbError && !leaked, 'Network/connection failure maps to 503 db_error without leaking credentials');

    // Null/unexpected empty response fails closed
    mockMode = 'null_body';
    let gotEmptyError = false;
    try {
      await repo.getRoomByToken('tc-abcd-efgh');
    } catch (err) {
      if (err instanceof RepositoryError && err.code === 'db_error') gotEmptyError = true;
    }
    assert(gotEmptyError, 'Unexpected null RPC response fails closed with db_error');
  } finally {
    globalThis.fetch = origFetch;
  }

  // 2. Environment-based mode selection
  const memRepo = createRepositoryFromEnv({});
  assert(memRepo instanceof InMemoryRepository, 'Missing Supabase env selects InMemoryRepository');

  const pgRepo = createRepositoryFromEnv({
    SUPABASE_URL: fakeUrl,
    SUPABASE_SERVICE_ROLE_KEY: fakeSecret,
  });
  assert(pgRepo instanceof PostgresRepository, 'Configured Supabase env selects PostgresRepository');

  // Partial Supabase env must throw clearly (never silently fall back to in-memory)
  let onlyUrlThrew = false;
  try {
    createRepositoryFromEnv({ SUPABASE_URL: fakeUrl });
  } catch (err) {
    onlyUrlThrew = err instanceof Error && err.message.includes('SUPABASE_URL') && err.message.includes('SUPABASE_SERVICE_ROLE_KEY');
  }
  assert(onlyUrlThrew, 'SUPABASE_URL without SUPABASE_SERVICE_ROLE_KEY throws config error');

  let onlyKeyThrew = false;
  try {
    createRepositoryFromEnv({ SUPABASE_SERVICE_ROLE_KEY: fakeSecret });
  } catch (err) {
    onlyKeyThrew = err instanceof Error && err.message.includes('SUPABASE_URL') && err.message.includes('SUPABASE_SERVICE_ROLE_KEY');
  }
  assert(onlyKeyThrew, 'SUPABASE_SERVICE_ROLE_KEY without SUPABASE_URL throws config error');

  let whitespaceOnlyThrew = false;
  try {
    createRepositoryFromEnv({ SUPABASE_URL: fakeUrl, SUPABASE_SERVICE_ROLE_KEY: '   ' });
  } catch (err) {
    whitespaceOnlyThrew = err instanceof Error && err.message.includes('Invalid Supabase configuration');
  }
  assert(whitespaceOnlyThrew, 'Whitespace-only SUPABASE_SERVICE_ROLE_KEY treated as missing and throws config error');

  // 3. Keyring validation (missing, invalid JSON, wrong key length, valid)
  assert(loadViewOnceKeyringFromEnv({}) === null, 'Missing VIEW_ONCE_ENC_KEYS returns null (fail-closed)');
  assert(loadViewOnceKeyringFromEnv({ VIEW_ONCE_ENC_KEYS: 'not-json', VIEW_ONCE_ACTIVE_KID: 'k1' }) === null, 'Malformed VIEW_ONCE_ENC_KEYS JSON returns null');
  assert(
    loadViewOnceKeyringFromEnv({
      VIEW_ONCE_ENC_KEYS: JSON.stringify({ k1: Buffer.from('short').toString('base64') }),
      VIEW_ONCE_ACTIVE_KID: 'k1',
    }) === null,
    'Short encryption key (<32 bytes) rejected (fail-closed)'
  );
  const validKey = crypto.randomBytes(32).toString('base64');
  const validRing = loadViewOnceKeyringFromEnv({
    VIEW_ONCE_ENC_KEYS: JSON.stringify({ k1: validKey }),
    VIEW_ONCE_ACTIVE_KID: 'k1',
  });
  assert(validRing !== null && validRing.activeKid === 'k1', 'Valid 32-byte base64 keyring accepted');

  // 4. Verify PostgresRepository maps every critical error code accurately
  const mockCodes: Array<[string, number]> = [
    ['room_not_found', 404],
    ['not_found', 404],
    ['unauthorized', 401],
    ['session_revoked', 401],
    ['forbidden_not_owner', 403],
    ['forbidden_not_author', 403],
    ['forbidden_sender', 403],
    ['room_locked', 403],
    ['room_full', 403],
    ['already_consumed', 410],
    ['cannot_edit_message', 400],
    ['view_once_disallowed', 400],
  ];
  for (const [errMsg, expectedStatus] of mockCodes) {
    const mockErrAdapter: DbAdapter = {
      async rpc() {
        return { data: null, error: { message: errMsg } };
      },
    };
    const r = new PostgresRepository(mockErrAdapter, null);
    let ok = false;
    try {
      await r.destroyRoom('r1', hashSessionToken('t'));
    } catch (e) {
      ok = e instanceof RepositoryError && e.code === errMsg && e.httpStatus === expectedStatus;
    }
    assert(ok, `PostgresRepository maps ${errMsg} -> HTTP ${expectedStatus}`);
  }

  console.log('\n====================================================');
  console.log(`📊 Supabase Adapter Verification: ${passed} Passed, ${failed} Failed`);
  console.log('====================================================');
  if (failed > 0) process.exit(1);
}

main().catch((err) => {
  console.error('FATAL:', err);
  process.exit(1);
});
