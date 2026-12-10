// The database side of the sync function: the three functions the `sync_service` role may call (migrations 0013 and 0023), and nothing else.
// `client` is any object with a node-postgres style query(text, params), connected AS the sync_service role, never the service key.
// Every answer is checked before use: a malformed row throws, so the phone never receives a lease or a result built from half-understood data.

import type { SyncDb, IntentArgs } from './handler.ts';

export interface SqlClient {
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

async function one(client: SqlClient, text: string, params: unknown[]): Promise<Record<string, unknown>> {
  const r = (await client.query(text, params)).rows[0]?.r;
  if (!isObject(r)) throw new Error('SYNC_ANSWER_INVALID');
  return r;
}

export function createSyncDb(client: SqlClient): SyncDb {
  return {
    async deviceKey(deviceId) {
      let r: Record<string, unknown>;
      try { r = await one(client, 'select sync_device_key($1::uuid) as r', [deviceId]); } catch (e) { if (e instanceof Error && /DEVICE_UNKNOWN/.test(e.message)) return null; throw e; }
      if (r.device_id !== deviceId || typeof r.public_key !== 'string' || r.public_key === '' || typeof r.revoked !== 'boolean') throw new Error('SYNC_ANSWER_INVALID');
      return { publicKey: r.public_key, revoked: r.revoked };
    },
    async leaseClaims(deviceId) {
      const r = await one(client, 'select sync_lease_claims($1::uuid) as r', [deviceId]);
      if (r.device_id !== deviceId || typeof r.revoked !== 'boolean') throw new Error('SYNC_ANSWER_INVALID');
      if (!r.revoked && (typeof r.user_id !== 'string' || !UUID.test(r.user_id) || !isObject(r.access) || !isObject(r.subscription))) throw new Error('SYNC_ANSWER_INVALID');
      return r;
    },
    async applyIntent(a: IntentArgs) {
      const r = await one(client, 'select sync_apply_intent($1::uuid, $2, $3, $4, $5::jsonb, $6::timestamptz) as r', [a.deviceId, a.idempotencyKey, a.nonce, a.kind, JSON.stringify(a.payload), a.clientTime]);
      if (typeof r.status !== 'string') throw new Error('SYNC_ANSWER_INVALID');
      return r;
    },
  };
}// The database side of the sync function: the three functions the `sync_service` role may call (migrations 0013 and 0023), and nothing else.
// `client` is any object with a node-postgres style query(text, params), connected AS the sync_service role, never the service key.
// Every answer is checked before use: a malformed row throws, so the phone never receives a lease or a result built from half-understood data.

import type { SyncDb, IntentArgs } from './handler.ts';

export interface SqlClient {
  query(text: string, params?: unknown[]): Promise<{ rows: Record<string, unknown>[] }>;
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

async function one(client: SqlClient, text: string, params: unknown[]): Promise<Record<string, unknown>> {
  const r = (await client.query(text, params)).rows[0]?.r;
  if (!isObject(r)) throw new Error('SYNC_ANSWER_INVALID');
  return r;
}

export function createSyncDb(client: SqlClient): SyncDb {
  return {
    async deviceKey(deviceId) {
      let r: Record<string, unknown>;
      try { r = await one(client, 'select sync_device_key($1::uuid) as r', [deviceId]); } catch (e) { if (e instanceof Error && /DEVICE_UNKNOWN/.test(e.message)) return null; throw e; }
      if (r.device_id !== deviceId || typeof r.public_key !== 'string' || r.public_key === '' || typeof r.revoked !== 'boolean') throw new Error('SYNC_ANSWER_INVALID');
      return { publicKey: r.public_key, revoked: r.revoked };
    },
    async leaseClaims(deviceId) {
      const r = await one(client, 'select sync_lease_claims($1::uuid) as r', [deviceId]);
      if (r.device_id !== deviceId || typeof r.revoked !== 'boolean') throw new Error('SYNC_ANSWER_INVALID');
      if (!r.revoked && (typeof r.user_id !== 'string' || !UUID.test(r.user_id) || !isObject(r.access) || !isObject(r.subscription))) throw new Error('SYNC_ANSWER_INVALID');
      return r;
    },
    async applyIntent(a: IntentArgs) {
      const r = await one(client, 'select sync_apply_intent($1::uuid, $2, $3, $4, $5::jsonb, $6::timestamptz) as r', [a.deviceId, a.idempotencyKey, a.nonce, a.kind, JSON.stringify(a.payload), a.clientTime]);
      if (typeof r.status !== 'string') throw new Error('SYNC_ANSWER_INVALID');
      return r;
    },
  };
}
