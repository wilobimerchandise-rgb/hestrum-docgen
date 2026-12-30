// The app's address is the part after #, so it works from any plain file host with no server rules.
// A document is opened at #/documents/<id> and a customer at #/customers/<id>. The id must look exactly like the ids the server makes, or the address is "not found".
export type RouteName = 'home' | 'documents' | 'document' | 'approvals' | 'customers' | 'customer' | 'customers-import' | 'payments' | 'waybills' | 'attention' | 'alerts' | 'settings' | 'notfound';
/** The routes that have a fixed address and a menu entry. */
export type MenuRoute = Exclude<RouteName, 'notfound' | 'document' | 'customer' | 'customers-import'>;

const KNOWN: ReadonlySet<string> = new Set(['documents', 'approvals', 'customers', 'payments', 'waybills', 'attention', 'alerts', 'settings']);
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const pathOf = (hash: string): string => hash.replace(/^#\/?/, '').split(/[?#]/)[0] ?? '';

export function parseRoute(hash: string): RouteName {
  const path = pathOf(hash);
  if (path === '') return 'home';
  const doc = /^documents\/([^/]*)$/.exec(path);
  if (doc) return UUID.test(doc[1] ?? '') ? 'document' : 'notfound';
  if (path === 'customers/import') return 'customers-import';
  const cust = /^customers\/([^/]*)$/.exec(path);
  if (cust) return UUID.test(cust[1] ?? '') ? 'customer' : 'notfound';
  return KNOWN.has(path) ? (path as RouteName) : 'notfound';
}

/** The document id in an address like #/documents/<id>, or null when the address is not one. */
export function documentIdFromHash(hash: string): string | null {
  const m = /^documents\/([^/]*)$/.exec(pathOf(hash));
  return m && UUID.test(m[1] ?? '') ? (m[1] as string) : null;
}

/** The customer id in an address like #/customers/<id>, or null when the address is not one. */
export function customerIdFromHash(hash: string): string | null {
  const m = /^customers\/([^/]*)$/.exec(pathOf(hash));
  return m && UUID.test(m[1] ?? '') ? (m[1] as string) : null;
}

export function hrefFor(name: MenuRoute): string {
  return name === 'home' ? '#/' : `#/${name}`;
}

/** The address of one document. An id that is not a server id gives the documents list instead of a broken address. */
export function documentHref(id: string): string {
  return UUID.test(id) ? `#/documents/${id}` : '#/documents';
}

/** The address of one customer. An id that is not a server id gives the customers list instead of a broken address. */
export function customerHref(id: string): string {
  return UUID.test(id) ? `#/customers/${id}` : '#/customers';
}

/** The customer import screen (Owner only). */
export const IMPORT_HREF = '#/customers/import';
