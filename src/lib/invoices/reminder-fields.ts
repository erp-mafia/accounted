/**
 * The reminders sent for a customer invoice as fields of every read outside
 * the app: the v1 invoice responses and the MCP invoice reads.
 *
 * The invoice page lists the sent reminders, but no door returned them, so an
 * integrator showing invoices in a portal of their own could not say whether
 * the customer had been reminded. Three fields sum up what that card lists:
 *
 *   reminder_level    the level of the latest sent reminder (1 to 3)
 *   reminder_sent_at  when it was sent
 *   reminder_count    how many were sent
 *
 * Only a reminder the provider accepted counts (invoice_reminders.status
 * 'sent'): one being sent, or one that failed, has no sent_at and is not on
 * the card either. The recipient, the customer's answer and the link in the
 * mail stay out of it.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import type { ReminderLevel } from '@/lib/reminders/policy'
import { readInSlices } from '@/lib/supabase/read-in-slices'

/** The columns a door already holds. */
export interface InvoiceReminderRow {
  id: string
  status?: string | null
}

export interface InvoiceReminderFields {
  reminder_level: ReminderLevel | null
  reminder_sent_at: string | null
  reminder_count: number
}

/**
 * The three fields in words, for the endpoint documentation of every door
 * that returns them (the OpenAPI spec and the generated API skill read it).
 */
export const INVOICE_REMINDER_PITFALL =
  'reminder_level, reminder_sent_at and reminder_count are the payment reminders Accounted emailed for the invoice: the latest one\'s level (1 to 3) and time, and how many were sent. ' +
  'Level and time are null and the count 0 when none was sent; a paid invoice keeps the ones it got. ' +
  'These reminders add no fee and no interest, so amount_to_pay and remaining_amount are the same with or without them. ' +
  'Sent means the mail was handed over, not that it was read, and a reminder sent by a collections provider is not counted. ' +
  'A new reminder does not move updated_at: read these fields again instead of waiting for the invoice to show under ?updated_since.'

const NO_REMINDERS: InvoiceReminderFields = {
  reminder_level: null,
  reminder_sent_at: null,
  reminder_count: 0,
}

interface SentReminder {
  invoice_id: string
  reminder_level: ReminderLevel
  sent_at: string
}

/** The three fields for one invoice, from its sent reminders in any order. */
export function invoiceReminderFields(
  sent: ReadonlyArray<Pick<SentReminder, 'reminder_level' | 'sent_at'>>,
): InvoiceReminderFields {
  if (sent.length === 0) return NO_REMINDERS
  const latest = sent.reduce((a, b) => (Date.parse(b.sent_at) > Date.parse(a.sent_at) ? b : a))
  return {
    reminder_level: latest.reminder_level,
    reminder_sent_at: latest.sent_at,
    reminder_count: sent.length,
  }
}

/**
 * `rows` with the three fields added: the one projection every door reads
 * them through. A draft was never sent, so never reminded: a list of drafts
 * costs no read. A failed read throws, so no invoice is ever reported as
 * not reminded because the reminders could not be read.
 */
export async function withInvoiceReminders<T extends InvoiceReminderRow>(
  supabase: SupabaseClient,
  companyId: string,
  rows: T[],
): Promise<Array<T & InvoiceReminderFields>> {
  const ids = rows.filter((row) => row.status !== 'draft').map((row) => row.id)
  const { data, error } = await readInSlices<SentReminder>(ids, (slice) =>
    supabase
      .from('invoice_reminders')
      .select('invoice_id, reminder_level, sent_at')
      .eq('company_id', companyId)
      .eq('status', 'sent')
      .in('invoice_id', slice),
  )
  if (error) throw new Error(`invoice reminders read failed: ${error.message}`)

  const byInvoice = new Map<string, SentReminder[]>()
  for (const reminder of data) {
    const sent = byInvoice.get(reminder.invoice_id)
    if (sent) sent.push(reminder)
    else byInvoice.set(reminder.invoice_id, [reminder])
  }
  return rows.map((row) => ({ ...row, ...invoiceReminderFields(byInvoice.get(row.id) ?? []) }))
}
