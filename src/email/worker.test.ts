// Tests for the email sender: unit tests with fakes, then integration tests that run the real worker against the real migrations
// (PGlite), connected as the least-privilege `email_worker` role. Expected values are literals, never read back from the code under test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { PGlite } from '@electric-sql/pglite';
import { processBatch, tick, validAddress, cleanSubject, cleanError, staticDirectory, BATCH_SIZE, SEND_TIMEOUT_MS, MARK_SENT_TRIES, MAX_ROUNDS } from './worker.ts';
import type { Deps, Directory, Logger, Mail, Mailer, OutboxMessage, Store } from './worker.ts';
import { parseClaim, pgStore } from './db.ts';
import type { SqlClient } from './db.ts';

const msg = (id: number, over: Partial<OutboxMessage> = {}): OutboxMessage => ({ id, attempt: 1, recipient: 'owner', subject: `Subject ${id}`, body: `Body ${id}`, ...over });
const OWNER_ADDRESS = 'owner@example.com';

function memoryLogger() {
  const events: { level: string; event: string; data: Record<string, unknown> }[] = [];
  const logger: Logger = { info: (event, data) => events.push({ level: 'info', event, data }), error: (event, data) => events.push({ level: 'error', event, data }) };
  return { logger, events };
}

function fakeMailer(script: (mail: Mail, signal: AbortSignal, n: number) => Promise<{ providerRef: string | null }> = async (_m, _s, n) => ({ providerRef: `ref-${n}` })) {
  const calls: Mail[] = [];
  const signals: AbortSignal[] = [];
  const mailer: Mailer = { send: (mail, signal) => { calls.push(mail); signals.push(signal); return script(mail, signal, calls.length); } };
  return { mailer, calls, signals };
}

function fakeStore(batches: OutboxMessage[][], over: Partial<Store> = {}) {
  const log: string[] = [];
  const sent: [number, number, string | null][] = [];
  const failed: [number, number, string][] = [];
  const queue = [...batches];
  const store: Store = {
    queueOwnerAlertEmails: async () => { log.push('alerts'); return 0; },
    queueSubscriptionReminders: async () => { log.push('reminders'); return 0; },
    claim: async (limit) => { log.push(`claim:${limit}`); return queue.shift() ?? []; },
    markSent: async (id, attempt, ref) => { sent.push([id, attempt, ref]); },
    markFailed: async (id, attempt, error) => { failed.push([id, attempt, error]); return 'queued'; },
    ...over,
  };
  return { store, log, sent, failed };
}

const deps = (store: Store, mailer: Mailer, directory: Directory = staticDirectory(OWNER_ADDRESS), extra: Partial<Deps> = {}): Deps & { events: ReturnType<typeof memoryLogger>['events'] } => {
  const { logger, events } = memoryLogger();
  return { store, mailer, directory, logger, sleep: async () => {}, ...extra, events };
};

// ---------------------------------------------------------------- pure helpers
test('H1 addresses: one plain address only; injection, lists and display names are refused', () => {
  for (const ok of ['owner@example.com', 'a.b+tag@sub.example.co.ng', 'x@y.zz']) assert.equal(validAddress(ok), true, ok);
  for (const bad of ['', 'owner', 'owner@', '@example.com', 'owner@example', 'a b@example.com', 'a@b.com, c@d.com', 'a@b.com;c@d.com', '"Ngozi" <a@b.com>', '<a@b.com>',
    'a@b.com\r\nBcc: x@y.zz', 'a@b.com\nBcc: x@y.zz', 'a@@b.com', '.a@b.com', 'a.@b.com', 'a@.b.com', 'a@b..com', 'a@b.com.', 'a@b.c', `${'x'.repeat(65)}@example.com`, `a@${'x'.repeat(250)}.com`]) {
    assert.equal(validAddress(bad), false, JSON.stringify(bad));
  }
});

test('H2 subject and error text lose every line break and control character; errors are cut to 300', () => {
  assert.equal(cleanSubject('Hello\r\nBcc: x@y.zz'), 'Hello Bcc: x@y.zz');
  assert.equal(cleanSubject('  a\u0000b\u2028c\t d  '), 'a b c d');
  assert.equal(cleanError(new Error('boom\r\nsecret: key')), 'boom secret: key');
  assert.equal(cleanError('plain'), 'plain');
  assert.equal(cleanError(new Error('   ')), 'SEND_FAILED');
  assert.equal(cleanError(new Error('x'.repeat(1000))).length, 300);
  assert.equal(staticDirectory('  a@b.co  ').ownerAddress !== undefined, true);
});

test('H3 the constants match the database lease: a full batch cannot outlive the 5 minute lease', () => {
  assert.equal(BATCH_SIZE, 10);
  assert.equal(SEND_TIMEOUT_MS, 20_000);
  assert.equal(MARK_SENT_TRIES, 3);
  assert.equal(MAX_ROUNDS, 5);
  assert.ok(BATCH_SIZE * SEND_TIMEOUT_MS < 5 * 60 * 1000);
});

// ---------------------------------------------------------------- unit: the batch
test('U1 happy path: every message is sent once with the checked address, a clean subject and a fixed idempotency key, then marked sent', async () => {
  const s = fakeStore([[msg(7), msg(9, { attempt: 3, subject: 'Hi\r\nBcc: evil@x.zz' })]]);
  const m = fakeMailer();
  const r = await processBatch(deps(s.store, m.mailer));
  assert.deepEqual(m.calls, [
    { to: OWNER_ADDRESS, subject: 'Subject 7', text: 'Body 7', idempotencyKey: 'email-outbox-7' },
    { to: OWNER_ADDRESS, subject: 'Hi Bcc: evil@x.zz', text: 'Body 9', idempotencyKey: 'email-outbox-9' },
  ]);
  assert.deepEqual(s.sent, [[7, 1, 'ref-1'], [9, 3, 'ref-2']]);
  assert.deepEqual(s.failed, []);
  assert.deepEqual(r, { claimed: 2, sent: 2, retried: 0, gaveUp: 0, markSentFailed: 0, leaseLost: 0, recordFailed: 0 });
});

test('U2 a failing message is marked failed with a one-line error and the next message is still sent', async () => {
  const s = fakeStore([[msg(1), msg(2), msg(3)]]);
  const m = fakeMailer(async (_mail, _sig, n) => { if (n === 2) throw new Error('provider said no\r\nAuthorization: Bearer abc'); return { providerRef: null }; });
  const r = await processBatch(deps(s.store, m.mailer));
  assert.deepEqual(s.sent, [[1, 1, null], [3, 1, null]]);
  assert.deepEqual(s.failed, [[2, 1, 'provider said no Authorization: Bearer abc']]);
  assert.deepEqual([r.sent, r.retried, r.gaveUp], [2, 1, 0]);
});

test('U3 the database decides when to give up: a "failed" answer is counted as given up', async () => {
  const s = fakeStore([[msg(4, { attempt: 5 })]], { markFailed: async () => 'failed' });
  const m = fakeMailer(async () => { throw new Error('down'); });
  const r = await processBatch(deps(s.store, m.mailer));
  assert.deepEqual([r.sent, r.retried, r.gaveUp], [0, 0, 1]);
});

test('U4 a message that never gets an answer is failed as SEND_TIMEOUT, its send is aborted, and the batch carries on', async () => {
  const s = fakeStore([[msg(1), msg(2)]]);
  const m = fakeMailer((_mail, _sig, n) => (n === 1 ? new Promise(() => {}) : Promise.resolve({ providerRef: 'ok' })));
  const r = await processBatch(deps(s.store, m.mailer, undefined, { sendTimeoutMs: 20 }));
  assert.deepEqual(s.failed, [[1, 1, 'SEND_TIMEOUT']]);
  assert.deepEqual(s.sent, [[2, 1, 'ok']]);
  assert.equal(m.signals[0].aborted, true);
  assert.equal(m.signals[1].aborted, false);
  assert.deepEqual([r.sent, r.retried], [1, 1]);
});

test('U5 a send that fails after the timeout does not crash the program', async () => {
  const s = fakeStore([[msg(1)]]);
  const m = fakeMailer(() => new Promise((_resolve, reject) => setTimeout(() => reject(new Error('late failure')), 60)));
  await processBatch(deps(s.store, m.mailer, undefined, { sendTimeoutMs: 10 }));
  await new Promise((r) => setTimeout(r, 120));                                    // the late rejection arrives here; the test run must stay alive
  assert.deepEqual(s.failed, [[1, 1, 'SEND_TIMEOUT']]);
});

test('U6 the Owner address is looked up once per batch and only when there is something to send', async () => {
  let lookups = 0;
  const directory: Directory = { ownerAddress: async () => { lookups++; return OWNER_ADDRESS; } };
  const m = fakeMailer();
  await processBatch(deps(fakeStore([[]]).store, m.mailer, directory));
  assert.equal(lookups, 0);
  await processBatch(deps(fakeStore([[msg(1), msg(2), msg(3)]]).store, m.mailer, directory));
  assert.equal(lookups, 1);
  assert.equal(m.calls.length, 3);
});

test('U7 no address, a bad address, or a failed lookup: nothing is sent and every message is failed with the reason', async () => {
  const cases: [string, Directory, string][] = [
    ['missing', { ownerAddress: async () => null }, 'OWNER_ADDRESS_MISSING'],
    ['blank', staticDirectory('   '), 'OWNER_ADDRESS_MISSING'],
    ['undefined', staticDirectory(undefined), 'OWNER_ADDRESS_MISSING'],
    ['invalid', { ownerAddress: async () => 'not an address' }, 'OWNER_ADDRESS_INVALID'],
    ['header injection', { ownerAddress: async () => 'a@b.com\r\nBcc: evil@x.zz' }, 'OWNER_ADDRESS_INVALID'],
    ['lookup error', { ownerAddress: async () => { throw new Error('auth service down'); } }, 'OWNER_ADDRESS_LOOKUP_FAILED'],
  ];
  for (const [name, directory, reason] of cases) {
    const s = fakeStore([[msg(1), msg(2)]]);
    const m = fakeMailer();
    const r = await processBatch(deps(s.store, m.mailer, directory));
    assert.equal(m.calls.length, 0, name);
    assert.deepEqual(s.failed, [[1, 1, reason], [2, 1, reason]], name);
    assert.deepEqual([r.sent, r.retried], [0, 2], name);
  }
});

test('U8 once the provider accepted a message it is never marked failed: recording "sent" is retried 3 times with pauses, then reported loudly', async () => {
  const pauses: number[] = [];
  let tries = 0;
  const s = fakeStore([[msg(5)]], { markSent: async () => { tries++; throw new Error('database unreachable'); } });
  const m = fakeMailer();
  const d = deps(s.store, m.mailer, undefined, { sleep: async (ms) => { pauses.push(ms); } });
  const r = await processBatch(d);
  assert.equal(m.calls.length, 1);
  assert.equal(tries, 3);
  assert.deepEqual(pauses, [250, 1000]);
  assert.deepEqual(s.failed, []);
  assert.deepEqual([r.sent, r.markSentFailed, r.leaseLost], [0, 1, 0]);
  const alarm = d.events.find((e) => e.event === 'SENT_BUT_NOT_RECORDED');
  assert.deepEqual(alarm?.data, { id: 5, attempt: 1, idempotencyKey: 'email-outbox-5' });
});

test('U9 recording "sent" succeeds on a later try: counted as sent, not double-sent', async () => {
  let tries = 0;
  const s = fakeStore([[msg(5)]], { markSent: async () => { tries++; if (tries < 3) throw new Error('blip'); } });
  const m = fakeMailer();
  const r = await processBatch(deps(s.store, m.mailer));
  assert.deepEqual([m.calls.length, tries, r.sent, r.markSentFailed], [1, 3, 1, 0]);
});

test('U10 a lost lease while recording is not retried and not marked failed; it does not hide a later real failure in the same batch', async () => {
  const s = fakeStore([[msg(1), msg(2)]], { markSent: async (id) => { throw new Error(id === 1 ? 'EMAIL_LEASE_LOST' : 'database unreachable'); } });
  const m = fakeMailer();
  const d = deps(s.store, m.mailer);
  const r = await processBatch(d);
  assert.deepEqual([r.leaseLost, r.markSentFailed, r.sent], [1, 1, 0]);
  assert.deepEqual(s.failed, []);
  assert.deepEqual(d.events.filter((e) => e.event === 'SENT_BUT_NOT_RECORDED').map((e) => e.data.id), [2]);
});

test('U11 a failure while recording a failure is logged and counted; the batch continues', async () => {
  const s = fakeStore([[msg(1), msg(2)]], { markFailed: async (id) => { if (id === 1) throw new Error('database unreachable'); throw new Error('EMAIL_LEASE_LOST'); } });
  const m = fakeMailer(async () => { throw new Error('down'); });
  const r = await processBatch(deps(s.store, m.mailer));
  assert.deepEqual([r.recordFailed, r.leaseLost, r.retried], [1, 1, 0]);
});

test('U12 logs carry ids and outcomes only, never an address, subject or body', async () => {
  const s = fakeStore([[msg(1, { subject: 'Secret subject', body: 'Account ****1234 secret body' }), msg(2)]]);
  const m = fakeMailer(async (_mail, _sig, n) => { if (n === 2) throw new Error('rejected'); return { providerRef: 'r' }; });
  const d = deps(s.store, m.mailer);
  await processBatch(d);
  const text = JSON.stringify(d.events);
  for (const forbidden of [OWNER_ADDRESS, 'Secret subject', '****1234', 'secret body']) assert.ok(!text.includes(forbidden), forbidden);
  assert.ok(d.events.length >= 2);
});

// ---------------------------------------------------------------- unit: the whole job
test('U13 tick queues alerts and reminders first, then sends in rounds until the queue is empty', async () => {
  const s = fakeStore([[msg(1), msg(2)], [msg(3), msg(4)], [msg(5)]], {
    queueOwnerAlertEmails: async () => 2, queueSubscriptionReminders: async () => 1,
  });
  const m = fakeMailer();
  const r = await tick(deps(s.store, m.mailer), { batchSize: 2 });
  assert.equal(r.ok, true);
  assert.deepEqual([r.queuedAlerts, r.queuedReminders, r.rounds, r.claimed, r.sent], [2, 1, 3, 5, 5]);
  assert.equal(m.calls.length, 5);
  assert.deepEqual(s.log.filter((x) => x.startsWith('claim')), ['claim:2', 'claim:2', 'claim:2']);   // the batch size asked for is the batch size claimed
});

test('U14 tick stops at the round limit, and an empty queue costs exactly one round and never looks up the address', async () => {
  const endless = fakeStore([[msg(1), msg(2)], [msg(3), msg(4)], [msg(5), msg(6)]]);
  const r = await tick(deps(endless.store, fakeMailer().mailer), { batchSize: 2, maxRounds: 2 });
  assert.deepEqual([r.rounds, r.sent], [2, 4]);
  let lookups = 0;
  const empty = fakeStore([]);
  const e = await tick(deps(empty.store, fakeMailer().mailer, { ownerAddress: async () => { lookups++; return OWNER_ADDRESS; } }));
  assert.deepEqual([e.ok, e.rounds, e.claimed, e.sent, lookups], [true, 1, 0, 0, 0]);
  assert.deepEqual(empty.log, ['alerts', 'reminders', `claim:${BATCH_SIZE}`]);
});

test('U15 a problem queueing one kind of email does not stop the other kind or the sending; the run is reported as not ok', async () => {
  const s = fakeStore([[msg(1)]], { queueOwnerAlertEmails: async () => { throw new Error('boom'); } });
  const m = fakeMailer();
  const d = deps(s.store, m.mailer);
  const r = await tick(d);
  assert.deepEqual([r.ok, r.errors, r.sent, s.log.includes('reminders')], [false, ['QUEUE_ALERTS_FAILED'], 1, true]);
  const s2 = fakeStore([], { queueSubscriptionReminders: async () => { throw new Error('boom'); } });
  const r2 = await tick(deps(s2.store, fakeMailer().mailer));
  assert.deepEqual([r2.ok, r2.errors, s2.log.includes('alerts')], [false, ['QUEUE_REMINDERS_FAILED'], true]);
});

test('U16 a failure to claim is thrown so the scheduler sees the run fail; a sent-but-unrecorded message makes the run not ok', async () => {
  const s = fakeStore([], { claim: async () => { throw new Error('database unreachable'); } });
  await assert.rejects(() => tick(deps(s.store, fakeMailer().mailer)), /database unreachable/);
  const s2 = fakeStore([[msg(1)]], { markSent: async () => { throw new Error('database unreachable'); } });
  const r = await tick(deps(s2.store, fakeMailer().mailer));
  assert.deepEqual([r.ok, r.markSentFailed], [false, 1]);
  // A failure that could not even be recorded also makes the run not ok.
  const s3 = fakeStore([[msg(1)]], { markFailed: async () => { throw new Error('database unreachable'); } });
  const r3 = await tick(deps(s3.store, fakeMailer(async () => { throw new Error('down'); }).mailer));
  assert.deepEqual([r3.ok, r3.recordFailed, r3.markSentFailed], [false, 1, 0]);
});

// ---------------------------------------------------------------- unit: the database adapter
test('A1 the adapter accepts only well-formed claims', () => {
  const good = { id: 3, attempt: 2, recipient: 'owner', subject: 'S', body: 'B' };
  assert.deepEqual(parseClaim([good]), [{ id: 3, attempt: 2, recipient: 'owner', subject: 'S', body: 'B' }]);
  assert.deepEqual(parseClaim([]), []);
  const bad: unknown[] = [null, 'x', {}, [null], [{ ...good, id: 0 }], [{ ...good, id: '3' }], [{ ...good, id: 1.5 }], [{ ...good, attempt: 0 }], [{ ...good, attempt: 6 }],
    [{ ...good, recipient: 'someone@else.com' }], [{ ...good, subject: '' }], [{ ...good, subject: '  ' }], [{ ...good, body: '' }], [{ ...good, body: 7 }], [{ ...good, subject: null }]];
  for (const b of bad) assert.throws(() => parseClaim(b), /CLAIM_/, JSON.stringify(b));
});

test('A2 the adapter checks limits before asking the database, reads counts that arrive as text, and rejects odd answers', async () => {
  const sql: string[] = [];
  const answer: { rows: Record<string, unknown>[] } = { rows: [{ n: '3' }] };
  const client: SqlClient = { query: async (text) => { sql.push(text); return answer; } };
  const store = pgStore(client);
  assert.equal(await store.queueOwnerAlertEmails(), 3);
  answer.rows = [{ n: 0 }];
  assert.equal(await store.queueSubscriptionReminders(), 0);
  for (const limit of [0, -1, 51, 1.5, Number.NaN]) await assert.rejects(() => store.claim(limit), /LIMIT_INVALID/);
  assert.equal(sql.length, 2);                                                       // the invalid limits never reached the database
  for (const odd of [[], [{ n: null }], [{ n: -1 }], [{ n: 'x' }], [{ n: 1.5 }]]) { answer.rows = odd as Record<string, unknown>[]; await assert.rejects(() => store.queueOwnerAlertEmails(), /_RESULT_INVALID/); }
  answer.rows = [{ r: 'weird' }];
  await assert.rejects(() => store.markFailed(1, 1, 'x'), /MARK_FAILED_RESULT_INVALID/);
  answer.rows = [];
  await assert.rejects(() => store.claim(10), /CLAIM_RESULT_INVALID/);
});

// ---------------------------------------------------------------- integration: the real worker against the real migrations
const OWNER = '00000000-0000-0000-0000-0000000000a1';
const db = new PGlite();
await db.exec(`
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
  create role anon nologin; create role authenticated nologin;
  grant usage on schema auth to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
  insert into auth.users(id) values ('${OWNER}');
`);
for (const f of fs.readdirSync(new URL('../../db/migrations/', import.meta.url)).sort()) {
  await db.exec(fs.readFileSync(new URL(`../../db/migrations/${f}`, import.meta.url), 'utf8'));
}
await db.exec(`
  insert into commercial_config(trial_days, grace_days, reminder_days, price_notice_days) values (14, 7, '{30,7,1}', 30);
  insert into plan_prices(effective_from, annual_fee_kobo) values ('2000-01-01', 100000000);
  insert into profiles(user_id, full_name, role, role_id) values ('${OWNER}', 'Ngozi Eze', 'owner', (select id from roles where is_owner));
`);
const q = async (sql: string, params?: unknown[]) => (await db.query(sql, params)).rows as Record<string, any>[];
const workerClient: SqlClient = {
  async query(text, params) {
    await db.exec('set role email_worker');
    try { return { rows: (await db.query(text, params)).rows as Record<string, unknown>[] }; } finally { await db.exec('reset role'); }
  },
};
const FAR = '2099-01-01T00:00:00Z';
const setSub = (periodEnd: string) => db.exec(`delete from subscription; insert into subscription(plan, current_period_end) values ('annual', '${periodEnd}')`);
const reset = async () => {
  await db.exec('set session_replication_role = replica');
  await db.exec('delete from email_outbox; delete from owner_alerts');
  await db.exec('set session_replication_role = origin');
  await setSub(FAR);
};
const addAlert = () => db.exec(`insert into owner_alerts(kind, payload) values ('RENDER_STUCK', '{"job_id": 7, "document_id": null, "document_number": "INV-2027-0042", "status": "running", "attempts": 3, "last_error": "timeout"}')`);
const realDeps = (mailer: Mailer): Deps & { events: ReturnType<typeof memoryLogger>['events'] } => deps(pgStore(workerClient), mailer);
const outbox = async () => q('select * from email_outbox order by id');

test('I1 an owner alert becomes exactly one email: sent, recorded with the provider reference, alert stamped; a second run sends nothing', async () => {
  await reset();
  await addAlert();
  const m = fakeMailer();
  const r = await tick(realDeps(m.mailer));
  assert.equal(r.ok, true);
  assert.deepEqual([r.queuedAlerts, r.queuedReminders, r.claimed, r.sent], [1, 0, 1, 1]);
  const rows = await outbox();
  assert.equal(rows.length, 1);
  assert.deepEqual([rows[0].status, rows[0].attempts, rows[0].provider_ref, rows[0].kind, rows[0].last_error], ['sent', 1, 'ref-1', 'OWNER_ALERT', null]);
  assert.equal(m.calls.length, 1);
  assert.deepEqual([m.calls[0].to, m.calls[0].idempotencyKey], [OWNER_ADDRESS, `email-outbox-${rows[0].id}`]);
  assert.ok(m.calls[0].subject.length > 0 && m.calls[0].text.length > 0);
  assert.ok(m.calls[0].text.includes('INV-2027-0042'));
  assert.ok(!/undefined|\bnull\b/.test(m.calls[0].subject + m.calls[0].text));
  assert.notEqual((await q('select emailed_at from owner_alerts'))[0].emailed_at, null);
  const again = await tick(realDeps(m.mailer));
  assert.deepEqual([again.queuedAlerts, again.claimed, again.sent], [0, 0, 0]);
  assert.equal(m.calls.length, 1);
});

test('I2 a provider that is always down: the 1, 5, 15 and 60 minute ladder, five tries in all, then given up with an in-app alert and no email about it', async () => {
  await reset();
  await addAlert();
  const m = fakeMailer(async () => { throw new Error('provider down\r\nAuthorization: secret'); });
  const expectedDelay = [60, 300, 900, 3600];
  for (let attempt = 1; attempt <= 5; attempt++) {
    if (attempt > 1) await db.exec(`update email_outbox set run_after = now() - interval '1 second'`);
    const r = await tick(realDeps(m.mailer));
    assert.deepEqual([r.claimed, r.sent, r.retried, r.gaveUp], attempt < 5 ? [1, 0, 1, 0] : [1, 0, 0, 1], `attempt ${attempt}`);
    const row = (await outbox())[0];
    assert.equal(row.attempts, attempt);
    assert.equal(row.last_error, 'provider down Authorization: secret');
    if (attempt < 5) {
      assert.equal(row.status, 'queued');
      const wait = (await q('select extract(epoch from (run_after - now()))::int as s from email_outbox'))[0].s;
      assert.ok(Math.abs(wait - expectedDelay[attempt - 1]) <= 10, `attempt ${attempt} waits ${wait}s`);
      const nothing = await tick(realDeps(m.mailer));                                // not due yet: nothing is claimed
      assert.equal(nothing.claimed, 0);
    }
  }
  assert.equal(m.calls.length, 5);
  assert.deepEqual(new Set(m.calls.map((c) => c.idempotencyKey)).size, 1);           // the same key every time: the provider can drop duplicates
  const row = (await outbox())[0];
  assert.deepEqual([row.status, row.attempts], ['failed', 5]);
  const alerts = await q("select payload from owner_alerts where kind = 'EMAIL_FAILED'");
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].payload.email_id, row.id);
  await tick(realDeps(m.mailer));
  assert.equal((await outbox()).length, 1);                                          // the failure alert is never emailed
  assert.equal(m.calls.length, 5);
});

test('I3 a subscription reminder is queued and sent once, and not again on the next run', async () => {
  await reset();
  await setSub(new Date(Date.now() + 6 * 864e5).toISOString());
  const m = fakeMailer();
  const r = await tick(realDeps(m.mailer));
  assert.deepEqual([r.queuedReminders, r.sent], [1, 1]);
  const rows = await outbox();
  assert.deepEqual([rows.length, rows[0].kind, rows[0].status], [1, 'SUBSCRIPTION_REMINDER', 'sent']);
  assert.match(String(rows[0].dedupe_key), /^SUBREM:/);
  const again = await tick(realDeps(m.mailer));
  assert.deepEqual([again.queuedReminders, again.claimed, again.sent], [0, 0, 0]);
  assert.equal(m.calls.length, 1);
  await setSub(FAR);
});

test('I4 a crash after claiming: the message waits out its lease, then is sent with the same idempotency key, as attempt 2', async () => {
  await reset();
  await addAlert();
  const store = pgStore(workerClient);
  await store.queueOwnerAlertEmails();
  const crashed = await store.claim(10);                                             // a worker takes it and dies before sending
  assert.deepEqual([crashed.length, crashed[0].attempt], [1, 1]);
  const m = fakeMailer();
  const early = await tick(realDeps(m.mailer));
  assert.deepEqual([early.claimed, m.calls.length], [0, 0]);                         // still leased
  await db.exec(`update email_outbox set locked_until = now() - interval '1 second'`);
  const later = await tick(realDeps(m.mailer));
  assert.deepEqual([later.claimed, later.sent], [1, 1]);
  const row = (await outbox())[0];
  assert.deepEqual([row.status, row.attempts], ['sent', 2]);
  assert.equal(m.calls[0].idempotencyKey, `email-outbox-${crashed[0].id}`);
});

test('I5 another worker takes over while a send is in flight: recording is refused, nothing is marked failed, the row stays with the new owner', async () => {
  await reset();
  await addAlert();
  const store = pgStore(workerClient);
  const m = fakeMailer(async () => {
    await db.exec(`update email_outbox set locked_until = now() - interval '1 second'`);   // our lease runs out during the send
    await store.claim(10);                                                                  // a second worker claims it: attempt 2
    return { providerRef: 'slow-ref' };
  });
  const d = realDeps(m.mailer);
  const r = await tick(d);
  assert.deepEqual([r.sent, r.leaseLost, r.markSentFailed, r.retried, r.ok], [0, 1, 0, 0, true]);
  const row = (await outbox())[0];
  assert.deepEqual([row.status, row.attempts, row.provider_ref], ['sending', 2, null]);
  assert.ok(d.events.some((e) => e.event === 'mark_sent_lease_lost'));
});

test('I6 the sender connects as email_worker and can do nothing else: no direct table reads, no internal functions, no audit writes', async () => {
  for (const sql of ['select * from owner_alerts', 'select * from email_outbox', 'select * from profiles', "select email_give_up(1, 'x')",
    "select write_audit('x', 'y', '{}'::jsonb, '{}'::jsonb)", 'select list_owner_alerts()', "update email_outbox set status = 'sent'"]) {
    await assert.rejects(() => workerClient.query(sql), /permission denied/, sql);
  }
});

test('I7 with nothing queued the run is a quiet success: one round, no mail, no address lookup', async () => {
  await reset();
  let lookups = 0;
  const m = fakeMailer();
  const { logger, events } = memoryLogger();
  const r = await tick({ store: pgStore(workerClient), mailer: m.mailer, logger, sleep: async () => {}, directory: { ownerAddress: async () => { lookups++; return OWNER_ADDRESS; } } });
  assert.deepEqual([r.ok, r.rounds, r.queuedAlerts, r.queuedReminders, r.claimed, r.sent, m.calls.length, lookups], [true, 1, 0, 0, 0, 0, 0, 0]);
  assert.equal(events.at(-1)?.event, 'tick_done');
});

test('I8 no Owner address configured: the message is failed with the reason, retried later, and nothing is sent', async () => {
  await reset();
  await addAlert();
  const m = fakeMailer();
  const r = await tick(deps(pgStore(workerClient), m.mailer, staticDirectory('')));
  assert.deepEqual([r.sent, r.retried, m.calls.length], [0, 1, 0]);
  const row = (await outbox())[0];
  assert.deepEqual([row.status, row.last_error], ['queued', 'OWNER_ADDRESS_MISSING']);
  // Once the address is set the same message goes out on the next due run.
  await db.exec(`update email_outbox set run_after = now() - interval '1 second'`);
  const fixed = await tick(deps(pgStore(workerClient), m.mailer, staticDirectory(OWNER_ADDRESS)));
  assert.deepEqual([fixed.sent, m.calls.length], [1, 1]);
  assert.equal((await outbox())[0].status, 'sent');
});

test('I9 a burst larger than one batch is fully sent in rounds, each message once, in order', async () => {
  await reset();
  for (let i = 0; i < 12; i++) await db.exec(`insert into owner_alerts(kind, payload) values ('RENDER_STUCK', '{"job_id": ${100 + i}, "document_id": null, "document_number": "INV-2027-${String(100 + i).padStart(4, '0')}", "status": "running", "attempts": 3, "last_error": "timeout"}')`);
  const m = fakeMailer();
  const r = await tick(realDeps(m.mailer));
  assert.deepEqual([r.queuedAlerts, r.rounds, r.claimed, r.sent, m.calls.length], [12, 2, 12, 12, 12]);
  assert.equal(new Set(m.calls.map((c) => c.idempotencyKey)).size, 12);
  assert.deepEqual((await outbox()).map((x) => x.status), Array(12).fill('sent'));
  const expectedOrder = (await q('select id from email_outbox order by run_after, id')).map((x) => `email-outbox-${x.id}`);
  assert.deepEqual(m.calls.map((c) => c.idempotencyKey), expectedOrder);
});
