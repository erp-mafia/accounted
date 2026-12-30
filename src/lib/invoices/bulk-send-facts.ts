import type { SupabaseClient } from '@supabase/supabase-js'
import { listConnections } from '@/lib/digital-mailboxes/connections'
import { digitalMailboxAvailability } from '@/lib/digital-mailboxes/providers'
import { isActiveSender } from '@/lib/digital-mailboxes/sending-not-active'
import { DIGITAL_MAILBOX_PROVIDERS, type DigitalMailboxProviderId } from '@/lib/digital-mailboxes/types'
import { roleReachesRoute } from '@/lib/auth/invoicer-role'
import { getEmailService } from '@/lib/email/service'
import type { PeppolSending } from '@/lib/invoices/editor/channel'
import { checkPeppolSendPermission } from '@/lib/invoices/peppol-access'
import { getPeppolTransportAvailability } from '@/lib/invoices/peppol-transport'
import type { BulkSendCompanyFacts, BulkSendDeliveryRow, BulkSendInvoiceFacts } from '@/lib/invoices/bulk-send-plan'
import type { InvoiceEmailCopies } from '@/lib/invoices/email-recipients'
import type { Logger } from '@/lib/logger'
import { isSandboxCompany } from '@/lib/sandbox/guard'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { freeEmailLimitRefusal } from '@/lib/usage/free-email'

/**
 * The facts GET /api/invoices/send-plan plans from (lib/invoices/bulk-send-plan.ts),
 * read on the server the way the invoice editor reads them in the browser:
 * whether the company can email, its e-faktura sending and the mailboxes it
 * sends through. A read that fails offers that way to no invoice, as the
 * editor's failed read lists no channel; the send routes are the gates that
 * matter and check everything again.
 *
 * A way the person's role does not reach is no way for them: the plan never
 * picks a route that would refuse the role (roleReachesRoute, the invoicing
 * role's allowlist). That role reaches the email send of a draft only, so it
 * is planned e-post for its drafts and nothing for an issued invoice, as the
 * list sent for it before.
 */

/** The send routes behind each way, as roleReachesRoute names them. */
const PEPPOL_SEND_ROUTE = 'POST /api/invoices/[id]/peppol/send'
const MAILBOX_SEND_ROUTE = 'POST /api/invoices/[id]/digital-mailbox/send'
const COPY_SEND_ROUTE = 'POST /api/invoices/[id]/resend'

/**
 * E-faktura sending as the editor reads it from GET /api/settings/peppol: an
 * access point is configured and the company's access is granted, with the
 * sends left this month (0 once the cap is used up). Null otherwise.
 */
async function peppolSending(service: SupabaseClient, companyId: string): Promise<PeppolSending | null> {
  const transport = await getPeppolTransportAvailability()
  if (!transport.available) return null
  const permission = await checkPeppolSendPermission({ service, companyId })
  if (permission.ok) return { remainingSends: permission.remaining }
  return permission.code === 'PEPPOL_SEND_LIMIT_REACHED' ? { remainingSends: 0 } : null
}

/** The providers the company sends through: the deployment sends there and the company is an active sender. */
async function mailboxProviders(supabase: SupabaseClient, companyId: string): Promise<DigitalMailboxProviderId[]> {
  const availability = digitalMailboxAvailability(companyId)
  if (!DIGITAL_MAILBOX_PROVIDERS.some((id) => availability[id].send)) return []
  const rows = await listConnections(supabase, companyId)
  return DIGITAL_MAILBOX_PROVIDERS.filter(
    (id) => availability[id].send && isActiveSender(rows.find((row) => row.provider === id) ?? null),
  )
}

export async function loadBulkSendCompanyFacts(args: {
  supabase: SupabaseClient
  service: SupabaseClient
  companyId: string
  /** The person's role in the company; null when it could not be read. */
  role: string | null
  log: Logger
}): Promise<BulkSendCompanyFacts> {
  const { supabase, service, companyId, role, log } = args
  const reaches = (route: string) => roleReachesRoute(role, route)
  // An issued invoice goes out through the copy send, or the e-faktura or
  // mailbox send; a role outside them sends drafts only.
  const sendsIssued = reaches(COPY_SEND_ROUTE)
  const isSandbox = await isSandboxCompany(supabase, companyId)
  const { data: settings, error: settingsError } = await supabase
    .from('company_settings')
    .select('invoice_send_order, invoice_email_cc_addresses, invoice_email_bcc_addresses')
    .eq('company_id', companyId)
    .maybeSingle()
  // As the editor without a saved order: its default order. Each send route
  // checks its own way again.
  if (settingsError) log.warn('send plan: the saved send order could not be read', { reason: settingsError.message })
  const sendOrder = (settings as { invoice_send_order?: unknown } | null)?.invoice_send_order ?? null
  const emailCopies = settings as InvoiceEmailCopies | null
  // The sandbox sends nothing out: no email, no e-faktura, no mailbox.
  if (isSandbox) return { canEmail: false, isSandbox, peppol: null, mailboxProviders: [], sendOrder, sendsIssued, emailCopies }

  // Every plan emails: without email_send, while the month's free emails
  // last (lib/usage/free-email.ts); each send asks again, so a batch past
  // them sends the ones that fit and answers the rest with the limit. Read
  // with the service client, filtered by the company: the invoicing role's
  // own session reads no plan rows (company_capability_grant_rows refuses
  // it), as the dashboard layout reads the plan for that role.
  const canEmail = (await freeEmailLimitRefusal(companyId, { service })) === null && (await getEmailService()).isConfigured()

  let peppol: PeppolSending | null = null
  try {
    peppol = reaches(PEPPOL_SEND_ROUTE) ? await peppolSending(service, companyId) : null
  } catch (err) {
    log.warn('send plan: e-faktura sending could not be read', { reason: err instanceof Error ? err.message : String(err) })
  }
  let providers: DigitalMailboxProviderId[] = []
  try {
    providers = reaches(MAILBOX_SEND_ROUTE) ? await mailboxProviders(supabase, companyId) : []
  } catch (err) {
    log.warn('send plan: mailbox sending could not be read', { reason: err instanceof Error ? err.message : String(err) })
  }
  return { canEmail, isSandbox, peppol, mailboxProviders: providers, sendOrder, sendsIssued, emailCopies }
}

/** A delivery the e-faktura network holds: submitted, and not a delivery that failed or found no route. */
const SUPERSEDED_PEPPOL_STATUSES = new Set(['failed', 'no_route'])

/**
 * The invoices of the active company among `ids`, with their customers' ways,
 * and for an issued one what Accounted already delivered: its email history,
 * a submitted e-faktura and its mailbox sends. The delivery tables are read
 * with the service client (the email history is the sender's own under RLS,
 * peppol_deliveries is not granted to authenticated), filtered by the company
 * and by ids the session read first. Throws when a read fails: a send that
 * cannot tell whether an invoice already went out plans nothing.
 *
 * The email history is read as the copy send reads it
 * (list_invoice_delivery_summaries: no row still being prepared, newest
 * first), with the invoice's number, link, age and rows, so the plan asks
 * the copy send's own rule (invoiceCopyEmail).
 */
export async function loadBulkSendInvoiceFacts(
  supabase: SupabaseClient,
  service: SupabaseClient,
  companyId: string,
  ids: readonly string[],
): Promise<BulkSendInvoiceFacts[]> {
  const { data, error } = await readInSlices<BulkSendInvoiceFacts>(ids, (slice) =>
    supabase
      .from('invoices')
      .select(
        'id, status, document_type, credited_invoice_id, is_self_billed, total, currency, vat_registration_id, invoice_number, journal_entry_id, created_at, items:invoice_items(id), customer:customers(email, invoice_email_cc_addresses, invoice_email_bcc_addresses, invoice_send_way, customer_type, org_number, personal_number)',
      )
      .eq('company_id', companyId)
      .in('id', slice),
  )
  if (error) throw new Error(`send plan: invoices read failed: ${error.message}`)
  const issuedIds = data.filter((invoice) => invoice.status !== 'draft').map((invoice) => invoice.id)
  if (issuedIds.length === 0) return data

  const [emails, peppol, mailbox] = await Promise.all([
    readInSlices<BulkSendDeliveryRow & { invoice_id: string }>(issuedIds, (slice) =>
      service
        .from('invoice_deliveries')
        .select('id, invoice_id, channel, status, sent_at, document_attachment_id')
        .eq('company_id', companyId)
        .in('invoice_id', slice)
        .neq('status', 'preparing')
        .order('created_at', { ascending: false }),
    ),
    readInSlices<{ invoice_id: string; status: string; provider_submission_id: string | null }>(issuedIds, (slice) =>
      service
        .from('peppol_deliveries')
        .select('invoice_id, status, provider_submission_id')
        .eq('company_id', companyId)
        .in('invoice_id', slice),
    ),
    readInSlices<{ invoice_id: string; provider: DigitalMailboxProviderId; status: string }>(issuedIds, (slice) =>
      service
        .from('digital_mailbox_dispatches')
        .select('invoice_id, provider, status')
        .eq('company_id', companyId)
        .in('invoice_id', slice),
    ),
  ])
  const failed = emails.error ?? peppol.error ?? mailbox.error
  if (failed) throw new Error(`send plan: delivery history read failed: ${failed.message}`)

  return data.map((invoice) => {
    if (invoice.status === 'draft') return invoice
    const own = <Row extends { invoice_id: string }>(rows: Row[]) => rows.filter((row) => row.invoice_id === invoice.id)
    return {
      ...invoice,
      emailDeliveries: own(emails.data),
      peppolDelivered: own(peppol.data).some(
        (row) => !!row.provider_submission_id && !SUPERSEDED_PEPPOL_STATUSES.has(row.status),
      ),
      mailboxSent: [...new Set(own(mailbox.data).filter((row) => row.status === 'sent').map((row) => row.provider))],
    }
  })
}
