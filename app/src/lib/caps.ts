// What the person may see. This only decides what to SHOW. The server checks every action again, so hiding is never the lock.
import type { Session } from './model.ts';
import type { RouteName } from './route.ts';

export interface NavItem { route: Exclude<RouteName, 'notfound'>; label: string; needs: string | 'owner' | null; }

export const NAV: readonly NavItem[] = [
  { route: 'home', label: 'Home', needs: null },
  { route: 'documents', label: 'Documents', needs: null },
  { route: 'waybills', label: 'Waybills', needs: null },
  { route: 'attention', label: 'Needs attention', needs: null },
  { route: 'alerts', label: 'Alerts', needs: 'owner' },
  { route: 'settings', label: 'Settings', needs: 'settings.manage' },
];

export const can = (s: Session, code: string): boolean => s.isOwner || s.caps.includes(code);

/** A control the person may not use is not drawn at all (it is not greyed out). */
export function allowed(s: Session, needs: string | null): boolean {
  if (needs === null) return true;
  if (needs === 'owner') return s.isOwner;
  return can(s, needs);
}

export const visibleNav = (s: Session): NavItem[] => NAV.filter((n) => allowed(s, n.needs));

/** Writing controls exist only in full access. In read-only and blocked modes they are not drawn. */
export const canWrite = (s: Session): boolean => s.mode === 'full';
