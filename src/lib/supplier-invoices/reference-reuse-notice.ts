/**
 * A supplier invoice registered without the editor (an agent's staged
 * invoice from the inbox, an API client's registration) whose payment
 * reference is already on another invoice of the supplier (crm#2253).
 *
 * The editor asks a person in the two cases lib/supplier-invoices/
 * duplicate-lookup.ts names (needs_acknowledgement): the reference is on one
 * other live invoice of the supplier, or on one with the same date and
 * amount. Here the same two cases get the same sentence, in Swedish for the
 * proposal's warning line and in English for the agent, and the invoice it
 * names as data. On two or more invoices with other dates or amounts the
 * reference is how the supplier invoices (a fakturaservice, an insurer), and
 * nothing is said, as in the editor. Advice only: nothing refuses a reused
 * reference, and a company rule that would book the staged invoice without
 * a person holds it instead (supplier_invoice_operation_unfit answers
 * payment_reference_reused).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { lookupSupplierInvoiceDuplicates, type RegisteredSupplierInvoice } from './duplicate-lookup'
import { reusedReferenceText, type SupplierInvoiceEditorTranslator } from './duplicate-sentences'

/** The invoice that already carries the reference, as a proposal and an API answer name it. */
export interface PaymentReferenceReused {
  /** The same document again when there is one, else the newest invoice that carries the reference. */
  invoice: RegisteredSupplierInvoice
  /** How many other live invoices of the supplier carry it. */
  count: number
  /** The invoice has the same date and amount: the same document again. */
  twin: boolean
}

export interface ReferenceReuseNotice {
  /** Staged as preview_data.payment_reference_reused, answered in a v1 warning's details. */
  reused: PaymentReferenceReused
  message_sv: string
  message_en: string
}

/**
 * The editor's messages in one language. next-intl is loaded when asked, not
 * with the module: the v1 routes import this, and the scripts that read their
 * registry (the API skill generator) run without the React it loads.
 */
async function editorTranslator(locale: 'sv' | 'en'): Promise<SupplierInvoiceEditorTranslator> {
  const { createTranslator } = await import('next-intl')
  const mod = locale === 'en' ? await import('@/messages/en.json') : await import('@/messages/sv.json')
  const messages = ((mod as { default?: unknown }).default ?? mod) as Record<string, unknown>
  return createTranslator({ locale, messages, namespace: 'supplier_invoice_editor' }) as unknown as SupplierInvoiceEditorTranslator
}

/**
 * What the registration is told about its payment reference, or null: no
 * reference, none of the supplier's other live invoices carries it, or it is
 * routine for the supplier. `excludeInvoiceId` leaves out the invoice just
 * registered, when the question is asked after it. Throws when the lookup
 * fails: the caller decides what that means for its door.
 */
export async function referenceReuseNotice(
  supabase: SupabaseClient,
  companyId: string,
  input: Parameters<typeof lookupSupplierInvoiceDuplicates>[2],
): Promise<ReferenceReuseNotice | null> {
  if (!input.reference) return null
  const { reference } = await lookupSupplierInvoiceDuplicates(supabase, companyId, input)
  if (!reference?.needs_acknowledgement) return null
  const [sv, en] = await Promise.all([editorTranslator('sv'), editorTranslator('en')])
  return {
    reused: { invoice: reference.twin ?? reference.invoice, count: reference.count, twin: reference.twin !== null },
    message_sv: reusedReferenceText(sv, reference),
    message_en: reusedReferenceText(en, reference),
  }
}
