import type { z } from 'zod'
import { eventBus } from '@/lib/events'
import type { CreateInvoiceFromWebshopOrderSchema } from '@/lib/api/schemas'
import { hasOreToRound } from '@/lib/bookkeeping/invoice-rounding'
import { buildInvoiceWriteData, type InvoiceWriteInput } from '@/lib/invoices/build-invoice-write'
import { customerInvoiceReference } from '@/lib/customers/invoice-reference'
import { customerInvoiceMarking } from '@/lib/customers/invoice-marking'
import { multiplyOre, roundOre } from '@/lib/money'
import { escapeLikePattern } from '@/lib/supabase/like-pattern'
import { EU_COUNTRIES } from '@/lib/vat/eu-countries'
import { normalizeCountryCode } from '@/lib/vat/country-codes'
import { viesColumns } from '@/lib/customers/customer-commands'
import { sameName } from '@/lib/parties/registry-name'
import { readVatRegistration } from '@/lib/bookkeeping/vat-registration'
import { orderBuyerVatNumber, orderInvoiceDeliveryCountry, orderVatNumberForCard } from '@/lib/webshop-orders/invoice-buyer-vat'
import { todayIsoStockholm, invoiceDueDate } from '@/lib/dates/iso'
import { consumerInvoiceTerms } from '@/lib/invoices/consumer-credit'
import { loadInvoiceTerms } from '@/lib/invoices/due-date'
import { resolveDefaultPaymentTerms } from '@/lib/customers/default-payment-terms'
import { defaultEntryDate } from '@/lib/webshop-orders/booking-lines'
import { routedCountryOf } from '@/lib/webshop-orders/country-routing'
import { orderVatAbroad } from '@/lib/webshop-orders/order-vat-abroad'
import { sameOrderRefusalOf, type SameOrderRefusal } from '@/lib/webshop-orders/same-order'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import type { Currency, Customer, CustomerType, Invoice, WebshopOrder, WebshopStoreSettings } from '@/types'

const EU_COUNTRY_CODES = new Set(EU_COUNTRIES.map((c) => c.code))

/**
 * The customer's country: the billing country the store sent with the
 * billing address (WooCommerce order rows), else the order's country. A
 * WooCommerce row synced before the billing country was stored holds it in
 * customer_country; a Shopify row sends no billing address and keeps its
 * destination country.
 */
function customerCountryOf(order: WebshopOrder): string | null {
  return order.customer_address_country ?? order.customer_country
}

/**
 * Business orders classify by the order's billing country so downstream VAT
 * treatment (reverse charge for EU, export for non-EU) keys off the right
 * customer_type from the start (Swedish compliance review, PR #1538). A
 * missing country defaults to domestic; the draft review and the customer
 * card remain the gate where the user corrects the classification.
 */
function customerTypeFromOrder(company: string | null, order: WebshopOrder): CustomerType {
  if (!company) return 'individual'
  const country = customerCountryOf(order)?.toUpperCase()
  if (!country || country === 'SE') return 'swedish_business'
  return EU_COUNTRY_CODES.has(country) ? 'eu_business' : 'non_eu_business'
}

/**
 * The order's VAT number on a card that was in the register already, when the
 * caller asked for it (fill_customer_vat_number): an EU business without a
 * number gets the one the buyer gave at checkout, on the terms a card created
 * from the order gets it (orderVatNumberForCard, a seller in the VAT register,
 * VIES confirms it), so the draft is made as it is for a new customer. Only an
 * empty field is filled: a number on the card, also an unconfirmed one, and
 * everything else on it stay as they are.
 *
 * It is asked for, never assumed: VIES says that a number is valid, not whose
 * it is, and the e-mail and the name a card is matched by are the buyer's own
 * words. The card is left as it is, asked or not, when:
 * - the company on the order is not the one on the card.
 * - the customer has another draft, a recurring invoice, an open sales order
 *   or a proposal that waits for approval. A confirmed number changes the VAT
 *   of those too (without a stated destination they become sales of services,
 *   ruta 39), and a recurring invoice can be issued with nobody looking. Read
 *   last, so that nothing made during the VIES check is missed.
 */
async function withOrderVatNumber(
  { supabase, companyId, log }: OperationContext,
  order: WebshopOrder,
  card: Customer,
  options: { dryRun: boolean; sellerInVatRegister: () => Promise<boolean> },
): Promise<{ ok: true; customer: Customer; filled: boolean } | { ok: false; code: 'UNKNOWN_ERROR' | 'CUSTOMER_NOT_FOUND'; error?: unknown }> {
  const unchanged = { ok: true, customer: card, filled: false } as const
  if (card.vat_number?.trim() || card.customer_type !== 'eu_business') return unchanged
  const vatNumber = orderVatNumberForCard(order, card.country)
  if (!vatNumber || !sameName(order.customer_company, card.name)) return unchanged
  if (!(await options.sellerInVatRegister())) return unchanged
  const vies = await viesColumns({ log }, vatNumber, null)
  if (vies?.vat_number_validated !== true) return unchanged

  const others = await Promise.all([
    supabase.from('invoices').select('id').eq('company_id', companyId).eq('customer_id', card.id).eq('status', 'draft').limit(1),
    supabase.from('recurring_invoice_schedules').select('id').eq('company_id', companyId).eq('customer_id', card.id).limit(1),
    supabase.from('sales_orders').select('id').eq('company_id', companyId).eq('customer_id', card.id).in('status', ['draft', 'confirmed']).limit(1),
    supabase.from('pending_operations').select('id').eq('company_id', companyId).eq('params->>customer_id', card.id).eq('status', 'pending').limit(1),
  ])
  const readError = others.find((read) => read.error)?.error
  if (readError) return { ok: false, code: 'UNKNOWN_ERROR', error: readError }
  if (others.some((read) => read.data?.length)) return unchanged

  const { vat_number_validated, vat_number_validated_at } = vies
  if (options.dryRun) {
    return { ok: true, customer: { ...card, vat_number: vatNumber, vat_number_validated, vat_number_validated_at }, filled: true }
  }

  const { data, error } = await supabase
    .from('customers')
    .update({ vat_number: vatNumber, vat_number_validated, vat_number_validated_at })
    .eq('id', card.id)
    .eq('company_id', companyId)
    // The card as it was read: one somebody saved meanwhile stands.
    .eq('updated_at', card.updated_at)
    .select('*')
    .maybeSingle<Customer>()
  if (error) return { ok: false, code: 'UNKNOWN_ERROR', error }
  if (data) return { ok: true, customer: data, filled: true }
  const { data: current, error: currentError } = await supabase
    .from('customers')
    .select('*')
    .eq('id', card.id)
    .eq('company_id', companyId)
    .maybeSingle<Customer>()
  if (currentError) return { ok: false, code: 'UNKNOWN_ERROR', error: currentError }
  return current ? { ok: true, customer: current, filled: false } : { ok: false, code: 'CUSTOMER_NOT_FOUND' }
}

export type CreateInvoiceFromWebshopOrderInput = z.infer<typeof CreateInvoiceFromWebshopOrderSchema>

export interface WebshopOrderInvoiceCreated {
  invoice: Invoice
  customer: Customer
  /** True when this call created the customer from the order's buyer. */
  customerCreated: boolean
  /** True when this call put the order's VAT number on a customer already in the register. */
  customerVatNumberFilled: boolean
}

/**
 * Convert one webshop order into a pre-filled DRAFT kundfaktura. Manual,
 * per-order, never automatic (invoice-of-record stays the user's decision):
 * the user reviews the draft and sends it through the normal invoice flow,
 * which also books it. Follows the invoice-inbox convert pattern: guard
 * already-converted, map items, reuse the shared invoice write path, link
 * back, roll back the draft if the link-back fails. The order then shows as
 * invoiced, and Bokför and the day booking leave it alone.
 *
 * Numbering: none here (unnumbered draft, save_as_draft semantics). The
 * F-number is allocated at finalize/send, so an abandoned draft can be
 * hard-deleted without an F-series gap (ML 17 kap 24§); deleting it releases
 * the order again.
 *
 * Shared by the Orders page (POST /api/webshop-orders/[id]/create-invoice)
 * and the v1 operation webshop-orders.create-invoice. A dry run makes every
 * check and read the write would, the VIES check of a checkout VAT number
 * included, and answers the draft it would create without writing anything.
 *
 * `mayWriteCustomers: false` (a key without customers:write) refuses, dry
 * run too, the call that would create the buyer's customer card: the draft
 * then needs customer_id or an existing customer with the order's email. It
 * refuses fill_customer_vat_number the same way.
 */
export async function createInvoiceFromWebshopOrder(
  ctx: OperationContext,
  orderId: string,
  input: CreateInvoiceFromWebshopOrderInput,
  options: { dryRun: boolean; mayWriteCustomers?: boolean } = { dryRun: false },
): Promise<OperationOutcome<WebshopOrderInvoiceCreated>> {
  const { supabase, companyId, userId, log } = ctx
  const { customer_id } = input
  if (input.fill_customer_vat_number && options.mayWriteCustomers === false) {
    return {
      ok: false,
      code: 'INSUFFICIENT_SCOPE',
      details: { required_scope: 'customers:write' },
      messageSv: 'Nyckeln får inte ändra kunder, så momsnumret kan inte läggas in. Utelämna fill_customer_vat_number, eller använd en nyckel med customers:write.',
      messageEn: 'The key may not change customers, so the VAT number cannot be filled in. Leave out fill_customer_vat_number, or use a key with customers:write.',
    }
  }
  // A kontantfaktura (crm#2322): only for a paid order, dated the day it
  // was paid (below).
  const forCashInvoice = input.paid_at_issue === true
  // The customer the user confirmed in the dialog (a Shopify order row
  // carries no names, so the dialog fetches them from the store on demand).
  // It replaces the row's billing snapshot, and only when this call creates
  // the customer: an explicit customer_id ignores it.
  const confirmed = customer_id ? undefined : input.customer
  const snapshot = confirmed
    ? {
        name: confirmed.name ?? null,
        company: confirmed.company ?? null,
        email: confirmed.email ?? null,
      }
    : null

  const { data: order, error: fetchError } = await supabase
    .from('webshop_orders')
    .select('*')
    .eq('id', orderId)
    .eq('company_id', companyId)
    .maybeSingle<WebshopOrder>()

  if (fetchError && fetchError.code !== '22P02') return { ok: false, code: 'UNKNOWN_ERROR', error: fetchError }
  if (!order) return { ok: false, code: 'WEBSHOP_ORDER_NOT_FOUND' }
  if (order.invoice_id) {
    return { ok: false, code: 'WEBSHOP_ORDER_ALREADY_INVOICED', details: { invoice_id: order.invoice_id } }
  }
  if (order.journal_entry_id) {
    return { ok: false, code: 'WEBSHOP_ORDER_ALREADY_BOOKED', details: { journal_entry_id: order.journal_entry_id } }
  }
  // Marked as booked outside the integration: an invoice for the same sale
  // would double-count the revenue. Voided: the user said nothing is
  // booked. Both marks are user-reversible.
  if (order.manually_booked_at) {
    return {
      ok: false,
      code: order.manually_voided ? 'WEBSHOP_ORDER_VOIDED' : 'WEBSHOP_ORDER_MANUALLY_BOOKED',
      details: { manually_booked_at: order.manually_booked_at },
    }
  }
  // Hidden: a person (Dölj), or the store's Bokförs inte här for the payment
  // method, said the order is not booked. Visa igen undoes it.
  if (order.hidden_at) {
    return { ok: false, code: 'WEBSHOP_ORDER_HIDDEN', details: { hidden_at: order.hidden_at } }
  }
  // Refund rows never convert (kreditfaktura is created from the invoice).
  if (order.row_type === 'refund') return { ok: false, code: 'WEBSHOP_ORDER_REFUND_NOT_CONVERTIBLE' }
  if (forCashInvoice && !order.is_paid) return { ok: false, code: 'WEBSHOP_ORDER_NOT_PAID' }
  // Same legacy double-booking lock as the book route: an invoice created
  // for a sale whose feed row is later booked in the transactions inbox
  // would double-count the revenue. An ignored feed row unlocks the path.
  if (order.legacy_transaction_id) {
    const { data: legacyTxn, error: legacyError } = await supabase
      .from('transactions')
      .select('id, journal_entry_id, is_ignored')
      .eq('id', order.legacy_transaction_id)
      .eq('company_id', companyId)
      .maybeSingle()
    // A lookup that failed says nothing about the feed row: refuse rather
    // than invoice a sale the row may already have booked.
    if (legacyError) return { ok: false, code: 'UNKNOWN_ERROR', error: legacyError }
    if (legacyTxn) {
      if (legacyTxn.journal_entry_id) {
        return { ok: false, code: 'WEBSHOP_ORDER_LEGACY_TRANSACTION_BOOKED', details: { transaction_id: legacyTxn.id } }
      }
      if (!legacyTxn.is_ignored) {
        return { ok: false, code: 'WEBSHOP_ORDER_LEGACY_TRANSACTION_OPEN', details: { transaction_id: legacyTxn.id } }
      }
    }
  }
  // The same order from Kustom's settlement report and from the shop's own
  // feed books from one of them only, an invoice included (same-order.ts).
  let sameOrder: SameOrderRefusal | null
  try {
    sameOrder = await sameOrderRefusalOf(supabase, companyId, order)
  } catch (err) {
    return { ok: false, code: 'UNKNOWN_ERROR', error: err }
  }
  if (sameOrder) return { ok: false, code: sameOrder, details: { order_number: order.order_number } }

  // Another country's VAT never goes on the draft (orderVatAbroad). Judged
  // before a customer is created, so that a refusal leaves no new card behind.
  // The store's rules only speak about an order taxed abroad.
  let storeRules: Pick<WebshopStoreSettings, 'country_account_rules'> | null = null
  if (routedCountryOf(order)) {
    const { data, error: settingsError } = await supabase
      .from('webshop_store_settings')
      .select('country_account_rules')
      .eq('company_id', companyId)
      .eq('platform', order.platform)
      .eq('store_scope', order.store_scope)
      .maybeSingle<Pick<WebshopStoreSettings, 'country_account_rules'>>()
    // Unread is not "no rules": a Danish OSS sale would be invoiced as Swedish.
    if (settingsError) return { ok: false, code: 'UNKNOWN_ERROR', error: settingsError }
    storeRules = data
  }
  // Who the invoice is for, read before the VAT is judged, since a business is
  // invoiced: the customer the call names, else the one with the buyer's email.
  const billingCompany = snapshot ? snapshot.company : order.customer_company
  const billingName = snapshot ? snapshot.name : order.customer_name
  const billingEmail = snapshot ? snapshot.email : order.customer_email
  let customer: Customer | null = null
  if (customer_id) {
    const { data, error: customerError } = await supabase
      .from('customers')
      .select('*')
      .eq('id', customer_id)
      .eq('company_id', companyId)
      .maybeSingle<Customer>()
    if (customerError) return { ok: false, code: 'UNKNOWN_ERROR', error: customerError }
    if (!data) return { ok: false, code: 'CUSTOMER_NOT_FOUND', details: { customerId: customer_id } }
    customer = data
  } else if (billingEmail) {
    // A case-insensitive exact match. ILIKE reads `_` and `%` as
    // wildcards, so they are escaped: unescaped, a_b@x.se matched
    // axb@x.se and put this order on another person's customer. What
    // escaping cannot cover (PostgREST reads `*` as `%`, the needle is
    // capped at 200 characters) the equality check below does.
    const { data, error: matchError } = await supabase
      .from('customers')
      .select('*')
      .eq('company_id', companyId)
      .ilike('email', escapeLikePattern(billingEmail))
      .limit(1)
      .maybeSingle<Customer>()
    // A failed read is no answer on whether the buyer is a customer: going
    // on would create a second card for the same person.
    if (matchError) return { ok: false, code: 'UNKNOWN_ERROR', error: matchError }
    customer = data && data.email?.toLowerCase() === billingEmail.toLowerCase() ? data : null
  }
  // A company typed in the call counts only when the new card is made from it:
  // where the email finds a private person's card, the draft would be for that.
  const invoicedCompany = !customer ? billingCompany : customer.customer_type === 'individual' ? null : customer.name
  const vatAbroad = orderVatAbroad({ ...order, customer_company: invoicedCompany || order.customer_company }, storeRules)
  if (vatAbroad) {
    const { country, rates, oss } = vatAbroad
    const refusal = { ok: false, code: 'WEBSHOP_ORDER_VAT_ABROAD', details: { country, vat_rates: rates, oss } } as const
    // Only the private person's card is in the way when a business would get
    // the draft: somebody who typed a company is told that, and what to change.
    if (customer?.customer_type !== 'individual' || orderVatAbroad({ ...order, customer_company: 'AB' }, storeRules)) return refusal
    return {
      ...refusal,
      messageSv: 'Kunden är upplagd som privatperson och ordern har ett annat lands moms, så ordern kan inte bli en faktura. Är köparen ett företag, välj företaget som kund eller ange en annan e-postadress. Bokför annars ordern med Granska och bokför under Ordrar när den är betald, eller manuellt om det inte går där.',
      messageEn: 'The customer is registered as a private person and the order has another country\'s VAT, so the order cannot become an invoice. If the buyer is a business, choose the business as the customer or enter another email address. Otherwise book the order with Review and book under Orders once it is paid, or manually if it cannot be booked there.',
    }
  }

  // Nobody in the register (above): the customer is created from the billing
  // snapshot (the one the user confirmed in the dialog, otherwise the order
  // row's). The orgnr is best-effort scraped data and is deliberately NOT
  // written to a customer the user did not review; the dialog shows it as a
  // review hint.
  let customerCreated = false
  let customerVatNumberFilled = false
  // The seller's VAT registration, read at most once and only when a VAT
  // number from the checkout could matter. Only a seller the settings say
  // is registered gives a customer the number or states a destination: one
  // outside the register, one whose registration is unknown and a settings
  // read that failed all keep the draft and the card as before.
  let vatRegistration: ReturnType<typeof readVatRegistration> | null = null
  const sellerInVatRegister = async () =>
    (await (vatRegistration ??= readVatRegistration(supabase, companyId))) === true
  if (!customer) {
    // Creating the card is a customer write: a key that may not create
    // customers names one (customer_id) or matches one by email instead.
    if (options.mayWriteCustomers === false) {
      return {
        ok: false,
        code: 'INSUFFICIENT_SCOPE',
        details: { required_scope: 'customers:write' },
        messageSv: 'Köparen finns inte som kund, och nyckeln får inte skapa kunder. Ange customer_id för en befintlig kund, eller använd en nyckel med customers:write så skapas kunden från ordern.',
        messageEn: 'The buyer is not a customer yet, and the key may not create customers. Pass customer_id of an existing customer, or use a key with customers:write to create the customer from the order.',
      }
    }
    const name = billingCompany || billingName
    if (!name) return { ok: false, code: 'WEBSHOP_ORDER_CREATE_INVOICE_MISSING_CUSTOMER' }
    // The scraped orgnr is deliberately NOT written to the customer's
    // legal org_number field: it is best-effort store data and must be
    // user-confirmed on the customer card before it lands anywhere legal
    // (Swedish compliance review, PR #1525). The dialog shows it as a
    // review hint.
    const defaultPaymentTerms = await resolveDefaultPaymentTerms(supabase, companyId, undefined)
    const customerCountry = customerCountryOf(order)
    const customerType = customerTypeFromOrder(billingCompany, order)
    // The billing country the type above was classified from; without
    // it the column default SE would contradict an EU or non-EU type
    // and the customer card could not be saved without a country pick.
    const country = normalizeCountryCode(customerCountry)
      ?? (customerCountry ? customerCountry.toUpperCase() : 'SE')
    // The buyer's VAT number from the checkout goes on the card only when
    // VIES confirms it (orderBuyerVatNumber says when it may). A number
    // VIES rejects or cannot check, and a seller outside the VAT
    // register, leave the card as before; the dialog shows the number
    // for the user to check.
    const candidate = input.fill_customer_vat_number === false ? null : orderBuyerVatNumber(order, customerType, country)
    const sellerRegistered = candidate ? await sellerInVatRegister() : false
    const vies = candidate && sellerRegistered ? await viesColumns({ log }, candidate, null) : null
    const vatNumber = vies?.vat_number_validated === true ? candidate : null
    const newCustomer = {
      company_id: companyId,
      user_id: userId,
      name,
      customer_type: customerType,
      country,
      vat_number: vatNumber,
      vat_number_validated: vatNumber !== null,
      vat_number_validated_at: vatNumber ? (vies?.vat_number_validated_at ?? null) : null,
      contact_person: billingCompany ? billingName : null,
      email: billingEmail,
      // The billing address the store sent with the order (WooCommerce
      // rows; the other platforms send none). Only a customer created
      // here gets it: a matched or chosen customer keeps its own.
      address_line1: order.customer_address_line1,
      address_line2: order.customer_address_line2,
      postal_code: order.customer_postal_code,
      city: order.customer_city,
      default_payment_terms: defaultPaymentTerms,
    }
    customerCreated = true
    if (options.dryRun) {
      // The card as it would be inserted, so the draft below is built for
      // the customer the write would create. It has no id until then.
      customer = { ...newCustomer, id: null } as unknown as Customer
    } else {
      const { data: created, error: createError } = await supabase
        .from('customers')
        .insert(newCustomer)
        .select('*')
        .single<Customer>()
      if (createError || !created) {
        log.error('failed to create customer from webshop order', createError ?? undefined, { orderId })
        return { ok: false, code: 'WEBSHOP_ORDER_CREATE_INVOICE_CUSTOMER_FAILED' }
      }
      customer = created
      try {
        await eventBus.emit({
          type: 'customer.created',
          payload: { customer, userId, companyId },
        })
      } catch {
        // Non-critical: the customer exists; a missed handler is not a reason to refuse the draft.
      }
    }
  }

  if (!customerCreated && input.fill_customer_vat_number) {
    const card = await withOrderVatNumber(ctx, order, customer, { dryRun: options.dryRun, sellerInVatRegister })
    if (!card.ok) return card
    customer = card.customer
    customerVatNumberFilled = card.filled
  }

  // Where the goods go, stated on the draft when the customer is an EU
  // business whose VIES-confirmed number is the one the buyer gave at this
  // order's checkout: the card created or filled above, or the same buyer's
  // card on a later order. The invoice rules then decide between an unionsintern
  // varuleverans and Swedish VAT, never the card's services rule. A seller
  // not known to be in the VAT register states none: the draft is as
  // before (momsfri for a seller outside it).
  const statedCountry = orderInvoiceDeliveryCountry(order, customer)
  const deliveryCountry = statedCountry && (await sellerInVatRegister()) ? statedCountry : null

  // Items from the order's line snapshot (products + shipping + fees; the
  // sync stores everything inside order.total). Where the net does not
  // divide evenly by the quantity, the line collapses to quantity 1 at its
  // exact total: buildInvoiceWriteData recomputes
  // line_total = quantity * unit_price, and an öre of division drift would
  // make the invoice total diverge from what the customer actually paid.
  // Rate fallback only when the order is UNAMBIGUOUS (a single VAT bucket):
  // on mixed-rate orders a "dominant" guess could stamp the wrong
  // tillämpad skattesats on a line (ML 17 kap 24 §); those lines fall back
  // to the customer-type default and the draft review is the gate.
  const singleRate =
    order.vat_breakdown.length === 1 ? order.vat_breakdown[0].rate : undefined
  const items: InvoiceWriteInput['items'] =
    order.line_items.length > 0
      ? order.line_items.map((item) => {
          const unitPrice =
            item.quantity > 0 ? roundOre(item.total / item.quantity) : item.total
          const dividesEvenly =
            item.quantity > 0 && multiplyOre(unitPrice, item.quantity) === item.total
          return dividesEvenly
            ? {
                description: item.name,
                quantity: item.quantity,
                unit: 'st',
                unit_price: unitPrice,
                vat_rate: item.vat_rate ?? singleRate,
              }
            : {
                description:
                  item.quantity > 1 ? `${item.name} (${item.quantity} st)` : item.name,
                quantity: 1,
                unit: 'st',
                unit_price: item.total,
                vat_rate: item.vat_rate ?? singleRate,
              }
        })
      : [
          {
            description: `Order ${order.order_number}`,
            quantity: 1,
            unit: 'st',
            unit_price: roundOre(order.total - order.total_tax),
            vat_rate: singleRate,
          },
        ]

  // The due date counts the terms from the invoice date itself: a UTC
  // clock lands one day short between midnight and 01:00/02:00 in Sweden.
  // A kontantfaktura is dated the day the order was paid, the day Bokför
  // books the same order: it books the sale and its VAT on its invoice
  // date, so a receipt made later still lands on the day the customer paid
  // (founder decision 2026-11-27).
  const invoiceDate = forCashInvoice ? defaultEntryDate(order) : todayIsoStockholm()
  const dueDate = invoiceDueDate(
    invoiceDate,
    consumerInvoiceTerms(await loadInvoiceTerms(supabase, companyId, customer.default_payment_terms), customer.customer_type, invoiceDate),
  )

  const writeInput: InvoiceWriteInput = {
    customer_id: customer.id,
    invoice_date: invoiceDate,
    due_date: dueDate,
    currency: order.currency.toUpperCase() as Currency,
    // The card's Fakturareferens (crm#1200) wins over the buyer's name, as
    // in the web editor over the contact person.
    your_reference:
      customerInvoiceReference(customer) ?? (snapshot ? snapshot.name : order.customer_name) ?? undefined,
    // The card's Märkning (crm#1477).
    invoice_marking: customerInvoiceMarking(customer) ?? undefined,
    notes: `Webshoporder ${order.order_number} (${order.store_label || order.store_scope})`,
    ...(deliveryCountry ? { delivery_country: deliveryCountry } : {}),
    // The customer paid the store these öre: an invoice that rounds them away
    // states an amount that nobody paid. An order paid in whole kronor keeps
    // the company's setting, since its rows without VAT can add up to an öre
    // beside it (131 kr at 6 % is 123,58 and 7,41).
    ...(order.is_paid && hasOreToRound({ currency: order.currency.toUpperCase(), total: order.total }) ? { ore_rounding: false } : {}),
    items,
  }

  const build = await buildInvoiceWriteData({
    supabase,
    companyId,
    customer,
    documentType: 'invoice',
    input: writeInput,
  })
  if (!build.ok) {
    if ('dbError' in build) {
      log.error('invoice write build failed on a DB lookup', build.dbError as Error)
      return { ok: false, code: 'UNKNOWN_ERROR', error: build.dbError }
    }
    return { ok: false, code: build.code, details: build.details }
  }

  if (options.dryRun) {
    const fields = build.invoiceFields
    return {
      ok: true,
      dryRun: true,
      preview: {
        webshop_order_id: order.id,
        order_number: order.order_number,
        customer_id: customerCreated ? null : customer.id,
        customer_name: customer.name,
        customer_created: customerCreated,
        customer_vat_number_filled: customerVatNumberFilled,
        status: 'draft',
        invoice_date: invoiceDate,
        due_date: dueDate,
        currency: fields.currency,
        subtotal: fields.subtotal,
        vat_amount: fields.vat_amount,
        total: fields.total,
        delivery_country: deliveryCountry,
        line_count: build.items.length,
      },
    }
  }

  const { data: invoice, error: invoiceError } = await supabase
    .from('invoices')
    .insert({
      user_id: userId,
      company_id: companyId,
      invoice_number: null,
      ...build.invoiceFields,
    })
    .select()
    .single()

  if (invoiceError || !invoice) {
    log.error('invoice insert from webshop order failed', invoiceError ?? undefined)
    return { ok: false, code: 'INVOICE_CREATE_INSERT_FAILED', details: { pgCode: invoiceError?.code } }
  }

  const itemRows = build.items.map((item) => ({ ...item, invoice_id: invoice.id }))
  const { error: itemsError } = await supabase.from('invoice_items').insert(itemRows)
  if (itemsError) {
    await supabase.from('invoices').delete().eq('id', invoice.id).eq('company_id', companyId)
    log.error('invoice items insert failed; rolled back draft', itemsError, { invoiceId: invoice.id })
    return { ok: false, code: 'INVOICE_CREATE_ITEMS_FAILED', details: { pgCode: itemsError.code } }
  }

  // Link back; roll back the draft on failure so no orphan invoice exists
  // without its order marked (unnumbered draft: hard delete leaves no gap).
  // Guards BOTH links (mutual exclusivity with a concurrent booking) and
  // treats zero matched rows as the conflict it is: another request linked
  // first, and answering success would leave a duplicate sendable draft.
  // The order must also be the one the draft was built from (updated_at): a
  // sync from the store may refresh an unlinked order's lines and totals,
  // and only the link freezes them.
  const { data: linked, error: linkError } = await supabase
    .from('webshop_orders')
    .update({ invoice_id: invoice.id })
    .eq('id', orderId)
    .eq('company_id', companyId)
    .is('invoice_id', null)
    .is('journal_entry_id', null)
    .is('manually_booked_at', null)
    .is('hidden_at', null)
    .eq('updated_at', order.updated_at)
    .select('id')
  if (linkError || !linked || linked.length === 0) {
    await supabase.from('invoice_items').delete().eq('invoice_id', invoice.id)
    await supabase.from('invoices').delete().eq('id', invoice.id).eq('company_id', companyId)
    log.error('order link-back failed; rolled back draft invoice', linkError ?? undefined, {
      orderId,
      invoiceId: invoice.id,
    })
    if (linkError) return { ok: false, code: 'UNKNOWN_ERROR', error: linkError }
    // Zero rows matched: the order was invoiced, booked, marked or hidden
    // concurrently, or a sync changed it after it was read.
    const { data: current, error: currentError } = await supabase
      .from('webshop_orders')
      .select('invoice_id, journal_entry_id, manually_booked_at, hidden_at')
      .eq('id', orderId)
      .eq('company_id', companyId)
      .maybeSingle<Pick<WebshopOrder, 'invoice_id' | 'journal_entry_id' | 'manually_booked_at' | 'hidden_at'>>()
    if (currentError) return { ok: false, code: 'UNKNOWN_ERROR', error: currentError }
    if (!current || current.invoice_id || current.journal_entry_id || current.manually_booked_at || current.hidden_at) {
      return { ok: false, code: 'WEBSHOP_ORDER_ALREADY_INVOICED' }
    }
    return {
      ok: false,
      code: 'CONFLICT',
      details: { cause: 'order_changed_by_sync', webshop_order_id: orderId },
      messageSv: 'Ordern uppdaterades från butiken medan fakturan skapades, så ingen faktura skapades. Försök igen.',
      messageEn: 'The order was updated from the store while the invoice was being made, so no invoice was created. Try again.',
    }
  }

  // The same order from Kustom and the shop's feed (same-order.ts), read
  // again with the link in place: a row of the other source posted since the
  // check, or at the same moment, and this draft goes (deleting the
  // unnumbered draft releases the order through its foreign key).
  let sameOrderAfter: SameOrderRefusal | null
  let sameOrderReadError: unknown = null
  try {
    sameOrderAfter = await sameOrderRefusalOf(supabase, companyId, order)
  } catch (err) {
    sameOrderAfter = null
    sameOrderReadError = err
  }
  if (sameOrderAfter || sameOrderReadError) {
    await supabase.from('invoice_items').delete().eq('invoice_id', invoice.id)
    await supabase.from('invoices').delete().eq('id', invoice.id).eq('company_id', companyId)
    log.error('same order posted from the other source; rolled back draft invoice', sameOrderReadError ?? undefined, {
      orderId,
      invoiceId: invoice.id,
    })
    if (sameOrderReadError) return { ok: false, code: 'UNKNOWN_ERROR', error: sameOrderReadError }
    return { ok: false, code: 'WEBSHOP_ORDER_BOOKED_FROM_OTHER_SOURCE', details: { order_number: order.order_number } }
  }

  try {
    await eventBus.emit({
      type: 'invoice.created',
      payload: { invoice: invoice as Invoice, userId, companyId },
    })
  } catch {
    // Non-critical: the draft and its order link are written; a missed handler is not a reason to answer a failure.
  }

  return { ok: true, data: { invoice: invoice as Invoice, customer, customerCreated, customerVatNumberFilled }, created: true }
}
