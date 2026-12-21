import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import type { SupabaseClient } from '@supabase/supabase-js'
import { extensionRegistry } from '@/lib/extensions/registry'
import type { Invoice } from '@/types'

/**
 * Core-side bridge to an extension-provided invoice payment link service.
 *
 * The send routes call this to auto-fill `invoices.payment_link_url` before
 * the email/PDF render. Core must never import extension code, so the
 * provider is resolved through the registry: an extension that exposes
 * `services.createInvoicePaymentLink` (today: the Stripe extension) becomes
 * the provider. With zero extensions enabled this is a no-op, keeping the
 * extension-free core build and its tests untouched.
 *
 * The provider itself decides eligibility that only it can know (active
 * connection, capability, sandbox, live/test mode) and returns null when it
 * declines. This bridge handles the invoice-shaped eligibility that is true
 * for ANY provider, and never throws: a payment link is a convenience, an
 * invoice send must not fail because a PSP is down.
 */

export const CREATE_INVOICE_PAYMENT_LINK_SERVICE = 'createInvoicePaymentLink'

export interface ProvidedPaymentLink {
  url: string
  externalId: string
}

export type PaymentLinkOutcome =
  | { ok: true; url: string; externalId: string }
  | { ok: false; reason: string }
  | null

interface MinimalLog {
  warn(message: string, ...args: unknown[]): void
}

export interface ApplyPaymentLinkOptions {
  /**
   * Invoice number to use for link creation when the caller holds a fresher
   * value than the invoice object (the v1 route re-reads the number after
   * atomic allocation). The invoice object itself is not touched.
   */
  invoiceNumber?: string | null
  /** Route-specific prefix for the persist-failure warning message. */
  logPrefix?: string
  /** Extra structured context attached to the persist-failure warning. */
  logContext?: Record<string, unknown>
}

export async function maybeCreatePaymentLinkForInvoice(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  invoice: Invoice,
  log?: MinimalLog,
): Promise<PaymentLinkOutcome> {
  // Provider-agnostic eligibility. A manually pasted link always wins; only
  // real, non-credit invoices carry a payment request; the per-invoice
  // toggle opts out entirely.
  if (invoice.payment_link_url) return null
  if (invoice.payment_link_auto === false) return null
  if (invoice.document_type && invoice.document_type !== 'invoice') return null
  if (isCreditNoteDocument(invoice)) return null

  const provider = (await extensionRegistry.getAll())
    .find((ext) => typeof ext.services?.[CREATE_INVOICE_PAYMENT_LINK_SERVICE] === 'function')
  if (!provider) return null

  // Company-wide opt-in from the invoice settings page. Checked here, after
  // the provider lookup (so the extension-free core build never queries), so
  // every send path obeys it: dashboard, v1, MCP, recurring schedules. Fail
  // closed on a read error: the feature defaults to off and a link is a
  // convenience, never worth blocking a send over.
  try {
    const { data: settings } = await supabase
      .from('company_settings')
      .select('invoice_payment_links_enabled')
      .eq('company_id', companyId)
      .maybeSingle()
    if (settings?.invoice_payment_links_enabled !== true) return null
  } catch (error) {
    log?.warn('payment link setting could not be read; sending without a link', { invoiceId: invoice.id, error })
    return null
  }

  try {
    const result = (await provider.services![CREATE_INVOICE_PAYMENT_LINK_SERVICE](
      supabase,
      companyId,
      userId,
      invoice,
    )) as ProvidedPaymentLink | null
    if (result && typeof result.url === 'string' && typeof result.externalId === 'string') {
      return { ok: true, url: result.url, externalId: result.externalId }
    }
    return null
  } catch (err) {
    const reason = err instanceof Error ? err.message : String(err)
    log?.warn('payment link provider failed; sending without a link', {
      provider: provider.id,
      invoiceId: invoice.id,
      reason,
    })
    return { ok: false, reason }
  }
}

/**
 * A draft holding a link the provider made for an earlier try (a send that was
 * refused after it, an email that never left). The link asks for what the
 * invoice came to then, and the draft can have been changed since. An issued
 * invoice's link is out with the customer and stays, and so does one pasted by
 * hand: it has no id of ours.
 */
export function holdsPaymentLinkOfEarlierTry(
  invoice: Pick<Invoice, 'status' | 'payment_link_url' | 'stripe_payment_link_id' | 'payment_link_auto'>,
): boolean {
  return (
    invoice.status === 'draft' &&
    Boolean(invoice.payment_link_url && invoice.stripe_payment_link_id) &&
    invoice.payment_link_auto !== false
  )
}

/**
 * Full send-route flow: create a payment link (if a provider extension is
 * enabled), persist it on the invoices row, and only then mirror it onto the
 * in-memory invoice object so the email button and PDF QR carry it.
 *
 * The link of an earlier try is asked for again: the provider answers with the
 * same one for the same amount and a new one for another. Without an answer
 * the invoice goes without a link, never with one for the wrong amount.
 *
 * Shared by the dashboard and v1 send routes. Never throws and never blocks
 * the send: any failure (provider error or persist error) is returned as
 * `{ failure }` for the caller to surface as a non-blocking warning. A link
 * that was created but could not be persisted is deliberately NOT copied onto
 * the invoice: a link rendered on the PDF but missing from the DB could never
 * be matched back to this invoice when the payment event arrives.
 */
export async function applyPaymentLinkToInvoice(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  invoice: Invoice,
  log: MinimalLog,
  opts: ApplyPaymentLinkOptions = {},
): Promise<{ failure: string | null }> {
  const earlierLinkId = holdsPaymentLinkOfEarlierTry(invoice) ? invoice.stripe_payment_link_id : null
  if (earlierLinkId) Object.assign(invoice, { payment_link_url: null, stripe_payment_link_id: null })
  const linkInvoice =
    opts.invoiceNumber !== undefined
      ? { ...invoice, invoice_number: opts.invoiceNumber }
      : invoice

  const outcome = await maybeCreatePaymentLinkForInvoice(
    supabase,
    companyId,
    userId,
    linkInvoice,
    log,
  )
  if (!outcome?.ok && !earlierLinkId) return { failure: outcome?.reason ?? null }

  const url = outcome?.ok ? outcome.url : null
  const externalId = outcome?.ok ? outcome.externalId : null
  let persistError: { message: string } | null
  if (earlierLinkId) {
    // Only over the link that was read, and only on a draft: another send can
    // have issued the invoice meanwhile, or somebody pasted a link of their own.
    const { data: renewed, error } = await supabase
      .from('invoices')
      .update({ payment_link_url: url, stripe_payment_link_id: externalId })
      .eq('id', invoice.id)
      .eq('company_id', companyId)
      .eq('status', 'draft')
      .eq('stripe_payment_link_id', earlierLinkId)
      .select('id')
    persistError = error ?? (renewed?.length ? null : { message: 'the draft no longer has the link that was read' })
  } else {
    ;({ error: persistError } = await supabase
      .from('invoices')
      .update({ payment_link_url: url, stripe_payment_link_id: externalId })
      .eq('id', invoice.id)
      .eq('company_id', companyId))
  }
  if (persistError) {
    log.warn(
      `${opts.logPrefix ?? ''}payment link ${outcome?.ok ? 'created' : 'withdrawn'} but not persisted; sending without it`,
      opts.logContext ? { ...opts.logContext, err: persistError } : persistError,
    )
    return { failure: persistError.message }
  }

  invoice.payment_link_url = url
  invoice.stripe_payment_link_id = externalId
  // The draft had a link and goes without one: whoever sends it is told, also
  // when nothing failed at the provider.
  return { failure: outcome?.ok ? null : (outcome?.reason ?? 'no payment link for the amount as it is now') }
}

/**
 * For the doors that make no payment link of their own (marking as sent, bulk
 * Bokför, digital mailboxes, Peppol): the PDF they archive prints the one a
 * refused send left on the draft, so it is renewed for the amount as it is
 * now. Returns the failed step in the form their answers carry.
 */
export async function renewPaymentLinkOfEarlierTry(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  invoice: Invoice,
  log: MinimalLog,
): Promise<Array<{ step: string; reason: string }>> {
  if (!holdsPaymentLinkOfEarlierTry(invoice)) return []
  const { failure } = await applyPaymentLinkToInvoice(supabase, companyId, userId, invoice, log)
  return failure
    ? [{ step: 'payment_link', reason: 'Betalningslänken kunde inte förnyas. Fakturan utfärdades utan betalningslänk.' }]
    : []
}
