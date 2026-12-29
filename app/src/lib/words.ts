// Plain words for the codes the server uses. Unknown codes are shown as they are, never hidden.

export const DOC_TYPE: Record<string, string> = { quotation: 'Quotation', invoice: 'Invoice', receipt: 'Receipt', credit_note: 'Credit note', waybill: 'Waybill' };
export const STATUS: Record<string, string> = { draft: 'Draft', pending_approval: 'Waiting for approval', issued: 'Issued', accepted: 'Accepted', declined: 'Declined', void: 'Void', delivered: 'Delivered', cancelled: 'Cancelled' };
export const PAYMENT: Record<string, string> = { unpaid: 'Unpaid', partially_paid: 'Part paid', paid: 'Paid', void: 'Void' };

export const ATTENTION: Record<string, string> = {
  DELIVERY_DATE_BEFORE_ISSUE: 'The delivery date was already past when this waybill was issued. Set the delivery date to the issue date, then issue it again.',
  DISPATCH_EXCEEDS_SOURCE: 'This waybill sends more than the invoice or quotation lists. Add a reason or reduce the quantity.',
  SOURCE_VOID: 'The invoice or quotation behind this waybill was voided.',
  CUSTOMER_PHONE_INVALID: 'The customer phone number is not a valid Nigerian mobile number.',
  DELIVERED_BEFORE_ISSUE: 'The delivery time you typed is before the waybill was issued.',
  DELIVERED_IN_FUTURE: 'The delivery time you typed is in the future.',
  STALE_REVISION: 'Someone changed this document while you were offline. Open it and apply your change again.',
  CAPABILITY_REVOKED: 'You no longer have permission to do this.',
};
export const describeAttention = (code: string | null): string => (code === null ? 'This item needs a look.' : ATTENTION[code] ?? `The server held this item (${code}).`);

export const KIND: Record<string, string> = {
  'waybill.issue': 'Issue a waybill', 'waybill.deliver': 'Mark a waybill delivered', 'waybill.cancel': 'Cancel a waybill',
};
export const label = (table: Record<string, string>, key: string | null): string => (key === null ? '' : table[key] ?? key);
export const humanise = (key: string): string => key.replace(/[._]+/g, ' ').replace(/^./, (c) => c.toUpperCase());

export const METHOD: Record<string, string> = { transfer: 'Bank transfer', cash: 'Cash', pos: 'POS', cheque: 'Cheque' };
export const PAY_STATUS: Record<string, string> = { pending_verification: 'Waiting to be checked', confirmed: 'Confirmed', reversed: 'Reversed' };
export const TIMELINE: Record<string, string> = {
  created: 'Created', submitted: 'Submitted for approval', issued: 'Approved and issued', share_link_created: 'Share link created', share_link_revoked: 'Share link turned off',
  customer_viewed: 'Opened by the customer', payment_confirmed: 'Payment confirmed', payment_reversed: 'Payment reversed', voided: 'Voided',
};
