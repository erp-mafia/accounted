import type { SupabaseClient } from '@supabase/supabase-js'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { buildInvoiceWriteData, type InvoiceWriteInput } from '@/lib/invoices/build-invoice-write'
import {
  customerCardReference,
  planMarkingPrefill,
  planYourReferencePrefill,
} from '@/lib/invoices/editor/customer-reference'
import { resolveInvoicePayeeChoice } from '@/lib/invoices/invoice-payee'
import { lineVatDefaults, type LineSupplyFacts } from '@/lib/invoices/vat-rules'
import {
  canCopyInvoiceToCustomers,
  hasStatedVat,
  type CopiedInvoiceDraft,
  type FailedInvoiceCopy,
} from '@/lib/invoices/copy-to-customers-rules'
import type { Logger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import type { Customer, Invoice, InvoiceItem } from '@/types'

/**
 * Skapa för fler kunder: the same invoice to many customers in one step (a
 * membership fee, a yearly charge). The person makes one draft in the
 * editor, with its rows, dates and currency, and picks the customers; each
 * picked customer gets an unnumbered draft of its own, built by the same
 * write builder as POST /api/invoices (VAT, articles, accounts and
 * periodisering checked again for that customer). Nothing is numbered,
 * sent or booked: the drafts are reviewed and sent from the invoice list,
 * whose send numbers them in order. An unnumbered draft can be deleted
 * without a gap in the series (ML 17 kap 24 §).
 *
 * What belongs to one customer is not copied: Er referens and Märkning
 * taken from the source customer's card become each customer's own
 * (referencesFor), and the delivery address, the pasted payment link and a
 * kundorder link stay on the source. A draft with ROT/RUT or
 * grön teknik rows is refused: those rows carry one buyer's personnummer
 * and property.
 *
 * The rows keep their VAT rates, so a customer whose default rate differs
 * from the source customer's on any priced row is refused (sameVatDefaults):
 * a 25 % row copied to an EU business with a validated VAT number would put
 * Swedish VAT on a reverse-charge sale, and a 0 % row made out to a foreign
 * customer would reach a Swedish one without output VAT. The editor moves
 * such rows when the customer is switched (planCustomerSwitchVatSnap); here
 * that customer's invoice is made on its own instead of guessing a rate.
 * A draft that states its own VAT treatment or delivery country is refused
 * whole (hasStatedVat): an export, an intra-EU supply or omvänd byggmoms is
 * a fact of that one delivery or buyer, and copying it would state it for
 * every customer.
 */

export type CopyInvoiceToCustomersResult =
  | { ok: true; created: CopiedInvoiceDraft[]; failed: FailedInvoiceCopy[] }
  | { ok: false; code: string; details?: Record<string, unknown> }
  | { ok: false; dbError: unknown }

type SourceInvoice = Invoice & { items: InvoiceItem[] }

type CardFields = Pick<Customer, 'invoice_reference' | 'contact_person' | 'invoice_marking'>

/**
 * Er referens and Märkning by the editor's prefill rule
 * (lib/invoices/editor/customer-reference.ts): a value the source draft
 * still holds from its own customer's card is that customer's and gives way
 * to the target's card; a value the person typed on the draft (one Märkning
 * for every member, say) is kept; an empty one takes the target's card.
 */
function referencesFor(
  source: Pick<Invoice, 'your_reference' | 'invoice_marking'>,
  sourceCustomer: CardFields,
  target: CardFields,
): { your_reference?: string; invoice_marking?: string } {
  const yourReference = planYourReferencePrefill({
    current: source.your_reference,
    prefilled: customerCardReference(sourceCustomer),
    customerReference: customerCardReference(target),
  }).value
  const marking = planMarkingPrefill({
    current: source.invoice_marking,
    // What the editor puts in the field for the source's own customer.
    prefilled: planMarkingPrefill({ current: null, prefilled: null, customer: sourceCustomer }).prefilled,
    customer: target,
  }).value
  return {
    ...(yourReference ? { your_reference: yourReference } : {}),
    ...(marking ? { invoice_marking: marking } : {}),
  }
}

/** The source draft as a write input for one customer. */
export function copyInputForCustomer(
  source: SourceInvoice,
  sourceCustomer: CardFields,
  customer: Pick<Customer, 'id'> & CardFields,
): InvoiceWriteInput {
  return {
    customer_id: customer.id,
    invoice_date: source.invoice_date,
    due_date: source.due_date,
    delivery_date: source.delivery_date ?? null,
    currency: source.currency,
    ...referencesFor(source, sourceCustomer, customer),
    our_reference: source.our_reference ?? undefined,
    notes: source.notes ?? undefined,
    ...(source.payment_link_auto !== undefined ? { payment_link_auto: source.payment_link_auto } : {}),
    ...(source.ore_rounding != null ? { ore_rounding: source.ore_rounding } : {}),
    ...(source.qr_mode != null ? { qr_mode: source.qr_mode } : {}),
    ...(source.invoice_design_id ? { invoice_design_id: source.invoice_design_id } : {}),
    ...(source.default_dimensions && Object.keys(source.default_dimensions).length > 0
      ? { default_dimensions: source.default_dimensions }
      : {}),
    items: [...source.items]
      .sort((a, b) => a.sort_order - b.sort_order)
      .map((item) => ({
        line_type: item.line_type ?? 'product',
        description: item.description,
        quantity: item.quantity,
        unit: item.unit,
        unit_price: item.unit_price,
        discount_percent: item.discount_percent ?? null,
        amount_only: item.amount_only ?? null,
        vat_rate: item.vat_rate,
        article_id: item.article_id ?? null,
        revenue_account: item.revenue_account ?? null,
        accrual_period_start: item.accrual_period_start ?? null,
        accrual_period_end: item.accrual_period_end ?? null,
        accrual_balance_account: item.accrual_balance_account ?? null,
        ...(item.dimensions && Object.keys(item.dimensions).length > 0 ? { dimensions: item.dimensions } : {}),
      })),
  }
}

/**
 * Whether every priced row has the same default rate (lineVatDefaults) to
 * the target as to the source customer: then the rows' rates mean to the
 * target what they meant on the source, and the builder checks them again.
 */
export function sameVatDefaults(
  sourceCustomer: Parameters<typeof lineVatDefaults>[0],
  target: Parameters<typeof lineVatDefaults>[0],
  rows: Array<{ line_type?: 'product' | 'text' | null } & LineSupplyFacts>,
): boolean {
  return rows
    .filter((row) => row.line_type !== 'text')
    .every((row) => lineVatDefaults(sourceCustomer, row).defaultRate === lineVatDefaults(target, row).defaultRate)
}

/**
 * Whether every priced row's rate is one the target's own rules give it:
 * its default, or a rate it may pick (adoptableRates). A customer locked to
 * one rate (an EU business with a validated VAT number: 0 %) takes no other.
 * sameVatDefaults compares the cards as they are today; this also refuses
 * rows priced against an older card of the source customer (a 25 % row made
 * before that customer's VAT number was validated).
 */
export function rowRatesFitTarget(
  target: Parameters<typeof lineVatDefaults>[0],
  rows: Array<{ line_type?: 'product' | 'text' | null; vat_rate?: number | null } & LineSupplyFacts>,
): boolean {
  return rows
    .filter((row) => row.line_type !== 'text' && row.vat_rate != null)
    .every((row) => {
      const rate = Number(row.vat_rate)
      const { defaultRate, adoptableRates } = lineVatDefaults(target, row)
      return rate === defaultRate || adoptableRates.has(rate)
    })
}

function failure(
  customer: { id: string; name?: string | null },
  code: string,
  details?: Record<string, unknown>,
): FailedInvoiceCopy {
  const entry = getErrorEntry(code)
  return {
    customer_id: customer.id,
    customer_name: customer.name ?? null,
    code,
    message: entry?.message_sv ?? 'Utkastet kunde inte skapas.',
    message_en: entry?.message_en ?? 'The draft could not be created.',
    ...(details ? { details } : {}),
  }
}

export async function copyInvoiceToCustomers(
  supabase: SupabaseClient,
  params: { companyId: string; userId: string; invoiceId: string; customerIds: string[]; log?: Logger },
): Promise<CopyInvoiceToCustomersResult> {
  const { companyId, userId, invoiceId, log } = params
  const customerIds = [...new Set(params.customerIds)]

  const { data: sourceRow, error: sourceError } = await supabase
    .from('invoices')
    .select('*, items:invoice_items(*)')
    .eq('id', invoiceId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (sourceError) return { ok: false, dbError: sourceError }
  if (!sourceRow) return { ok: false, code: 'INVOICE_NOT_FOUND' }
  const source = sourceRow as SourceInvoice
  source.items = source.items ?? []

  if (source.items.some((item) => item.deduction_type)) {
    return { ok: false, code: 'INVOICE_COPY_TO_CUSTOMERS_HAS_DEDUCTION' }
  }
  if (hasStatedVat(source)) {
    return { ok: false, code: 'INVOICE_COPY_TO_CUSTOMERS_STATED_VAT' }
  }
  if (!canCopyInvoiceToCustomers(source)) {
    return { ok: false, code: 'INVOICE_COPY_TO_CUSTOMERS_NOT_A_DRAFT', details: { status: source.status } }
  }

  // Same currency and payee account for every copy: checked once.
  const payeeChoice = await resolveInvoicePayeeChoice(supabase, companyId, source.currency, source.payment_cash_account_id)
  if (!payeeChoice.ok) return { ok: false, code: payeeChoice.code, details: payeeChoice.details }

  // The source's own customer is read with the picked ones: its VAT
  // defaults are what the rows' rates were chosen against.
  const { data: customerRows, error: customersError } = await supabase
    .from('customers')
    .select('*')
    .eq('company_id', companyId)
    .in('id', [...new Set([...customerIds, source.customer_id])])
  if (customersError) return { ok: false, dbError: customersError }
  const customers = new Map(((customerRows ?? []) as Customer[]).map((customer) => [customer.id, customer]))
  const sourceCustomer = customers.get(source.customer_id)
  if (!sourceCustomer) return { ok: false, code: 'INVOICE_CUSTOMER_NOT_FOUND' }

  // A company that is not VAT-registered invoices every row at 0 % whoever
  // the customer is (buildInvoiceWriteData), so only a registered one
  // compares the customers' defaults. Rows of a goods article judge their
  // own default to a customer whose services are supplied abroad.
  const { data: settings, error: settingsError } = await supabase
    .from('company_settings')
    .select('vat_registered')
    .eq('company_id', companyId)
    .maybeSingle()
  if (settingsError) return { ok: false, dbError: settingsError }
  const vatRegistered = (settings as { vat_registered?: boolean | null } | null)?.vat_registered !== false
  const articleIds = [...new Set(source.items.map((item) => item.article_id).filter((id): id is string => !!id))]
  const articleTypes = new Map<string, string | null>()
  if (vatRegistered && articleIds.length > 0) {
    const { data: articles, error: articlesError } = await supabase
      .from('articles')
      .select('id, type')
      .eq('company_id', companyId)
      .in('id', articleIds)
    if (articlesError) return { ok: false, dbError: articlesError }
    for (const article of (articles ?? []) as Array<{ id: string; type: string | null }>) {
      articleTypes.set(article.id, article.type)
    }
  }
  const rowFacts = source.items.map((item) => ({
    line_type: item.line_type ?? 'product',
    article_type: item.article_id ? (articleTypes.get(item.article_id) ?? null) : null,
    vat_rate: item.vat_rate,
  }))

  const created: CopiedInvoiceDraft[] = []
  const failed: FailedInvoiceCopy[] = []
  // One after another, in the order picked: a customer's failure is told
  // beside the drafts already made and never undoes them.
  for (const customerId of customerIds) {
    const customer = customers.get(customerId)
    if (!customer) {
      failed.push(failure({ id: customerId }, 'INVOICE_CUSTOMER_NOT_FOUND'))
      continue
    }
    if (vatRegistered && !(sameVatDefaults(sourceCustomer, customer, rowFacts) && rowRatesFitTarget(customer, rowFacts))) {
      failed.push(failure(customer, 'INVOICE_COPY_TO_CUSTOMERS_OTHER_VAT'))
      continue
    }
    try {
      const outcome = await createOneCopy(supabase, {
        companyId,
        userId,
        source,
        sourceCustomer,
        customer,
        payee: payeeChoice.fields,
      })
      if (outcome.ok) created.push(outcome.created)
      else if ('dbError' in outcome) {
        log?.error('copy to customers: draft failed on a database call', outcome.dbError as Error, { customerId })
        failed.push(failure(customer, outcome.code))
      } else failed.push(failure(customer, outcome.code, outcome.details))
    } catch (error) {
      log?.error('copy to customers: draft failed unexpectedly', error as Error, { customerId })
      failed.push(failure(customer, 'INVOICE_CREATE_INSERT_FAILED'))
    }
  }
  return { ok: true, created, failed }
}

type CopyOutcome =
  | { ok: true; created: CopiedInvoiceDraft }
  | { ok: false; code: string; details?: Record<string, unknown> }
  | { ok: false; code: string; dbError: unknown }

async function createOneCopy(
  supabase: SupabaseClient,
  ctx: {
    companyId: string
    userId: string
    source: SourceInvoice
    sourceCustomer: Customer
    customer: Customer
    payee: { payment_cash_account_id: string | null; payment_details: unknown }
  },
): Promise<CopyOutcome> {
  const { companyId, userId, source, sourceCustomer, customer } = ctx
  const build = await buildInvoiceWriteData({
    supabase,
    companyId,
    customer,
    documentType: 'invoice',
    input: copyInputForCustomer(source, sourceCustomer, customer),
  })
  if (!build.ok) {
    if ('dbError' in build) return { ok: false, code: 'INVOICE_CREATE_INSERT_FAILED', dbError: build.dbError }
    return { ok: false, code: build.code, ...(build.details ? { details: build.details } : {}) }
  }

  const { data: invoice, error: invoiceError } = await supabase
    .from('invoices')
    .insert({
      user_id: userId,
      company_id: companyId,
      invoice_number: null,
      status: 'draft',
      ...build.invoiceFields,
      payment_cash_account_id: ctx.payee.payment_cash_account_id,
      payment_details: ctx.payee.payment_details,
    })
    .select('id, total')
    .single<Pick<Invoice, 'id' | 'total'>>()
  if (invoiceError || !invoice) {
    return { ok: false, code: 'INVOICE_CREATE_INSERT_FAILED', dbError: invoiceError ?? new Error('invoice insert returned no row') }
  }

  const { error: itemsError } = await supabase
    .from('invoice_items')
    .insert(build.items.map((item) => ({ ...item, invoice_id: invoice.id })))
  if (itemsError) {
    // Unnumbered draft: deleting it leaves no gap in the series.
    await supabase
      .from('invoices')
      .delete()
      .eq('id', invoice.id)
      .eq('company_id', companyId)
      .eq('status', 'draft')
      .is('invoice_number', null)
    return { ok: false, code: 'INVOICE_CREATE_ITEMS_FAILED', dbError: itemsError }
  }

  return {
    ok: true,
    created: {
      invoice_id: invoice.id,
      customer_id: customer.id,
      customer_name: customer.name ?? null,
      total: roundOre(Number(invoice.total)),
      ...(build.warnings.length > 0 ? { warnings: build.warnings } : {}),
    },
  }
}
