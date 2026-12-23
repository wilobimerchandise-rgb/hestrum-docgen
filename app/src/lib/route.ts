// The app's address is the part after #, so it works from any plain file host with no server rules.
export type RouteName = 'home' | 'documents' | 'waybills' | 'attention' | 'alerts' | 'settings' | 'notfound';

const KNOWN: ReadonlySet<string> = new Set(['documents', 'waybills', 'attention', 'alerts', 'settings']);

export function parseRoute(hash: string): RouteName {
  const path = hash.replace(/^#\/?/, '').split(/[?#]/)[0] ?? '';
  if (path === '') return 'home';
  return KNOWN.has(path) ? (path as RouteName) : 'notfound';
}

export function hrefFor(name: Exclude<RouteName, 'notfound'>): string {
  return name === 'home' ? '#/' : `#/${name}`;
}
