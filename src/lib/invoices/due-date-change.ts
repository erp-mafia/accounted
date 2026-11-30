/**
 * A new due date (förfallodatum) on a customer invoice already sent, for
 * example when the customer is given more time to pay. Behind
 * POST /api/invoices/[id]/due-date; the history the invoice page shows is
 * read by loadInvoiceDueDateChanges below.
 *
 *   - Only an invoice the customer still owes on (isInvoiceOwed: sent, the
 *     legacy stored overdue, or partly paid with money left). A draft is
 *     edited in the editor; a paid, credited, written-off or cancelled
 *     invoice, a credit note, a quote, a proforma or a delivery note refuses.
 *   - Not while the invoice is with the collections provider (an open
 *     collection case): the provider pursues the claim on its own dates.
 *   - Not once an Autogiro debit for it has gone out (sent or debited): the
 *     bank already has the payment day.
 *   - An invoice to a private person stays a särskild fakturakredit: the new
 *     date may not fall later than the consumer credit rule allows
 *     (consumerCreditRefusal, the rule every door that sets a due date asks).
 *   - The date itself is any real calendar date (the route validates it), as
 *     on the supplier side: earlier or later than today, and not tied to the
 *     invoice date.
 *
 * Nothing is booked and no posted entry changes: the due date is not on the
 * verifikat. Everything that counts from the due date reads the stored date
 * (overdue status, the Att göra and Hem counts, dröjsmålsränta, the reminder
 * ladder, the Autogiro debit day), so they all follow the new one. The old
 * date, the new date, who and when are written to audit_log by the
 * audit_invoices_due_date trigger in the same transaction as the update
 * (migration 20261130036000), whichever door moves the date.
 *
 * The write is a compare-and-swap on the status and the due date the checks
 * read, so a payment or a second change that lands in between loses nothing:
 * the update matches no row and the caller is told to reload.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import type { CustomerType } from '@/types'
import { isInvoiceOwed } from '@/lib/invoices/overdue'
import { consumerCreditRefusal } from '@/lib/invoices/consumer-credit'
import { LIVE_DEBIT_STATUSES } from '@/lib/invoices/autogiro/service'
import { resolvePersonNames } from '@/lib/attribution/person-names'
import { ISO_DATE_RE } from '@/lib/invariants'

export interface InvoiceDueDateChangeResult {
  invoice_id: string
  due_date: string
  previous_due_date: string
  /** False when the invoice already had this date: nothing was written. */
  changed: boolean
}

interface DueDateInvoiceRow {
  id: string
  status: string
  document_type: string | null
  credited_invoice_id: string | null
  total: number | string | null
  remaining_amount: number | null
  invoice_date: string
  due_date: string
  delivery_date: string | null
  customer: { customer_type: CustomerType | null } | { customer_type: CustomerType | null }[] | null
}

const INVOICE_COLUMNS =
  'id, status, document_type, credited_invoice_id, total, remaining_amount, invoice_date, due_date, delivery_date, customer:customers(customer_type)'

export async function changeInvoiceDueDate(
  ctx: OperationContext,
  invoiceId: string,
  dueDate: string,
): Promise<OperationOutcome<InvoiceDueDateChangeResult>> {
  const { supabase, companyId, log } = ctx

  const { data: existing, error: readError } = await supabase
    .from('invoices')
    .select(INVOICE_COLUMNS)
    .eq('id', invoiceId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (readError) return { ok: false, code: 'UNKNOWN_ERROR', error: readError }
  if (!existing) return { ok: false, code: 'INVOICE_NOT_FOUND' }
  const row = existing as unknown as DueDateInvoiceRow

  if (!isInvoiceOwed(row)) {
    return { ok: false, code: 'INVOICE_DUE_DATE_NOT_OWED', details: { currentStatus: row.status } }
  }

  const [cases, debits] = await Promise.all([
    supabase
      .from('collection_cases')
      .select('id')
      .eq('company_id', companyId)
      .eq('invoice_id', invoiceId)
      .eq('is_open', true)
      .limit(1),
    supabase
      .from('autogiro_debits')
      .select('id')
      .eq('company_id', companyId)
      .eq('invoice_id', invoiceId)
      .in('status', LIVE_DEBIT_STATUSES)
      .limit(1),
  ])
  if (cases.error) return { ok: false, code: 'UNKNOWN_ERROR', error: cases.error }
  if (debits.error) return { ok: false, code: 'UNKNOWN_ERROR', error: debits.error }
  if ((cases.data ?? []).length > 0) return { ok: false, code: 'INVOICE_DUE_DATE_WITH_COLLECTIONS' }
  if ((debits.data ?? []).length > 0) return { ok: false, code: 'INVOICE_DUE_DATE_AUTOGIRO_SENT' }

  const unchanged = { invoice_id: row.id, due_date: row.due_date, previous_due_date: row.due_date, changed: false }
  if (dueDate === row.due_date) return { ok: true, data: unchanged }

  const customer = Array.isArray(row.customer) ? row.customer[0] : row.customer
  // The invoice's lines were held to the rule when it was issued and cannot
  // change since: only the new date is asked about here.
  const consumerRefusal = consumerCreditRefusal({
    customerType: customer?.customer_type ?? null,
    documentType: 'invoice',
    invoiceDate: row.invoice_date,
    dueDate,
    deliveryDate: row.delivery_date,
    total: Number(row.total ?? 0),
    items: [],
  })
  if (consumerRefusal) return { ok: false, code: consumerRefusal.code, details: consumerRefusal.details }

  const { data: updated, error: writeError } = await supabase
    .from('invoices')
    .update({ due_date: dueDate })
    .eq('id', invoiceId)
    .eq('company_id', companyId)
    .eq('status', row.status)
    .eq('due_date', row.due_date)
    .select('id, due_date')
    .maybeSingle()
  if (writeError) {
    log.error('invoice due date change failed', writeError as unknown as Error, { invoiceId })
    return { ok: false, code: 'UNKNOWN_ERROR', error: writeError }
  }
  if (!updated) {
    return {
      ok: false,
      code: 'INVOICE_DUE_DATE_CONFLICT',
      details: { expectedStatus: row.status, expectedDueDate: row.due_date, reason: 'race' },
    }
  }

  return {
    ok: true,
    data: { invoice_id: row.id, due_date: (updated as { due_date: string }).due_date, previous_due_date: row.due_date, changed: true },
  }
}

/** One move of the due date, as the invoice page lists it. */
export interface InvoiceDueDateChange {
  from: string
  to: string
  /** When it was moved (ISO timestamp). */
  at: string
  /** The person, by name (else e-mail), or the key's label; null when neither is known. */
  by: string | null
}

type AuditRow = {
  user_id: string | null
  actor_label: string | null
  old_state: Record<string, unknown> | null
  new_state: Record<string, unknown> | null
  created_at: string
}

const isIsoDate = (value: unknown): value is string => typeof value === 'string' && ISO_DATE_RE.test(value)

/**
 * The invoice's due date changes after issue, newest first: the rows the
 * audit_invoices_due_date trigger wrote. `supabase` reads them (audit_log is
 * readable by the company's members); `profiles` is self-only, so the names
 * are read with `serviceClient`, scoped to the ids those rows carry.
 */
export async function loadInvoiceDueDateChanges(
  supabase: Pick<SupabaseClient, 'from'>,
  serviceClient: Pick<SupabaseClient, 'from'>,
  companyId: string,
  invoiceId: string,
): Promise<InvoiceDueDateChange[]> {
  const { data, error } = await supabase
    .from('audit_log')
    .select('user_id, actor_label, old_state, new_state, created_at')
    .eq('company_id', companyId)
    .eq('table_name', 'invoices')
    .eq('record_id', invoiceId)
    .eq('action', 'UPDATE')
    .order('created_at', { ascending: false })
    .limit(100)
  if (error) throw new Error(`invoice due date history lookup failed: ${error.message}`)

  const rows = ((data ?? []) as AuditRow[]).filter(
    (r) => isIsoDate(r.old_state?.due_date) && isIsoDate(r.new_state?.due_date),
  )
  const names = await resolvePersonNames(serviceClient, rows.map((r) => r.user_id))
  return rows.map((r) => ({
    from: r.old_state!.due_date as string,
    to: r.new_state!.due_date as string,
    at: r.created_at,
    by: (r.user_id ? names.get(r.user_id) : undefined) ?? r.actor_label ?? null,
  }))
}
