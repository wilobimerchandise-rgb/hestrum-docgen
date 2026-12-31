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
  OVER_CAP: 'This is above the amount you are allowed to approve or confirm. Ask the Owner.',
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
  AMOUNT_INVALID: 'The amount is not valid. Use naira and at most two decimals.',
  METHOD_INVALID: 'Choose how the money was paid.',
  PAID_ON_REQUIRED: 'Choose the date the money was paid.',
  PAID_ON_FUTURE: 'The payment date cannot be in the future.',
  CUSTOMER_MISSING: 'The customer could not be found.',
  CUSTOMER_NOT_FOUND: 'The customer could not be found.',
  PAYMENT_REFERENCE_DUPLICATE: 'A payment with this reference and method is already recorded. Check it is not the same money twice.',
  IDEMPOTENCY_KEY_REUSED: 'This form was already used with different details. Close it and start again.',
  VERIFICATION_NOTE_REQUIRED: 'Write how you checked the money (for example, "seen in the bank statement").',
  ALLOCATION_REQUIRED: 'Choose at least one invoice and enter how much goes to it.',
  ALLOCATION_INVALID: 'One of the amounts is not valid.',
  ALLOCATION_DUPLICATE: 'An invoice appears twice.',
  ALLOCATION_SUM_MISMATCH: 'The amounts given to invoices must add up to the payment exactly.',
  ALLOCATION_EXCEEDS_BALANCE: 'An invoice is given more than it still owes. Reload the form: someone may have paid it already.',
  ALLOCATION_CUSTOMER_MISMATCH: 'An invoice belongs to a different customer.',
  INVOICE_NOT_FOUND: 'An invoice could not be found.',
  INVOICE_NOT_PAYABLE: 'An invoice cannot be paid (it may not be issued yet). Reload the form.',
  INVOICE_VOID: 'An invoice has been voided. Reload the form.',
  PAYMENT_NOT_FOUND: 'The payment could not be found.',
  PAYMENT_NOT_CONFIRMABLE: 'This payment is not waiting for confirmation any more. Reload the page.',
  FOUR_EYES: 'You cannot confirm a payment you recorded yourself, or one for your own invoice. Ask another approver or the Owner.',
  AMOUNT_REQUIRED: 'The amount is missing.',
};
export const actionError = (kind: string, code: string | null): string => {
  if (kind === 'offline') return 'You are offline. Connect to the internet and try again.';
  if (kind === 'mfa') return 'This needs your authenticator code, and it was not confirmed. Try again and enter the code when it is asked for.';
  if (kind === 'blocked') return 'Your subscription does not allow changes right now.';
  if (code !== null && ACTION_ERRORS[code] !== undefined) return ACTION_ERRORS[code]!;
  if (kind === 'denied') return ACTION_ERRORS.CAPABILITY_DENIED!;
  return code === null ? 'That did not work. Try again.' : `The server refused this (${code}).`;
};

// Customer forms: the server's own codes, worded for the customer record. (ADDRESS_REQUIRED above means the business address in Settings.)
export const CUSTOMER_ERRORS: Record<string, string> = {
  NAME_REQUIRED: 'Write the customer\u2019s name.',
  ADDRESS_REQUIRED: 'Write the billing address. It is printed on every invoice.',
  PHONE_INVALID: 'The phone number is not valid. Use a form like 0803 123 4567 or +234 803 123 4567.',
  EMAIL_INVALID: 'The email address does not look right.',
  QUERY_TOO_LONG: 'The search is too long.',
  LIMIT_INVALID: 'That page size is not allowed.',
  OFFSET_INVALID: 'That page does not exist.',
};
export const customerError = (kind: string, code: string | null): string =>
  (kind === 'error' || kind === 'invalid') && code !== null && CUSTOMER_ERRORS[code] !== undefined ? CUSTOMER_ERRORS[code]! : actionError(kind, code);
