// The email sender (Playbook 10.4, 9.4). It takes queued messages from the database outbox, sends them, and records the result.
//
// What it guarantees:
//  * A message is never reported as sent unless the mail provider accepted it.
//  * A message that was sent is never reported as failed. If recording "sent" keeps failing, the program says so loudly and leaves the
//    row alone; the message may then go out a second time after the 5 minute lease ends, which is why every send carries the fixed
//    idempotency key `email-outbox-<id>`. A provider that honours that key will not send it twice.
//  * One slow or failing message never blocks the others, and a batch always finishes well inside the 5 minute database lease
//    (at most 10 messages, 20 seconds each).
//  * The Owner's address is checked before use. A line break in an address or subject can never add a header.
//  * Logs carry ids and outcomes only: never an address, a subject or a body (bodies contain masked account numbers).
//
// The database, the mail provider and the Owner's address lookup are passed in, so each can be tested and replaced on its own.

export type OutboxMessage = { id: number; attempt: number; recipient: string; subject: string; body: string };

export interface Store {
  queueOwnerAlertEmails(): Promise<number>;
  queueSubscriptionReminders(): Promise<number>;
  claim(limit: number): Promise<OutboxMessage[]>;
  markSent(id: number, attempt: number, providerRef: string | null): Promise<void>;
  markFailed(id: number, attempt: number, error: string): Promise<'queued' | 'failed'>;
}

export type Mail = { to: string; subject: string; text: string; idempotencyKey: string };

export interface Mailer {
  // Resolve only when the provider has accepted the message. Reject otherwise. Must honour `signal` where the provider allows it.
  send(mail: Mail, signal: AbortSignal): Promise<{ providerRef: string | null }>;
}

export interface Directory {
  // The Owner's current address, or null when none is set.
  ownerAddress(): Promise<string | null>;
}

export interface Logger {
  info(event: string, data: Record<string, unknown>): void;
  error(event: string, data: Record<string, unknown>): void;
}

export type Deps = {
  store: Store;
  mailer: Mailer;
  directory: Directory;
  logger: Logger;
  sleep?: (ms: number) => Promise<void>;
  sendTimeoutMs?: number;
};

export const BATCH_SIZE = 10;
export const SEND_TIMEOUT_MS = 20_000;
export const MARK_SENT_TRIES = 3;
const MARK_SENT_PAUSE_MS = [250, 1000];
const MAX_ERROR_LENGTH = 300;
export const MAX_ROUNDS = 5;

export function staticDirectory(address: string | undefined | null): Directory {
  return { ownerAddress: async () => (address ?? '').trim() || null };
}

// One plain address, no display name, no list, no control characters.
export function validAddress(a: string): boolean {
  if (a.length > 254 || a.length < 6) return false;
  if (!/^[^\s@<>",;:\\()[\]]+@[^\s@<>",;:\\()[\]]+\.[^\s@<>",;:\\()[\]]+$/.test(a)) return false;
  const [local, domain] = a.split('@');
  return local.length <= 64 && !domain.startsWith('.') && !domain.endsWith('.') && !domain.includes('..') && !local.startsWith('.') && !local.endsWith('.');
}

export function cleanSubject(s: string): string {
  return s.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim();
}

export function cleanError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  const one = raw.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, ' ').replace(/\s+/g, ' ').trim();
  return (one || 'SEND_FAILED').slice(0, MAX_ERROR_LENGTH);
}

const realSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function sendWithTimeout(mailer: Mailer, mail: Mail, ms: number): Promise<{ providerRef: string | null }> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const sending = mailer.send(mail, controller.signal);
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => { controller.abort(); reject(new Error('SEND_TIMEOUT')); }, ms);
  });
  try { return await Promise.race([sending, timeout]); } finally { clearTimeout(timer); }
}

export type BatchResult = { claimed: number; sent: number; retried: number; gaveUp: number; markSentFailed: number; leaseLost: number; recordFailed: number };
const emptyBatch = (): BatchResult => ({ claimed: 0, sent: 0, retried: 0, gaveUp: 0, markSentFailed: 0, leaseLost: 0, recordFailed: 0 });

export async function processBatch(deps: Deps, limit: number = BATCH_SIZE): Promise<BatchResult> {
  const { store, mailer, directory, logger } = deps;
  const sleep = deps.sleep ?? realSleep;
  const timeoutMs = deps.sendTimeoutMs ?? SEND_TIMEOUT_MS;
  const result = emptyBatch();
  const messages = await store.claim(limit);
  result.claimed = messages.length;
  if (messages.length === 0) return result;

  // The address is looked up once per batch, and only when there is something to send.
  let address: string | null = null;
  let addressError: string | null = null;
  try {
    address = await directory.ownerAddress();
    if (address === null) addressError = 'OWNER_ADDRESS_MISSING';
    else if (!validAddress(address)) { addressError = 'OWNER_ADDRESS_INVALID'; address = null; }
  } catch (e) {
    addressError = 'OWNER_ADDRESS_LOOKUP_FAILED';
    logger.error('owner_address_lookup_failed', { error: cleanError(e) });
  }

  const fail = async (m: OutboxMessage, error: string) => {
    try {
      const outcome = await store.markFailed(m.id, m.attempt, error);
      if (outcome === 'failed') result.gaveUp++; else result.retried++;
      logger.info('email_failed', { id: m.id, attempt: m.attempt, outcome, error });
    } catch (e) {
      const msg = cleanError(e);
      if (msg.includes('EMAIL_LEASE_LOST')) result.leaseLost++; else result.recordFailed++;
      logger.error('mark_failed_error', { id: m.id, attempt: m.attempt, error: msg });
    }
  };

  for (const m of messages) {
    if (addressError !== null || address === null) { await fail(m, addressError ?? 'OWNER_ADDRESS_MISSING'); continue; }
    const mail: Mail = { to: address, subject: cleanSubject(m.subject), text: m.body, idempotencyKey: `email-outbox-${m.id}` };
    let accepted: { providerRef: string | null };
    try {
      accepted = await sendWithTimeout(mailer, mail, timeoutMs);
    } catch (e) {
      await fail(m, cleanError(e));
      continue;
    }
    // The provider has the message. From here on it is never marked failed.
    let recorded = false;
    let leaseLostHere = false;
    for (let attempt = 1; attempt <= MARK_SENT_TRIES && !recorded; attempt++) {
      try {
        await store.markSent(m.id, m.attempt, accepted.providerRef);
        recorded = true;
        result.sent++;
        logger.info('email_sent', { id: m.id, attempt: m.attempt });
      } catch (e) {
        const msg = cleanError(e);
        if (msg.includes('EMAIL_LEASE_LOST')) { leaseLostHere = true; result.leaseLost++; logger.error('mark_sent_lease_lost', { id: m.id, attempt: m.attempt }); break; }
        logger.error('mark_sent_error', { id: m.id, attempt: m.attempt, try: attempt, error: msg });
        if (attempt < MARK_SENT_TRIES) await sleep(MARK_SENT_PAUSE_MS[attempt - 1] ?? 1000);
      }
    }
    if (!recorded && !leaseLostHere) {
      result.markSentFailed++;
      logger.error('SENT_BUT_NOT_RECORDED', { id: m.id, attempt: m.attempt, idempotencyKey: mail.idempotencyKey });
    }
  }
  return result;
}

export type TickResult = {
  ok: boolean; queuedAlerts: number; queuedReminders: number; rounds: number;
  claimed: number; sent: number; retried: number; gaveUp: number; markSentFailed: number; leaseLost: number; recordFailed: number; errors: string[];
};

// One run of the whole job. Safe to run as often as you like (every 5 minutes is the intended rhythm): queueing is deduplicated in the
// database, claiming is leased, and the owner is never emailed twice for the same reminder or alert.
export async function tick(deps: Deps, opts: { batchSize?: number; maxRounds?: number } = {}): Promise<TickResult> {
  const { store, logger } = deps;
  const batchSize = opts.batchSize ?? BATCH_SIZE;
  const maxRounds = opts.maxRounds ?? MAX_ROUNDS;
  const out: TickResult = { ok: true, queuedAlerts: 0, queuedReminders: 0, rounds: 0, claimed: 0, sent: 0, retried: 0, gaveUp: 0, markSentFailed: 0, leaseLost: 0, recordFailed: 0, errors: [] };

  // A problem queueing one kind of email must not stop the other, or the sending of what is already queued.
  try { out.queuedAlerts = await store.queueOwnerAlertEmails(); } catch (e) { out.ok = false; out.errors.push('QUEUE_ALERTS_FAILED'); logger.error('queue_alerts_failed', { error: cleanError(e) }); }
  try { out.queuedReminders = await store.queueSubscriptionReminders(); } catch (e) { out.ok = false; out.errors.push('QUEUE_REMINDERS_FAILED'); logger.error('queue_reminders_failed', { error: cleanError(e) }); }

  for (let round = 0; round < maxRounds; round++) {
    const r = await processBatch(deps, batchSize);          // a database failure while claiming is thrown: the scheduler must see the run fail
    out.rounds++;
    out.claimed += r.claimed; out.sent += r.sent; out.retried += r.retried; out.gaveUp += r.gaveUp;
    out.markSentFailed += r.markSentFailed; out.leaseLost += r.leaseLost; out.recordFailed += r.recordFailed;
    if (r.markSentFailed > 0 || r.recordFailed > 0) out.ok = false;
    if (r.claimed < batchSize) break;                         // the queue is empty
  }
  logger.info('tick_done', { ok: out.ok, queuedAlerts: out.queuedAlerts, queuedReminders: out.queuedReminders, rounds: out.rounds, claimed: out.claimed, sent: out.sent, retried: out.retried, gaveUp: out.gaveUp });
  return out;
}
