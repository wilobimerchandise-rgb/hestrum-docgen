// What the person may see. This only decides what to SHOW. The server checks every action again, so hiding is never the lock.
import type { Session } from './model.ts';
import type { MenuRoute } from './route.ts';

export interface NavItem { route: MenuRoute; label: string; needs: string | readonly string[] | 'owner' | null; }

export const NAV: readonly NavItem[] = [
  { route: 'home', label: 'Home', needs: null },
  { route: 'documents', label: 'Documents', needs: null },
  { route: 'approvals', label: 'Approvals', needs: 'documents.approve_issue' },
  { route: 'customers', label: 'Customers', needs: 'customers.manage' },
  { route: 'payments', label: 'Payments', needs: ['payments.record_evidence', 'payments.confirm'] },
  { route: 'waybills', label: 'Waybills', needs: null },
  { route: 'attention', label: 'Needs attention', needs: null },
  { route: 'alerts', label: 'Alerts', needs: 'owner' },
  { route: 'settings', label: 'Settings', needs: 'settings.manage' },
];

export const can = (s: Session, code: string): boolean => s.isOwner || s.caps.includes(code);

/** A control the person may not use is not drawn at all (it is not greyed out). */
export function allowed(s: Session, needs: NavItem['needs']): boolean {
  if (needs === null) return true;
  if (typeof needs !== 'string') return needs.some((code) => can(s, code));
  if (needs === 'owner') return s.isOwner;
  return can(s, needs);
}

export const visibleNav = (s: Session): NavItem[] => NAV.filter((n) => allowed(s, n.needs));

/** Writing controls exist only in full access. In read-only and blocked modes they are not drawn. */
export const canWrite = (s: Session): boolean => s.mode === 'full';

export type ActionId = 'submit' | 'approve' | 'return' | 'void' | 'share' | 'download';
const SHAREABLE: ReadonlySet<string> = new Set(['issued', 'accepted', 'declined', 'delivered']);

/**
 * Which action buttons to draw for one document. This only decides what to SHOW: the server checks the sign-in, the access mode, the capability and the
 * status again on every call. The Owner approves a draft directly, so the Owner is not offered Submit. A person who can create drafts is offered Submit on any
 * draft; the server refuses it when the draft is someone else's (NOT_YOUR_DRAFT) because the page is not told who made it.
 */
export function documentActions(s: Session, d: { status: string; number: string | null; docType: string }): ActionId[] {
  const out: ActionId[] = [];
  if (canWrite(s)) {
    if (d.status === 'draft' && !s.isOwner && can(s, 'draft.create_own')) out.push('submit');
    if ((d.status === 'pending_approval' || (d.status === 'draft' && s.isOwner)) && can(s, 'documents.approve_issue')) out.push('approve');
    if (d.status === 'pending_approval' && s.isOwner) out.push('return');
    if (d.status === 'issued' && can(s, 'documents.void')) out.push('void');
    if (d.number !== null && SHAREABLE.has(d.status) && can(s, 'documents.share')) out.push('share');
  }
  if (d.number !== null && d.status !== 'draft' && d.status !== 'pending_approval') out.push('download');
  return out;
}
