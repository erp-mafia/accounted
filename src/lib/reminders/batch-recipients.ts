import type { SupabaseClient } from '@supabase/supabase-js'
import { EMAIL_PATTERN, mailDomainsShownTo, type InvoiceEmailCopies } from '@/lib/invoices/email-recipients'
import type { Logger } from '@/lib/logger'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import type { ReminderBatchItem } from './batch'
import type { ReminderBatchViewItem } from './batch-dialog'

/**
 * The daily batch's items with who their reminder goes to today: the batch is
 * gathered in the morning and the send reads the customer again, so an address
 * corrected since is the one shown, and the domains the dialog asks about
 * (mail_domains) are the ones the send uses. A failed read leaves the items as
 * they were gathered, without domains: nothing is warned about on it.
 */
export async function withTodaysRecipients(
  supabase: SupabaseClient,
  companyId: string,
  role: string | null,
  items: readonly ReminderBatchItem[],
  log: Logger,
): Promise<ReminderBatchViewItem[]> {
  if (items.length === 0) return []
  type Customer = InvoiceEmailCopies & { email: string | null }
  const [settings, invoices] = await Promise.all([
    supabase.from('company_settings').select('invoice_email_cc_addresses, invoice_email_bcc_addresses').eq('company_id', companyId).maybeSingle(),
    readInSlices<{ id: string; customer: Customer | null }>(
      items.map((item) => item.invoice_id),
      (slice) =>
        supabase
          .from('invoices')
          .select('id, customer:customers(email, invoice_email_cc_addresses, invoice_email_bcc_addresses)')
          .eq('company_id', companyId)
          .in('id', slice),
    ),
  ])
  const failed = settings.error ?? invoices.error
  if (failed) {
    log.warn('reminder batch: recipients not read again', { reason: failed.message })
    return [...items]
  }
  const customers = new Map(invoices.data.map(({ id, customer }) => [id, customer]))
  return items.map((item) => {
    const customer = customers.get(item.invoice_id)
    const email = customer?.email?.trim() ?? ''
    if (!customer || !EMAIL_PATTERN.test(email)) return item
    return { ...item, recipient: email, mail_domains: mailDomainsShownTo(role, settings.data as InvoiceEmailCopies | null, customer) }
  })
}
