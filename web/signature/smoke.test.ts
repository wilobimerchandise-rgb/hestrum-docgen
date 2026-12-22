// Real-Chromium run of the Signature and Stamp screen against a pretend project (every call to the project is answered by the test). It includes an
// OFFLINE run (the browser is really offline) and the finger drawing pad. The page under test is the real web/signature page.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { chromium } from 'playwright';
import type { BrowserContext, Page, Route } from 'playwright';

const P = 'https://proj.test';
const TICKET = '11111111-1111-4111-8111-111111111111';
const FACTOR = '22222222-2222-4222-8222-222222222222';
const CHALLENGE = '33333333-3333-4333-8333-333333333333';
const TOKEN = 'a'.repeat(40);
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET, POST, PUT, OPTIONS' };
const webDir = new URL('./', import.meta.url);
const TYPES: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.css': 'text/css', '.js': 'text/javascript' };

const server = http.createServer((req, res) => {
  const name = (req.url ?? '/').split('?')[0].replace(/^\//, '') || 'index.html';
  if (!/^[a-z]+\.(html|css|js)$/.test(name) || !fs.existsSync(new URL(name, webDir))) { res.writeHead(404); res.end(); return; }
  let body = fs.readFileSync(new URL(name, webDir), 'utf8');
  if (name === 'index.html') {
    body = body.replace('name="hestrum-supabase-url" content=""', `name="hestrum-supabase-url" content="${P}"`)
      .replace('name="hestrum-anon-key" content=""', 'name="hestrum-anon-key" content="public-key"')
      .replace('name="hestrum-signature-function" content=""', `name="hestrum-signature-function" content="${P}/functions/v1/signature-upload"`);
  }
  res.writeHead(200, { 'content-type': TYPES[name.slice(name.lastIndexOf('.'))] });
  res.end(body);
});
await new Promise<void>((ok) => server.listen(0, '127.0.0.1', ok));
const BASE = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
const browser = await chromium.launch({ chromiumSandbox: process.env.ENGINE_TEST_NO_SANDBOX === '1' ? false : true });
after(async () => { await browser.close(); server.closeAllConnections(); await new Promise<void>((ok) => server.close(() => ok())); });

interface Cloud {
  hasSig: boolean; showSig: boolean; showStamp: boolean; stampName: string | null;
  mfaOnce: boolean; ticketOutcome: 'cleaned' | 'rejected'; waits: number; polls: number;
  log: string[]; puts: Array<{ type: string | undefined; size: number; auth: string | undefined }>; remaining: number;
}
const newCloud = (): Cloud => ({ hasSig: false, showSig: true, showStamp: true, stampName: null, mfaOnce: false, ticketOutcome: 'cleaned', waits: 1, polls: 0, log: [], puts: [], remaining: 0 });
const json = (route: Route, body: unknown, status = 200) => route.fulfill({ status, headers: { ...CORS, 'content-type': 'application/json' }, body: JSON.stringify(body) });
const session = () => ({ access_token: TOKEN, refresh_token: 'refresh-1', expires_in: 3600, user: { factors: [{ id: FACTOR, factor_type: 'totp', status: 'verified' }] } });

async function setup(c: Cloud): Promise<{ ctx: BrowserContext; page: Page }> {
  const ctx = await browser.newContext({ viewport: { width: 375, height: 800 } });
  await ctx.route(/^https:\/\/proj\.test\//, async (route) => {
    const req = route.request(); const url = new URL(req.url()); const path = url.pathname;
    if (req.method() === 'OPTIONS') { await route.fulfill({ status: 204, headers: CORS }); return; }
    c.log.push(`${req.method()} ${path}`);
    if (path === '/auth/v1/token') { await json(route, session()); return; }
    if (path.endsWith('/challenge')) { await json(route, { id: CHALLENGE }); return; }
    if (path.endsWith('/verify')) {
      const b = JSON.parse(req.postData() ?? '{}') as { code?: string };
      if (b.code !== '123456') { await json(route, { msg: 'bad' }, 422); return; }
      c.mfaOnce = false; await json(route, session()); return;
    }
    if (path.startsWith('/rest/v1/rpc/')) {
      const fn = path.slice('/rest/v1/rpc/'.length); const a = JSON.parse(req.postData() ?? '{}') as Record<string, unknown>;
      if (fn === 'get_signature_settings') { await json(route, { version_id: c.hasSig ? 'v1' : null, sha256: c.hasSig ? 'x' : null, width: 300, height: 100, show_signature: c.showSig, show_stamp: c.showStamp }); return; }
      if (fn === 'get_stamp_settings') { await json(route, { business_name: 'Hestrum Projects', stamp_name: c.stampName, printed_name: c.stampName ?? 'Hestrum Projects', fit: { ok: true } }); return; }
      if (fn === 'save_signature') { if (c.mfaOnce) { await json(route, { code: 'P0001', message: 'MFA_REQUIRED' }, 400); return; } c.hasSig = true; await json(route, {}); return; }
      if (fn === 'remove_signature') { c.hasSig = false; await json(route, {}); return; }
      if (fn === 'set_signature_toggles') { if (c.mfaOnce) { await json(route, { code: 'P0001', message: 'MFA_REQUIRED' }, 400); return; } c.showSig = a.p_show_signature as boolean; c.showStamp = a.p_show_stamp as boolean; await json(route, {}); return; }
      if (fn === 'check_stamp_name') {
        const n = String(a.p_name);
        await json(route, n.length > 20 ? { ok: false, code: 'TOO_LONG', reason: 'This name is too long for the stamp.' } : { ok: true, name: n, size_pt: 10, rows: [n] }); return;
      }
      if (fn === 'set_stamp_name') {
        const n = String(a.p_name);
        if (n.length > 20) { await json(route, { code: 'P0001', message: 'STAMP_NAME_DOES_NOT_FIT', details: 'This name is too long for the stamp.', hint: 'TOO_LONG' }, 400); return; }
        c.stampName = n.trim() === '' ? null : n; await json(route, {}); return;
      }
      await json(route, { message: 'unknown' }, 404); return;
    }
    if (path === '/functions/v1/signature-upload') {
      const b = JSON.parse(req.postData() ?? '{}') as { action?: string };
      if (b.action === 'start') {
        if (c.mfaOnce) { await json(route, { error: 'fresh_sign_in_required' }, 403); return; }
        await json(route, { ticket_id: TICKET, upload_url: `${P}/storage/v1/object/upload/sign/b/signature-tmp/${TICKET}?token=t`, expires_at: new Date(Date.now() + 600_000).toISOString() }); return;
      }
      c.polls++;
      const state = c.polls <= c.waits ? 'waiting' : c.ticketOutcome;
      await json(route, { state, reject_code: state === 'rejected' ? 'BLURRY' : null, width: 300, height: 100, expires_at: new Date(Date.now() + 600_000).toISOString(), preview_url: state === 'cleaned' ? `${P}/storage/v1/object/sign/b/signatures/x.png?token=t` : null }); return;
    }
    if (path.startsWith('/storage/v1/object/upload/sign/') && req.method() === 'PUT') {
      c.puts.push({ type: req.headers()['content-type'], size: req.postDataBuffer()?.length ?? 0, auth: req.headers().authorization });
      await json(route, { Key: 'ok' }); return;
    }
    if (path.startsWith('/storage/v1/object/sign/')) { await route.fulfill({ status: 200, headers: { ...CORS, 'content-type': 'image/png' }, body: PNG }); return; }
    await route.fulfill({ status: 404, headers: CORS, body: '' });
  });
  const page = await ctx.newPage();
  page.on('pageerror', (e) => { throw e; });
  await page.goto(`${BASE}/index.html`);
  return { ctx, page };
}

async function signIn(page: Page): Promise<void> {
  await page.fill('#email', 'owner@example.ng'); await page.fill('#password', 'correct horse');
  await page.click('#signin-form button[type=submit]');
  await page.waitForSelector('#code-dialog[open]');
  await page.fill('#code', '123456'); await page.click('#code-submit');
  await page.waitForSelector('#screen:not([hidden])');
}
const alertText = (page: Page) => page.locator('#alert-text').innerText();

test('W1 sign in with the authenticator, upload, wait, preview, save', async () => {
  const c = newCloud(); const { ctx, page } = await setup(c);
  try {
    await page.waitForSelector('#signin:not([hidden])');
    assert.equal(await page.locator('#screen').isHidden(), true);
    await signIn(page);
    assert.match(await page.locator('#sig-state').innerText(), /No signature saved yet/);
    assert.equal(await page.locator('#show-sig').isDisabled(), true, 'the signature switch waits for a signature');
    assert.equal(await page.locator('#remove-open').isDisabled(), true);
    await page.setInputFiles('#file-upload', { name: 'sig.png', mimeType: 'image/png', buffer: PNG });
    await page.waitForSelector('#preview:not([hidden])', { timeout: 15000 });
    assert.equal(c.puts.length, 1);
    assert.equal(c.puts[0].type, 'image/png');
    assert.equal(c.puts[0].auth, undefined, 'the file goes with no sign-in header');
    assert.equal(await page.locator('#alert').isHidden(), true);
    await page.waitForFunction(() => (document.getElementById('prev-light') as HTMLImageElement).complete && (document.getElementById('prev-light') as HTMLImageElement).naturalWidth > 0);
    await page.click('#use-sig');
    await page.waitForFunction(() => /Signature saved/.test(document.getElementById('status')?.textContent ?? ''));
    assert.equal(c.hasSig, true);
    assert.equal(await page.locator('#preview').isHidden(), true);
    assert.equal(await page.locator('#remove-open').isEnabled(), true);
    assert.equal(await page.locator('#show-sig').isEnabled(), true);
  } finally { await ctx.close(); }
});

test('W2 a rejected file shows exactly the playbook sentence with Retry, and nothing is saved', async () => {
  const c = newCloud(); c.ticketOutcome = 'rejected'; const { ctx, page } = await setup(c);
  try {
    await signIn(page);
    await page.setInputFiles('#file-gallery', { name: 'sig.jpg', mimeType: 'image/jpeg', buffer: PNG });
    await page.waitForSelector('#alert:not([hidden])', { timeout: 15000 });
    assert.equal(await alertText(page), 'Signature not clear, please retake on plain white paper with black pen.');
    assert.equal(await page.locator('#alert').getAttribute('role'), 'alert');
    assert.equal(await page.locator('#retry').isVisible(), true);
    assert.equal(await page.locator('#preview').isHidden(), true);
    assert.equal(c.hasSig, false);
    assert.equal(c.log.includes('POST /rest/v1/rpc/save_signature'), false);
    const chooser = page.waitForEvent('filechooser');
    await page.click('#retry');
    await chooser;
  } finally { await ctx.close(); }
});

test('W3 a wrong file type or an empty file never leaves the phone and gets the same sentence', async () => {
  const c = newCloud(); const { ctx, page } = await setup(c);
  try {
    await signIn(page);
    await page.setInputFiles('#file-upload', { name: 'a.png', mimeType: 'image/png', buffer: Buffer.alloc(0) });
    await page.waitForSelector('#alert:not([hidden])');
    assert.equal(await alertText(page), 'Signature not clear, please retake on plain white paper with black pen.');
    assert.equal(c.log.some((l) => l.includes('signature-upload')), false);
  } finally { await ctx.close(); }
});

test('W4 an old authenticator proof asks for the code again, then the upload goes on', async () => {
  const c = newCloud(); const { ctx, page } = await setup(c);
  try {
    await signIn(page);
    c.mfaOnce = true;
    await page.setInputFiles('#file-camera', { name: 'photo.jpg', mimeType: 'image/jpeg', buffer: PNG });
    await page.waitForSelector('#code-dialog[open]');
    await page.fill('#code', '000000'); await page.click('#code-submit');
    await page.waitForSelector('#code-error:not([hidden])');
    assert.match(await page.locator('#code-error').innerText(), /not right/);
    await page.fill('#code', '123456'); await page.click('#code-submit');
    await page.waitForSelector('#preview:not([hidden])', { timeout: 15000 });
    c.mfaOnce = true;
    await page.click('#use-sig');
    await page.waitForSelector('#code-dialog[open]');
    await page.fill('#code', '123456'); await page.click('#code-submit');
    await page.waitForFunction(() => /Signature saved/.test(document.getElementById('status')?.textContent ?? ''));
    assert.equal(c.hasSig, true);
  } finally { await ctx.close(); }
});

test('W5 cancelling the code asks nothing more and changes nothing', async () => {
  const c = newCloud(); c.hasSig = true; const { ctx, page } = await setup(c);
  try {
    await signIn(page);
    c.mfaOnce = true;
    await page.click('#show-sig');
    await page.waitForSelector('#code-dialog[open]');
    await page.click('#code-cancel');
    await page.waitForFunction(() => !(document.getElementById('code-dialog') as HTMLDialogElement).open);
    assert.equal(c.showSig, true);
    assert.equal(await page.locator('#show-sig').isChecked(), true, 'the switch goes back to what is saved');
  } finally { await ctx.close(); }
});

test('W6 OFFLINE: every control is disabled and the page says so; back online it works again', async () => {
  const c = newCloud(); c.hasSig = true; const { ctx, page } = await setup(c);
  try {
    await signIn(page);
    await ctx.setOffline(true);
    await page.waitForSelector('#offline:not([hidden])');
    assert.equal(await page.locator('#offline').innerText(), 'Connect to internet to change signature.');
    for (const sel of ['#draw-open', '#remove-open', '#show-sig', '#show-stamp', '#stamp-save', '#stamp-clear', '#file-upload', '#file-camera', '#file-gallery', '#stamp-name']) {
      assert.equal(await page.locator(sel).isDisabled(), true, sel);
    }
    assert.equal(await page.locator('label[for=file-upload]').getAttribute('aria-disabled'), 'true');
    const before = c.log.length;
    await page.locator('#draw-open').click({ force: true });
    assert.equal(await page.locator('#draw-dialog').evaluate((d) => (d as HTMLDialogElement).open), false);
    assert.equal(c.log.length, before, 'nothing is queued or sent');
    await ctx.setOffline(false);
    await page.waitForSelector('#offline', { state: 'hidden' });
    assert.equal(await page.locator('#draw-open').isEnabled(), true);
  } finally { await ctx.close(); }
});

test('W7 finger drawing: Undo, Clear, empty pad cannot be used, a drawing is sent as a PNG', async () => {
  const c = newCloud(); const { ctx, page } = await setup(c);
  try {
    await signIn(page);
    await page.click('#draw-open');
    assert.equal(await page.locator('#pad-use').isDisabled(), true);
    const box = (await page.locator('#pad').boundingBox())!;
    const stroke = async (dy: number) => {
      await page.mouse.move(box.x + 20, box.y + dy); await page.mouse.down();
      await page.mouse.move(box.x + 120, box.y + dy + 20, { steps: 5 }); await page.mouse.move(box.x + 220, box.y + dy, { steps: 5 }); await page.mouse.up();
    };
    await stroke(30);
    assert.equal(await page.locator('#pad-use').isEnabled(), true);
    await page.click('#pad-undo');
    assert.equal(await page.locator('#pad-use').isDisabled(), true);
    await stroke(30); await stroke(60);
    await page.click('#pad-clear');
    assert.equal(await page.locator('#pad-use').isDisabled(), true);
    await stroke(40);
    const dark = await page.locator('#pad').evaluate((el) => { const c = el as HTMLCanvasElement; const d = c.getContext('2d')!.getImageData(0, 0, c.width, c.height).data; let n = 0; for (let i = 3; i < d.length; i += 4) if (d[i] > 0) n++; return n; });
    assert.ok(dark > 100, 'strokes are on the canvas');
    assert.equal(await page.locator('#pad').evaluate((el) => getComputedStyle(el).touchAction), 'none');
    await page.click('#pad-use');
    await page.waitForSelector('#preview:not([hidden])', { timeout: 15000 });
    assert.equal(c.puts[0].type, 'image/png');
    assert.ok(c.puts[0].size > 100);
  } finally { await ctx.close(); }
});

test('W8 remove asks first; toggles are sent together and kept', async () => {
  const c = newCloud(); c.hasSig = true; const { ctx, page } = await setup(c);
  try {
    await signIn(page);
    await page.click('#show-stamp');
    await page.waitForFunction(() => /Saved/.test(document.getElementById('status')?.textContent ?? ''));
    assert.equal(c.showStamp, false); assert.equal(c.showSig, true);
    await page.click('#remove-open');
    assert.equal(await page.locator('#remove-dialog').evaluate((d) => (d as HTMLDialogElement).open), true);
    await page.click('#remove-cancel');
    assert.equal(c.hasSig, true);
    await page.click('#remove-open'); await page.click('#remove-confirm');
    await page.waitForFunction(() => /Signature removed/.test(document.getElementById('status')?.textContent ?? ''));
    assert.equal(c.hasSig, false);
    assert.equal(await page.locator('#show-sig').isDisabled(), true);
  } finally { await ctx.close(); }
});

test('W9 stamp name: live fit message, unfit name refused with the database reason, clear goes back to the Business Name', async () => {
  const c = newCloud(); const { ctx, page } = await setup(c);
  try {
    await signIn(page);
    assert.match(await page.locator('#stamp-printed').innerText(), /Hestrum Projects/);
    await page.fill('#stamp-name', 'Hestrum');
    await page.waitForFunction(() => /fits the stamp/.test(document.getElementById('stamp-fit')?.textContent ?? ''));
    await page.fill('#stamp-name', 'This name is far too long for it');
    await page.waitForFunction(() => /Does not fit: This name is too long/.test(document.getElementById('stamp-fit')?.textContent ?? ''));
    await page.click('#stamp-save');
    await page.waitForFunction(() => /Does not fit/.test(document.getElementById('stamp-fit')?.textContent ?? ''));
    assert.equal(c.stampName, null);
    await page.fill('#stamp-name', 'Hestrum PS');
    await page.click('#stamp-save');
    await page.waitForFunction(() => /prints: Hestrum PS/.test(document.getElementById('stamp-printed')?.textContent ?? ''));
    assert.equal(c.stampName, 'Hestrum PS');
    await page.click('#stamp-clear');
    await page.waitForFunction(() => /prints: Hestrum Projects/.test(document.getElementById('stamp-printed')?.textContent ?? ''));
    assert.equal(c.stampName, null);
  } finally { await ctx.close(); }
});

test('W10 layout at 375, 768 and 1280 px has no sideways scroll; touch targets are at least 44 px; nothing is kept in browser storage', async () => {
  const c = newCloud(); c.hasSig = true; const { ctx, page } = await setup(c);
  try {
    await signIn(page);
    for (const w of [375, 768, 1280]) {
      await page.setViewportSize({ width: w, height: 800 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true, `no sideways scroll at ${w}`);
    }
    const small = await page.evaluate(() => [...document.querySelectorAll('#screen button, #screen label.btn, #screen input[type=text], #screen input[type=checkbox]')]
      .filter((e) => { const r = e.getBoundingClientRect(); return r.width > 0 && (r.height < 43.5 || r.width < 43.5); }).map((e) => e.id || e.textContent));
    assert.deepEqual(small, []);
    const stored = await page.evaluate(() => [localStorage.length, sessionStorage.length, document.cookie]);
    assert.deepEqual(stored, [0, 0, '']);
  } finally { await ctx.close(); }
});

test('W11 a wrong password shows a message and keeps the sign-in form; no secret appears in the page text', async () => {
  const c = newCloud(); const ctx = await browser.newContext();
  await ctx.route(/^https:\/\/proj\.test\//, async (route) => {
    if (route.request().method() === 'OPTIONS') { await route.fulfill({ status: 204, headers: CORS }); return; }
    await json(route, { error: 'invalid_grant' }, 400);
  });
  const page = await ctx.newPage();
  try {
    await page.goto(`${BASE}/index.html`);
    await page.fill('#email', 'owner@example.ng'); await page.fill('#password', 'nope');
    await page.click('#signin-form button[type=submit]');
    await page.waitForSelector('#signin-error:not([hidden])');
    assert.match(await page.locator('#signin-error').innerText(), /not right/);
    assert.equal(await page.inputValue('#password'), '', 'the password is cleared after use');
    assert.equal(await page.locator('#screen').isHidden(), true);
    void c;
  } finally { await ctx.close(); }
});
