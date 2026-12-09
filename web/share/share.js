// @ts-check
// Customer share page (Playbook 7.5, 10.5). Vanilla ES module. It reads the link token from the part of the address after "#" (never sent to a
// server, never in a referrer), asks the share function for the document, shows it, and sends one view beacon once a person is looking at it.
// Nothing from the document is ever put into the page as HTML: every piece of text goes in with textContent. Nothing is stored in the browser.
import { buildView, tokenFromHash, safeDownloadUrl, documentLabel, statusText, isCancelled } from './format.js';

const TIMEOUT_MS = 15000;
const REFRESH_MARGIN_S = 15;

/** @typedef {import('./format.js').View} View */
/** @typedef {{ kind: 'ok', body: Record<string, unknown> } | { kind: 'unavailable' } | { kind: 'limited' } | { kind: 'bot' } | { kind: 'error' } | { kind: 'aborted' }} Outcome */

/** A button, typed as one so it can be disabled while its action runs.
 *  @param {string} label @param {string} cls @returns {HTMLButtonElement} */
function button(label, cls) {
  const b = document.createElement('button');
  b.type = 'button'; b.className = cls; b.textContent = label;
  return b;
}

/**
 * @param {string} tag
 * @param {{ class?: string, text?: string, attrs?: Record<string, string> }} [opts]
 * @param {Node[]} [children]
 */
function el(tag, opts = {}, children = []) {
  const node = document.createElement(tag);
  if (opts.class) node.className = opts.class;
  if (opts.text !== undefined) node.textContent = opts.text;
  for (const [k, v] of Object.entries(opts.attrs ?? {})) node.setAttribute(k, v);
  for (const c of children) node.append(c);
  return node;
}

/** The address of the share function, from the page's own setting. Only https (or a local address for testing) is accepted.
 *  @param {Document} doc @returns {string | null} */
export function apiBase(doc) {
  const raw = doc.querySelector('meta[name="share-api"]')?.getAttribute('content')?.trim() ?? '';
  try {
    const u = new URL(raw);
    const local = u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
    if (u.protocol !== 'https:' && !local) return null;
    return `${u.origin}${u.pathname.replace(/\/+$/, '')}`;
  } catch { return null; }
}

/** @param {string} url @param {string} token @param {AbortSignal} signal @returns {Promise<Response>} */
function post(url, token, signal) {
  return fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }), credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', signal });
}

/** @param {string} api @param {string} token @param {AbortSignal} outer @returns {Promise<Outcome>} */
async function resolve(api, token, outer) {
  const controller = new AbortController();
  const onOuter = () => controller.abort();
  outer.addEventListener('abort', onOuter);
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await post(`${api}/resolve`, token, controller.signal);
    if (res.status === 404) return { kind: 'unavailable' };
    if (res.status === 429) return { kind: 'limited' };
    if (res.status === 403) return { kind: 'bot' };
    if (!res.ok) return { kind: 'error' };
    const body = /** @type {unknown} */ (await res.json());
    if (typeof body !== 'object' || body === null) return { kind: 'error' };
    return { kind: 'ok', body: /** @type {Record<string, unknown>} */ (body) };
  } catch {
    return outer.aborted ? { kind: 'aborted' } : { kind: 'error' };
  } finally {
    clearTimeout(timer);
    outer.removeEventListener('abort', onOuter);
  }
}

/** One counted view per page load, and only while the page is actually visible to a person (not while it is being prefetched or is in the background).
 *  @param {string} api @param {string} token */
function sendViewOnce(api, token) {
  let sent = false;
  const send = () => {
    if (sent || document.visibilityState !== 'visible') return;
    sent = true;
    document.removeEventListener('visibilitychange', send);
    fetch(`${api}/view`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ token }), credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', keepalive: true }).catch(() => { /* a missed beacon only means the view is not counted */ });
  };
  document.addEventListener('visibilitychange', send);
  send();
}

/** @param {HTMLElement} root @param {string} title @param {string} message @param {{ label: string, run: () => void } | null} retry */
function showState(root, title, message, retry) {
  document.title = title;
  const box = el('div', { class: 'state', attrs: { role: 'status' } }, [el('h1', { text: title }), el('p', { text: message })]);
  if (retry) {
    const btn = button(retry.label, 'btn');
    btn.addEventListener('click', () => { btn.disabled = true; retry.run(); });
    box.append(btn);
  }
  root.replaceChildren(box);
  root.setAttribute('aria-busy', 'false');
}

/** @param {HTMLElement} root @param {string} message */
function showLoading(root, message) {
  root.replaceChildren(el('p', { class: 'state', text: message, attrs: { role: 'status' } }));
  root.setAttribute('aria-busy', 'true');
}

/** @param {import('./format.js').Grid} g */
function gridNode(g) {
  const head = el('tr', {}, g.columns.map((c) => el('th', { class: c.align, text: c.label, attrs: { scope: 'col' } })));
  const body = g.rows.map((r) => el('tr', {}, r.map((cell, i) => el('td', { class: g.columns[i]?.align ?? 'start', text: cell }))));
  const table = el('table', {}, [el('caption', { class: 'sr-only', text: g.heading }), el('thead', {}, [head]), el('tbody', {}, body)]);
  // The whole grid scrolls sideways on a phone instead of being squeezed (playbook 11.5a). It can be focused so the keyboard can scroll it.
  return el('section', {}, [el('h2', { text: g.heading }), el('div', { class: 'scroll', attrs: { role: 'region', tabindex: '0', 'aria-label': `${g.heading}, scrolls sideways` } }, [table])]);
}

/** @param {import('./format.js').Row[]} rows */
function totalsNode(rows) {
  const trs = rows.map((r) => el('tr', { class: r.strong ? 'strong' : '' }, [el('th', { text: r.label, attrs: { scope: 'row' } }), el('td', { class: 'end', text: r.value })]));
  return el('table', { class: 'totals' }, [el('caption', { class: 'sr-only', text: 'Totals' }), el('tbody', {}, trs)]);
}

/** @param {import('./format.js').Block} b */
function blockNode(b) {
  if (b.rows.every((r) => r.label === '')) return el('section', {}, [el('h2', { text: b.heading }), el('p', { class: 'note', text: b.rows.map((r) => r.value).join('\n') })]);
  return el('section', {}, [el('h2', { text: b.heading }), totalsNode(b.rows.map((r, i) => ({ ...r, strong: b.strong === true && i === b.rows.length - 1 })))]);
}

/** @param {{ bank_name: string, account_name: string, account_number: string }} bank */
function bankNode(bank) {
  const status = el('p', { class: 'small', attrs: { role: 'status', 'aria-live': 'polite' } });
  const copy = button('Copy account number', 'btn secondary');
  copy.addEventListener('click', async () => {
    copy.disabled = true;
    try {
      if (!navigator.clipboard) throw new Error('no clipboard');
      await navigator.clipboard.writeText(bank.account_number);
      status.textContent = 'Account number copied.';
    } catch {
      status.textContent = 'Could not copy. Press and hold the number to select it.';
    } finally {
      copy.disabled = false;
    }
  });
  return el('section', {}, [
    el('h2', { text: 'Payment details' }),
    el('p', { text: `Bank: ${bank.bank_name}` }),
    el('p', { text: `Account name: ${bank.account_name}` }),
    el('p', { class: 'account', text: bank.account_number, attrs: { 'aria-label': `Account number ${bank.account_number.split('').join(' ')}` } }),
    el('div', { class: 'copy-row' }, [copy]),
    status,
  ]);
}

/**
 * @param {HTMLElement} root
 * @param {{ type: string, status: string, view: View, pdfUrl: string | null, expiresIn: number }} s
 * @param {() => void} refresh gets a new download link
 */
function showDocument(root, s, refresh) {
  const { view } = s;
  const cancelled = isCancelled(s.status);
  document.title = `${view.issuer.name} - ${view.heading}`;

  const issuer = el('header', { class: 'issuer' }, [el('p', { class: 'biz', text: view.issuer.name })]);
  for (const line of [view.issuer.address, [view.issuer.phone, view.issuer.email].filter(Boolean).join(' | '), view.issuer.registration ? `RC/Reg. No: ${view.issuer.registration}` : '', view.issuer.tin ? `TIN: ${view.issuer.tin}` : '']) {
    if (line) issuer.append(el('p', { class: 'small', text: line }));
  }

  const heading = el('h1', { text: view.heading });
  const top = el('div', {}, [heading]);
  if (s.status !== 'issued') top.append(el('span', { class: 'badge', text: statusText(s.status) }));
  if (cancelled) top.append(el('p', { class: 'banner', text: 'This document has been cancelled. It is no longer valid.', attrs: { role: 'alert' } }));

  const actions = el('div', { class: 'actions' });
  if (!cancelled) {
    if (s.pdfUrl) {
      const link = el('a', { class: 'btn', text: 'Download PDF', attrs: { href: s.pdfUrl, rel: 'noopener noreferrer', download: `${view.number}.pdf` } });
      actions.append(link);
      // The download link lives 10 minutes at most. Shortly before that, offer a fresh one instead of a link that no longer works.
      const wait = Math.max(5, s.expiresIn - REFRESH_MARGIN_S) * 1000;
      setTimeout(() => {
        const again = button('Get a new download link', 'btn');
        again.addEventListener('click', () => { again.disabled = true; refresh(); });
        link.replaceWith(again);
      }, wait);
    } else {
      actions.append(el('p', { class: 'small', text: 'The PDF is not ready yet. Please check again in a moment.' }));
    }
  }
  if (view.whatsapp) actions.append(el('a', { class: 'btn secondary', text: 'Message us on WhatsApp', attrs: { href: view.whatsapp, rel: 'noopener noreferrer', target: '_blank' } }));

  const refs = view.refs.length ? el('dl', { class: 'refs' }, view.refs.flatMap((r) => [el('dt', { text: r.label }), el('dd', { text: r.value })])) : null;
  const meta = el('div', { class: 'cols' }, [
    ...(refs ? [el('section', {}, [refs])] : []),
    ...view.parties.map((p) => el('section', {}, [el('h2', { text: p.heading }), el('p', {}, [el('strong', { text: p.name })]), ...p.lines.map((l) => el('p', { class: 'small', text: l }))])),
  ]);

  /** @type {Node[]} */
  const parts = [issuer, top, actions, meta, ...view.grids.map(gridNode)];
  if (view.totals.length) parts.push(el('section', {}, [totalsNode(view.totals)]));
  if (view.stamp) parts.push(el('section', {}, [el('span', { class: 'stamp', text: view.stamp })]));
  for (const b of view.blocks) parts.push(blockNode(b));
  if (view.bank && !cancelled) parts.push(bankNode(view.bank));
  if (view.notes) parts.push(blockNode({ heading: 'Notes', rows: [{ label: '', value: view.notes }] }));

  root.replaceChildren(...parts);
  root.setAttribute('aria-busy', 'false');
}

/** @param {HTMLElement} root */
export function start(root) {
  const token = tokenFromHash(window.location.hash);
  const api = apiBase(document);
  if (api === null) { showState(root, 'This page is not set up', 'Please contact the business that sent you this link.', null); return; }
  // A link that is not even shaped like a link gets the same page as a revoked one, and no request is made.
  if (token === null) { showState(root, 'This link is not available', 'It may have been withdrawn or may have expired. Please contact the business that sent it.', null); return; }

  /** @type {AbortController | null} */
  let current = null;
  let counted = false;

  /** @param {boolean} first */
  const load = async (first) => {
    current?.abort();
    const controller = new AbortController();
    current = controller;
    if (first) showLoading(root, 'Loading your document…');
    const out = await resolve(api, token, controller.signal);
    if (out.kind === 'aborted' || current !== controller) return;
    const again = { label: 'Try again', run: () => { void load(true); } };
    if (out.kind === 'unavailable') { showState(root, 'This link is not available', 'It may have been withdrawn or may have expired. Please contact the business that sent it.', null); return; }
    if (out.kind === 'limited') { showState(root, 'Too many attempts', 'Please wait a minute and try again.', again); return; }
    if (out.kind === 'bot') { showState(root, 'Open this link in a web browser', 'This link cannot be opened by this program.', null); return; }
    if (out.kind === 'error') { showState(root, 'We could not load your document', 'Check your connection and try again.', again); return; }
    const b = out.body;
    try {
      if (b.available !== true || typeof b.document_type !== 'string' || typeof b.status !== 'string') throw new Error('shape');
      const view = buildView(b.document_type, b.snapshot);
      const pdf = typeof b.pdf === 'object' && b.pdf !== null ? /** @type {Record<string, unknown>} */ (b.pdf) : null;
      const expiresIn = pdf && typeof pdf.expires_in === 'number' && pdf.expires_in > 0 ? Math.min(pdf.expires_in, 600) : 600;
      showDocument(root, { type: documentLabel(b.document_type), status: b.status, view, pdfUrl: pdf ? safeDownloadUrl(pdf.url) : null, expiresIn }, () => { void load(false); });
      if (!counted) { counted = true; sendViewOnce(api, token); }
    } catch {
      showState(root, 'We could not show this document', 'Please try again later or contact the business that sent it.', again);
    }
  };
  void load(true);
}

const app = document.getElementById('app');
if (app) start(app);
