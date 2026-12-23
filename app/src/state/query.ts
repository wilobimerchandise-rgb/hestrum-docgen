import { useCallback, useEffect, useRef, useState } from 'react';
import { useApp } from './session.tsx';
import type { Result } from '../lib/rpc.ts';

export type QueryState<T> =
  | { status: 'loading' }
  | { status: 'ready'; data: T }
  | { status: 'denied' }
  | { status: 'offline' }
  | { status: 'error'; code: string | null };

/** Loads something from the server, cancels the call when the screen changes or the inputs change, and sends a refused sign-in back to the sign-in page.
 *  `deps` must list everything `run` uses. */
export function useQuery<T>(run: (signal: AbortSignal) => Promise<Result<T>>, deps: readonly unknown[]): { state: QueryState<T>; reload: () => void } {
  const { expire } = useApp();
  const [state, setState] = useState<QueryState<T>>({ status: 'loading' });
  const [tick, setTick] = useState(0);
  const runRef = useRef(run);
  runRef.current = run;
  useEffect(() => {
    const controller = new AbortController();
    setState({ status: 'loading' });
    void runRef.current(controller.signal).then((r) => {
      if (controller.signal.aborted) return;
      if (r.ok) setState({ status: 'ready', data: r.data });
      else if (r.kind === 'signin') expire();
      else if (r.kind === 'denied' || r.kind === 'blocked') setState({ status: 'denied' });
      else if (r.kind === 'offline') setState({ status: 'offline' });
      else if (r.kind !== 'cancelled') setState({ status: 'error', code: r.code });
    });
    return () => controller.abort();
  }, [tick, expire, ...deps]);
  const reload = useCallback(() => setTick((n) => n + 1), []);
  return { state, reload };
}

/** A value that follows another one after a pause, so typing in a search box does not call the server for every letter. */
export function useDebounced<T>(value: T, ms: number): T {
  const [v, setV] = useState(value);
  useEffect(() => { const t = setTimeout(() => setV(value), ms); return () => clearTimeout(t); }, [value, ms]);
  return v;
}

/** The page position for a list. It goes back to the first page whenever the filters change, in the same step, so a filter change makes one call, not two. */
export function usePaging(filterKey: string): { offset: number; setOffset: (n: number) => void } {
  const [at, setAt] = useState({ key: filterKey, offset: 0 });
  const offset = at.key === filterKey ? at.offset : 0;
  const setOffset = useCallback((n: number) => setAt({ key: filterKey, offset: n }), [filterKey]);
  return { offset, setOffset };
}
