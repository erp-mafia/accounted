/**
 * Makes the invoice drafts of the byrå's hours in the firm's own company, one
 * per client. A draft: nothing is numbered, booked or sent until someone
 * sends the invoice, and deleting it frees the hours again.
 *
 * Each client stands by itself. One that cannot be invoiced (no price, no
 * customer card, hours changed since they were shown) is answered as refused
 * and the others still get their drafts.
 *
 * The draft goes through buildInvoiceWriteData() like every invoice, then
 * byra_time_bill() puts the hours on it in one transaction. If that refuses,
 * the draft is taken away again: there is never a draft whose hours are on
 * another invoice too.
 */
import { resolvePersonNames } from '@/lib/attribution/person-names'
import { mapWithConcurrency } from '@/lib/concurrency'
import { yourReferenceForNewInvoice } from '@/lib/customers/invoice-reference'
import { invoiceMarkingForNewInvoice } from '@/lib/customers/invoice-marking'
import { invoiceDueDate, todayIsoStockholm } from '@/lib/dates/iso'
import { eventBus } from '@/lib/events'
import { buildInvoiceWriteData, type InvoiceWriteItemInput } from '@/lib/invoices/build-invoice-write'
import { consumerInvoiceTerms } from '@/lib/invoices/consumer-credit'
import { loadInvoiceTerms } from '@/lib/invoices/due-date'
import { lineVatDefaults } from '@/lib/invoices/vat-rules'
import type { Logger } from '@/lib/logger'
import { equalOre } from '@/lib/money'
import type { Customer, Invoice } from '@/types'
import { timeRefusal, type TimeRefusal } from '../write'
import { clientKey, rebill, type BillLine, type ClientBill, type LineGrouping } from './compute'
import { createClientCustomer } from './customer'
import { loadTimeInvoicing, type InvoicingClient, type InvoicingScope } from './load'
import type { InvoicedClientInput, TimeInvoicesInput } from './schemas'
import { billLineText } from './text'

/** Each draft is some ten round trips: a hundred clients take their turns a few at a time. */
const DRAFTS_AT_ONCE = 4

export interface InvoicedClient {
  company_id: string | null
  client_name: string
  status: 'created' | 'would_create' | 'refused'
  invoice_id: string | null
  customer_id: string | null
  customer_name: string | null
  /** The customer card was made, or would be, from the client company's details. */
  customer_created: boolean
  hours: number
  amount: number
  lines: Array<{ description: string; quantity: number; unit: string; unit_price: number; amount: number }>
  refusal: { code: string; message_sv: string; message_en: string; details?: Record<string, unknown> } | null
}

export interface CreateOptions {
  dryRun?: boolean
  /** False for a key that may not create customers. */
  mayCreateCustomer: boolean
  log: Logger
}

/** The invoice line of a bill line, with its article's VAT rate when the customer may have it. */
function invoiceItem(line: BillLine, customer: Customer, text: string): InvoiceWriteItemInput {
  const item: InvoiceWriteItemInput = {
    line_type: 'product',
    description: text,
    quantity: line.kind === 'fixed' ? 1 : line.hours,
    unit: line.kind === 'fixed' ? 'st' : 'tim',
    unit_price: line.unit_price,
  }
  if (!line.article) return item
  const { adoptableRates } = lineVatDefaults(customer, { article_type: line.article.type })
  return {
    ...item,
    article_id: line.article.id,
    revenue_account: line.article.revenue_account,
    ...(adoptableRates.has(line.article.vat_rate) ? { vat_rate: line.article.vat_rate } : {}),
  }
}

const REFUSED = {
  nothing: timeRefusal('NOT_FOUND', 'Klienten har ingen tid att fakturera till och med den dagen.', 'The client has nothing to invoice through that day.', { reason: 'nothing_to_invoice' }),
  changed: timeRefusal('CONFLICT', 'Tiden har ändrats eller fakturerats sedan du såg den. Ladda om och försök igen.', 'The hours were changed or invoiced since you saw them. Read them again and retry.', { reason: 'hours_changed' }),
  noCustomer: timeRefusal('NOT_FOUND', 'Klienten finns inte som kund i byråns företag. Välj kund först.', "The client is no customer in the firm's company. Choose a customer first (customer_id).", { reason: 'customer_missing' }),
  mayNotCreate: timeRefusal(
    'FORBIDDEN',
    'Klienten finns inte som kund, och nyckeln får inte skapa kunder. Ange customer_id eller använd en nyckel med customers:write.',
    'The client is no customer yet, and the key may not create customers. Pass customer_id, or use a key with customers:write.',
    { reason: 'customer_missing', required_scope: 'customers:write' },
  ),
}

/** Takes a draft away that did not get its hours. Unnumbered, so no gap is left. */
async function removeDraft(scope: InvoicingScope, invoiceId: string, log: Logger): Promise<void> {
  const { error: itemsError } = await scope.service.from('invoice_items').delete().eq('invoice_id', invoiceId)
  const { error } = await scope.service.from('invoices').delete().eq('id', invoiceId).eq('company_id', scope.companyId).eq('status', 'draft')
  if (itemsError || error) log.error('byrå time draft could not be removed', itemsError ?? error, { invoiceId })
}

type Draft = { bill: ClientBill; items: InvoiceWriteItemInput[]; customer: Customer; customerCreated: boolean }

async function prepare(
  scope: InvoicingScope,
  client: InvoicingClient,
  input: InvoicedClientInput,
  bill: ClientBill,
  names: ReadonlyMap<string, string>,
  options: CreateOptions,
): Promise<Draft | TimeRefusal> {
  const chosen = input.customer_id ?? client.customer?.id
  let customer: Customer | null = null
  let customerCreated = false
  if (chosen) {
    const { data, error } = await scope.service.from('customers').select('*').eq('id', chosen).eq('company_id', scope.companyId).maybeSingle<Customer>()
    if (error) throw error
    if (!data) return REFUSED.noCustomer
    customer = data
  } else {
    if (!client.customer_can_be_created) return REFUSED.noCustomer
    if (!options.mayCreateCustomer) return REFUSED.mayNotCreate
    const made = await createClientCustomer(scope, client.company_id!, { dryRun: options.dryRun, log: options.log })
    if ('ok' in made) return made
    customer = made
    customerCreated = true
  }
  const text = { groupBy: input.group_by as LineGrouping, language: customer.language ?? 'sv', personNames: names }
  return { bill, customer, customerCreated, items: bill.lines.map((line) => invoiceItem(line, customer, billLineText(line, text))) }
}

/** Writes the draft and puts the hours on it. */
async function write(scope: InvoicingScope, client: InvoicingClient, draft: Draft, input: TimeInvoicesInput, log: Logger): Promise<Invoice | TimeRefusal> {
  const { customer, bill, items } = draft
  const invoiceDate = input.invoice_date ?? todayIsoStockholm()
  const terms = consumerInvoiceTerms(await loadInvoiceTerms(scope.service, scope.companyId, customer.default_payment_terms), customer.customer_type, invoiceDate)
  // The last day of the work, or of the interval a fixed price is for.
  const deliveryDate = bill.lines.map((line) => line.to).sort().at(-1) ?? null
  const build = await buildInvoiceWriteData({
    supabase: scope.service,
    companyId: scope.companyId,
    customer,
    documentType: 'invoice',
    input: {
      customer_id: customer.id,
      invoice_date: invoiceDate,
      due_date: invoiceDueDate(invoiceDate, terms),
      delivery_date: deliveryDate,
      currency: 'SEK',
      your_reference: yourReferenceForNewInvoice(null, customer) ?? undefined,
      invoice_marking: invoiceMarkingForNewInvoice(null, customer) ?? undefined,
      items,
    },
  })
  if (!build.ok) {
    if ('dbError' in build) throw build.dbError
    return timeRefusal('VALIDATION_ERROR', 'Fakturan kunde inte skapas med kundens och artiklarnas uppgifter. Kontrollera kundkortet.', "The invoice could not be made from the customer's and the articles' details. Check the customer card.", {
      reason: 'invoice_refused',
      invoice_error: build.code,
      ...build.details,
    })
  }
  const { data: invoice, error } = await scope.service
    .from('invoices')
    .insert({ user_id: scope.userId, company_id: scope.companyId, invoice_number: null, status: 'draft', ...build.invoiceFields })
    .select()
    .single<Invoice>()
  if (error) throw error
  try {
    const { error: itemsError } = await scope.service.from('invoice_items').insert(build.items.map((item) => ({ ...item, invoice_id: invoice.id })))
    if (itemsError) throw itemsError
    const updatedAt = new Map(client.entries.map((entry) => [entry.id, entry.updated_at]))
    const { error: billError } = await scope.service.rpc('byra_time_bill', {
      p_team_id: scope.teamId,
      p_invoice_id: invoice.id,
      p_entries: bill.entry_ids.map((id) => ({ id, updated_at: updatedAt.get(id) })),
      p_periods: bill.intervals.map((interval) => ({ agreement_id: client.agreement!.id, period_start: interval.start, period_end: interval.end })),
    })
    if (billError) throw billError
  } catch (failure) {
    await removeDraft(scope, invoice.id, log)
    if ((failure as { code?: string }).code === '55006') return REFUSED.changed
    throw failure
  }
  return invoice
}

export async function createTimeInvoices(scope: InvoicingScope, input: TimeInvoicesInput, options: CreateOptions): Promise<{ clients: InvoicedClient[] }> {
  const { clients, prices } = await loadTimeInvoicing(scope, input.through)
  const byKey = new Map(clients.map((client) => [client.key, client]))
  const names = input.clients.some((client) => client.group_by === 'person')
    ? await resolvePersonNames(
        scope.service,
        clients.flatMap((client) => client.entries.map((entry) => entry.user_id)),
      )
    : new Map<string, string>()

  const one = async (wanted: InvoicedClientInput): Promise<InvoicedClient> => {
    const client = byKey.get(clientKey(wanted))
    const bill = client ? rebill(client, prices, { through: input.through, entryIds: idsOf(wanted), groupBy: wanted.group_by }) : null
    const answer = (over: Partial<InvoicedClient>): InvoicedClient => ({
      company_id: client?.company_id ?? wanted.company_id ?? null,
      client_name: client?.client_name ?? wanted.client_name ?? '',
      status: 'refused',
      invoice_id: null,
      customer_id: null,
      customer_name: null,
      customer_created: false,
      hours: bill?.hours ?? 0,
      amount: bill?.amount ?? 0,
      lines: [],
      refusal: null,
      ...over,
    })
    const refused = (refusal: TimeRefusal) =>
      answer({ refusal: { code: refusal.code, message_sv: refusal.messageSv, message_en: refusal.messageEn, ...(refusal.details ? { details: refusal.details } : {}) } })

    if (!client || !bill) return refused(REFUSED.nothing)
    const early = refusalOf(bill, wanted)
    if (early) return refused(early)
    try {
      const draft = await prepare(scope, client, wanted, bill, names, options)
      if ('ok' in draft) return refused(draft)
      const made = {
        customer_id: draft.customer.id || null,
        customer_name: draft.customer.name,
        customer_created: draft.customerCreated,
        lines: draft.items.map((item, index) => ({ description: item.description, quantity: item.quantity, unit: item.unit, unit_price: item.unit_price, amount: bill.lines[index]!.amount })),
      }
      if (options.dryRun) return answer({ status: 'would_create', ...made })
      const invoice = await write(scope, client, draft, input, options.log)
      if ('ok' in invoice) return refused(invoice)
      await eventBus.emit({ type: 'invoice.created', payload: { invoice, userId: scope.userId, companyId: scope.companyId } }).catch((error: unknown) => {
        options.log.warn('invoice.created handler failed for a byrå time draft', error as Error)
      })
      return answer({ status: 'created', invoice_id: invoice.id, ...made })
    } catch (error) {
      // The drafts already made stand, so the others are answered and this one says it failed.
      options.log.error('byrå time draft failed', error, { teamId: scope.teamId })
      return refused(timeRefusal('TRANSIENT_ERROR', 'Utkastet kunde inte skapas. Försök igen om en stund.', 'The draft could not be made. Try again in a moment.'))
    }
  }
  return { clients: await mapWithConcurrency(input.clients, DRAFTS_AT_ONCE, one) }
}

const idsOf = (wanted: InvoicedClientInput) => (wanted.time_entry_ids ? new Set(wanted.time_entry_ids.map((id) => id.toLowerCase())) : undefined)

/** Why the bill itself cannot become an invoice, or null. */
function refusalOf(bill: ClientBill, wanted: InvoicedClientInput): TimeRefusal | null {
  const wantedIds = idsOf(wanted)
  if (wantedIds && wantedIds.size !== bill.entry_ids.length) return REFUSED.changed
  if (bill.unpriced.length > 0) {
    return timeRefusal('CONFLICT', 'Det saknas pris per timme. Sätt ett i klientens avtal eller som byråns timpris.', "There is no hourly price. Set one in the client's agreement, or as the firm's own.", {
      reason: 'price_missing',
      activities: bill.unpriced,
    })
  }
  if (bill.lines.length === 0) return REFUSED.nothing
  if (wanted.expected_amount !== undefined && !equalOre(wanted.expected_amount, bill.amount)) return REFUSED.changed
  return null
}
