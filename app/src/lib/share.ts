// The customer link, the WhatsApp message, and the one call that is not a database function: asking for a PDF link. All pure or injected, so each is
// tested without a browser. Nothing here stores anything.

const TOKEN = /^[0-9a-f]{64}$/;

/** The address the customer opens: the share page, then # and the token. The token stays after the # so it is never sent to any server or written to a log. */
export function shareUrl(sharePage: string, base: string, token: string): string | null {
  if (!TOKEN.test(token)) return null;
  let u: URL;
  try { u = new URL(sharePage, base); } catch { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  u.hash = ''; u.search = '';
  return `${u.href}#${token}`;
}

/** A WhatsApp message with no number filled in: WhatsApp lets the person pick the contact. The text names the document and carries the link. */
export function whatsappShare(docLabel: string, link: string): string {
  const text = `Hello, here is your ${docLabel} from us: ${link}`;
  return `https://wa.me/?text=${encodeURIComponent(text)}`;
}

/** A link expiry from a "days" choice, as an ISO time in the future. 0 or "no expiry" gives null. A bad number gives undefined. */
export function expiryFromDays(days: string, now: number): string | null | undefined {
  if (days === '') return null;
  if (!/^[0-9]{1,3}$/.test(days)) return undefined;
  const n = Number(days);
  if (n === 0) return null;
  if (n > 365) return undefined;
  return new Date(now + n * 86_400_000).toISOString();
}

export type PdfLinkResult = { ok: true; url: string; filename: string } | { ok: false; kind: 'signin' | 'denied' | 'missing' | 'not_ready' | 'offline' | 'cancelled' | 'error' };

/** Ask the PDF link function for a signed link to one issued document's PDF. The answer is checked: it must be an https address. */
export async function requestPdfLink(
  o: { url: string; anonKey: string; token: string; documentId: string; fetchFn?: typeof fetch; signal?: AbortSignal; timeoutMs?: number },
): Promise<PdfLinkResult> {
  const doFetch = o.fetchFn ?? ((i: RequestInfo | URL, n?: RequestInit) => fetch(i, n));
  const controller = new AbortController();
  const onOuter = () => controller.abort();
  o.signal?.addEventListener('abort', onOuter);
  const timer = setTimeout(() => controller.abort(), o.timeoutMs ?? 15000);
  try {
    const res = await doFetch(o.url, {
      method: 'POST', body: JSON.stringify({ kind: 'document', document_id: o.documentId }), credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', redirect: 'error',
      signal: controller.signal, headers: { 'Content-Type': 'application/json', apikey: o.anonKey, Authorization: `Bearer ${o.token}` },
    });
    if (res.status === 401) return { ok: false, kind: 'signin' };
    if (res.status === 403) return { ok: false, kind: 'denied' };
    if (res.status === 404) return { ok: false, kind: 'missing' };
    if (res.status === 409) return { ok: false, kind: 'not_ready' };
    if (!res.ok) return { ok: false, kind: 'error' };
    let body: unknown = null;
    try { body = await res.json(); } catch { body = null; }
    const b = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
    if (typeof b.url !== 'string' || !/^https:\/\/[^\s/]+\//.test(b.url)) return { ok: false, kind: 'error' };
    return { ok: true, url: b.url, filename: typeof b.filename === 'string' && /^[A-Za-z0-9._-]{1,60}$/.test(b.filename) ? b.filename : 'document.pdf' };
  } catch {
    if (o.signal?.aborted) return { ok: false, kind: 'cancelled' };
    return { ok: false, kind: typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'error' };
  } finally { clearTimeout(timer); o.signal?.removeEventListener('abort', onOuter); }
}

export const pdfError = (kind: Exclude<PdfLinkResult, { ok: true }>['kind']): string => ({
  signin: 'Please sign in again.', denied: 'You do not have permission to download this.', missing: 'This document does not exist, or you cannot see it.',
  not_ready: 'The PDF is still being prepared. Try again in a minute.', offline: 'You are offline. Connect to the internet and try again.', cancelled: '', error: 'Could not get the PDF. Try again.',
})[kind];
