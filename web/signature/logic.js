// @ts-check
// Pure rules for the Signature and Stamp screen: the fixed texts, what to say for each kind of outcome, the checks made before a file is sent, and the
// way a ticket is polled. No DOM, no network, no clock, so every rule is tested in Node.

/** The only text the playbook allows for ANY failed signature (Playbook 11.11): shown in an alert region with a Retry button. */
export const QUALITY_MESSAGE = 'Signature not clear, please retake on plain white paper with black pen.';
/** The text shown, with every control disabled, while the device is offline (Playbook 11.11). Nothing is queued. */
export const OFFLINE_MESSAGE = 'Connect to internet to change signature.';

export const MAX_FILE_BYTES = 5 * 1024 * 1024;           // the cleaning worker's own limit; a larger file is not even sent
export const ACCEPT = 'image/png,image/jpeg';
export const POLL_LIMIT_MS = 10 * 60 * 1000;              // a ticket lives ten minutes
export const MFA_CODE = /^[0-9]{6}$/;

/** @typedef {'signin' | 'mfa' | 'blocked' | 'denied' | 'offline' | 'expired' | 'not_ready' | 'not_found' | 'no_signature' | 'rejected' | 'error' | 'cancelled'} FailKind */

/** What the person is told for an outcome that is not a success. A refused signature file always gets the one fixed sentence.
 *  @param {FailKind} kind @returns {string} */
export function failureText(kind) {
  switch (kind) {
    case 'rejected': return QUALITY_MESSAGE;
    case 'offline': return OFFLINE_MESSAGE;
    case 'blocked': return 'Changes are not allowed on this account right now.';
    case 'denied': return 'Only the Owner can change the signature and stamp.';
    case 'expired': return 'That took too long. Please try again.';
    case 'signin': return 'Please sign in again.';
    case 'mfa': return 'Please confirm with your authenticator code.';
    case 'not_ready': return 'Your signature is still being checked. Please wait a moment.';
    case 'not_found': return 'That upload is no longer available. Please try again.';
    case 'no_signature': return 'There is no signature to remove.';
    case 'cancelled': return '';
    default: return 'Something went wrong. Please try again.';
  }
}

/** A file is checked by its size and its declared type before sending, to save a pointless upload. The real decision is the server's, by the file's bytes.
 *  @param {{ size: number, type: string }} file @returns {boolean} */
export function worthSending(file) {
  return Number.isFinite(file.size) && file.size > 0 && file.size <= MAX_FILE_BYTES && (file.type === 'image/png' || file.type === 'image/jpeg');
}

/** Pause before the next look at a ticket: quick at first, then slower, never more than four seconds.
 *  @param {number} attempt zero for the first look @returns {number} */
export function pollDelayMs(attempt) {
  return Math.min(4000, 700 + Math.max(0, attempt) * 300);
}

/** The stamp name check, in words.
 *  @param {unknown} fit what the database answered (stamp_fit)
 *  @returns {{ ok: boolean, text: string }} */
export function fitText(fit) {
  if (typeof fit !== 'object' || fit === null) return { ok: false, text: 'The name could not be checked.' };
  const f = /** @type {Record<string, unknown>} */ (fit);
  if (f.ok === true) {
    const rows = Array.isArray(f.rows) ? f.rows.filter((r) => typeof r === 'string') : [];
    const size = typeof f.size_pt === 'number' || typeof f.size_pt === 'string' ? String(f.size_pt) : '';
    const how = rows.length === 2 ? 'on two rows' : 'on one row';
    return { ok: true, text: size ? `This name fits the stamp ${how} at ${size} pt.` : `This name fits the stamp ${how}.` };
  }
  const reason = typeof f.reason === 'string' ? f.reason : 'The name does not fit the stamp.';
  return { ok: false, text: reason };
}

/** A friendly date for the sample lines of the preview (the screen does not know the Owner's name, so the sample says so).
 *  @param {Date} d @returns {string} */
export function sampleDate(d) {
  const months = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
  return `${String(d.getDate()).padStart(2, '0')} ${months[d.getMonth()]} ${d.getFullYear()}`;
}

/** Only an https address (or a local one for testing) on the project's own host may receive the file or supply the preview picture.
 *  @param {string} candidate @param {string} projectUrl @returns {string | null} */
export function sameProjectUrl(candidate, projectUrl) {
  try {
    const u = new URL(candidate); const p = new URL(projectUrl);
    const local = u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost');
    if (u.protocol !== 'https:' && !local) return null;
    return u.origin === p.origin ? u.toString() : null;
  } catch { return null; }
}
