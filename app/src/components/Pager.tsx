export function Pager({ total, limit, offset, onOffset }: { total: number; limit: number; offset: number; onOffset: (n: number) => void }) {
  if (total <= limit) return <p className="hint">{total === 1 ? '1 result' : `${total} results`}</p>;
  const from = offset + 1; const to = Math.min(total, offset + limit);
  return (
    <nav className="pager" aria-label="Pages">
      <button className="btn" type="button" disabled={offset === 0} onClick={() => onOffset(Math.max(0, offset - limit))}>Previous</button>
      <p className="hint" role="status">{from} to {to} of {total}</p>
      <button className="btn" type="button" disabled={offset + limit >= total} onClick={() => onOffset(offset + limit)}>Next</button>
    </nav>
  );
}
