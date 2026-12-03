/**
 * The longest subject and message an invoice email may carry, checked by the
 * send schemas (lib/api/schemas.ts) and shown as the fields' maxLength in the
 * editor's and the send dialog's email rows. Kept in a module of their own so
 * a client component can read them without loading the request schemas.
 */
export const INVOICE_EMAIL_SUBJECT_MAX_LENGTH = 200
export const INVOICE_EMAIL_BODY_MAX_LENGTH = 5000
