/**
 * Bokför och skicka for many drafts in one approval (gnubok_bulk_send_invoices,
 * pending type bulk_send_invoices). Each draft goes through the agent's single
 * email send (commitSendInvoice in lib/pending-operations/commit.ts): numbered,
 * issued, booked when the company books at issue, emailed and archived, one
 * after another in the order given, so the F-numbers follow that order. A
 * failed draft never stops the others and never undoes the ones before it.
 *
 * The bound keeps a whole batch well inside one request's time: every send
 * renders the PDF twice and waits for the mail provider.
 */
export const BULK_SEND_MAX_INVOICES = 30

export interface BulkSendItemResult {
  invoice_id: string
  status: 'sent' | 'failed'
  /** The single send's own sentence: "Invoice F-1042 sent to kund@example.se". */
  message?: string
  /** A non-blocking note from the send (no payment link, delivery history to reconcile). */
  warning?: string
  /** The single send's own reason: mostly Swedish, some in English for agents. */
  error?: string
  error_code?: string
  /** Set on a failure that came after the invoice's verifikat was posted: the invoice stays issued. */
  journal_entry_id?: string
}

export interface BulkSendSummary {
  total: number
  sent: number
  /** Everything not known to be sent, `unconfirmed` included. */
  failed: number
  /** Of those, the mails that may have arrived all the same; absent when there are none. */
  unconfirmed?: number
}

/** The ids as the batch sends them: strings only, each once, in the order given. */
export function bulkSendIds(value: unknown): string[] {
  if (!Array.isArray(value)) return []
  return [...new Set(value.filter((id): id is string => typeof id === 'string' && id.length > 0))]
}

export function summarizeBulkSend(results: readonly BulkSendItemResult[]): BulkSendSummary {
  const sent = results.filter((r) => r.status === 'sent').length
  const unconfirmed = results.filter((r) => r.error_code === 'INVOICE_SEND_UNCONFIRMED').length
  return { total: results.length, sent, failed: results.length - sent, ...(unconfirmed > 0 ? { unconfirmed } : {}) }
}

/** How many failed drafts an approval's message names; the rest are counted. */
export const BULK_SEND_FAILURES_NAMED = 3

/**
 * The failed drafts of an approved batch as the approver reads them: the
 * customer and amount the staged preview showed, then the reason, at most
 * BULK_SEND_FAILURES_NAMED of them. `format.reason` turns a reason into the
 * person's language (the single send answers some in English, for agents).
 */
export function bulkSendFailureLines(
  preview: unknown,
  results: unknown,
  format: { amount: (total: number, currency: string) => string; reason: (error: string) => string },
): string[] {
  const rows = Array.isArray((preview as { invoices?: unknown } | null)?.invoices)
    ? ((preview as { invoices: unknown[] }).invoices as Array<Record<string, unknown>>)
    : []
  const failed = Array.isArray(results)
    ? (results as Array<Record<string, unknown>>).filter((r) => r?.status === 'failed')
    : []
  return failed.slice(0, BULK_SEND_FAILURES_NAMED).map((result) => {
    const row = rows.find((r) => r?.invoice_id === result.invoice_id)
    const name = typeof row?.customer_name === 'string' ? row.customer_name : null
    const amount = typeof row?.total === 'number' ? format.amount(row.total, typeof row.currency === 'string' ? row.currency : 'SEK') : null
    const label = [name, amount].filter(Boolean).join(', ')
    const reason = typeof result.error === 'string' && result.error ? format.reason(result.error) : ''
    return label ? `${label}: ${reason}` : reason
  })
}
