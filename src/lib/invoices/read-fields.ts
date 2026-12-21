import type { SupabaseClient } from '@supabase/supabase-js'
import { withAmountToPay, type AmountToPayRow, type InvoiceAmountToPayFields } from '@/lib/invoices/amount-to-pay-fields'
import {
  withPaymentReference,
  type InvoicePaymentReferenceFields,
  type PaymentReferenceRow,
} from '@/lib/invoices/payment-reference-fields'
import { withInvoiceReminders, type InvoiceReminderFields, type InvoiceReminderRow } from '@/lib/invoices/reminder-fields'

/**
 * The fields an invoice read carries beside its own columns: what it asks the
 * customer to pay (withAmountToPay), the reference its PDF prints
 * (withPaymentReference) and the reminders sent (withInvoiceReminders). Each
 * reads only the invoice's own columns, never a field another adds, so the
 * three are read side by side: one wave of round trips where the v1 list, the
 * v1 detail and the MCP list waited on three in a row. Each row keeps its key
 * order: its columns, then the amount, reference and reminder fields.
 */
export async function withInvoiceReadFields<T extends AmountToPayRow & PaymentReferenceRow & InvoiceReminderRow>(
  supabase: SupabaseClient,
  companyId: string,
  rows: T[],
): Promise<Array<T & InvoiceAmountToPayFields & InvoicePaymentReferenceFields & InvoiceReminderFields>> {
  const [priced, referenced, reminded] = await Promise.all([
    withAmountToPay(supabase, companyId, rows),
    withPaymentReference(supabase, companyId, rows),
    withInvoiceReminders(supabase, companyId, rows),
  ])
  return priced.map((row, i) => ({ ...row, ...referenced[i], ...reminded[i] }))
}
