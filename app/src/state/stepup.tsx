import { useCallback, useEffect, useRef, useState } from 'react';
import type { ReactNode } from 'react';
import { useApp } from './session.tsx';
import { CodeStep } from '../components/CodeStep.tsx';
import { codeMessage } from '../lib/stepup.ts';
import type { Result } from '../lib/rpc.ts';

interface Waiting { first: Result<unknown>; retry: () => Promise<Result<unknown>>; resolve: (r: Result<unknown>) => void; }

/**
 * `guard(call)` runs a database call. If the server answers "a fresh code is needed", the person is asked for the code (the `prompt` box, which the screen
 * draws beside its own form), and once the code is accepted the SAME call is made once more and its answer is returned. Cancelling, or leaving the screen,
 * returns the first answer, so every screen still ends in a state it can show. Nothing is repeated more than once, and a wrong code never repeats anything.
 */
export function useStepUp() {
  const { reverify } = useApp();
  const [asking, setAsking] = useState(false);
  const waiting = useRef<Waiting | null>(null);

  const guard = useCallback(async <T,>(call: () => Promise<Result<T>>): Promise<Result<T>> => {
    const first = await call();
    if (first.ok || first.kind !== 'mfa' || waiting.current !== null) return first;
    return new Promise<Result<T>>((resolve) => {
      waiting.current = { first, retry: call as () => Promise<Result<unknown>>, resolve: resolve as (r: Result<unknown>) => void };
      setAsking(true);
    });
  }, []);

  const submit = useCallback(async (code: string): Promise<string | null> => {
    const w = waiting.current; if (w === null) return null;
    const outcome = await reverify(code);
    const why = codeMessage(outcome);
    if (why !== null) return why;
    waiting.current = null; setAsking(false);
    w.resolve(await w.retry());
    return null;
  }, [reverify]);

  const cancel = useCallback(() => {
    const w = waiting.current; waiting.current = null; setAsking(false);
    if (w !== null) w.resolve(w.first);
  }, []);

  useEffect(() => () => { const w = waiting.current; waiting.current = null; if (w !== null) w.resolve(w.first); }, []);

  const prompt: ReactNode = asking ? <CodeStep onSubmit={submit} onCancel={cancel} /> : null;
  return { guard, prompt, asking };
}
