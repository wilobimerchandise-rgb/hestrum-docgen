import { useEffect, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { useApp } from '../state/session.tsx';
import { useQuery } from '../state/query.ts';
import { useStepUp } from '../state/stepup.tsx';
import { QueryView } from '../components/QueryView.tsx';
import { Modal } from '../components/Modal.tsx';
import { documentActions } from '../lib/caps.ts';
import type { ActionId } from '../lib/caps.ts';
import { shortDateTime } from '../lib/fmt.ts';
import { parseShareCreated, parseShareLinks } from '../lib/model.ts';
import type { DocDetail, ShareCreated } from '../lib/model.ts';
import { expiryFromDays, pdfError, requestPdfLink, shareUrl, whatsappShare } from '../lib/share.ts';
import { DOC_TYPE, actionError, label } from '../lib/words.ts';

/** What the buttons need to know about a document: the detail page and the approval queue both have these four. */
export type Subject = Pick<DocDetail, 'id' | 'docType' | 'number' | 'status'>;

const STATE_WORDS: Record<string, string> = { active: 'Working', expired: 'Expired', revoked: 'Turned off' };

// The customer link. The token comes back once from the server and is held only in this panel's memory: closing the panel forgets it.
export function SharePanel({ d, onClose }: { d: Subject; onClose: () => void }) {
  const { rpc, config, expire } = useApp();
  const { state, reload } = useQuery((signal) => rpc('list_share_links', { p_document_id: d.id }, parseShareLinks, signal), [rpc, d.id]);
  const [days, setDays] = useState('30');
  const [busy, setBusy] = useState<string | null>(null);
  const [failed, setFailed] = useState('');
  const [created, setCreated] = useState<ShareCreated | null>(null);
  const [copied, setCopied] = useState('');
  const docLabel = `${label(DOC_TYPE, d.docType).toLowerCase()} ${d.number ?? ''}`.trim();
  const link = created === null ? null : shareUrl(config.sharePage, window.location.href, created.token);

  async function create(e: FormEvent) {
    e.preventDefault();
    if (busy !== null) return;
    const expires = expiryFromDays(days, Date.now());
    if (expires === undefined) { setFailed('Choose how long the link should work.'); return; }
    setBusy('create'); setFailed(''); setCopied('');
    const r = await rpc('create_share_link', { p_document_id: d.id, p_expires_at: expires }, parseShareCreated);
    setBusy(null);
    if (r.ok) { setCreated(r.data); reload(); return; }
    if (r.kind === 'signin') { expire(); return; }
    setFailed(actionError(r.kind, r.code));
  }

  async function revoke(id: string) {
    if (busy !== null) return;
    setBusy(id); setFailed('');
    const r = await rpc('revoke_share_link', { p_link_id: id }, () => true);
    setBusy(null);
    if (r.ok) { if (created?.linkId === id) setCreated(null); reload(); return; }
    if (r.kind === 'signin') { expire(); return; }
    setFailed(actionError(r.kind, r.code));
  }

  async function copy() {
    if (link === null) return;
    try { await navigator.clipboard.writeText(link); setCopied('Copied.'); } catch { setCopied('Could not copy. Select the link and copy it by hand.'); }
  }

  return (
    <>
      <p className="hint">Anyone with the link can see this {label(DOC_TYPE, d.docType).toLowerCase()} and download its PDF. Turn the link off at any time.</p>
      <p className="error" role="alert" hidden={failed === ''}>{failed}</p>
      {link === null ? (
        <form onSubmit={(e) => void create(e)}>
          <label htmlFor="share-days">Link works for</label>
          <select id="share-days" value={days} onChange={(e) => setDays(e.target.value)}>
            <option value="7">7 days</option><option value="30">30 days</option><option value="90">90 days</option><option value="0">No end date</option>
          </select>
          <p><button className="btn primary" type="submit" disabled={busy !== null}>{busy === 'create' ? 'Creating\u2026' : 'Create link'}</button></p>
        </form>
      ) : (
        <div className="notice">
          <label htmlFor="share-link">Link for the customer</label>
          <input id="share-link" type="text" readOnly value={link} onFocus={(e) => e.currentTarget.select()} />
          <p className="row">
            <button className="btn" type="button" onClick={() => void copy()}>Copy link</button>
            <a className="btn primary" href={whatsappShare(docLabel, link)} target="_blank" rel="noopener noreferrer">Send on WhatsApp</a>
          </p>
          <p className="hint" role="status">{copied === '' ? 'This link is shown once. If you lose it, make a new one and turn this one off.' : copied}</p>
        </div>
      )}
      <h3>Links already made</h3>
      <QueryView state={state} onRetry={reload} isEmpty={(x) => x.length === 0} empty="No links yet.">
        {(items) => (
          <ul className="cards">
            {items.map((l) => (
              <li key={l.linkId} className="card">
                <p className="row"><strong>{STATE_WORDS[l.state]}</strong><span className="hint">Made {shortDateTime(l.createdAt)}</span></p>
                <p className="hint">{l.expiresAt === null ? 'No end date' : `Ends ${shortDateTime(l.expiresAt)}`} &middot; {l.views === 0 ? 'Not opened yet' : `Opened ${l.views} ${l.views === 1 ? 'time' : 'times'}, last ${l.lastViewedAt === null ? '' : shortDateTime(l.lastViewedAt)}`}</p>
                {l.state === 'active' && <button className="btn" type="button" disabled={busy !== null} onClick={() => void revoke(l.linkId)}>{busy === l.linkId ? 'Turning off\u2026' : 'Turn this link off'}</button>}
              </li>
            ))}
          </ul>
        )}
      </QueryView>
      <p><button className="btn" type="button" onClick={onClose}>Close</button></p>
    </>
  );
}

// A reason, asked for before the server is called. The server checks it again.
function ReasonForm({ id, verb, busy, onSubmit, onCancel }: { id: string; verb: string; busy: boolean; onSubmit: (reason: string) => void; onCancel: () => void }) {
  const [reason, setReason] = useState('');
  const ref = useRef<HTMLTextAreaElement>(null);
  useEffect(() => { ref.current?.focus(); }, []);
  return (
    <form onSubmit={(e) => { e.preventDefault(); if (!busy && reason.trim() !== '') onSubmit(reason.trim()); }}>
      <label htmlFor={id}>Reason</label>
      <textarea id={id} ref={ref} required maxLength={500} rows={4} value={reason} onChange={(e) => setReason(e.target.value)} />
      <p className="row">
        <button className="btn primary" type="submit" disabled={busy || reason.trim() === ''}>{busy ? 'Saving\u2026' : verb}</button>
        <button className="btn" type="button" disabled={busy} onClick={onCancel}>Cancel</button>
      </p>
    </form>
  );
}

/** `only` limits the buttons (the approval queue draws just Approve and Return, as a plain row with no heading). `who` is read out with each button there. */
export function DocumentActions({ d, onChanged, only, who }: { d: Subject; onChanged: (message: string) => void; only?: readonly ActionId[]; who?: string }) {
  const { rpc, session, config, token, expire } = useApp();
  const [open, setOpen] = useState<ActionId | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState('');
  const [pdf, setPdf] = useState<{ url: string; filename: string } | null>(null);
  const { guard, prompt, asking } = useStepUp();
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  useEffect(() => { if (asking) setOpen(null); }, [asking]);

  if (session === null) return null;
  const actions = documentActions(session, d).filter((a) => only === undefined || only.includes(a));
  if (actions.length === 0) return null;
  const name = `${label(DOC_TYPE, d.docType)} ${d.number ?? '(draft)'}`;
  const spoken = (text: string): string | undefined => (who === undefined ? undefined : `${text}: ${name} for ${who}`);
  const compact = only !== undefined;

  async function act<T>(fn: string, args: Record<string, unknown>, parse: (v: unknown) => T | null, message: (data: T) => string) {
    if (busy) return;
    setBusy(true); setFailed('');
    const r = await guard(() => rpc(fn, args, parse));
    if (!alive.current) return;
    setBusy(false);
    if (r.ok) { setOpen(null); onChanged(message(r.data)); return; }
    if (r.kind === 'signin') { expire(); return; }
    setOpen(null); setFailed(actionError(r.kind, r.code));
  }

  async function download() {
    if (busy) return;
    setBusy(true); setFailed(''); setPdf(null);
    const t = await token();
    if (t === null) { setBusy(false); expire(); return; }
    const r = await requestPdfLink({ url: config.pdfLinkUrl, anonKey: config.anonKey, token: t, documentId: d.id });
    if (!alive.current) return;
    setBusy(false);
    if (r.ok) { setPdf({ url: r.url, filename: r.filename }); return; }
    if (r.kind === 'signin') { expire(); return; }
    setFailed(pdfError(r.kind));
  }

  return (
    <section aria-labelledby={compact ? undefined : 'actions-h'} aria-label={compact ? `Actions for ${name}` : undefined}>
      {!compact && <h2 id="actions-h">Actions</h2>}
      <p className="error" role="alert" hidden={failed === ''}>{failed}</p>
      {prompt}
      <p className="row">
        {actions.includes('submit') && <button className="btn primary" type="button" disabled={busy} onClick={() => void act('submit_document', { p_id: d.id }, () => true, () => 'Submitted. It now waits for approval.')}>Submit for approval</button>}
        {actions.includes('approve') && <button className="btn primary" type="button" disabled={busy} aria-label={spoken('Approve and issue')} onClick={() => setOpen('approve')}>Approve and issue</button>}
        {actions.includes('return') && <button className="btn" type="button" disabled={busy} aria-label={spoken('Return with a comment')} onClick={() => setOpen('return')}>Return with a comment</button>}
        {actions.includes('share') && <button className="btn" type="button" disabled={busy} onClick={() => setOpen('share')}>Share with the customer</button>}
        {actions.includes('download') && <button className="btn" type="button" disabled={busy} onClick={() => void download()}>{busy && open === null ? 'Getting the PDF\u2026' : 'Download PDF'}</button>}
        {actions.includes('void') && <button className="btn danger" type="button" disabled={busy} onClick={() => setOpen('void')}>Void</button>}
      </p>
      {pdf !== null && <p role="status"><a className="btn primary" href={pdf.url} target="_blank" rel="noopener noreferrer" download={pdf.filename}>Open {pdf.filename}</a> <span className="hint">This link works for a few minutes.</span></p>}

      <Modal open={open === 'approve'} title={`Approve and issue ${name}?`} busy={busy} onClose={() => setOpen((o) => (o === 'approve' ? null : o))}>
        <p>This gives the document its number and locks it. After this it can be voided, not edited.</p>
        <p className="row">
          <button className="btn primary" type="button" disabled={busy} onClick={() => void act('approve_and_issue', { p_id: d.id }, (v) => (typeof v === 'string' ? v : null), (n) => `Approved and issued as ${n}.`)}>{busy ? 'Saving\u2026' : 'Approve and issue'}</button>
          <button className="btn" type="button" disabled={busy} onClick={() => setOpen(null)}>Cancel</button>
        </p>
      </Modal>

      <Modal open={open === 'return'} title={`Return ${name} with a comment`} busy={busy} onClose={() => setOpen((o) => (o === 'return' ? null : o))}>
        <p className="hint">The person who made it sees your comment and can fix it.</p>
        <ReasonForm id={`return-reason-${d.id}`} verb="Return it" busy={busy} onCancel={() => setOpen(null)}
          onSubmit={(reason) => void act('return_document', { p_id: d.id, p_reason: reason }, () => true, () => 'Returned with your comment.')} />
      </Modal>

      <Modal open={open === 'void'} title={`Void ${name}?`} busy={busy} onClose={() => setOpen((o) => (o === 'void' ? null : o))}>
        <p>A voided document stays on record but no longer counts. This cannot be undone.</p>
        <ReasonForm id={`void-reason-${d.id}`} verb="Void it" busy={busy} onCancel={() => setOpen(null)}
          onSubmit={(reason) => void act('void_document', { p_id: d.id, p_reason: reason }, () => true, () => 'Voided.')} />
      </Modal>

      <Modal open={open === 'share'} title={`Share ${name}`} onClose={() => setOpen((o) => (o === 'share' ? null : o))}>
        <SharePanel d={d} onClose={() => setOpen(null)} />
      </Modal>
    </section>
  );
}
