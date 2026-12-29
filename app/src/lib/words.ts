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

// What the person is told when an action is refused. The server's own code is shown in brackets when it is one we have no words for.
export const ACTION_ERRORS: Record<string, string> = {
  NOT_YOUR_DRAFT: 'Only the person who made this draft can submit it.',
  STATUS_NOT_SUBMITTABLE: 'This document is no longer a draft, so it cannot be submitted. Reload the page.',
  STATUS_NOT_ISSUABLE: 'This document is not waiting for approval any more. Reload the page.',
  STATUS_NOT_RETURNABLE: 'This document is not waiting for approval any more. Reload the page.',
  STATUS_NOT_VOIDABLE: 'Only an issued document can be voided. Reload the page.',
  REASON_REQUIRED: 'Write a reason first.',
  CAPABILITY_DENIED: 'You do not have permission to do this.',
  OVER_CAP: 'This document is above the amount you may approve. Ask the Owner.',
  DOCUMENT_NOT_FOUND: 'This document does not exist, or you cannot see it.',
  DOCUMENT_NOT_SHAREABLE: 'Only an issued document can be shared.',
  PDF_NOT_READY: 'The PDF is still being prepared. Try again in a minute.',
  EXPIRY_INVALID: 'The expiry date must be in the future.',
  LINK_NOT_FOUND: 'That link does not exist, or it is not yours to turn off.',
  LINK_ALREADY_REVOKED: 'That link is already turned off.',
  ACCESS_READ_ONLY: 'Your subscription is read-only, so changes are switched off.',
  VAT_COMPLIANCE_MISSING: 'The VAT details in Settings are not complete.',
  BANK_DETAILS_MISSING: 'The bank details in Settings are not complete.',
  ADDRESS_REQUIRED: 'The business address in Settings is not complete.',
  SETTINGS_MISSING: 'The business settings are not complete.',
  TOTAL_NOT_ABOVE_ZERO: 'The total must be more than zero.',
};
export const actionError = (kind: string, code: string | null): string => {
  if (kind === 'offline') return 'You are offline. Connect to the internet and try again.';
  if (kind === 'mfa') return 'This needs a fresh sign-in with your code. Sign out, sign in again and retry.';
  if (kind === 'blocked') return 'Your subscription does not allow changes right now.';
  if (code !== null && ACTION_ERRORS[code] !== undefined) return ACTION_ERRORS[code]!;
  if (kind === 'denied') return ACTION_ERRORS.CAPABILITY_DENIED!;
  return code === null ? 'That did not work. Try again.' : `The server refused this (${code}).`;
};
