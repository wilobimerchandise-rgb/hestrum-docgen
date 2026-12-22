// @ts-check
// The Signature and Stamp screen (Playbook 11.11). Owner only, online only. Every change needs a fresh authenticator code, and the database decides who may do
// what: this page only shows what the database allowed. MWG guides applied: declarative-dialog-popover-control (native dialog, opened with showModal, closed
// with close(), Escape cancels) and accessible-error-announcement (alert region and polite status region, text never by colour alone).
import { QUALITY_MESSAGE, OFFLINE_MESSAGE, failureText, worthSending, pollDelayMs, fitText, sampleDate, POLL_LIMIT_MS, MFA_CODE } from './logic.js';
import { createPad } from './pad.js';

const STAMP_DEBOUNCE_MS = 400;

/** @typedef {import('./api.js').createApi extends (...a: never[]) => infer R ? R : never} Api */
/** @typedef {{ signIn(e: string, p: string): Promise<{ kind: string }>, confirmCode(c: string): Promise<{ kind: string }>, needsCode(): boolean }} AuthLike */

/** @template {HTMLElement} T @param {Document} doc @param {string} id @param {new () => T} type @returns {T} */
function need(doc, id, type) {
  const e = doc.getElementById(id);
  if (!(e instanceof type)) throw new Error(`missing #${id}`);
  return e;
}

/** @param {{ doc: Document, win: Window, api: Api, auth: AuthLike }} deps */
export function createScreen({ doc, win, api, auth }) {
  const q = (/** @type {string} */ id) => need(doc, id, HTMLElement);
  const btn = (/** @type {string} */ id) => need(doc, id, HTMLButtonElement);
  const inp = (/** @type {string} */ id) => need(doc, id, HTMLInputElement);
  const dlg = (/** @type {string} */ id) => need(doc, id, HTMLDialogElement);
  const app = q('app'); const statusEl = q('status'); const screen = q('screen'); const signin = q('signin');
  const offlineEl = q('offline'); const alertBox = q('alert'); const alertText = q('alert-text'); const retry = btn('retry');
  const sigState = q('sig-state'); const working = q('working'); const workingText = q('working-text'); const preview = q('preview');
  const showSig = inp('show-sig'); const showSigHint = q('show-sig-hint'); const showStamp = inp('show-stamp');
  const stampName = inp('stamp-name'); const stampFit = q('stamp-fit'); const stampPrinted = q('stamp-printed');
  const fileInputs = { upload: inp('file-upload'), camera: inp('file-camera'), gallery: inp('file-gallery') };
  const drawDialog = dlg('draw-dialog'); const removeDialog = dlg('remove-dialog'); const codeDialog = dlg('code-dialog');
  const stop = new AbortController(); const sig = { signal: stop.signal };

  /** @type {{ hasSignature: boolean, showSignature: boolean, showStamp: boolean, businessName: string, stampName: string | null, printedName: string } | null} */
  let settings = null;
  let busy = false;
  let online = win.navigator.onLine;
  /** @type {AbortController | null} */ let flow = null;
  /** @type {AbortController | null} */ let fitCheck = null;
  /** @type {ReturnType<typeof setTimeout> | null} */ let fitTimer = null;
  /** @type {ReturnType<typeof createPad> | null} */ let pad = null;
  /** @type {string | null} */ let readyTicket = null;
  /** @type {'upload' | 'camera' | 'gallery' | 'draw'} */ let lastSource = 'upload';

  const controls = () => /** @type {(HTMLButtonElement | HTMLInputElement)[]} */ (
    [...doc.querySelectorAll('#screen button, #screen input')].filter((e) => e instanceof HTMLButtonElement || e instanceof HTMLInputElement));

  /** One place decides what is enabled: offline or busy disables everything (Playbook 11.11); the rest follows the saved state. */
  function refresh() {
    const off = !online;
    offlineEl.hidden = !off; offlineEl.textContent = off ? OFFLINE_MESSAGE : '';
    const lock = off || busy;
    for (const c of controls()) c.disabled = lock;
    for (const i of Object.values(fileInputs)) i.disabled = lock;
    btn('cancel-working').disabled = false;
    for (const l of doc.querySelectorAll('label.btn')) l.setAttribute('aria-disabled', String(lock));
    if (settings !== null && !lock) {
      showSig.disabled = !settings.hasSignature;
      btn('remove-open').disabled = !settings.hasSignature;
      stampName.disabled = false;
    }
    if (readyTicket === null) btn('use-sig').disabled = true;
    app.setAttribute('aria-busy', String(busy));
  }

  /** @param {string} text @param {boolean} [canRetry] */
  function showAlert(text, canRetry = false) {
    alertText.textContent = text; alertBox.hidden = text === ''; retry.hidden = !canRetry || text === '';
    if (text !== '') retry.disabled = !online;
  }
  const clearAlert = () => showAlert('');

  function paint() {
    if (settings === null) return;
    sigState.textContent = settings.hasSignature ? 'A signature is saved.' : 'No signature saved yet.';
    showSig.checked = settings.hasSignature && settings.showSignature;
    showSigHint.textContent = settings.hasSignature ? 'When off, documents leave the signature box blank for a pen.' : 'Turns on once you save a signature.';
    showStamp.checked = settings.showStamp;
    stampName.value = settings.stampName ?? '';
    stampPrinted.textContent = `The stamp prints: ${settings.printedName}`;
    stampFit.textContent = '';
    refresh();
  }

  async function load() {
    busy = true; refresh();
    const r = await api.load();
    busy = false;
    if (r.kind === 'ok') {
      settings = { hasSignature: r.signature.version_id !== null, showSignature: r.signature.show_signature, showStamp: r.signature.show_stamp,
        businessName: r.stamp.business_name, stampName: r.stamp.stamp_name, printedName: r.stamp.printed_name };
      statusEl.hidden = true; signin.hidden = true; screen.hidden = false; paint(); app.focus();
      return;
    }
    if (r.kind === 'signin') { showSignIn(); return; }
    statusEl.hidden = false; statusEl.textContent = failureText(/** @type {import('./logic.js').FailKind} */ (r.kind));
    app.setAttribute('aria-busy', 'false');
  }

  function showSignIn() {
    statusEl.hidden = true; screen.hidden = true; signin.hidden = false; app.setAttribute('aria-busy', 'false'); inp('email').focus();
  }

  /** Asks for the authenticator code in a native dialog. Resolves true once the database will accept a change, false if the person gave up.
   *  @returns {Promise<boolean>} */
  function askCode() {
    return new Promise((resolve) => {
      const form = need(doc, 'code-form', HTMLFormElement); const field = inp('code'); const err = q('code-error'); const submit = btn('code-submit');
      let done = false;
      const end = (/** @type {boolean} */ ok) => { if (done) return; done = true; ac.abort(); if (codeDialog.open) codeDialog.close(); resolve(ok); };
      const ac = new AbortController();
      err.hidden = true; field.value = ''; submit.disabled = false;
      if (!auth.needsCode()) { showAlert('This account has no authenticator app yet. Add one to your account, then try again.'); resolve(false); return; }
      form.addEventListener('submit', async (e) => {
        e.preventDefault();
        if (!MFA_CODE.test(field.value)) { err.textContent = 'Enter the 6 digits.'; err.hidden = false; return; }
        submit.disabled = true;
        const r = await auth.confirmCode(field.value);
        submit.disabled = false;
        if (r.kind === 'ok') { end(true); return; }
        err.textContent = r.kind === 'bad_code' ? 'That code is not right. Try the newest code.' : r.kind === 'offline' ? OFFLINE_MESSAGE : 'Could not check the code. Try again.';
        err.hidden = false; field.select();
      }, { signal: ac.signal });
      btn('code-cancel').addEventListener('click', () => end(false), { signal: ac.signal });
      codeDialog.addEventListener('cancel', (e) => { e.preventDefault(); end(false); }, { signal: ac.signal });
      codeDialog.showModal(); field.focus();
    });
  }

  /** Runs a change. If the database says the authenticator proof is old, asks for the code and runs it once more.
   *  @template {{ kind: string }} R @param {() => Promise<R>} task @returns {Promise<R | { kind: 'cancelled' }>} */
  async function withProof(task) {
    let r = await task();
    if (r.kind === 'mfa') {
      if (!(await askCode())) return { kind: 'cancelled' };
      r = await task();
    }
    return r;
  }

  /** @param {{ kind: string }} r @returns {boolean} true when the call worked */
  function reportFailure(r) {
    if (r.kind === 'ok') return true;
    if (r.kind === 'cancelled') return false;
    if (r.kind === 'signin') { showSignIn(); return false; }
    showAlert(failureText(/** @type {import('./logic.js').FailKind} */ (r.kind)), r.kind === 'rejected');
    return false;
  }

  /** @param {number} ms @param {AbortSignal} signal @returns {Promise<void>} */
  const sleep = (ms, signal) => new Promise((resolve) => {
    const t = setTimeout(resolve, ms); signal.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });

  function resetPreview() {
    readyTicket = null; preview.hidden = true;
    for (const id of ['prev-light', 'prev-dark']) q(id).removeAttribute('src');
  }

  /** The whole upload: ticket, file, wait for the cleaning worker, preview. @param {Blob} blob */
  async function startFlow(blob) {
    if (busy || !online) return;
    clearAlert(); resetPreview();
    if (!worthSending(blob)) { showAlert(QUALITY_MESSAGE, true); return; }
    busy = true; flow = new AbortController(); const signal = flow.signal;
    working.hidden = false; workingText.textContent = 'Starting\u2026'; refresh(); btn('cancel-working').disabled = false;
    try {
      const started = await withProof(() => api.startUpload(signal));
      if (started.kind !== 'ok') { reportFailure(started); return; }
      const t = /** @type {{ ticketId: string, uploadUrl: string, expiresAt: number }} */ (started.data);
      workingText.textContent = 'Sending\u2026';
      const sent = await api.sendFile(t.uploadUrl, blob, signal);
      if (sent.kind !== 'ok') { reportFailure(sent); return; }
      workingText.textContent = 'Checking your signature\u2026';
      const until = Math.min(t.expiresAt, Date.now() + POLL_LIMIT_MS);
      for (let attempt = 0; !signal.aborted; attempt++) {
        if (Date.now() > until) { showAlert(failureText('expired')); return; }
        await sleep(pollDelayMs(attempt), signal);
        if (signal.aborted) return;
        const s = await api.ticket(t.ticketId, signal);
        if (s.kind !== 'ok') { if (s.kind === 'cancelled') return; reportFailure(s); return; }
        if (s.ticket.state === 'rejected') { showAlert(QUALITY_MESSAGE, true); return; }
        if (s.ticket.state === 'expired') { showAlert(failureText('expired')); return; }
        if (s.ticket.state === 'cleaned' || s.ticket.state === 'saved') {
          if (s.ticket.preview_url === null) { showAlert(failureText('error')); return; }
          showPreview(t.ticketId, s.ticket.preview_url);
          return;
        }
      }
    } finally {
      busy = false; flow = null; working.hidden = true; refresh();
    }
  }

  /** @param {string} ticketId @param {string} url */
  function showPreview(ticketId, url) {
    const when = sampleDate(new Date());
    for (const id of ['prev-light', 'prev-dark']) { const i = need(doc, id, HTMLImageElement); i.referrerPolicy = 'no-referrer'; i.src = url; }
    q('prev-date').textContent = when; q('prev-date-dark').textContent = when;
    readyTicket = ticketId; preview.hidden = false; btn('use-sig').disabled = false; btn('use-sig').focus();
  }

  async function saveReady() {
    const ticket = readyTicket;
    if (ticket === null || busy || !online) return;
    clearAlert(); busy = true; refresh();
    try {
      const r = await withProof(() => api.saveSignature(ticket));
      if (r.kind === 'rejected') { resetPreview(); showAlert(QUALITY_MESSAGE, true); return; }
      if (!reportFailure(r)) return;
      resetPreview(); await afterChange('Signature saved.');
    } finally { busy = false; refresh(); }
  }

  /** @param {string} message */
  async function afterChange(message) {
    const r = await api.load();
    if (r.kind === 'ok') {
      settings = { hasSignature: r.signature.version_id !== null, showSignature: r.signature.show_signature, showStamp: r.signature.show_stamp,
        businessName: r.stamp.business_name, stampName: r.stamp.stamp_name, printedName: r.stamp.printed_name };
      paint();
    }
    statusEl.hidden = false; statusEl.textContent = message;
  }

  /** The two switches are sent together; on any failure the switch goes back to what the database holds. */
  async function sendToggles() {
    if (settings === null || busy || !online) return;
    const want = { s: showSig.checked, t: showStamp.checked };
    clearAlert(); busy = true; refresh();
    try {
      const r = await withProof(() => api.setToggles(want.s, want.t));
      if (r.kind === 'ok') { await afterChange('Saved.'); return; }
      reportFailure(r); paint();
    } finally { busy = false; refresh(); }
  }

  async function removeNow() {
    if (busy || !online) return;
    removeDialog.close(); clearAlert(); busy = true; refresh();
    try {
      const r = await withProof(() => api.removeSignature());
      if (r.kind === 'ok') { resetPreview(); await afterChange('Signature removed.'); return; }
      reportFailure(r);
    } finally { busy = false; refresh(); }
  }

  function scheduleFit() {
    if (fitTimer !== null) clearTimeout(fitTimer);
    fitCheck?.abort();
    const name = stampName.value;
    if (name.trim() === '') { stampFit.textContent = 'The stamp will use your Business Name.'; return; }
    fitTimer = setTimeout(async () => {
      fitCheck = new AbortController();
      const r = await api.checkStampName(name, fitCheck.signal);
      if (r.kind === 'cancelled') return;
      if (r.kind !== 'ok') { stampFit.textContent = failureText(/** @type {import('./logic.js').FailKind} */ (r.kind)); return; }
      const f = fitText(r.data);
      stampFit.textContent = `${f.ok ? 'OK: ' : 'Does not fit: '}${f.text}`;
    }, STAMP_DEBOUNCE_MS);
  }

  /** @param {string} name */
  async function saveStamp(name) {
    if (busy || !online) return;
    clearAlert(); busy = true; refresh();
    try {
      const r = await withProof(() => api.setStampName(name));
      if (r.kind === 'ok') { await afterChange(name.trim() === '' ? 'The stamp now uses your Business Name.' : 'Stamp name saved.'); return; }
      if (r.kind === 'unfit') { stampFit.textContent = `Does not fit: ${r.reason}`; stampName.focus(); return; }
      reportFailure(r);
    } finally { busy = false; refresh(); }
  }

  /** @param {'upload' | 'camera' | 'gallery'} which */
  function bindFile(which) {
    const input = fileInputs[which];
    input.addEventListener('change', () => {
      const f = input.files?.[0]; lastSource = which; input.value = '';
      if (f) void startFlow(f); }, sig);
  }

  function openPad() {
    if (busy || !online) return;
    lastSource = 'draw'; clearAlert();
    if (pad === null) {
      pad = createPad(need(doc, 'pad', HTMLCanvasElement));
      pad.onChange(() => { btn('pad-use').disabled = pad?.isEmpty() ?? true; });
    }
    pad.clear(); drawDialog.showModal();
  }

  function wire() {
    stampName.addEventListener('input', scheduleFit, sig);
    bindFile('upload'); bindFile('camera'); bindFile('gallery');
    btn('draw-open').addEventListener('click', openPad, sig);
    btn('pad-undo').addEventListener('click', () => pad?.undo(), sig);
    btn('pad-clear').addEventListener('click', () => pad?.clear(), sig);
    btn('pad-cancel').addEventListener('click', () => drawDialog.close(), sig);
    btn('pad-use').addEventListener('click', async () => {
      const blob = pad ? await pad.toBlob() : null; drawDialog.close();
      if (blob) void startFlow(blob); else showAlert(QUALITY_MESSAGE, true);
    }, sig);
    btn('use-sig').addEventListener('click', () => void saveReady(), sig);
    btn('discard-sig').addEventListener('click', () => { resetPreview(); clearAlert(); }, sig);
    btn('cancel-working').addEventListener('click', () => flow?.abort(), sig);
    btn('remove-open').addEventListener('click', () => { if (!busy && online) removeDialog.showModal(); }, sig);
    btn('remove-cancel').addEventListener('click', () => removeDialog.close(), sig);
    btn('remove-confirm').addEventListener('click', () => void removeNow(), sig);
    showSig.addEventListener('change', () => void sendToggles(), sig);
    showStamp.addEventListener('change', () => void sendToggles(), sig);
    need(doc, 'stamp-form', HTMLFormElement).addEventListener('submit', (e) => { e.preventDefault(); void saveStamp(stampName.value); }, sig);
    btn('stamp-clear').addEventListener('click', () => void saveStamp(''), sig);
    retry.addEventListener('click', () => {
      clearAlert();
      if (lastSource === 'draw') openPad(); else fileInputs[lastSource].click();
    }, sig);
    need(doc, 'signin-form', HTMLFormElement).addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = q('signin-error'); const submit = need(doc, 'signin-form', HTMLFormElement).querySelector('button[type="submit"]');
      if (submit instanceof HTMLButtonElement) submit.disabled = true;
      err.hidden = true;
      const r = await auth.signIn(inp('email').value, inp('password').value);
      inp('password').value = '';
      if (submit instanceof HTMLButtonElement) submit.disabled = false;
      if (r.kind === 'needs_code') { if (!(await askCode())) { err.textContent = 'Sign-in not finished.'; err.hidden = false; return; } }
      else if (r.kind !== 'ok') {
        err.textContent = r.kind === 'bad_credentials' ? 'Email or password is not right.' : r.kind === 'offline' ? OFFLINE_MESSAGE : 'Could not sign in. Try again.';
        err.hidden = false; return;
      }
      await load();
    }, sig);
    win.addEventListener('online', () => { online = true; refresh(); }, sig);
    win.addEventListener('offline', () => { online = false; refresh(); }, sig);
  }

  return {
    start() {
      wire();
      if (!screen.hidden) return;
      showSignIn();
      refresh();
    },
    destroy() { stop.abort(); flow?.abort(); fitCheck?.abort(); if (fitTimer !== null) clearTimeout(fitTimer); pad?.destroy(); },
  };
}
