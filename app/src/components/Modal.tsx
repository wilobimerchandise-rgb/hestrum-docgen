import { useEffect, useId, useRef } from 'react';
import type { ReactNode } from 'react';

// A native <dialog> opened with showModal(): the browser traps focus, closes on Escape and returns focus to the button that opened it.
// The content is drawn only while open, so a panel inside it loads when it opens and forgets everything when it closes.
export function Modal({ open, title, busy = false, onClose, children }: { open: boolean; title: string; busy?: boolean; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const d = ref.current; if (d === null) return;
    if (open && !d.open) d.showModal();
    if (!open && d.open) d.close();
  }, [open]);
  return (
    <dialog ref={ref} className="modal" aria-labelledby={titleId} onCancel={(e) => { if (busy) e.preventDefault(); }} onClose={onClose}>
      {open && (
        <>
          <h2 id={titleId}>{title}</h2>
          {children}
        </>
      )}
    </dialog>
  );
}
