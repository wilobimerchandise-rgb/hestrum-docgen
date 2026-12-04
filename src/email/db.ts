// The database side of the email sender: the five functions the `email_worker` role may call (migration 0017), and nothing else.
// `client` is any object with a node-postgres style query(text, params) connected AS the email_worker role, never the service key.
// Every answer is checked before use: a malformed row throws, so it can never be sent half-understood.
import type { OutboxMessage, Store } from './worker.ts';

export interface SqlClient {
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

const isInt = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v > 0;

export function parseClaim(value: unknown): OutboxMessage[] {
  if (!Array.isArray(value)) throw new Error('CLAIM_RESULT_INVALID');
  return value.map((row): OutboxMessage => {
    const r = row as Record<string, unknown> | null;
    if (r === null || typeof r !== 'object' || !isInt(r.id) || !isInt(r.attempt) || r.attempt > 5 || r.recipient !== 'owner'
        || typeof r.subject !== 'string' || r.subject.trim() === '' || typeof r.body !== 'string' || r.body.trim() === '') {
      throw new Error('CLAIM_ROW_INVALID');
    }
    return { id: r.id, attempt: r.attempt, recipient: 'owner', subject: r.subject, body: r.body };
  });
}

function count(rows: Record<string, unknown>[], what: string): number {
  const n = rows[0]?.n;
  const v = typeof n === 'string' ? Number(n) : n;
  if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 0) throw new Error(`${what}_RESULT_INVALID`);
  return v;
}

export function pgStore(client: SqlClient): Store {
  return {
    async queueOwnerAlertEmails() { return count((await client.query('select queue_owner_alert_emails() as n')).rows, 'QUEUE_ALERTS'); },
    async queueSubscriptionReminders() { return count((await client.query('select queue_subscription_reminders() as n')).rows, 'QUEUE_REMINDERS'); },
    async claim(limit) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 50) throw new Error('LIMIT_INVALID');
      return parseClaim((await client.query('select email_claim_batch($1::int) as r', [limit])).rows[0]?.r);
    },
    async markSent(id, attempt, providerRef) {
      await client.query('select email_mark_sent($1::bigint, $2::int, $3::text)', [id, attempt, providerRef]);
    },
    async markFailed(id, attempt, error) {
      const r = (await client.query('select email_mark_failed($1::bigint, $2::int, $3::text) as r', [id, attempt, error])).rows[0]?.r;
      if (r !== 'queued' && r !== 'failed') throw new Error('MARK_FAILED_RESULT_INVALID');
      return r;
    },
  };
}
