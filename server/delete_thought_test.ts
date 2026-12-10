// All values are test-only. The database is a stubbed fetch; nothing leaves the process.
Deno.env.set('SUPABASE_URL', 'https://test.invalid');
Deno.env.set('SUPABASE_SERVICE_ROLE_KEY', 'test-only');
Deno.env.set('MCP_ACCESS_KEY', 'test-only');
const { app, clientIdentityFromHeaders, DELETE_DAILY_LIMIT } = await import('./index.ts');

const ACCESS_KEY = 'test-only';
const THOUGHT_ID = '11111111-2222-4333-8444-555555555555';

function assert(value: unknown, message: string): asserts value {
  if (!value) throw new Error(message);
}
function assertEquals(actual: unknown, expected: unknown, message: string) {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${message}\n  actual:   ${a}\n  expected: ${e}`);
}

type RpcOptions = { headers?: Record<string, string>; query?: string };

async function rpc(method: string, id: number, params?: unknown, opts: RpcOptions = {}) {
  const response = await app.request(`https://test.invalid/mcp${opts.query ?? ''}`, {
    method: 'POST',
    headers: {
      'x-brain-key': ACCESS_KEY,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(opts.headers ?? {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', method, id, ...(params ? { params } : {}) }),
  });
  const text = await response.text();
  assert(response.status === 200, `HTTP ${response.status}: ${text}`);
  const payload = response.headers.get('content-type')?.includes('text/event-stream')
    ? JSON.parse(text.split('\n').find(line => line.startsWith('data:'))!.slice(5))
    : JSON.parse(text);
  assert(!payload.error, `Protocol error: ${JSON.stringify(payload.error)}`);
  return payload.result;
}

type Call = { method: string; path: string; body: unknown };

/** Stub the database: one existing thought; audit insert fails when auditFails is set. */
async function withFakeDatabase(opts: { auditFails?: boolean; recentDeletes?: number; countFails?: boolean }, fn: () => Promise<void>): Promise<Call[]> {
  const calls: Call[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input.toString());
    if (url.hostname !== 'test.invalid') return realFetch(input, init);
    const method = input instanceof Request ? input.method : (init?.method ?? 'GET');
    const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
    const wantsObject = (headers.get('accept') ?? '').includes('vnd.pgrst.object');
    const rawBody = init?.body ? String(init.body) : null;
    calls.push({ method, path: url.pathname, body: rawBody ? JSON.parse(rawBody) : null });
    const reply = (row: unknown) => Response.json(wantsObject ? row : [row]);

    if (url.pathname === '/rest/v1/thought_audit' && (method === 'HEAD' || method === 'GET')) {
      if (opts.countFails) return Response.json({ message: 'count unavailable' }, { status: 500 });
      const n = opts.recentDeletes ?? 0;
      calls[calls.length - 1].body = Object.fromEntries(url.searchParams);
      return new Response(method === 'HEAD' ? null : '[]', { status: 200, headers: { 'content-range': `*/${n}` } });
    }
    if (url.pathname === '/rest/v1/thoughts' && method === 'GET') {
      return reply({ id: THOUGHT_ID, content: 'stale record', metadata: { type: 'observation' }, created_at: '2026-12-01T00:00:00Z' });
    }
    if (url.pathname === '/rest/v1/thought_audit' && method === 'POST') {
      if (opts.auditFails) {
        return Response.json({ message: 'permission denied for table thought_audit', code: '42501' }, { status: 403 });
      }
      return reply({ id: 'audit-1' });
    }
    if (url.pathname === '/rest/v1/thoughts' && method === 'DELETE') {
      return Response.json([{ id: THOUGHT_ID }]);
    }
    return new Response('unexpected request', { status: 404 });
  };
  try {
    await fn();
  } finally {
    globalThis.fetch = realFetch;
  }
  return calls;
}

Deno.test('delete_thought advertises the v2 policy and keeps its safety shape', async () => {
  const { tools } = await rpc('tools/list', 1);
  const del = tools.find((t: { name: string }) => t.name === 'delete_thought');
  assert(del, 'delete_thought missing');
  assert(del.description.startsWith('Permanently delete ONE thought by UUID.'), 'description start');
  assert(del.description.includes('authorized AI clients to delete without asking'), 'v2 policy text missing');
  assert(del.description.includes('at most two per turn and six per session, never in bulk'), 'limits missing');
  assert(!del.description.includes('explicit confirmation'), 'old confirmation wording still present');
  assertEquals(del.annotations.destructiveHint, true, 'destructiveHint must stay true');
  assertEquals(del.inputSchema.required, ['id'], 'id must stay required');
  assertEquals(del.inputSchema.properties.id.format, 'uuid', 'id must stay a strict UUID');
});

Deno.test('invalid UUID is rejected before any database call', async () => {
  const calls = await withFakeDatabase({}, async () => {
    const result = await rpc('tools/call', 2, { name: 'delete_thought', arguments: { id: 'not-a-uuid' } });
    assert(result.isError, 'invalid UUID must be an error');
  });
  assertEquals(calls.length, 0, 'no database call expected');
});

Deno.test('HTTP delete writes the audit row first with client identity and no access key', async () => {
  const calls = await withFakeDatabase({}, async () => {
    const result = await rpc('tools/call', 3, { name: 'delete_thought', arguments: { id: THOUGHT_ID } }, {
      headers: { 'user-agent': 'openai-mcp/1.0 (test)', 'x-ob1-client': 'ob1-chatgpt-mcp' },
      query: '?key=CANARY-QUERY-KEY',
    });
    assert(!result.isError, `delete failed: ${JSON.stringify(result)}`);
    assertEquals(JSON.parse(result.content[0].text).audit_id, 'audit-1', 'audit id in result');
  });
  assertEquals(calls.map(c => `${c.method} ${c.path}`), [
    'GET /rest/v1/thoughts',
    'HEAD /rest/v1/thought_audit',
    'POST /rest/v1/thought_audit',
    'DELETE /rest/v1/thoughts',
  ], 'audit must be written before the delete');
  const audit = calls[2].body as Record<string, any>;
  assertEquals(audit.action, 'delete', 'audit action');
  assertEquals(audit.source, 'mcp', 'audit source');
  assertEquals(audit.diff.previous_content, 'stale record', 'audit keeps content');
  assertEquals(audit.actor_context, {
    tool: 'delete_thought',
    transport: 'http',
    user_agent: 'openai-mcp/1.0 (test)',
    client_header: 'ob1-chatgpt-mcp',
    mcp_client: null,
  }, 'actor_context');
  const serialized = JSON.stringify(calls);
  assert(!serialized.includes(ACCESS_KEY), 'access key must never reach the database');
  assert(!serialized.includes('CANARY-QUERY-KEY'), '?key= value must never reach the database');
});

Deno.test('missing client headers are recorded as null', async () => {
  const calls = await withFakeDatabase({}, async () => {
    await rpc('tools/call', 4, { name: 'delete_thought', arguments: { id: THOUGHT_ID } }, { headers: { 'user-agent': '' } });
  });
  const audit = calls[2].body as Record<string, any>;
  assertEquals(audit.actor_context.client_header, null, 'client_header');
  assertEquals(audit.actor_context.transport, 'http', 'transport');
});

Deno.test('failed audit write deletes nothing', async () => {
  const calls = await withFakeDatabase({ auditFails: true }, async () => {
    const result = await rpc('tools/call', 5, { name: 'delete_thought', arguments: { id: THOUGHT_ID } });
    assert(result.isError, 'must report an error');
    assert(result.content[0].text.includes('nothing deleted'), 'error text');
  });
  assert(!calls.some(c => c.method === 'DELETE'), 'no DELETE may be sent after a failed audit write');
});

Deno.test('clientIdentityFromHeaders clips long values and ignores the key header', () => {
  const identity = clientIdentityFromHeaders(new Headers({
    'user-agent': 'x'.repeat(500),
    'x-brain-key': 'secret-should-not-appear',
  }));
  assertEquals(identity.user_agent?.length, 200, 'user_agent clipped to 200');
  assertEquals(identity.client_header, null, 'no client header');
  assert(!JSON.stringify(identity).includes('secret-should-not-appear'), 'key leaked into identity');
});

Deno.test('backstop: under the 24h limit the delete proceeds and the count query is scoped', async () => {
  const calls = await withFakeDatabase({ recentDeletes: DELETE_DAILY_LIMIT - 1 }, async () => {
    const result = await rpc('tools/call', 6, { name: 'delete_thought', arguments: { id: THOUGHT_ID } });
    assert(!result.isError, `delete should proceed at ${DELETE_DAILY_LIMIT - 1} recent deletes`);
  });
  assertEquals(DELETE_DAILY_LIMIT, 12, 'limit is 12');
  const q = calls[1].body as Record<string, string>;
  assertEquals(q.action, 'eq.delete', 'counts only deletes');
  assert(q.created_at?.startsWith('gte.'), 'counts only a recent window');
  const since = Date.parse(q.created_at.slice(4));
  assert(Math.abs(Date.now() - 24 * 3600 * 1000 - since) < 60_000, 'window is 24 hours');
  assert(calls.some(c => c.method === 'DELETE'), 'delete must be sent');
});

Deno.test('backstop: at the 24h limit nothing is audited or deleted', async () => {
  const calls = await withFakeDatabase({ recentDeletes: DELETE_DAILY_LIMIT }, async () => {
    const result = await rpc('tools/call', 7, { name: 'delete_thought', arguments: { id: THOUGHT_ID } });
    assert(result.isError, 'must refuse');
    const text = result.content[0].text;
    assert(text.includes('nothing deleted') && text.includes('12 deletes in the last 24 hours'), text);
    assert(text.includes('List the remaining records'), 'must tell the client to list remaining records');
  });
  assertEquals(calls.map(c => `${c.method} ${c.path}`), ['GET /rest/v1/thoughts', 'HEAD /rest/v1/thought_audit'], 'no audit write or delete after the refusal');
});

Deno.test('backstop: if the count cannot be read the delete fails closed', async () => {
  const calls = await withFakeDatabase({ countFails: true }, async () => {
    const result = await rpc('tools/call', 8, { name: 'delete_thought', arguments: { id: THOUGHT_ID } });
    assert(result.isError && result.content[0].text.includes('nothing deleted'), 'must refuse');
  });
  assert(!calls.some(c => c.method === 'DELETE' || c.method === 'POST'), 'no audit write or delete');
});
