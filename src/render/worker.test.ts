// Tests for the PDF worker's job loop: helpers, unit tests with fakes, adapter checks, then integration tests that run the real loop against
// the real migrations (PGlite), connected as the least-privilege `render_worker` role. Expected values are literals or computed in the test
// from the inputs, never read back from the code under test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { PGlite } from '@electric-sql/pglite';
import { run, processRender, processPreview, sha256, normalizeText, cleanError, checkDrawing, issuedPath, previewPath,
  JOB_TIMEOUT_MS, MAX_PDF_BYTES, MAX_PAGES, LEASE_MARGIN_MS, MAX_JOBS_PER_RUN } from './worker.ts';
import type { Deps, Drawing, Engine, Logger, PreviewJob, RenderJob, Storage, Store } from './worker.ts';
import { pgStore, parseRenderClaim, parsePreviewClaim, parseSweep, LEASE_MS } from './db.ts';
import type { SqlClient } from './db.ts';

const DOC = '11111111-2222-4333-8444-555555555555';
const DOC2 = '66666666-7777-4888-8999-000000000000';
const HASH = 'a'.repeat(64);
const NOW = 1_700_000_000_000;

const pdfOf = (text: string) => new Uint8Array(Buffer.from(`%PDF-1.7\n${text}\n%%EOF`));
const drawingOf = (text = 'INVOICE Item 1', pages = 1): Drawing => ({ pdf: pdfOf(text), pageCount: pages, text });
const renderJob = (over: Partial<RenderJob> = {}): RenderJob => ({ jobId: 7, attempt: 1, reason: 'issue', leaseUntil: NOW + LEASE_MS,
  document: { id: DOC, type: 'invoice', status: 'issued', number: 'INV-2026-0001' }, snapshotHash: HASH, snapshot: { customer: { name: 'Secret Customer Ltd' }, total: '5000000' }, ...over });
const previewJob = (over: Partial<PreviewJob> = {}): PreviewJob => ({ jobId: 9, attempt: 1, documentId: DOC, payload: { type: 'invoice', watermark: 'DRAFT', customer: { name: 'Secret Customer Ltd' } }, ...over });

function memoryLogger() {
  const events: { level: string; event: string; data: Record<string, unknown> }[] = [];
  const logger: Logger = { info: (event, data) => events.push({ level: 'info', event, data }), error: (event, data) => events.push({ level: 'error', event, data }) };
  return { logger, events };
}

function fakeEngine(script: (input: Parameters<Engine['draw']>[0], signal: AbortSignal, n: number) => Promise<Drawing> = async () => drawingOf()) {
  const calls: Parameters<Engine['draw']>[0][] = [];
  const signals: AbortSignal[] = [];
  const engine: Engine = { draw: (input, signal) => { calls.push(input); signals.push(signal); return script(input, signal, calls.length); } };
  return { engine, calls, signals };
}

function fakeStorage(over: Partial<Storage> = {}) {
  const files = new Map<string, Uint8Array>();
  const removed: string[][] = [];
  const storage: Storage = {
    put: async (path, bytes) => { if (files.has(path)) throw new Error('ALREADY_EXISTS'); files.set(path, bytes); },
    remove: async (paths) => { removed.push([...paths]); for (const p of paths) files.delete(p); },
    getSignature: async () => null,
    ...over,
  };
  return { storage, files, removed };
}

type Calls = { complete: Parameters<Store['completeRender']>[0][]; fail: [number, number, string][]; pComplete: Parameters<Store['completePreview']>[0][]; pFail: [number, number, string][] };
function fakeStore(over: Partial<Store> = {}, queue: { render?: RenderJob[]; preview?: PreviewJob[]; sweep?: string[] } = {}) {
  const calls: Calls = { complete: [], fail: [], pComplete: [], pFail: [] };
  const log: string[] = [];
  const renders = [...(queue.render ?? [])];
  const previews = [...(queue.preview ?? [])];
  const store: Store = {
    claimRender: async () => { log.push('claimRender'); return renders.shift() ?? null; },
    completeRender: async (a) => { calls.complete.push(a); return { first: true, verified: true }; },
    failRender: async (id, attempt, error) => { calls.fail.push([id, attempt, error]); return { status: 'queued', retryAt: null }; },
    checkStuck: async () => { log.push('checkStuck'); return 0; },
    claimPreview: async () => { log.push('claimPreview'); return previews.shift() ?? null; },
    completePreview: async (a) => { calls.pComplete.push(a); },
    failPreview: async (id, attempt, error) => { calls.pFail.push([id, attempt, error]); return 'queued'; },
    sweepPreviews: async () => { log.push('sweep'); return queue.sweep ?? []; },
    ...over,
  };
  return { store, calls, log };
}

const mk = (store: Store, engine: Engine, storage: Storage, extra: Partial<Deps> = {}) => {
  const { logger, events } = memoryLogger();
  const pauses: number[] = [];
  const deps: Deps = { store, engine, storage, logger, now: () => NOW, sleep: async (ms) => { pauses.push(ms); }, ...extra };
  return { deps, events, pauses };
};

// ---------------------------------------------------------------- helpers
test('H1 hashes: a known SHA-256 vector, and the extracted text is compared by its words only', () => {
  assert.equal(sha256('abc'), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(sha256(new Uint8Array([97, 98, 99])), 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  assert.equal(normalizeText('  A\n\t B  C D  '), 'A B C D');
  assert.equal(normalizeText('é'), 'é');                                   // composed and decomposed accents compare equal
  assert.equal(sha256(normalizeText('Total  5,000.00')), sha256(normalizeText('Total\n5,000.00')));
  assert.notEqual(sha256(normalizeText('Total 5,000.00')), sha256(normalizeText('Total 5,000.01')));
});

test('H2 error text is one line, never empty, cut to 300', () => {
  assert.equal(cleanError(new Error('boom\r\nsecret: key')), 'boom secret: key');
  assert.equal(cleanError(new Error('  ')), 'RENDER_FAILED');
  assert.equal(cleanError('plain'), 'plain');
  assert.equal(cleanError(new Error('x'.repeat(900))).length, 300);
});

test('H3 a drawing is accepted only if it is a real, bounded PDF with a sane page count', () => {
  checkDrawing(drawingOf());
  const bad: [string, Drawing, string][] = [
    ['empty', { pdf: new Uint8Array(), pageCount: 1, text: 'x' }, 'PDF_INVALID'],
    ['tiny', { pdf: new Uint8Array([37, 80, 68, 70, 45]), pageCount: 1, text: 'x' }, 'PDF_INVALID'],
    ['not a pdf', { pdf: new Uint8Array(Buffer.from('<html>not a pdf</html>')), pageCount: 1, text: 'x' }, 'PDF_INVALID'],
    ['not bytes', { pdf: 'text' as unknown as Uint8Array, pageCount: 1, text: 'x' }, 'PDF_INVALID'],
    ['too large', { pdf: new Uint8Array(MAX_PDF_BYTES + 1).fill(37), pageCount: 1, text: 'x' }, 'PDF_TOO_LARGE'],
    ['zero pages', { ...drawingOf(), pageCount: 0 }, 'PAGE_COUNT_INVALID'],
    ['negative pages', { ...drawingOf(), pageCount: -1 }, 'PAGE_COUNT_INVALID'],
    ['fractional pages', { ...drawingOf(), pageCount: 1.5 }, 'PAGE_COUNT_INVALID'],
    ['too many pages', { ...drawingOf(), pageCount: MAX_PAGES + 1 }, 'PAGE_COUNT_INVALID'],
    ['no text', { ...drawingOf(), text: undefined as unknown as string }, 'PDF_TEXT_INVALID'],
  ];
  for (const [name, d, code] of bad) assert.throws(() => checkDrawing(d), new RegExp(code), name);
  checkDrawing({ pdf: new Uint8Array(MAX_PDF_BYTES).fill(37).map((_, i) => (i < 5 ? '%PDF-'.charCodeAt(i) : 0)), pageCount: MAX_PAGES, text: '' });   // both limits are inclusive
});

test('H4 storage paths match what the database accepts, and the constants fit the 5 minute lease', () => {
  assert.equal(issuedPath(DOC, 7, 2), `pdf/${DOC}/7-2.pdf`);
  assert.equal(previewPath(DOC, 9), `preview/${DOC}/9.pdf`);
  assert.ok(new RegExp(`^pdf/${DOC}/[A-Za-z0-9._-]{1,100}\\.pdf$`).test(issuedPath(DOC, 123456789, 5)));
  assert.equal(JOB_TIMEOUT_MS, 90_000);
  assert.equal(LEASE_MARGIN_MS, 5_000);
  assert.equal(MAX_JOBS_PER_RUN, 20);
  assert.equal(LEASE_MS, 300_000);
  assert.ok(JOB_TIMEOUT_MS + LEASE_MARGIN_MS < LEASE_MS);
});

// ---------------------------------------------------------------- unit: issued documents
test('U1 an issued document: the engine draws the frozen snapshot, the file is stored under its own name, and the hashes come from the real bytes', async () => {
  const s = fakeStore(); const e = fakeEngine(async () => drawingOf('INVOICE\n  Item  1', 3)); const st = fakeStorage();
  const { deps } = mk(s.store, e.engine, st.storage);
  const job = renderJob({ attempt: 2 });
  assert.equal(await processRender(deps, job), 'done');
  assert.deepEqual(e.calls, [{ kind: 'issued', documentType: 'invoice', data: job.snapshot }]);
  const path = `pdf/${DOC}/7-2.pdf`;
  assert.deepEqual([...st.files.keys()], [path]);
  assert.deepEqual(s.calls.complete, [{ jobId: 7, attempt: 2, snapshotHash: HASH, storagePath: path, pageCount: 3,
    pdfSha256: createHash('sha256').update(pdfOf('INVOICE\n  Item  1')).digest('hex'), textSha256: createHash('sha256').update('INVOICE Item 1').digest('hex') }]);
  assert.deepEqual(s.calls.fail, []);
});

test('U2 an engine failure fails the job with a one-line error, stores nothing, and reports retry or failed as the database decides', async () => {
  for (const [answer, outcome] of [['queued', 'retry'], ['failed', 'failed']] as const) {
    const s = fakeStore({ failRender: async (id, a, err) => { s.calls.fail.push([id, a, err]); return { status: answer, retryAt: null }; } });
    const st = fakeStorage();
    const { deps } = mk(s.store, fakeEngine(async () => { throw new Error('chromium crashed\r\nstack: ...'); }).engine, st.storage);
    assert.equal(await processRender(deps, renderJob()), outcome);
    assert.deepEqual(s.calls.fail, [[7, 1, 'chromium crashed stack: ...']]);
    assert.equal(st.files.size, 0);
    assert.deepEqual(s.calls.complete, []);
  }
});

test('U3 an engine that returns rubbish fails the job with the reason and nothing is stored or recorded', async () => {
  const cases: [Drawing, string][] = [
    [{ ...drawingOf(), pdf: new Uint8Array(Buffer.from('<html></html>')) }, 'PDF_INVALID'],
    [{ ...drawingOf(), pageCount: 0 }, 'PAGE_COUNT_INVALID'],
    [{ ...drawingOf(), pageCount: 500 }, 'PAGE_COUNT_INVALID'],
    [{ ...drawingOf(), pdf: new Uint8Array(MAX_PDF_BYTES + 1).fill(37) }, 'PDF_TOO_LARGE'],
  ];
  for (const [d, code] of cases) {
    const s = fakeStore(); const st = fakeStorage();
    await processRender(mk(s.store, fakeEngine(async () => d).engine, st.storage).deps, renderJob());
    assert.deepEqual(s.calls.fail.map((f) => f[2]), [code]);
    assert.equal(st.files.size, 0);
    assert.deepEqual(s.calls.complete, []);
  }
});

test('U4 an engine that never answers is failed as RENDER_TIMEOUT and told to stop; the time limit never exceeds what is left of the lease', async () => {
  const s = fakeStore(); const e = fakeEngine(() => new Promise(() => {}));
  await processRender(mk(s.store, e.engine, fakeStorage().storage, { jobTimeoutMs: 20 }).deps, renderJob());
  assert.deepEqual(s.calls.fail.map((f) => f[2]), ['RENDER_TIMEOUT']);
  assert.equal(e.signals[0].aborted, true);
  // Only 5.05 seconds of lease remain, so with the 5 second margin the engine gets 50 ms even though 90 s is the normal limit.
  const s2 = fakeStore(); const e2 = fakeEngine(() => new Promise(() => {}));
  const started = Date.now();
  await processRender(mk(s2.store, e2.engine, fakeStorage().storage).deps, renderJob({ leaseUntil: NOW + 5_050 }));
  assert.ok(Date.now() - started < 2_000);
  assert.deepEqual(s2.calls.fail.map((f) => f[2]), ['RENDER_TIMEOUT']);
});

test('U5 a drawing that finishes after the lease margin is not stored or recorded; the job is failed as LEASE_EXPIRED', async () => {
  let clock = NOW;
  const s = fakeStore(); const st = fakeStorage();
  const e = fakeEngine(async () => { clock = NOW + LEASE_MS - 1_000; return drawingOf(); });
  const { deps, events } = mk(s.store, e.engine, st.storage, { now: () => clock });
  assert.equal(await processRender(deps, renderJob({ leaseUntil: NOW + LEASE_MS })), 'retry');
  assert.deepEqual(s.calls.fail.map((f) => f[2]), ['LEASE_EXPIRED']);
  assert.equal(st.files.size, 0);
  assert.deepEqual(s.calls.complete, []);
  assert.ok(events.some((x) => x.event === 'render_lease_expired_before_store'));
});

test('U6 a storage failure fails the job and records nothing', async () => {
  const s = fakeStore(); const st = fakeStorage({ put: async () => { throw new Error('bucket unreachable\n'); } });
  await processRender(mk(s.store, fakeEngine().engine, st.storage).deps, renderJob());
  assert.deepEqual(s.calls.fail.map((f) => f[2]), ['STORAGE_FAILED bucket unreachable']);
  assert.deepEqual(s.calls.complete, []);
});

test('U7 another worker took the job over: recording is refused, the stored file is removed, and nothing is marked failed', async () => {
  const s = fakeStore({ completeRender: async () => { throw new Error('JOB_SUPERSEDED'); } }); const st = fakeStorage();
  assert.equal(await processRender(mk(s.store, fakeEngine().engine, st.storage).deps, renderJob()), 'lease_lost');
  assert.deepEqual(st.removed, [[`pdf/${DOC}/7-1.pdf`]]);
  assert.equal(st.files.size, 0);
  assert.deepEqual(s.calls.fail, []);
});

test('U8 any other recording error removes the file and fails the job with RECORD_FAILED', async () => {
  const s = fakeStore({ completeRender: async () => { throw new Error('RENDER_STALE'); } }); const st = fakeStorage();
  assert.equal(await processRender(mk(s.store, fakeEngine().engine, st.storage).deps, renderJob()), 'retry');
  assert.deepEqual(s.calls.fail.map((f) => f[2]), ['RECORD_FAILED RENDER_STALE']);
  assert.deepEqual(st.removed, [[`pdf/${DOC}/7-1.pdf`]]);
});

test('U9 when removing the unrecorded file keeps failing it is tried 3 times with pauses, then reported as an orphan by path', async () => {
  let tries = 0;
  const s = fakeStore({ completeRender: async () => { throw new Error('JOB_SUPERSEDED'); } });
  const st = fakeStorage({ remove: async () => { tries++; throw new Error('storage down'); } });
  const { deps, events, pauses } = mk(s.store, fakeEngine().engine, st.storage);
  assert.equal(await processRender(deps, renderJob()), 'lease_lost');
  assert.equal(tries, 3);
  assert.deepEqual(pauses, [250, 500]);
  assert.deepEqual(events.find((x) => x.event === 'ORPHAN_FILES')?.data, { job: 7, attempt: 1, reason: 'issue', paths: [`pdf/${DOC}/7-1.pdf`] });
});

test('U10 a failure that cannot be recorded: lease lost is quiet, anything else is reported as unrecorded', async () => {
  const lost = fakeStore({ failRender: async () => { throw new Error('JOB_SUPERSEDED'); } });
  assert.equal(await processRender(mk(lost.store, fakeEngine(async () => { throw new Error('x'); }).engine, fakeStorage().storage).deps, renderJob()), 'lease_lost');
  const down = fakeStore({ failRender: async () => { throw new Error('database unreachable'); } });
  assert.equal(await processRender(mk(down.store, fakeEngine(async () => { throw new Error('x'); }).engine, fakeStorage().storage).deps, renderJob()), 'unrecorded');
});

// ---------------------------------------------------------------- unit: previews
test('U11 a preview: drawn as a preview, stored at preview/<document>/<job>.pdf, recorded with the page count only', async () => {
  const s = fakeStore(); const e = fakeEngine(async () => drawingOf('DRAFT', 2)); const st = fakeStorage();
  const job = previewJob();
  assert.equal(await processPreview(mk(s.store, e.engine, st.storage).deps, job), 'done');
  assert.deepEqual(e.calls, [{ kind: 'preview', documentType: 'invoice', data: job.payload }]);
  assert.deepEqual([...st.files.keys()], [`preview/${DOC}/9.pdf`]);
  assert.deepEqual(s.calls.pComplete, [{ jobId: 9, attempt: 1, storagePath: `preview/${DOC}/9.pdf`, pageCount: 2 }]);
});

test('U12 preview failures: engine error, bad drawing, storage error fail the preview; a lost lease removes the file and fails nothing', async () => {
  const run1 = async (engine: Engine, storage: Storage, store: Store) => processPreview(mk(store, engine, storage).deps, previewJob());
  let s = fakeStore();
  assert.equal(await run1(fakeEngine(async () => { throw new Error('boom'); }).engine, fakeStorage().storage, s.store), 'retry');
  assert.deepEqual(s.calls.pFail, [[9, 1, 'boom']]);
  s = fakeStore();
  await run1(fakeEngine(async () => ({ ...drawingOf(), pageCount: 0 })).engine, fakeStorage().storage, s.store);
  assert.deepEqual(s.calls.pFail.map((f) => f[2]), ['PAGE_COUNT_INVALID']);
  s = fakeStore();
  await run1(fakeEngine().engine, fakeStorage({ put: async () => { throw new Error('nope'); } }).storage, s.store);
  assert.deepEqual(s.calls.pFail.map((f) => f[2]), ['STORAGE_FAILED nope']);
  s = fakeStore({ completePreview: async () => { throw new Error('PREVIEW_LEASE_LOST'); } });
  const st = fakeStorage();
  assert.equal(await run1(fakeEngine().engine, st.storage, s.store), 'lease_lost');
  assert.deepEqual(st.removed, [[`preview/${DOC}/9.pdf`]]);
  assert.deepEqual(s.calls.pFail, []);
  s = fakeStore({ failPreview: async () => 'failed' });
  assert.equal(await run1(fakeEngine(async () => { throw new Error('boom'); }).engine, fakeStorage().storage, s.store), 'failed');
  s = fakeStore({ completePreview: async () => { throw new Error('database unreachable'); } });
  const st2 = fakeStorage();
  assert.equal(await run1(fakeEngine().engine, st2.storage, s.store), 'retry');
  assert.deepEqual(s.calls.pFail.map((f) => f[2]), ['RECORD_FAILED database unreachable']);
  assert.equal(st2.files.size, 0);
});

// ---------------------------------------------------------------- unit: the whole run
test('U13 a run draws issued documents first, then previews, then checks for stuck jobs and sweeps expired previews', async () => {
  const sweepPaths = [`preview/${DOC}/1.pdf`, `preview/${DOC2}/2.pdf`];
  const s = fakeStore({}, { render: [renderJob({ jobId: 1 }), renderJob({ jobId: 2, document: { id: DOC2, type: 'receipt', status: 'issued', number: 'RCT-2026-0001' } })], preview: [previewJob({ jobId: 3 })], sweep: sweepPaths });
  const st = fakeStorage(); const e = fakeEngine();
  const r = await run(mk(s.store, e.engine, st.storage).deps);
  assert.deepEqual([r.ok, r.rendered, r.previews, r.swept, r.sweepFailed, r.stuckAlerts], [true, 2, 1, 2, 0, 0]);
  assert.deepEqual(e.calls.map((c) => c.kind), ['issued', 'issued', 'preview']);
  assert.deepEqual(s.log, ['claimRender', 'claimRender', 'claimRender', 'claimPreview', 'claimPreview', 'checkStuck', 'sweep']);
  assert.deepEqual(st.removed.at(-1), sweepPaths);
});

test('U14 a run stops at the job limit and an empty queue is a quiet success', async () => {
  const many = Array.from({ length: 5 }, (_, i) => renderJob({ jobId: i + 1 }));
  const s = fakeStore({}, { render: many, preview: [previewJob()] });
  const r = await run(mk(s.store, fakeEngine().engine, fakeStorage().storage).deps, { maxJobs: 3 });
  assert.deepEqual([r.rendered, r.previews], [3, 0]);
  assert.equal(s.log.filter((x) => x === 'claimPreview').length, 0);
  const empty = fakeStore();
  const q = await run(mk(empty.store, fakeEngine().engine, fakeStorage().storage).deps);
  assert.deepEqual([q.ok, q.rendered, q.previews, q.retried, q.failed, q.leaseLost, q.unrecorded, q.stuckAlerts, q.swept], [true, 0, 0, 0, 0, 0, 0, 0, 0]);
});

test('U15 outcomes are counted; an unrecorded failure makes the run not ok; a claim failure is thrown so the host sees it', async () => {
  const s = fakeStore({ failRender: async (id, a, err) => { s.calls.fail.push([id, a, err]); if (id === 2) throw new Error('database unreachable'); return { status: id === 3 ? 'failed' : 'queued', retryAt: null }; } },
    { render: [renderJob({ jobId: 1 }), renderJob({ jobId: 2 }), renderJob({ jobId: 3 })] });
  const r = await run(mk(s.store, fakeEngine(async () => { throw new Error('boom'); }).engine, fakeStorage().storage).deps);
  assert.deepEqual([r.ok, r.retried, r.failed, r.unrecorded, r.rendered], [false, 1, 1, 1, 0]);
  const broken = fakeStore({ claimRender: async () => { throw new Error('database unreachable'); } });
  await assert.rejects(() => run(mk(broken.store, fakeEngine().engine, fakeStorage().storage).deps), /database unreachable/);
});

test('U16 a failing stuck check or sweep is reported without stopping the rest; a sweep delete that keeps failing makes the run not ok', async () => {
  const a = fakeStore({ checkStuck: async () => { throw new Error('boom'); } }, { sweep: [`preview/${DOC}/1.pdf`] });
  const ra = await run(mk(a.store, fakeEngine().engine, fakeStorage().storage).deps);
  assert.deepEqual([ra.ok, ra.errors, ra.swept], [false, ['STUCK_CHECK_FAILED'], 1]);
  const b = fakeStore({ sweepPreviews: async () => { throw new Error('boom'); } });
  const rb = await run(mk(b.store, fakeEngine().engine, fakeStorage().storage).deps);
  assert.deepEqual([rb.ok, rb.errors], [false, ['SWEEP_FAILED']]);
  const c = fakeStore({}, { sweep: [`preview/${DOC}/1.pdf`, `preview/${DOC}/2.pdf`] });
  const rc = await run(mk(c.store, fakeEngine().engine, fakeStorage({ remove: async () => { throw new Error('down'); } }).storage).deps);
  assert.deepEqual([rc.ok, rc.errors, rc.swept, rc.sweepFailed], [false, ['SWEEP_REMOVE_FAILED'], 0, 2]);
});

test('U17 logs carry ids and outcomes only, never snapshot content, names or amounts', async () => {
  const s = fakeStore({ completeRender: async () => { throw new Error('JOB_SUPERSEDED'); } }, { render: [renderJob()], preview: [previewJob()] });
  const { deps, events } = mk(s.store, fakeEngine(async (_i, _s, n) => { if (n === 2) throw new Error('boom'); return drawingOf(); }).engine, fakeStorage().storage);
  await run(deps);
  const text = JSON.stringify(events);
  for (const forbidden of ['Secret Customer', '5000000', 'INV-2026-0001']) assert.ok(!text.includes(forbidden), forbidden);
  assert.deepEqual(events.map((x) => x.event), ['render_complete_lease_lost', 'preview_failed', 'run_done']);
});

// ---------------------------------------------------------------- adapter checks
const goodRender = { job_id: 7, attempt: 1, reason: 'issue', lease_until: '2030-01-01T00:00:00Z', document: { id: DOC, type: 'invoice', status: 'issued', number: 'INV-2026-0001' }, snapshot_hash: HASH, snapshot: { a: 1 } };

test('A1 render claims: null means nothing due; only well-formed jobs are accepted; the lease is timed from when the claim arrived', () => {
  assert.equal(parseRenderClaim(null, NOW), null);
  assert.equal(parseRenderClaim(undefined, NOW), null);
  assert.deepEqual(parseRenderClaim(goodRender, NOW), { jobId: 7, attempt: 1, reason: 'issue', leaseUntil: NOW + LEASE_MS,
    document: { id: DOC, type: 'invoice', status: 'issued', number: 'INV-2026-0001' }, snapshotHash: HASH, snapshot: { a: 1 } });
  assert.equal(parseRenderClaim({ ...goodRender, document: { ...goodRender.document, number: null } }, NOW)?.document.number, null);
  const bad: unknown[] = ['x', [], 5, { ...goodRender, job_id: 0 }, { ...goodRender, job_id: '7' }, { ...goodRender, attempt: 0 }, { ...goodRender, attempt: 6 }, { ...goodRender, reason: 'other' },
    { ...goodRender, document: null }, { ...goodRender, document: { ...goodRender.document, id: 'not-a-uuid' } }, { ...goodRender, document: { ...goodRender.document, type: 'memo' } },
    { ...goodRender, document: { ...goodRender.document, number: '' } }, { ...goodRender, snapshot_hash: 'abc' }, { ...goodRender, snapshot_hash: 'A'.repeat(64) },
    { ...goodRender, snapshot: null }, { ...goodRender, snapshot: [] }, { ...goodRender, snapshot: 'x' }];
  for (const b of bad) assert.throws(() => parseRenderClaim(b, NOW), /RENDER_CLAIM_INVALID/, JSON.stringify(b).slice(0, 80));
});

test('A2 preview claims: only well-formed jobs are accepted', () => {
  assert.equal(parsePreviewClaim(null), null);
  const good = { job_id: 9, attempt: 3, document_id: DOC, payload: { type: 'invoice' } };
  assert.deepEqual(parsePreviewClaim(good), { jobId: 9, attempt: 3, documentId: DOC, payload: { type: 'invoice' } });
  for (const b of ['x', [], { ...good, job_id: 0 }, { ...good, attempt: 4 }, { ...good, attempt: 0 }, { ...good, document_id: 'x' }, { ...good, payload: null }, { ...good, payload: [] }]) {
    assert.throws(() => parsePreviewClaim(b), /PREVIEW_CLAIM_INVALID/, JSON.stringify(b));
  }
});

test('A3 the sweep can only name preview files: an issued PDF, a traversal or any other path is refused before anything is deleted', () => {
  assert.deepEqual(parseSweep([]), []);
  assert.deepEqual(parseSweep([`preview/${DOC}/9.pdf`]), [`preview/${DOC}/9.pdf`]);
  for (const bad of [`pdf/${DOC}/7-1.pdf`, `preview/${DOC}/../${DOC2}/9.pdf`, `preview/x/9.pdf`, `preview/${DOC}/9.pdf.exe`, `preview/${DOC}/9.pdf\n`, `/preview/${DOC}/9.pdf`, `preview/${DOC}/a.pdf`, `preview/${DOC}/`, '', `Preview/${DOC}/9.pdf`]) {
    assert.throws(() => parseSweep([`preview/${DOC}/1.pdf`, bad]), /SWEEP_PATH_INVALID/, JSON.stringify(bad));
  }
  assert.throws(() => parseSweep(null), /SWEEP_RESULT_INVALID/);
  assert.throws(() => parseSweep('x'), /SWEEP_RESULT_INVALID/);
  assert.throws(() => parseSweep([5]), /SWEEP_PATH_INVALID/);
});

test('A4 the adapter rejects odd answers from the database', async () => {
  const answer: { rows: Record<string, unknown>[] } = { rows: [] };
  const client: SqlClient = { query: async () => answer };
  const store = pgStore(client, () => NOW);
  for (const r of [{ first: 'yes', verified: true }, { first: true }, null, 'x']) { answer.rows = [{ r }]; await assert.rejects(() => store.completeRender({ jobId: 1, attempt: 1, snapshotHash: HASH, storagePath: 'p', pageCount: 1, pdfSha256: HASH, textSha256: HASH }), /RENDER_COMPLETE_RESULT_INVALID/); }
  for (const r of [{ status: 'done' }, null, 5]) { answer.rows = [{ r }]; await assert.rejects(() => store.failRender(1, 1, 'x'), /RENDER_FAIL_RESULT_INVALID/); }
  for (const r of [-1, 1.5, '3', null]) { answer.rows = [{ r }]; await assert.rejects(() => store.checkStuck(), /STUCK_RESULT_INVALID/); }
  for (const r of ['done', null, 1]) { answer.rows = [{ r }]; await assert.rejects(() => store.failPreview(1, 1, 'x'), /PREVIEW_FAIL_RESULT_INVALID/); }
  answer.rows = [{ r: { status: 'queued', retry_at: '2030-01-01T00:00:00Z' } }];
  assert.deepEqual(await store.failRender(1, 1, 'x'), { status: 'queued', retryAt: '2030-01-01T00:00:00Z' });
  answer.rows = [{ r: { status: 'failed', retry_at: null } }];
  assert.deepEqual(await store.failRender(1, 1, 'x'), { status: 'failed', retryAt: null });
  answer.rows = [{ r: null }];
  assert.equal(await store.claimRender(), null);
  assert.equal(await store.claimPreview(), null);
});

// ---------------------------------------------------------------- integration: the real loop against the real migrations
const OWNER = '00000000-0000-0000-0000-0000000000a1';
const STAFF = '00000000-0000-0000-0000-0000000000a2';
const db = new PGlite();
const nowSec = () => Math.floor(Date.now() / 1000);
const as = async <T>(uid: string, role: string, fn: () => Promise<T>): Promise<T> => {
  const claims = { aal: 'aal2', amr: [{ method: 'totp', timestamp: nowSec() - 10 }] };
  await db.exec(`select set_config('app.uid', '${uid}', false)`);
  await db.exec(`select set_config('request.jwt.claims', '${JSON.stringify(claims)}', false)`);
  await db.exec(`set role ${role}`);
  try { return await fn(); } finally {
    await db.exec('reset role');
    await db.exec(`select set_config('app.uid', '', false)`);
    await db.exec(`select set_config('request.jwt.claims', '', false)`);
  }
};
await db.exec(`
  create schema auth;
  create table auth.users(id uuid primary key);
  create function auth.uid() returns uuid language sql stable as $$ select nullif(current_setting('app.uid', true), '')::uuid $$;
  create role anon nologin; create role authenticated nologin;
  grant usage on schema auth to anon, authenticated;
  grant execute on function auth.uid() to anon, authenticated;
  insert into auth.users(id) values ('${OWNER}'), ('${STAFF}');
`);
for (const f of fs.readdirSync(new URL('../../db/migrations/', import.meta.url)).sort()) {
  await db.exec(fs.readFileSync(new URL(`../../db/migrations/${f}`, import.meta.url), 'utf8'));
}
await db.exec(`
  insert into commercial_config(trial_days, grace_days, reminder_days, price_notice_days) values (14, 7, '{30,7,1}', 30);
  insert into plan_prices(effective_from, annual_fee_kobo) values ('2000-01-01', 100000000);
  insert into profiles(user_id, full_name, role, role_id) values ('${OWNER}', 'Ngozi Eze', 'owner', (select id from roles where is_owner));
  insert into business_settings(business_name, address, registration_number, tin, phone, vat_enabled, vat_rate_bp, bank_name, account_name, account_number)
    values ('Hestrum Projects & Services Limited', '12 Example Road, Port Harcourt, Rivers State', 'RC 0000000', '00000000-0001', '+2348030000000', false, 750,
            'Example Bank Plc', 'Hestrum Projects & Services Limited', '0000000000');
  delete from subscription; insert into subscription(plan, current_period_end) values ('annual', '2099-01-01T00:00:00Z');
`);
const q = async (sql: string, params?: unknown[]) => (await db.query(sql, params)).rows as Record<string, any>[];
const owner = (sql: string, params?: unknown[]) => as(OWNER, 'authenticated', () => q(sql, params));
const staff = (sql: string, params?: unknown[]) => as(STAFF, 'authenticated', () => q(sql, params));
const workerClient: SqlClient = {
  async query(text, params) {
    await db.exec('set role render_worker');
    try { return { rows: (await db.query(text, params)).rows as Record<string, unknown>[] }; } finally { await db.exec('reset role'); }
  },
};
const staffRoleId = (await q("select id from roles where name = 'Staff'"))[0].id;
await owner('select assign_role($1, $2, $3)', [STAFF, 'Chinedu Eze', staffRoleId]);
const K = (await owner('select create_customer($1, $2) as id', ['Adaeze Okafor Ventures', '45 Sample Street, Port Harcourt']))[0].id;
const warp = async (sql: string) => { await db.exec('set session_replication_role = replica'); try { await db.exec(sql); } finally { await db.exec('set session_replication_role = origin'); } };
const clearQueue = () => warp(`update render_jobs set status = 'failed', alerted_at = coalesce(alerted_at, now()), locked_until = null where status in ('queued', 'running');
                               update preview_jobs set status = 'failed', locked_until = null where status in ('queued', 'running')`);
const invoiceBody = (unit: number) => ({ doc_type: 'invoice', customer_id: K, payment_terms_days: 14, vat_enabled: false, lines: [{ description: 'Item', qty_milli: '1000', unit_kobo: String(unit) }] });
const mkInvoice = async (unit = 500000) => {
  const id = (await owner('select save_draft(null, $1::jsonb) as r', [JSON.stringify(invoiceBody(unit))]))[0].r.id as string;
  await owner('select approve_and_issue($1)', [id]);
  return id;
};
const realDeps = (engine: Engine, storage: Storage, store: Store = pgStore(workerClient)) => mk(store, engine, storage);
const jobOf = async (docId: string, reason = 'issue') => (await q('select * from render_jobs where document_id = $1 and reason = $2', [docId, reason]))[0];

test('I1 an issued invoice is drawn once, stored under its own name, recorded as the first render with the real hashes, and the document shows ready', async () => {
  await clearQueue();
  const id = await mkInvoice();
  const e = fakeEngine(async () => drawingOf('INVOICE INV Item 5,000.00', 2)); const st = fakeStorage();
  const { deps } = realDeps(e.engine, st.storage);
  const r = await run(deps);
  assert.deepEqual([r.ok, r.rendered, r.previews, r.failed, r.retried], [true, 1, 0, 0, 0]);
  const job = await jobOf(id);
  assert.deepEqual([job.status, job.attempts, job.last_error], ['done', 1, null]);
  const path = `pdf/${id}/${job.id}-1.pdf`;
  assert.deepEqual([...st.files.keys()], [path]);
  const doc = (await q('select snapshot, snapshot_hash from documents where id = $1', [id]))[0];
  assert.deepEqual(e.calls, [{ kind: 'issued', documentType: 'invoice', data: doc.snapshot }]);       // it drew exactly what was frozen at issue
  const render = (await q('select * from document_renders where document_id = $1', [id]))[0];
  assert.deepEqual([render.is_first, render.verified, render.storage_path, render.page_count, render.snapshot_hash], [true, true, path, 2, doc.snapshot_hash]);
  assert.equal(render.pdf_sha256, createHash('sha256').update(pdfOf('INVOICE INV Item 5,000.00')).digest('hex'));
  assert.equal(render.text_sha256, createHash('sha256').update('INVOICE INV Item 5,000.00').digest('hex'));
  assert.deepEqual((await q('select storage_path, page_count from document_pdfs where document_id = $1', [id]))[0], { storage_path: path, page_count: 2 });
  assert.deepEqual((await owner('select document_pdf_status($1) as s', [id]))[0].s, { ready: true, attempts: 1, state: 'ready' });
  assert.equal((await run(deps)).rendered, 0);                                                     // nothing left to do
});

test('I2 a re-render that matches by page count and text is verified; one that differs is recorded as its own row, flagged, and the Owner is alerted', async () => {
  await clearQueue();
  const id = await mkInvoice();
  const st = fakeStorage();
  await run(realDeps(fakeEngine(async () => drawingOf('INVOICE same words', 1)).engine, st.storage).deps);
  await owner('select request_rerender($1)', [id]);
  const again = await run(realDeps(fakeEngine(async () => ({ ...drawingOf('INVOICE\n  same   words', 1), pdf: pdfOf('different bytes, same words') })).engine, st.storage).deps);
  assert.equal(again.rendered, 1);
  let renders = await q('select is_first, verified, attempt from document_renders where document_id = $1 order by id', [id]);
  assert.deepEqual(renders.map((x) => [x.is_first, x.verified]), [[true, true], [false, true]]);   // different bytes are fine: timestamps differ on purpose
  await owner('select request_rerender($1)', [id]);
  await run(realDeps(fakeEngine(async () => drawingOf('INVOICE other words', 1)).engine, st.storage).deps);
  renders = await q('select is_first, verified from document_renders where document_id = $1 order by id', [id]);
  assert.deepEqual(renders.map((x) => [x.is_first, x.verified]), [[true, true], [false, true], [false, false]]);
  const alerts = await q("select payload from owner_alerts where kind = 'RENDER_MISMATCH'");
  assert.equal(alerts.length, 1);
  assert.equal(alerts[0].payload.document_id, id);
  assert.equal(st.files.size, 3);                                                                  // every render keeps its own file
});

test('I3 an engine that always fails: five tries with the 30, 60, 120 and 240 second ladder, then failed with one alert; nothing stored', async () => {
  await clearQueue();
  const id = await mkInvoice();
  const e = fakeEngine(async () => { throw new Error('chromium crashed\r\nat line 1'); }); const st = fakeStorage();
  const { deps } = realDeps(e.engine, st.storage);
  const delays = [30, 60, 120, 240];
  for (let attempt = 1; attempt <= 5; attempt++) {
    if (attempt > 1) await db.exec(`update render_jobs set run_after = now() - interval '1 second' where document_id = '${id}'`);
    const r = await run(deps);
    assert.deepEqual([r.retried, r.failed], attempt < 5 ? [1, 0] : [0, 1], `attempt ${attempt}`);
    const job = await jobOf(id);
    assert.deepEqual([job.attempts, job.last_error], [attempt, 'chromium crashed at line 1']);
    if (attempt < 5) {
      const wait = (await q('select extract(epoch from (run_after - now()))::int as s from render_jobs where document_id = $1', [id]))[0].s;
      assert.ok(Math.abs(wait - delays[attempt - 1]) <= 5, `attempt ${attempt} waits ${wait}s`);
      const idle = await run(deps);
      assert.deepEqual([idle.rendered, idle.retried, idle.failed], [0, 0, 0]);                      // not due yet: nothing is claimed
    }
  }
  assert.equal(e.calls.length, 5);
  assert.equal((await jobOf(id)).status, 'failed');
  assert.equal(st.files.size, 0);
  assert.equal((await q("select count(*)::int as n from owner_alerts where kind = 'RENDER_STUCK' and payload->>'document_id' = $1", [id]))[0].n, 1);
  assert.equal((await q('select count(*)::int as n from document_pdfs where document_id = $1', [id]))[0].n, 0);
  assert.deepEqual((await owner('select document_pdf_status($1) as s', [id]))[0].s, { ready: false, attempts: 5, state: 'failed' });
});

test('I4 a worker that drew a stale snapshot is refused by the database: the file is removed and the job fails with the reason', async () => {
  await clearQueue();
  const id = await mkInvoice();
  const real = pgStore(workerClient);
  const lying: Store = { ...real, claimRender: async () => { const j = await real.claimRender(); return j && { ...j, snapshotHash: 'b'.repeat(64) }; } };
  const st = fakeStorage();
  const r = await run(realDeps(fakeEngine().engine, st.storage, lying).deps);
  assert.deepEqual([r.rendered, r.retried], [0, 1]);
  assert.equal((await jobOf(id)).last_error, 'RECORD_FAILED RENDER_STALE');
  assert.equal(st.files.size, 0);
  assert.equal(st.removed.length, 1);
  assert.equal((await q('select count(*)::int as n from document_renders where document_id = $1', [id]))[0].n, 0);
});

test('I5 a worker that died after claiming: the job waits out its lease, then the next run draws it as attempt 2 under a new file name', async () => {
  await clearQueue();
  const id = await mkInvoice();
  const crashed = await pgStore(workerClient).claimRender();
  assert.deepEqual([crashed?.attempt, crashed?.document.id], [1, id]);
  const st = fakeStorage();
  const { deps } = realDeps(fakeEngine().engine, st.storage);
  assert.equal((await run(deps)).rendered, 0);                                                     // still leased
  await db.exec(`update render_jobs set locked_until = now() - interval '1 second' where document_id = '${id}'`);
  assert.equal((await run(deps)).rendered, 1);
  const job = await jobOf(id);
  assert.deepEqual([job.status, job.attempts], ['done', 2]);
  assert.deepEqual([...st.files.keys()], [`pdf/${id}/${job.id}-2.pdf`]);
});

test('I6 the lease runs out while the engine is drawing and another worker takes over: this result is refused, its file removed, nothing marked failed', async () => {
  await clearQueue();
  const id = await mkInvoice();
  const store = pgStore(workerClient);
  const st = fakeStorage();
  const e = fakeEngine(async () => {
    await db.exec(`update render_jobs set locked_until = now() - interval '1 second' where document_id = '${id}'`);
    await store.claimRender();                                                                      // a second worker takes it: attempt 2
    return drawingOf();
  });
  const r = await run(realDeps(e.engine, st.storage).deps);
  assert.deepEqual([r.rendered, r.leaseLost, r.retried, r.unrecorded], [0, 1, 0, 0]);
  const job = await jobOf(id);
  assert.deepEqual([job.status, job.attempts], ['running', 2]);
  assert.equal(st.files.size, 0);
  assert.equal(st.removed.length, 1);
});

test('I7 a draft preview is drawn with the preview flag, stored, shown as ready, and removed from storage exactly once after it expires', async () => {
  await clearQueue();
  const draftId = (await staff('select save_draft(null, $1::jsonb) as r', [JSON.stringify(invoiceBody(250000))]))[0].r.id as string;
  const jobId = Number((await staff('select request_preview($1) as id', [draftId]))[0].id);
  const e = fakeEngine(async () => drawingOf('DRAFT INVOICE', 1)); const st = fakeStorage();
  const { deps } = realDeps(e.engine, st.storage);
  const r = await run(deps);
  assert.deepEqual([r.ok, r.rendered, r.previews], [true, 0, 1]);
  assert.equal(e.calls[0].kind, 'preview');
  assert.equal(e.calls[0].data.watermark, 'DRAFT');
  assert.equal((e.calls[0].data.document as Record<string, unknown>).number, null);
  const path = `preview/${draftId}/${jobId}.pdf`;
  assert.deepEqual([...st.files.keys()], [path]);
  assert.deepEqual([(await staff('select preview_status($1) as s', [jobId]))[0].s.state, (await staff('select preview_storage_path($1) as p', [jobId]))[0].p.storage_path], ['ready', path]);
  assert.equal((await run(deps)).swept, 0);                                                         // not expired yet: the file stays
  assert.equal(st.files.size, 1);
  await db.exec(`update preview_jobs set expires_at = now() - interval '1 second' where id = ${jobId}`);
  const swept = await run(deps);
  assert.deepEqual([swept.ok, swept.swept], [true, 1]);
  assert.equal(st.files.size, 0);
  assert.equal((await run(deps)).swept, 0);                                                         // listed once, never again
  assert.deepEqual(st.removed.filter((x) => x.includes(path)).length, 1);
});

test('I8 a preview that always fails is tried 3 times, then failed, with nothing stored', async () => {
  await clearQueue();
  const draftId = (await staff('select save_draft(null, $1::jsonb) as r', [JSON.stringify(invoiceBody(250000))]))[0].r.id as string;
  const jobId = Number((await staff('select request_preview($1) as id', [draftId]))[0].id);
  const e = fakeEngine(async () => { throw new Error('layout engine crashed'); }); const st = fakeStorage();
  const { deps } = realDeps(e.engine, st.storage);
  for (let attempt = 1; attempt <= 3; attempt++) {
    if (attempt > 1) await db.exec(`update preview_jobs set run_after = now() - interval '1 second' where id = ${jobId}`);
    const r = await run(deps);
    assert.deepEqual([r.retried, r.failed], attempt < 3 ? [1, 0] : [0, 1], `attempt ${attempt}`);
  }
  assert.equal(e.calls.length, 3);
  assert.equal(st.files.size, 0);
  const row = (await q('select status, attempts, last_error from preview_jobs where id = $1', [jobId]))[0];
  assert.deepEqual([row.status, row.attempts, row.last_error], ['failed', 3, 'layout engine crashed']);
  assert.equal((await staff('select preview_status($1) as s', [jobId]))[0].s.state, 'failed');
});

test('I9 a stuck job alerts the Owner once, from the normal run', async () => {
  await clearQueue();
  const id = await mkInvoice();
  await warp(`update render_jobs set created_at = now() - interval '20 minutes', run_after = now() + interval '1 hour' where document_id = '${id}'`);
  const { deps } = realDeps(fakeEngine().engine, fakeStorage().storage);
  assert.equal((await run(deps)).stuckAlerts, 1);
  assert.equal((await run(deps)).stuckAlerts, 0);
  assert.equal((await q("select count(*)::int as n from owner_alerts where kind = 'RENDER_STUCK' and payload->>'document_id' = $1", [id]))[0].n, 1);
});

test('I10 the sweep never deletes an issued PDF: a tampered answer is refused and the delete is never attempted', async () => {
  await clearQueue();
  const st = fakeStorage();
  const real = pgStore(workerClient);
  const evil: Store = { ...real, sweepPreviews: async () => parseSweepVia(real, [`pdf/${DOC}/7-1.pdf`]) };
  const r = await run(realDeps(fakeEngine().engine, st.storage, evil).deps);
  assert.deepEqual([r.ok, r.errors], [false, ['SWEEP_FAILED']]);
  assert.deepEqual(st.removed, []);
});
const parseSweepVia = async (_store: Store, paths: unknown) => parseSweep(paths);

test('I11 the worker connects as render_worker and can do nothing else: no table reads, no other functions', async () => {
  for (const sql of ['select * from documents', 'select * from render_jobs', 'select * from document_renders', 'select * from preview_jobs', 'select * from profiles',
    "select request_rerender('" + DOC + "')", 'select email_claim_batch(1)', "select write_audit('x', 'y', '{}'::jsonb, '{}'::jsonb)", 'select render_alert_once(1)',
    "update render_jobs set status = 'done'", 'select preview_payload(gen_random_uuid())']) {
    await assert.rejects(() => workerClient.query(sql), /permission denied/, sql);
  }
});

test('I12 with nothing queued the run is a quiet success', async () => {
  await clearQueue();
  const e = fakeEngine(); const st = fakeStorage();
  const { deps, events } = realDeps(e.engine, st.storage);
  const r = await run(deps);
  assert.deepEqual([r.ok, r.rendered, r.previews, r.retried, r.failed, r.leaseLost, r.stuckAlerts, r.swept, e.calls.length, st.files.size], [true, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(events.at(-1)?.event, 'run_done');
});

// ---------------------------------------------------------------- the signature picture (11.11 step 4)
const SIG_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8]);
const SIG_SHA = createHash('sha256').update(SIG_PNG).digest('hex');                                  // computed here, not by the worker
const authJob = (a: Record<string, unknown>) => renderJob({ snapshot: { customer: { name: 'X' }, authorisation: a } });
const authFields = (over: Record<string, unknown> = {}) => ({ signature_sha256: SIG_SHA, show_signature: true, show_stamp: true, owner_name: 'O', stamp: null, ...over });

test('G1 a snapshot that shows its signature: the worker fetches signatures/<hash>.png, checks the bytes hash to exactly that value, and hands the picture to the engine', async () => {
  const s = fakeStore(); const e = fakeEngine(); const asked: [string, number][] = [];
  const st = fakeStorage({ getSignature: async (h, max) => { asked.push([h, max]); return SIG_PNG; } });
  assert.equal(await processRender(mk(s.store, e.engine, st.storage).deps, authJob(authFields())), 'done');
  assert.deepEqual(asked, [[SIG_SHA, 2 * 1024 * 1024]]);
  assert.deepEqual(e.calls[0].assets, { signaturePng: SIG_PNG });
  assert.equal(s.calls.complete.length, 1);
});

test('G2 no picture is fetched when none is needed: old snapshots, the switch off, or no signature on file', async () => {
  for (const snapshot of [{ customer: { name: 'X' } }, { authorisation: authFields({ show_signature: false }) }, { authorisation: authFields({ signature_sha256: null }) }]) {
    const s = fakeStore(); const e = fakeEngine(); let asked = 0;
    const st = fakeStorage({ getSignature: async () => { asked++; return SIG_PNG; } });
    assert.equal(await processRender(mk(s.store, e.engine, st.storage).deps, renderJob({ snapshot })), 'done');
    assert.equal(asked, 0); assert.equal(e.calls[0].assets, undefined);
  }
});

test('G3 a missing, altered or malformed picture fails the job (retried by the ladder): nothing is drawn or stored, and the error names the reason', async () => {
  const cases: [string, Partial<Storage>, Record<string, unknown>, RegExp][] = [
    ['missing', { getSignature: async () => null }, authFields(), /SIGNATURE_ASSET_MISSING/],
    ['altered', { getSignature: async () => new Uint8Array([...SIG_PNG, 9]) }, authFields(), /SIGNATURE_ASSET_INVALID/],
    ['bad hash in the snapshot', { getSignature: async () => SIG_PNG }, authFields({ signature_sha256: 'XYZ' }), /SIGNATURE_ASSET_INVALID/],
    ['storage down', { getSignature: async () => { throw new Error('STORAGE_READ_FAILED network'); } }, authFields(), /STORAGE_READ_FAILED/],
    ['too large', { getSignature: async () => { throw new Error('SIGNATURE_ASSET_TOO_LARGE'); } }, authFields(), /SIGNATURE_ASSET_TOO_LARGE/],
  ];
  for (const [name, over, a, want] of cases) {
    const s = fakeStore(); const e = fakeEngine(); const st = fakeStorage(over);
    assert.equal(await processRender(mk(s.store, e.engine, st.storage).deps, authJob(a)), 'retry', name);
    assert.equal(e.calls.length, 0, name); assert.equal(st.files.size, 0, name); assert.equal(s.calls.complete.length, 0, name);
    assert.match(s.calls.fail[0][2], want, name);
  }
});

test('G4 previews never fetch a signature: a draft shows empty boxes', async () => {
  const s = fakeStore(); const e = fakeEngine(async () => drawingOf('DRAFT', 1)); let asked = 0;
  const st = fakeStorage({ getSignature: async () => { asked++; return SIG_PNG; } });
  assert.equal(await processPreview(mk(s.store, e.engine, st.storage).deps, previewJob()), 'done');
  assert.equal(asked, 0); assert.equal(e.calls[0].assets, undefined);
});
