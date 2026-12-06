import type { SupabaseClient } from '@supabase/supabase-js'
import { listConnections } from '@/lib/digital-mailboxes/connections'
import { digitalMailboxAvailability } from '@/lib/digital-mailboxes/providers'
import { isActiveSender } from '@/lib/digital-mailboxes/sending-not-active'
import { DIGITAL_MAILBOX_PROVIDERS, type DigitalMailboxProviderId } from '@/lib/digital-mailboxes/types'
import { getEmailService } from '@/lib/email/service'
import { hasCapability } from '@/lib/entitlements/has-capability'
import { CAPABILITY } from '@/lib/entitlements/keys'
import type { PeppolSending } from '@/lib/invoices/editor/channel'
import { checkPeppolSendPermission } from '@/lib/invoices/peppol-access'
import { getPeppolTransportAvailability } from '@/lib/invoices/peppol-transport'
import type { BulkSendCompanyFacts, BulkSendInvoiceFacts } from '@/lib/invoices/bulk-send-plan'
import type { Logger } from '@/lib/logger'
import { isSandboxCompany } from '@/lib/sandbox/guard'
import { readInSlices } from '@/lib/supabase/read-in-slices'

/**
 * The facts GET /api/invoices/send-plan plans from (lib/invoices/bulk-send-plan.ts),
 * read on the server the way the invoice editor reads them in the browser:
 * whether the company can email, its e-faktura sending and the mailboxes it
 * sends through. A read that fails offers that way to no invoice, as the
 * editor's failed read lists no channel; the send routes are the gates that
 * matter and check everything again.
 */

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
  log: Logger
}): Promise<BulkSendCompanyFacts> {
  const { supabase, service, companyId, log } = args
  const isSandbox = await isSandboxCompany(supabase, companyId)
  const { data: settings } = await supabase
    .from('company_settings')
    .select('invoice_send_order')
    .eq('company_id', companyId)
    .maybeSingle()
  const sendOrder = (settings as { invoice_send_order?: unknown } | null)?.invoice_send_order ?? null
  // The sandbox sends nothing out: no email, no e-faktura, no mailbox.
  if (isSandbox) return { canEmail: false, isSandbox, peppol: null, mailboxProviders: [], sendOrder }

  const canEmail =
    (await hasCapability(supabase, companyId, CAPABILITY.email_send)) && (await getEmailService()).isConfigured()

  let peppol: PeppolSending | null = null
  try {
    peppol = await peppolSending(service, companyId)
  } catch (err) {
    log.warn('send plan: e-faktura sending could not be read', { reason: err instanceof Error ? err.message : String(err) })
  }
  let providers: DigitalMailboxProviderId[] = []
  try {
    providers = await mailboxProviders(supabase, companyId)
  } catch (err) {
    log.warn('send plan: mailbox sending could not be read', { reason: err instanceof Error ? err.message : String(err) })
  }
  return { canEmail, isSandbox, peppol, mailboxProviders: providers, sendOrder }
}

/** The invoices of the active company among `ids`, with their customers' ways. Throws when the read fails. */
export async function loadBulkSendInvoiceFacts(
  supabase: SupabaseClient,
  companyId: string,
  ids: readonly string[],
): Promise<BulkSendInvoiceFacts[]> {
  const { data, error } = await readInSlices<BulkSendInvoiceFacts>(ids, (slice) =>
    supabase
      .from('invoices')
      .select(
        'id, status, document_type, credited_invoice_id, total, currency, customer:customers(email, invoice_send_way, customer_type, org_number, personal_number)',
      )
      .eq('company_id', companyId)
      .in('id', slice),
  )
  if (error) throw new Error(`send plan: invoices read failed: ${error.message}`)
  return data
}
