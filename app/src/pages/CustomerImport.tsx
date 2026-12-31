import { useEffect, useMemo, useRef, useState } from 'react';
import type { ChangeEvent, FormEvent } from 'react';
import { useApp } from '../state/session.tsx';
import { useStepUp } from '../state/stepup.tsx';
import { useQuery } from '../state/query.ts';
import { QueryView } from '../components/QueryView.tsx';
import { Modal } from '../components/Modal.tsx';
import { parseCustomerCsv } from '../../../web/import/customer-csv.js';
import type { CustomerRow } from '../../../web/import/customer-csv.js';
import { can, canWrite } from '../lib/caps.ts';
import { csvProblem, errorReportCsv, importError, problemLines, sourceName } from '../lib/importing.ts';
import { plural, shortDateTime } from '../lib/fmt.ts';
import { parseImportBatches, parseImportCommitted, parseImportPreview, parseImportReversed } from '../lib/model.ts';
import type { ImportBatch, ImportPreview } from '../lib/model.ts';
import { hrefFor } from '../lib/route.ts';

const MAX_BYTES = 4_000_000;
const SHOWN = 30;

interface Picked { fileName: string; rows: CustomerRow[]; lines: number[]; ignored: string[]; }

function Report({ preview, picked }: { preview: ImportPreview; picked: Picked }) {
  const items = useMemo(() => problemLines(preview, picked.rows, picked.lines), [preview, picked]);
  const url = useMemo(() => (items.length === 0 ? null : URL.createObjectURL(new Blob([errorReportCsv(items)], { type: 'text/csv;charset=utf-8' }))), [items]);
  useEffect(() => () => { if (url !== null) URL.revokeObjectURL(url); }, [url]);
  if (items.length === 0) return null;
  return (
    <>
      <h3>Rows that will not be imported</h3>
      <ul className="cards">
        {items.slice(0, SHOWN).map((i) => (
          <li key={i.line} className="card">
            <p className="row"><strong>Line {i.line}</strong><span className="tag danger">{i.result}</span></p>
            <p>{i.name === '' ? 'No name' : i.name}{i.phone === '' ? '' : ` \u00B7 ${i.phone}`}</p>
            <p className="hint">{i.reason}</p>
          </li>
        ))}
      </ul>
      {items.length > SHOWN && <p className="hint">The first {SHOWN} of {items.length} are shown. The report has all of them.</p>}
      {url !== null && <p><a className="btn" href={url} download="customer-import-problems.csv">Download the report of these {items.length} rows</a></p>}
    </>
  );
}

function ReverseDialog({ batch, onBusy, onClose, onDone }: { batch: ImportBatch; onBusy: (b: boolean) => void; onClose: () => void; onDone: (message: string) => void }) {
  const { rpc, expire } = useApp();
  const { guard, prompt } = useStepUp();
  const [reason, setReason] = useState('');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => { onBusy(busy); }, [busy, onBusy]);
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (busy) return;
    if (reason.trim().length < 3) { setFailed('Write the reason, between 3 and 500 characters.'); return; }
    setBusy(true); setFailed('');
    const r = await guard(() => rpc('reverse_customer_import', { p_batch_id: batch.id, p_reason: reason.trim() }, parseImportReversed));
    if (!alive.current) return;
    setBusy(false);
    if (r.ok) { onDone(`The import was undone. ${plural(r.data.deleted, 'customer was', 'customers were')} removed.`); return; }
    if (r.kind === 'signin') { expire(); return; }
    setFailed(importError(r.kind, r.code));
  }
  return (
    <>
    <form onSubmit={(e) => void submit(e)}>
      <p>This removes the {plural(batch.importedCount, 'customer', 'customers')} added by {batch.sourceName ?? 'this import'}. It works only if none of them has an invoice or a payment yet. It cannot be repeated.</p>
      <label htmlFor="rev-reason">Reason (kept in the record)</label>
      <textarea id="rev-reason" required rows={3} minLength={3} maxLength={500} value={reason} onChange={(e) => setReason(e.target.value)} />
      <p className="banner danger" role="alert" hidden={failed === ''}>{failed}</p>
      <p className="row">
        <button className="btn primary" type="submit" disabled={busy}>{busy ? 'Undoing\u2026' : 'Undo this import'}</button>
        <button className="btn" type="button" disabled={busy} onClick={onClose}>Cancel</button>
      </p>
    </form>
    {prompt}
    </>
  );
}

function History({ writable, refreshKey, onNotice }: { writable: boolean; refreshKey: number; onNotice: (m: string) => void }) {
  const { rpc } = useApp();
  const [undoing, setUndoing] = useState<ImportBatch | null>(null);
  const [busy, setBusy] = useState(false);
  const { state, reload } = useQuery((signal) => rpc('list_import_batches', { p_limit: 50 }, parseImportBatches, signal), [rpc, refreshKey]);
  return (
    <>
      <h2>Earlier imports</h2>
      <QueryView state={state} onRetry={reload} isEmpty={(d) => d.length === 0} empty="No file has been imported yet.">
        {(batches) => (
          <ul className="cards">
            {batches.map((b) => (
              <li key={b.id} className="card">
                <p className="row"><strong>{b.sourceName ?? 'A file'}</strong>{b.status === 'reversed' ? <span className="tag">Undone</span> : <span className="tag">Imported</span>}</p>
                <p className="hint">{`${shortDateTime(b.createdAt)} \u00B7 ${plural(b.importedCount, 'customer added', 'customers added')} of ${plural(b.rowCount, 'row', 'rows')}${b.skippedCount > 0 ? `, ${b.skippedCount} skipped` : ''}`}</p>
                {b.status === 'reversed' && <p className="hint">Undone {shortDateTime(b.reversedAt)}: {b.reverseReason}</p>}
                {b.status === 'committed' && writable && <p><button className="btn" type="button" onClick={() => setUndoing(b)}>Undo this import</button></p>}
              </li>
            ))}
          </ul>
        )}
      </QueryView>
      <Modal open={undoing !== null} title="Undo this import" busy={busy} onClose={() => { if (!busy) setUndoing(null); }}>
        {undoing !== null && <ReverseDialog batch={undoing} onBusy={setBusy} onClose={() => setUndoing(null)} onDone={(m) => { setUndoing(null); onNotice(m); reload(); }} />}
      </Modal>
    </>
  );
}

// Import customers from a file, Owner only. Step 1: choose a CSV file; it is read here and shown as exactly what the server will do (nothing is saved).
// Step 2: import; the server refuses unless the rows are the ones previewed. A bad import can be undone as a unit while none of its customers is used.
export function CustomerImport() {
  const { session, rpc, expire } = useApp();
  const { guard, prompt } = useStepUp();
  const [picked, setPicked] = useState<Picked | null>(null);
  const [preview, setPreview] = useState<ImportPreview | null>(null);
  const [problem, setProblem] = useState('');
  const [phase, setPhase] = useState<'idle' | 'previewing' | 'importing'>('idle');
  const [notice, setNotice] = useState('');
  const [refresh, setRefresh] = useState(0);
  const turn = useRef(0);
  useEffect(() => () => { turn.current += 1; }, []);
  if (session === null) return null;
  if (!can(session, 'settings.manage')) return <><h1 tabIndex={-1}>Import customers</h1><p className="state">Only the Owner can import customers.</p><p><a className="btn" href={hrefFor('customers')}>All customers</a></p></>;
  const writable = canWrite(session);

  async function choose(e: ChangeEvent<HTMLInputElement>) {
    const input = e.target; const file = input.files?.[0]; input.value = '';
    const mine = ++turn.current;
    setPicked(null); setPreview(null); setProblem(''); setNotice('');
    if (file === undefined) return;
    if (file.size > MAX_BYTES) { setProblem(csvProblem({ ok: false, error: 'FILE_TOO_LARGE' })); return; }
    let text: string;
    try { text = await file.text(); } catch { if (mine === turn.current) setProblem(csvProblem({ ok: false, error: 'NOT_TEXT' })); return; }
    if (mine !== turn.current) return;
    const parsed = parseCustomerCsv(text);
    if (!parsed.ok) { setProblem(csvProblem(parsed)); return; }
    const p: Picked = { fileName: file.name, rows: parsed.rows, lines: parsed.lines, ignored: parsed.ignoredColumns };
    setPicked(p); setPhase('previewing');
    const r = await rpc('preview_customer_import', { p_rows: p.rows }, parseImportPreview);
    if (mine !== turn.current) return;
    setPhase('idle');
    if (r.ok) {
      if (r.data.total !== p.rows.length) { setProblem('The server answered about a different number of rows than the file has. Nothing was imported. Choose the file again.'); setPicked(null); return; }
      setPreview(r.data); return;
    }
    if (r.kind === 'signin') { expire(); return; }
    setProblem(importError(r.kind, r.code)); setPicked(null);
  }

  async function run() {
    if (phase !== 'idle' || picked === null || preview === null || preview.ok === 0) return;
    const mine = turn.current;
    setPhase('importing'); setProblem('');
    const { rows, fileName } = picked; const { hash } = preview;
    const r = await guard(() => rpc('commit_customer_import', { p_rows: rows, p_expected_hash: hash, p_source_name: sourceName(fileName) }, parseImportCommitted));
    if (mine !== turn.current) return;
    setPhase('idle');
    if (r.ok) {
      setNotice(`Done. ${plural(r.data.imported, 'customer was', 'customers were')} added${r.data.skipped > 0 ? ` and ${plural(r.data.skipped, 'row was', 'rows were')} skipped` : ''}.`);
      setPicked(null); setPreview(null); setRefresh((n) => n + 1);
      return;
    }
    if (r.kind === 'signin') { expire(); return; }
    setProblem(importError(r.kind, r.code));
    if (r.code === 'IMPORT_CHANGED') { setPicked(null); setPreview(null); }
  }

  return (
    <>
      <h1 tabIndex={-1}>Import customers</h1>
      <p><a className="btn" href={hrefFor('customers')}>All customers</a></p>
      <p className="banner info" role="status" hidden={notice === ''}>{notice}</p>
      {!writable && <p className="banner warning" role="status">Importing needs full access. You can still see earlier imports below.</p>}
      {writable && (
        <>
          <p className="hint">Choose a CSV file with the columns name and billing address (required), and contact person, phone, email and notes (optional). Nothing is saved until you press Import. A file made by Export My Data can be read back in.</p>
          <label htmlFor="imp-file">CSV file</label>
          <input id="imp-file" type="file" accept=".csv,text/csv" disabled={phase !== 'idle'} onChange={(e) => void choose(e)} />
        </>
      )}
      <p className="banner danger" role="alert" hidden={problem === ''}>{problem}</p>
      {prompt}
      {phase === 'previewing' && <p className="state" role="status">{'Checking every row\u2026'}</p>}
      {picked !== null && preview !== null && (
        <>
          <h2>What will happen</h2>
          <p className="hint">{picked.fileName}: {plural(preview.total, 'row', 'rows')}.</p>
          {picked.ignored.length > 0 && <p className="hint">These columns are not used and were ignored: {picked.ignored.join(', ')}.</p>}
          <dl className="tiles">
            <div><dt>Will be added</dt><dd>{preview.ok}</dd></div>
            <div><dt>Already customers</dt><dd>{preview.duplicateExisting}</dd></div>
            <div><dt>Repeated in the file</dt><dd>{preview.duplicateInFile}</dd></div>
            <div><dt>Have a problem</dt><dd>{preview.invalid}</dd></div>
          </dl>
          {preview.noPhone > 0 && <p className="hint">{plural(preview.noPhone, 'row has', 'rows have')} no phone number, so {preview.noPhone === 1 ? 'it' : 'they'} cannot be checked for duplicates. {preview.noPhone === 1 ? 'It is' : 'They are'} still imported.</p>}
          <Report preview={preview} picked={picked} />
          <p>
            <button className="btn primary" type="button" disabled={phase !== 'idle' || preview.ok === 0} onClick={() => void run()}>
              {phase === 'importing' ? 'Importing\u2026' : preview.ok === 0 ? 'Nothing to import' : `Import ${plural(preview.ok, 'customer', 'customers')}`}
            </button>
          </p>
          <p className="hint">Importing asks for the 6-digit code from your authenticator app. If a box appears, type the code and the import continues by itself.</p>
        </>
      )}
      <History writable={writable} refreshKey={refresh} onNotice={setNotice} />
    </>
  );
}
