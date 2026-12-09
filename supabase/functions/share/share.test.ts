// Tests for the share function. The handler is tested with fake deps; the real service layer is tested against a local fake HTTP server.
// Expected values are written out by hand, not computed with the code under test.

import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { handle, callerAddress, looksLikeBot, safePdfPath, sha256Hex, type RpcName, type ShareConfig, type ShareDeps } from './handler.ts';
import { createServiceDeps } from './deps.ts';

const TOKEN = 'a'.repeat(64);
const UUID = '123e4567-e89b-42d3-a456-426614174000';
const PATH = `pdf/${UUID}/INV-2026-0001.pdf`;
const BROWSER = 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36';
const config: ShareConfig = { allowedOrigin: 'https://app.example.com', clientIpHeader: 'x-forwarded-for', trustedProxyHops: 1, pepper: 'p'.repeat(40) };

type Call = { fn: RpcName; args: { p_token: string; p_client_key: string } };
type Fake = { deps: ShareDeps; calls: Call[]; signed: Array<[string, number]>; logs: string[] };

function fake(answer: (fn: RpcName) => unknown | Error, sign: (p: string, t: number) => string | Error = (p) => `https://files.example/${p}?token=t`): Fake {
  const calls: Call[] = []; const signed: Array<[string, number]> = []; const logs: string[] = [];
  const deps: ShareDeps = {
    config,
    async rpc(fn, args) { calls.push({ fn, args }); const a = answer(fn); if (a instanceof Error) throw a; return a; },
    async signPdf(p, t) { signed.push([p, t]); const s = sign(p, t); if (s instanceof Error) throw s; return s; },
    logger: { info: (e, d) => logs.push(JSON.stringify({ e, d })), error: (e, d) => logs.push(JSON.stringify({ e, d })) },
  };
  return { deps, calls, signed, logs };
}

const req = (method: string, path: string, opts: { body?: unknown; ua?: string | null; ip?: string; type?: string | null; origin?: string } = {}): Request => {
  const headers: Record<string, string> = { 'x-forwarded-for': opts.ip ?? '203.0.113.7' };
  if (opts.ua !== null) headers['user-agent'] = opts.ua ?? BROWSER;
  if (opts.type !== null && opts.body !== undefined) headers['content-type'] = opts.type ?? 'application/json';
  if (opts.origin) headers.origin = opts.origin;
  return new Request(`https://x.example/functions/v1/share${path}`, { method, headers, body: opts.body === undefined ? undefined : typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body) });
};

const LIVE = { available: true, document_type: 'invoice', status: 'issued', number: 'INV-2026-0001', snapshot: { total_kobo: '10750' }, pdf: { storage_path: PATH, ttl_seconds: 600 }, expires_at: '2027-01-01T00:00:00Z' };

test('H1 resolve returns the page data and a signed link of at most 600 seconds', async () => {
  const f = fake(() => ({ ...LIVE, pdf: { storage_path: PATH, ttl_seconds: 99999 } }));
  const res = await handle(req('POST', '/resolve', { body: { token: TOKEN } }), f.deps);
  assert.equal(res.status, 200);
  const body = await res.json() as Record<string, unknown>;
  assert.deepEqual(body.pdf, { url: `https://files.example/${PATH}?token=t`, expires_in: 600 });
  assert.equal(body.number, 'INV-2026-0001');
  assert.deepEqual(f.signed, [[PATH, 600]]);
  assert.equal(res.headers.get('cache-control'), 'no-store, max-age=0');
  assert.equal(res.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(res.headers.get('x-robots-tag'), 'noindex, nofollow');
  assert.match(res.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
});

test('H2 a shorter ttl from the database is kept; a document with no PDF gets pdf null and no signing call', async () => {
  const a = fake(() => ({ ...LIVE, pdf: { storage_path: PATH, ttl_seconds: 120 } }));
  assert.equal(((await (await handle(req('POST', '/resolve', { body: { token: TOKEN } }), a.deps)).json()) as { pdf: { expires_in: number } }).pdf.expires_in, 120);
  const b = fake(() => ({ ...LIVE, pdf: null }));
  const body = await (await handle(req('POST', '/resolve', { body: { token: TOKEN } }), b.deps)).json() as Record<string, unknown>;
  assert.equal(body.pdf, null);
  assert.equal(b.signed.length, 0);
});

test('H3 the client key is derived on the server, is stable per address, differs between addresses and never equals the address', async () => {
  const keys: string[] = [];
  for (const ip of ['203.0.113.7', '203.0.113.7', '198.51.100.9']) {
    const f = fake(() => LIVE);
    await handle(req('POST', '/resolve', { body: { token: TOKEN, client_key: 'evil' }, ip }), f.deps);
    keys.push(f.calls[0]!.args.p_client_key);
  }
  assert.equal(keys[0], keys[1]);
  assert.notEqual(keys[0], keys[2]);
  assert.match(keys[0]!, /^[0-9a-f]{32}$/);
  assert.ok(!keys[0]!.includes('203'));
});

test('H4 a caller cannot choose their address by adding entries in front of the trusted proxy entry', () => {
  const h = new Headers({ 'x-forwarded-for': '1.1.1.1, 2.2.2.2, 203.0.113.7' });
  assert.equal(callerAddress(h, config), '203.0.113.7');
  assert.equal(callerAddress(h, { ...config, trustedProxyHops: 2 }), '2.2.2.2');
  assert.equal(callerAddress(new Headers(), config), null);
  assert.equal(callerAddress(new Headers({ 'x-forwarded-for': 'not an address' }), config), null);
  assert.equal(callerAddress(new Headers({ 'x-forwarded-for': '1.1.1.1' }), { ...config, trustedProxyHops: 2 }), null);
});

test('H5 a missing caller address is refused with 400 and no database call', async () => {
  const f = fake(() => LIVE);
  const r = new Request('https://x.example/share/resolve', { method: 'POST', headers: { 'content-type': 'application/json', 'user-agent': BROWSER }, body: JSON.stringify({ token: TOKEN }) });
  assert.equal((await handle(r, f.deps)).status, 400);
  assert.equal(f.calls.length, 0);
});

test('H6 malformed tokens get the same 404 with no database call (bad length, upper case, non-hex, missing, wrong type, bad JSON, wrong content type)', async () => {
  for (const body of [{ token: 'abc' }, { token: 'A'.repeat(64) }, { token: 'g'.repeat(64) }, {}, { token: 5 }, { token: ['a'.repeat(64)] }, 'not json', null]) {
    const f = fake(() => LIVE);
    const res = await handle(req('POST', '/resolve', { body: body === null ? '{}' : body }), f.deps);
    assert.equal(res.status, 404);
    assert.deepEqual(await res.json(), { available: false });
    assert.equal(f.calls.length, 0);
  }
  const f = fake(() => LIVE);
  assert.equal((await handle(req('POST', '/resolve', { body: { token: TOKEN }, type: 'text/plain' }), f.deps)).status, 404);
  assert.equal(f.calls.length, 0);
  const big = JSON.stringify({ token: TOKEN, pad: 'x'.repeat(5000) });
  assert.equal((await handle(req('POST', '/resolve', { body: big }), f.deps)).status, 404);
  assert.equal(f.calls.length, 0);
});

test('H7 unknown, revoked and expired links all get an identical 404 body, with no signing', async () => {
  const f = fake(() => ({ available: false }));
  const res = await handle(req('POST', '/resolve', { body: { token: TOKEN } }), f.deps);
  assert.equal(res.status, 404);
  const malformed = await handle(req('POST', '/resolve', { body: { token: 'zz' } }), fake(() => LIVE).deps);
  assert.equal(await res.text(), await malformed.text());
  assert.equal(f.signed.length, 0);
});

test('H8 a rate limit from the database returns 429 with Retry-After', async () => {
  const f = fake(() => ({ available: false, rate_limited: true }));
  const res = await handle(req('POST', '/resolve', { body: { token: TOKEN } }), f.deps);
  assert.equal(res.status, 429);
  assert.equal(res.headers.get('retry-after'), '60');
});

test('H9 bots never reach the database for resolve or view, and are never counted', async () => {
  for (const ua of ['WhatsApp/2.23.20 A', 'facebookexternalhit/1.1', 'Slackbot-LinkExpanding 1.0', 'curl/8.4.0', 'Googlebot/2.1', 'python-requests/2.31', 'Mozilla/5.0 HeadlessChrome/126', null, '']) {
    const f = fake(() => LIVE);
    const v = await handle(req('POST', '/view', { body: { token: TOKEN }, ua }), f.deps);
    assert.equal(v.status, 200);
    assert.deepEqual(await v.json(), { counted: false });
    const r = await handle(req('POST', '/resolve', { body: { token: TOKEN }, ua }), f.deps);
    assert.equal(r.status, 403);
    assert.equal(f.calls.length, 0, `UA ${ua}`);
  }
  assert.equal(looksLikeBot(BROWSER), false);
  assert.equal(looksLikeBot('Mozilla/5.0 (iPhone; CPU iPhone OS 17_5 like Mac OS X) AppleWebKit/605.1.15 Version/17.5 Mobile/15E148 Safari/604.1'), false);
});

test('H10 view counts once per the database answer and reports only counted', async () => {
  const f = fake(() => ({ available: true, counted: true, secret: 'x' }));
  const res = await handle(req('POST', '/view', { body: { token: TOKEN } }), f.deps);
  assert.deepEqual(await res.json(), { counted: true });
  assert.equal(f.calls[0]!.fn, 'record_share_view');
  const g = fake(() => ({ available: true, counted: false }));
  assert.deepEqual(await (await handle(req('POST', '/view', { body: { token: TOKEN } }), g.deps)).json(), { counted: false });
});

test('H11 preview gives bots the business name and document type only, escaped, never counting a view', async () => {
  const f = fake(() => ({ available: true, business_name: 'A & B <script>alert(1)</script> "Ltd"', document_type: 'invoice', snapshot: { secret: 'LEAK' }, number: 'LEAK-1' }));
  const res = await handle(req('GET', `/preview/${TOKEN}`, { ua: 'WhatsApp/2.23' }), f.deps);
  assert.equal(res.status, 200);
  assert.match(res.headers.get('content-type') ?? '', /text\/html/);
  const html = await res.text();
  assert.ok(html.includes('A &amp; B &lt;script&gt;alert(1)&lt;/script&gt; &quot;Ltd&quot; - Invoice'));
  assert.ok(!html.includes('<script'));
  assert.ok(!html.includes('LEAK'));
  assert.deepEqual(f.calls.map((c) => c.fn), ['share_preview']);
  assert.match(res.headers.get('content-security-policy') ?? '', /default-src 'none'/);
});

test('H12 preview of an unknown or malformed token is a generic 404 page', async () => {
  const a = await handle(req('GET', `/preview/${TOKEN}`), fake(() => ({ available: false })).deps);
  const b = await handle(req('GET', '/preview/short'), fake(() => LIVE).deps);
  assert.equal(a.status, 404); assert.equal(b.status, 404);
  assert.equal(await a.text(), await b.text());
});

test('H13 routes and methods: unknown path 404, wrong method 405 with Allow, OPTIONS only grants the allowed origin', async () => {
  const f = fake(() => LIVE);
  assert.equal((await handle(req('POST', '/other', { body: { token: TOKEN } }), f.deps)).status, 404);
  const m = await handle(req('GET', '/resolve'), f.deps);
  assert.equal(m.status, 405); assert.equal(m.headers.get('allow'), 'POST, OPTIONS');
  assert.equal((await handle(req('POST', `/preview/${TOKEN}`, { body: {} }), f.deps)).status, 405);
  const ok = await handle(req('OPTIONS', '/resolve', { origin: 'https://app.example.com' }), f.deps);
  assert.equal(ok.status, 204); assert.equal(ok.headers.get('access-control-allow-origin'), 'https://app.example.com');
  const bad = await handle(req('OPTIONS', '/resolve', { origin: 'https://evil.example' }), f.deps);
  assert.equal(bad.headers.get('access-control-allow-origin'), null);
  assert.equal(bad.headers.get('access-control-allow-methods'), null);
  const post = await handle(req('POST', '/resolve', { body: { token: TOKEN }, origin: 'https://evil.example' }), f.deps);
  assert.equal(post.headers.get('access-control-allow-origin'), null);
  assert.equal(f.calls.length, 1);
});

test('H14 database or signing failures return 502 try_again with no detail, and the token never appears in a log', async () => {
  const a = fake(() => new Error(`boom with ${TOKEN}`));
  const r1 = await handle(req('POST', '/resolve', { body: { token: TOKEN } }), a.deps);
  assert.equal(r1.status, 502); assert.deepEqual(await r1.json(), { error: 'try_again' });
  const b = fake(() => LIVE, () => new Error('storage down'));
  assert.equal((await handle(req('POST', '/resolve', { body: { token: TOKEN } }), b.deps)).status, 502);
  const c = fake(() => 'nonsense');
  assert.equal((await handle(req('POST', '/resolve', { body: { token: TOKEN } }), c.deps)).status, 502);
  const d = fake(() => ({ available: true }));
  assert.equal((await handle(req('POST', '/resolve', { body: { token: TOKEN } }), d.deps)).status, 502);
  const prefix = (await sha256Hex(TOKEN)).slice(0, 8);
  for (const f of [a, b, c, d]) {
    assert.ok(f.logs.length > 0);
    for (const line of f.logs) { assert.ok(!line.includes(TOKEN)); assert.ok(!line.includes('203.0.113.7')); }
  }
  assert.ok(a.logs.some((l) => l.includes(prefix)));
});

test('H15 a database path that is not a clean pdf path is refused and never signed', async () => {
  for (const p of ['../etc/passwd', `pdf/${UUID}/../x.pdf`, `preview/${UUID}/a.pdf`, `pdf/${UUID}/a.txt`, `pdf/${UUID}/.hidden.pdf`, `pdf/not-a-uuid/a.pdf`, '/pdf/x', 'https://evil.example/a.pdf']) {
    const f = fake(() => ({ ...LIVE, pdf: { storage_path: p, ttl_seconds: 600 } }));
    assert.equal((await handle(req('POST', '/resolve', { body: { token: TOKEN } }), f.deps)).status, 502, p);
    assert.equal(f.signed.length, 0);
  }
  assert.equal(safePdfPath(PATH), true);
  assert.equal(safePdfPath(`pdf/${UUID}/a b.pdf`), false);
});

test('H16 the resolve answer copies only the documented fields (no extra database fields leak)', async () => {
  const f = fake(() => ({ ...LIVE, internal: 'LEAK', pdf: { storage_path: PATH, ttl_seconds: 600, extra: 'LEAK' } }), () => 'https://files.example/opaque?token=t');
  const text = await (await handle(req('POST', '/resolve', { body: { token: TOKEN } }), f.deps)).text();
  assert.ok(!text.includes('LEAK'));
  assert.ok(!text.includes(PATH));
});

// ---- the real service layer against a local fake server ----
type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };
async function server(reply: (s: Seen) => { status: number; body: string; headers?: Record<string, string> }): Promise<{ url: string; seen: Seen[]; close: () => Promise<void> }> {
  const seen: Seen[] = [];
  const srv = http.createServer((rq, rs) => {
    let body = '';
    rq.on('data', (d) => { body += d; });
    rq.on('end', () => {
      const s: Seen = { method: rq.method ?? '', url: rq.url ?? '', headers: rq.headers, body };
      seen.push(s);
      const r = reply(s);
      rs.writeHead(r.status, { 'content-type': 'application/json', ...(r.headers ?? {}) });
      rs.end(r.body);
    });
  });
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
  return { url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}`, seen, close: () => new Promise<void>((ok) => { srv.closeAllConnections(); srv.close(() => ok()); }) };
}
const KEY = 'service-role-key-0123456789';

test('H17 rpc posts the two arguments to the right path with the service key and returns the JSON', async () => {
  const s = await server(() => ({ status: 200, body: '{"available":false}' }));
  try {
    const d = createServiceDeps({ supabaseUrl: s.url, serviceRoleKey: KEY, bucket: 'documents' });
    assert.deepEqual(await d.rpc('resolve_share_link', { p_token: TOKEN, p_client_key: 'k'.repeat(32) }), { available: false });
    const seen = s.seen[0]!;
    assert.equal(seen.method, 'POST'); assert.equal(seen.url, '/rest/v1/rpc/resolve_share_link');
    assert.equal(seen.headers.apikey, KEY); assert.equal(seen.headers.authorization, `Bearer ${KEY}`);
    assert.deepEqual(JSON.parse(seen.body), { p_token: TOKEN, p_client_key: 'k'.repeat(32) });
    await assert.rejects(() => d.rpc('create_share_link' as RpcName, { p_token: TOKEN, p_client_key: 'k' }), /unknown function/);
  } finally { await s.close(); }
});

test('H18 rpc errors do not leak the response body or the key', async () => {
  const s = await server(() => ({ status: 500, body: `{"message":"secret ${KEY}"}` }));
  try {
    const d = createServiceDeps({ supabaseUrl: s.url, serviceRoleKey: KEY, bucket: 'documents' });
    await assert.rejects(() => d.rpc('share_preview', { p_token: TOKEN, p_client_key: 'k' }), (e: Error) => /500/.test(e.message) && !e.message.includes(KEY) && !e.message.includes('secret'));
  } finally { await s.close(); }
});

test('H19 signPdf asks Storage for the right path and ttl and builds the link from the documented answer shape', async () => {
  const s = await server(() => ({ status: 200, body: `{"signedURL":"/object/sign/documents/pdf/${UUID}/INV-2026-0001.pdf?token=abc.def"}` }));
  try {
    const d = createServiceDeps({ supabaseUrl: s.url, serviceRoleKey: KEY, bucket: 'documents' });
    const url = await d.signPdf(PATH, 600);
    assert.equal(url, `${s.url}/storage/v1/object/sign/documents/pdf/${UUID}/INV-2026-0001.pdf?token=abc.def`);
    assert.equal(s.seen[0]!.url, `/storage/v1/object/sign/documents/pdf/${UUID}/INV-2026-0001.pdf`);
    assert.deepEqual(JSON.parse(s.seen[0]!.body), { expiresIn: 600 });
  } finally { await s.close(); }
});

test('H20 signPdf refuses unrecognised answers, failures and a missing token', async () => {
  for (const reply of [{ status: 200, body: '{"signedURL":"https://evil.example/x?token=1"}' }, { status: 200, body: '{"signedURL":"/object/sign/documents/a.pdf"}' }, { status: 200, body: '{}' }, { status: 200, body: '[]' }, { status: 404, body: '{}' }]) {
    const s = await server(() => reply);
    try {
      const d = createServiceDeps({ supabaseUrl: s.url, serviceRoleKey: KEY, bucket: 'documents' });
      await assert.rejects(() => d.signPdf(PATH, 600), Error, JSON.stringify(reply));
    } finally { await s.close(); }
  }
});

test('H21 a hung service times out, and bad configuration is refused', async () => {
  const srv = http.createServer(() => { /* never answers */ });
  await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', ok));
  try {
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
    const d = createServiceDeps({ supabaseUrl: url, serviceRoleKey: KEY, bucket: 'documents', timeoutMs: 150 });
    await assert.rejects(() => d.rpc('share_preview', { p_token: TOKEN, p_client_key: 'k' }));
  } finally { srv.closeAllConnections(); await new Promise<void>((ok) => srv.close(() => ok())); }
  assert.throws(() => createServiceDeps({ supabaseUrl: 'http://example.com', serviceRoleKey: KEY, bucket: 'documents' }), /https/);
  assert.throws(() => createServiceDeps({ supabaseUrl: 'https://a.supabase.co', serviceRoleKey: 'short', bucket: 'documents' }), /key/);
  assert.throws(() => createServiceDeps({ supabaseUrl: 'https://a.supabase.co', serviceRoleKey: KEY, bucket: '../x' }), /bucket/);
});

test('H22 a redirect from the service is refused, never followed (the service key must not travel to another address)', async () => {
  const s = await server((r) => (r.url === '/rest/v1/rpc/share_preview'
    ? { status: 302, body: '', headers: { location: '/elsewhere' } }
    : { status: 200, body: '{"available":false}' }));
  try {
    const d = createServiceDeps({ supabaseUrl: s.url, serviceRoleKey: KEY, bucket: 'documents' });
    await assert.rejects(() => d.rpc('share_preview', { p_token: TOKEN, p_client_key: 'k' }));
    assert.equal(s.seen.length, 1);
  } finally { await s.close(); }
});
