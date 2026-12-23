// Calls to the project's database functions as the signed-in person. Every answer is a plain result, never a thrown error, so a screen always has a state
// to show. Each call has a time limit and can be cancelled. Nothing is retried here and nothing is stored.

export type FailKind = 'signin' | 'denied' | 'blocked' | 'mfa' | 'offline' | 'cancelled' | 'invalid' | 'error';
export type Result<T> = { ok: true; data: T } | { ok: false; kind: FailKind; code: string | null };

export interface RpcConfig { supabaseUrl: string; anonKey: string; token: () => Promise<string | null>; fetchFn?: typeof fetch; timeoutMs?: number; }

const CODE = /^[A-Z][A-Z0-9]*_[A-Z0-9_]{1,60}/;

export function classify(status: number, body: unknown): { kind: FailKind; code: string | null } {
  const o = typeof body === 'object' && body !== null ? (body as Record<string, unknown>) : {};
  const message = typeof o.message === 'string' ? o.message : '';
  const code = CODE.exec(message)?.[0] ?? null;
  if (status === 401 || (typeof o.code === 'string' && /^PGRST30/.test(o.code))) return { kind: 'signin', code };
  if (code === 'MFA_REQUIRED') return { kind: 'mfa', code };
  if (code !== null && code.startsWith('ACCESS_')) return { kind: 'blocked', code };
  if (code === 'CAPABILITY_DENIED' || o.code === '42501') return { kind: 'denied', code };
  return { kind: 'error', code };
}

export function createRpc(cfg: RpcConfig) {
  const doFetch = cfg.fetchFn ?? ((i: RequestInfo | URL, n?: RequestInit) => fetch(i, n));
  const root = `${new URL(cfg.supabaseUrl).origin}/rest/v1/rpc`;
  return async function call<T>(fn: string, args: Record<string, unknown>, parse: (v: unknown) => T | null, signal?: AbortSignal): Promise<Result<T>> {
    const token = await cfg.token();
    if (token === null) return { ok: false, kind: 'signin', code: null };
    const controller = new AbortController();
    const onOuter = () => controller.abort();
    signal?.addEventListener('abort', onOuter);
    const timer = setTimeout(() => controller.abort(), cfg.timeoutMs ?? 15000);
    try {
      const res = await doFetch(`${root}/${fn}`, {
        method: 'POST', body: JSON.stringify(args), credentials: 'omit', cache: 'no-store', referrerPolicy: 'no-referrer', redirect: 'error', signal: controller.signal,
        headers: { 'Content-Type': 'application/json', apikey: cfg.anonKey, Authorization: `Bearer ${token}` },
      });
      let body: unknown = null;
      try { body = await res.json(); } catch { body = null; }
      if (!res.ok) return { ok: false, ...classify(res.status, body) };
      const data = parse(body);
      return data === null ? { ok: false, kind: 'invalid', code: null } : { ok: true, data };
    } catch {
      if (signal?.aborted) return { ok: false, kind: 'cancelled', code: null };
      return { ok: false, kind: typeof navigator !== 'undefined' && navigator.onLine === false ? 'offline' : 'error', code: null };
    } finally { clearTimeout(timer); signal?.removeEventListener('abort', onOuter); }
  };
}

export type Rpc = ReturnType<typeof createRpc>;
