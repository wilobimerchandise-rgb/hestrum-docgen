// Playwright smoke run of the customer share page, including an OFFLINE run (Playbook, operations: "Playwright smoke including an offline run").
// The page under test is the real web/share page in real Chromium. The browser is made really offline with setOffline, not just given a failing
// answer. The only page that exists today is the share page, so this is the smoke run for it; the app shell gets its own run when it exists.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright';
import type { BrowserContext, Page, Route } from 'playwright';

const TOKEN = 'b'.repeat(64);
const API = 'https://api.test/functions/v1/share';
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'content-type', 'access-control-allow-methods': 'POST, OPTIONS' };
const webDir = new URL('./', import.meta.url);
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript' };

const server = http.createServer((req, res) => {
  const name = (req.url ?? '/').split('?')[0].replace(/^\//, '') || 'index.html';
  if (!/^[a-z]+\.(html|css|js)$/.test(name) || !fs.existsSync(new URL(name, webDir))) { res.writeHead(404); res.end(); return; }
  let body = fs.readFileSync(new URL(name, webDir), 'utf8');
  if (name === 'index.html') body = body.replace('<meta name="share-api" content="">', `<meta name="share-api" content="${API}">`);
  res.writeHead(200, { 'content-type': TYPES[name.slice(name.lastIndexOf('.'))] });
  res.end(body);
});
await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
const BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const browser = await chromium.launch({ chromiumSandbox: process.env.ENGINE_TEST_NO_SANDBOX === '1' ? false : true });
after(async () => { await browser.close(); server.closeAllConnections(); await new Promise<void>((ok) => server.close(() => ok())); });

type Watch = { page: Page; ctx: BrowserContext; errors: string[]; hosts: Set<string> };
async function newPage(): Promise<Watch> {
  const ctx = await browser.newContext({ viewport: { width: 375, height: 800 } });
  const page = await ctx.newPage();
  const errors: string[] = [];
  const hosts = new Set<string>();
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('request', (r) => hosts.add(new URL(r.url()).host));
  return { page, ctx, errors, hosts };
}

test('SM1 online: the page loads with no script error, talks only to its own host and the share function, and shows a plain state for an unknown link', async () => {
  const { page, ctx, errors, hosts } = await newPage();
  const seen: string[] = [];
  await ctx.route('https://api.test/**', async (route: Route) => {
    const r = route.request();
    seen.push(`${r.method()} ${new URL(r.url()).pathname}`);
    if (r.method() === 'OPTIONS') { await route.fulfill({ status: 204, headers: CORS }); return; }
    await route.fulfill({ status: 404, headers: { ...CORS, 'content-type': 'application/json' }, body: '{}' });
  });
  await page.goto(`${BASE}/index.html#${TOKEN}`);
  await page.getByText('This link is not available').waitFor();
  assert.equal(await page.locator('main').getAttribute('aria-busy'), 'false');
  assert.equal(await page.title(), 'This link is not available');
  assert.deepEqual([...hosts].sort(), ['127.0.0.1:' + new URL(BASE).port, 'api.test']);
  assert.ok(seen.includes('POST /functions/v1/share/resolve'), seen.join(','));
  assert.equal(seen.filter((s) => s.includes('/view')).length, 0);
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SM2 offline: the page that is already open says it could not load and offers Try again; back online, Try again recovers; nothing throws', async () => {
  const { page, ctx, errors } = await newPage();
  let release!: () => void;
  const gate = new Promise<void>((ok) => { release = ok; });
  let mode: 'hold' | 'online' = 'hold';
  await ctx.route('https://api.test/**', async (route: Route) => {
    const r = route.request();
    if (r.method() === 'OPTIONS') { await route.fulfill({ status: 204, headers: CORS }); return; }
    if (mode === 'hold') { await gate; await route.continue(); return; }   // goes to the real network, which is off
    await route.fulfill({ status: 404, headers: { ...CORS, 'content-type': 'application/json' }, body: '{}' });
  });
  await page.goto(`${BASE}/index.html#${TOKEN}`);
  await page.getByText('Loading your document').waitFor();
  await ctx.setOffline(true);
  assert.equal(await page.evaluate(() => navigator.onLine), false);
  release();
  await page.getByText('We could not load your document').waitFor();
  assert.equal(await page.locator('main').getAttribute('aria-busy'), 'false');
  const retry = page.getByRole('button', { name: 'Try again' });
  await retry.waitFor();

  // Still offline: trying again fails again, cleanly, and the button comes back.
  mode = 'hold';
  await retry.click();
  await page.getByText('We could not load your document').waitFor();
  await page.getByRole('button', { name: 'Try again' }).waitFor();

  await ctx.setOffline(false);
  assert.equal(await page.evaluate(() => navigator.onLine), true);
  mode = 'online';
  await page.getByRole('button', { name: 'Try again' }).click();
  await page.getByText('This link is not available').waitFor();
  assert.deepEqual(errors, []);
  await ctx.close();
});

test('SM3 the connection is cut at the moment the page opens: the function is tried, the page still ends in a plain, retryable state', async () => {
  const { page, ctx, errors } = await newPage();
  let calls = 0;
  await ctx.route('https://api.test/**', async (route: Route) => { calls++; await route.abort('internetdisconnected'); });
  await page.goto(`${BASE}/index.html#${TOKEN}`);
  await ctx.setOffline(true);
  await page.getByText('We could not load your document').waitFor();
  assert.ok(calls >= 1);
  await page.getByRole('button', { name: 'Try again' }).waitFor();
  assert.deepEqual(errors, []);
  await ctx.close();
});
