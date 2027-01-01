/**
 * The email subject and message a person wrote for one document on the
 * editor's Mejl tab, saved on the invoice row (invoices.email_subject /
 * email_body). The email template reads the columns
 * (lib/email/invoice-templates.ts), so every send of the document uses them.
 */

interface InvoiceEmailTextFields {
  email_subject?: string | null
  email_body?: string | null
}

/** The saved text as the Mejl tab edits it; null when the document has none of its own. */
export function invoiceEmailTextOf(row: InvoiceEmailTextFields | null | undefined): { subject: string; body: string } | null {
  if (!row?.email_subject && !row?.email_body) return null
  return { subject: row.email_subject ?? '', body: row.email_body ?? '' }
}

/**
 * The columns a write stores: only the fields the input carried, so a write
 * that does not mention the text leaves it alone. A blank field is null, the
 * company's text.
 */
export function invoiceEmailTextColumns(input: InvoiceEmailTextFields): InvoiceEmailTextFields {
  return {
    ...(input.email_subject !== undefined ? { email_subject: input.email_subject?.trim() || null } : {}),
    ...(input.email_body !== undefined ? { email_body: input.email_body?.trim() || null } : {}),
  }
}
