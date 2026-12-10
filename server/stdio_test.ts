import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

Deno.test('actual stdio child initializes, discovers, calls and stays connected', async () => {
  let databaseReads = 0;
  const contentFilters: (string | null)[] = [];
  const database = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen() {} }, request => {
    const url = new URL(request.url);
    if (url.pathname !== '/rest/v1/thoughts') return new Response('unexpected path', { status: 404 });
    databaseReads++;
    contentFilters.push(url.searchParams.get('content'));
    return Response.json([]);
  });
  const transport = new StdioClientTransport({
    command: Deno.execPath(),
    args: ['run', '--cached-only', '--allow-env', '--allow-net=127.0.0.1', new URL('./index.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')],
    cwd: new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
    env: {
      DENO_DIR: Deno.env.get('DENO_DIR')!,
      PORT: '', DENO_DEPLOYMENT_ID: '',
      SUPABASE_URL: `http://127.0.0.1:${database.addr.port}`,
      SUPABASE_SERVICE_ROLE_KEY: 'test-only', MCP_ACCESS_KEY: 'test-only',
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'stdio-regression', version: '1.0.0' });
  try {
    await client.connect(transport);
    const names = (await client.listTools()).tools.map((tool: { name: string }) => tool.name).sort();
    const expected = ['capture_thought', 'delete_thought', 'fetch', 'list_thoughts', 'search', 'search_thoughts', 'thought_stats'];
    if (JSON.stringify(names) !== JSON.stringify(expected)) throw new Error('Stdio tool schemas changed');
    for (let i = 0; i < 3; i++) {
      const result = await client.callTool({ name: 'list_thoughts', arguments: { limit: 1 } });
      if (result.isError || JSON.stringify(result.content) !== JSON.stringify([{ type: 'text', text: 'No thoughts found.' }])) throw new Error('Stdio tool call failed');
      await client.ping();
    }
    const filtered = await client.callTool({ name: 'list_thoughts', arguments: { contains: 'SAM-ASSESSMENT-MARKER_x%', limit: 100 } });
    if (filtered.isError) throw new Error('Stdio contains call failed');
    if (databaseReads !== 4) throw new Error('Expected four real tool dispatches to the local fake database');
    if (JSON.stringify(contentFilters) !== JSON.stringify([null, null, null, 'ilike.%SAM-ASSESSMENT-MARKER\\_x\\%%']))
      throw new Error(`Stdio contains filter wrong: ${JSON.stringify(contentFilters)}`);
    if ((await client.listTools()).tools.length !== 7) throw new Error('Stdio connection did not survive tool calls');
  } finally {
    await client.close();
    await database.shutdown();
  }
});

Deno.test('stdio delete records transport stdio and the MCP clientInfo in actor_context', async () => {
  const id = '11111111-2222-4333-8444-555555555555';
  const calls: { method: string; path: string; body: unknown }[] = [];
  const database = Deno.serve({ hostname: '127.0.0.1', port: 0, onListen() {} }, async request => {
    const url = new URL(request.url);
    const text = await request.text();
    calls.push({ method: request.method, path: url.pathname, body: text ? JSON.parse(text) : null });
    const wantsObject = (request.headers.get('accept') ?? '').includes('vnd.pgrst.object');
    const reply = (row: unknown) => Response.json(wantsObject ? row : [row]);
    if (url.pathname === '/rest/v1/thought_audit' && request.method === 'HEAD')
      return new Response(null, { status: 200, headers: { 'content-range': '*/0' } });
    if (url.pathname === '/rest/v1/thoughts' && request.method === 'GET')
      return reply({ id, content: 'stale', metadata: {}, created_at: '2026-12-01T00:00:00Z' });
    if (url.pathname === '/rest/v1/thought_audit' && request.method === 'POST') return reply({ id: 'audit-1' });
    if (url.pathname === '/rest/v1/thoughts' && request.method === 'DELETE') return Response.json([{ id }]);
    return new Response('unexpected path', { status: 404 });
  });
  const transport = new StdioClientTransport({
    command: Deno.execPath(),
    args: ['run', '--cached-only', '--allow-env', '--allow-net=127.0.0.1', new URL('./index.ts', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')],
    cwd: new URL('.', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'),
    env: {
      DENO_DIR: Deno.env.get('DENO_DIR')!,
      PORT: '', DENO_DEPLOYMENT_ID: '',
      SUPABASE_URL: `http://127.0.0.1:${database.addr.port}`,
      SUPABASE_SERVICE_ROLE_KEY: 'test-only', MCP_ACCESS_KEY: 'test-only',
    },
    stderr: 'pipe',
  });
  const client = new Client({ name: 'stdio-delete-test', version: '2.0.0' });
  try {
    await client.connect(transport);
    const result = await client.callTool({ name: 'delete_thought', arguments: { id } });
    if (result.isError) throw new Error(`stdio delete failed: ${JSON.stringify(result.content)}`);
    const order = calls.map(c => `${c.method} ${c.path}`).join(',');
    if (order !== 'GET /rest/v1/thoughts,HEAD /rest/v1/thought_audit,POST /rest/v1/thought_audit,DELETE /rest/v1/thoughts') throw new Error(`call order: ${order}`);
    const actor = (calls[2].body as { actor_context: unknown }).actor_context;
    const expected = { tool: 'delete_thought', transport: 'stdio', user_agent: null, client_header: null, mcp_client: { name: 'stdio-delete-test', version: '2.0.0' } };
    if (JSON.stringify(actor) !== JSON.stringify(expected)) throw new Error(`actor_context: ${JSON.stringify(actor)}`);
    if (JSON.stringify(calls).includes('test-only')) throw new Error('access key reached the database');
  } finally {
    await client.close();
    await database.shutdown();
  }
});
