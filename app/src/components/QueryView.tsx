import type { ReactNode } from 'react';
import type { QueryState } from '../state/query.ts';

// Every list shows all of its states: loading, error with Retry, denied, offline, empty and ready. Status is always words, never colour alone.
export function QueryView<T>({ state, onRetry, isEmpty, empty, children }: {
  state: QueryState<T>; onRetry: () => void; isEmpty: (data: T) => boolean; empty: string; children: (data: T) => ReactNode;
}) {
  switch (state.status) {
    case 'loading': return <p className="state" role="status">Loading&hellip;</p>;
    case 'denied': return <p className="state">You do not have access to this.</p>;
    case 'offline': return (
      <div className="state" role="alert"><p>You are offline. Connect to the internet to see this.</p><button className="btn" type="button" onClick={onRetry}>Retry</button></div>
    );
    case 'error': return (
      <div className="state error" role="alert"><p>Could not load this{state.code ? ` (${state.code})` : ''}. Try again.</p><button className="btn" type="button" onClick={onRetry}>Retry</button></div>
    );
    case 'ready': return isEmpty(state.data) ? <p className="state">{empty}</p> : <>{children(state.data)}</>;
  }
}
