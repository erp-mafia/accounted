/**
 * Goods sold abroad, followed from the offert or proforma through the
 * kundorder to the invoice, its booked accounts and the boxes of the
 * momsdeklaration. Skatteverket: ruta 35 is goods to another EU country, 36
 * goods outside the EU, 39 and 40 the same for services, so goods may not
 * move to a services box because the sale passed through an order. Only the
 * database answers are mocked.
 */
import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase, makeCompanySettings, makeCustomer, makeInvoice } from '@/tests/helpers'
import { buildInvoiceRegistrationLines } from '@/lib/bookkeeping/invoice-lines'
import { buildInvoiceWriteData, type InvoiceWriteInput } from '@/lib/invoices/build-invoice-write'
import { ACCOUNT_RUTA } from '@/lib/reports/vat-declaration'
import type { Customer, Invoice, SalesOrder } from '@/types'
import { convertToSalesOrder } from '../convert-to-sales-order'
import { createInvoiceFromSalesOrder } from '../create-invoice-from-order'
import { loadOrderConfirmation } from '../order-confirmation'
import { sellsGoodsAbroad } from '../vat-statement'
import { updateSalesOrder, type UpdateSalesOrderInput } from '../write'
import { IDS, makeSalesOrder } from './fixtures'

const american = makeCustomer({ id: IDS.customer, customer_type: 'non_eu_business', country: 'US', vat_number: null })
const german = makeCustomer({
  id: IDS.customer,
  customer_type: 'eu_business',
  country: 'DE',
  vat_number: 'DE811234567',
  vat_number_validated: true,
})
const swedish = makeCustomer({
  id: IDS.customer,
  customer_type: 'swedish_business',
  country: 'SE',
  vat_number: 'SE556677889901',
})
/** The customer an order is moved to. */
const other = { ...german, id: IDS.otherCustomer }

type DocumentType = 'quote' | 'proforma'

/** The offert or proforma as it was saved. */
async function sourceDocument(documentType: DocumentType, customer: Customer, input: Partial<InvoiceWriteInput>) {
  const { supabase, enqueue } = createQueuedMockSupabase()
  enqueue({ data: { vat_registered: true } })
  const built = await buildInvoiceWriteData({
    supabase: supabase as unknown as SupabaseClient,
    companyId: IDS.company,
    customer,
    documentType,
    input: {
      customer_id: customer.id,
      invoice_date: '2026-12-01',
      due_date: '2026-12-31',
      currency: 'SEK',
      items: [{ description: 'Pallställ', quantity: 2, unit: 'st', unit_price: 5000 }],
      ...input,
    } as InvoiceWriteInput,
  })
  if (!built.ok) throw new Error(JSON.stringify(built))
  return {
    ...makeInvoice({ id: IDS.invoice, status: 'sent', customer_id: customer.id }),
    ...built.invoiceFields,
    document_type: documentType,
    quote_status: documentType === 'quote' ? 'sent' : null,
    items: built.items.map((item, i) => ({ ...item, id: `line-${i}`, sort_order: i })),
  }
}

/** "Skapa order" on the document; the order as the database then holds it, confirmed. */
async function toOrder(source: Awaited<ReturnType<typeof sourceDocument>>, customer: Customer): Promise<SalesOrder> {
  const { supabase, enqueue, findCall } = createQueuedMockSupabase()
  enqueue({ data: source })
  enqueue({ data: null, count: 0 }) // no live order
  if (source.document_type === 'quote') enqueue({ data: null }) // no live invoice
  enqueue({ data: customer })
  enqueue({ data: { id: IDS.order } }) // header insert
  enqueue({ data: null }) // line insert
  enqueue({ data: 'OR-1' })
  enqueue({ data: makeSalesOrder() })
  enqueue({ data: [] })
  enqueue({ data: [{ id: IDS.invoice }] }) // the source is marked
  const result = await convertToSalesOrder(supabase as unknown as SupabaseClient, {
    companyId: IDS.company,
    userId: IDS.user,
    invoiceId: IDS.invoice,
  })
  if (!result.ok) throw new Error(JSON.stringify(result))
  const header = findCall('sales_orders', 'insert')?.[0] as Partial<SalesOrder>
  const lines = findCall('sales_order_items', 'insert')?.[0] as NonNullable<SalesOrder['items']>
  return {
    ...makeSalesOrder(),
    ...header,
    status: 'confirmed',
    customer,
    items: lines.map((line, i) => ({ ...line, id: [IDS.item1, IDS.item2][i], delivered_qty: 0 })),
  }
}

/** The document as the order's read embeds it. */
function sourceVat(source: Awaited<ReturnType<typeof sourceDocument>>): SalesOrder['source_vat'] {
  return {
    customer_id: source.customer_id,
    vat_treatment_override: source.vat_treatment_override,
    delivery_country: source.delivery_country,
  }
}

/** "Skapa faktura" on the order: the draft it saves, or the refusal. */
async function toInvoice(order: SalesOrder, customer: Customer) {
  const { supabase, enqueue, findCall } = createQueuedMockSupabase()
  enqueue({ data: order })
  enqueue({ data: [] })
  enqueue({ data: customer })
  enqueue({ data: { vat_registered: true } })
  enqueue({ data: makeInvoice() })
  enqueue({ data: null })
  enqueue({ data: order })
  enqueue({ data: [] })
  const result = await createInvoiceFromSalesOrder(supabase as unknown as SupabaseClient, {
    companyId: IDS.company,
    userId: IDS.user,
    orderId: IDS.order,
    input: { invoice_date: '2026-12-10', due_date: '2027-01-09' },
  })
  if (!result.ok) return result
  return {
    ...makeInvoice({ id: IDS.invoice }),
    ...(findCall('invoices', 'insert')?.[0] as object),
    items: findCall('invoice_items', 'insert')?.[0],
  } as unknown as Invoice
}

/** The sales accounts its verifikat credits, each with its box and amount. */
function booked(invoice: unknown) {
  return buildInvoiceRegistrationLines(invoice as Invoice, 'aktiebolag')
    .filter((line) => line.account_number.startsWith('3'))
    .map((line) => [line.account_number, ACCOUNT_RUTA[line.account_number]?.box, line.credit_amount])
}

const SALES = [
  ['goods export, buyer outside the EU', american, { vat_treatment: 'export', delivery_country: 'US' }, ['3105', 'ruta36', 10000]],
  ['goods export named by its country alone', american, { delivery_country: 'NO' }, ['3105', 'ruta36', 10000]],
  ['goods export for a Swedish buyer', swedish, { vat_treatment: 'export', delivery_country: 'NO' }, ['3105', 'ruta36', 10000]],
  ['EU goods sale', german, { vat_treatment: 'reverse_charge', delivery_country: 'DE' }, ['3108', 'ruta35', 10000]],
  ['construction services, omvänd betalningsskyldighet', swedish, { vat_treatment: 'reverse_charge_domestic' }, ['3231', 'ruta41', 10000]],
  ['Swedish VAT on purpose for a buyer outside the EU', american, { vat_treatment: 'standard' }, ['3001', 'ruta05', 10000]],
  ['services to a buyer outside the EU', american, {}, ['3305', 'ruta40', 10000]],
  ['services to an EU business', german, {}, ['3308', 'ruta39', 10000]],
  ['an ordinary Swedish sale', swedish, {}, ['3001', 'ruta05', 10000]],
] as const

/** What the order confirmation sent to the customer says about the VAT. */
async function confirmationOf(order: SalesOrder) {
  const { supabase, enqueue } = createQueuedMockSupabase()
  enqueue({ data: order })
  enqueue({ data: [] })
  enqueue({ data: makeCompanySettings({ vat_registered: true }) })
  const result = await loadOrderConfirmation(supabase as unknown as SupabaseClient, IDS.company, IDS.order)
  return result.ok ? result.confirmation.invoice : result
}

/** A saved edit of the order: the order as it then stands for `customer`, or the refusal and what was written. */
async function edited(order: SalesOrder, customer: Customer, input: UpdateSalesOrderInput) {
  const { supabase, enqueue, findCall } = createQueuedMockSupabase()
  enqueue({ data: order })
  enqueue({ data: [] })
  if (customer.id !== order.customer_id) {
    enqueue({ data: [] }) // nothing invoiced yet
    enqueue({ data: null, count: 0 })
  }
  enqueue({ data: customer })
  enqueue({ data: null })
  enqueue({ data: order })
  enqueue({ data: [] })
  const result = await updateSalesOrder(supabase as unknown as SupabaseClient, {
    companyId: IDS.company,
    orderId: IDS.order,
    input: { customer_id: customer.id, ...input },
  })
  // PostgREST drops the keys an edit leaves undefined.
  const update = findCall('sales_orders', 'update')?.[0]
  const saved = update ? (JSON.parse(JSON.stringify(update)) as Partial<SalesOrder>) : undefined
  if (!result.ok) return { refusal: result, saved }
  return { order: { ...order, ...saved, customer } as SalesOrder, saved }
}

describe.each(['quote', 'proforma'] as const)('the invoice from an order made of a %s books in the box of the document', (documentType) => {
  it.each(SALES)('%s', async (_name, customer, pair, expected) => {
    const source = await sourceDocument(documentType, customer, pair)
    // The same document invoiced without an order in between.
    expect(booked(source)).toEqual([expected])

    const order = await toOrder(source, customer)
    const invoice = await toInvoice(order, customer)
    expect(invoice).not.toHaveProperty('ok')
    expect(booked(invoice)).toEqual([expected])
    expect(invoice).toMatchObject({
      vat_treatment: source.vat_treatment,
      moms_ruta: source.moms_ruta,
      reverse_charge_text: source.reverse_charge_text,
    })
    expect(await confirmationOf(order)).toMatchObject({
      vat_treatment: source.vat_treatment,
      moms_ruta: source.moms_ruta,
      reverse_charge_text: source.reverse_charge_text,
    })
  })
})

describe('an order made before the statement was recorded', () => {
  /** The stored row of such an order: no statement of its own, the document still there to read. */
  async function before(customer: Customer, pair: Partial<InvoiceWriteInput>): Promise<SalesOrder> {
    const source = await sourceDocument('quote', customer, pair)
    return {
      ...(await toOrder(source, customer)),
      vat_statement: null,
      source_vat: sourceVat(source),
    }
  }

  it.each(SALES)('still follows its document: %s', async (_name, customer, pair, expected) => {
    expect(booked(await toInvoice(await before(customer, pair), customer))).toEqual([expected])
  })

  it('is not invoiced or confirmed when goods sold abroad got another customer, until the person answers', async () => {
    const order: SalesOrder = {
      ...(await before(american, { delivery_country: 'US' })),
      customer_id: other.id,
      customer: other,
      customer_type_snapshot: other.customer_type,
      customer_vat_validated_snapshot: other.vat_number_validated,
    }
    const refusal = { ok: false, code: 'SALES_ORDER_GOODS_DESTINATION_REQUIRED' }
    expect(await toInvoice(order, other)).toMatchObject(refusal)
    expect(await confirmationOf(order)).toMatchObject(refusal)

    const answered = await edited(order, other, { delivery_country: null })
    expect(booked(await toInvoice(answered.order as SalesOrder, other))).toEqual([['3308', 'ruta39', 10000]])
  })

  it('is neither invoiced nor confirmed with Swedish VAT on a line of an export', async () => {
    const order = await before(american, { delivery_country: 'US' })
    const items = (order.items ?? []).flatMap((item) => [item, { ...item, id: IDS.item2, vat_rate: 25 }])
    const refusal = { ok: false, code: 'INVOICE_CREATE_VAT_RULE_VIOLATION' }
    expect(await toInvoice({ ...order, items }, american)).toMatchObject(refusal)
    expect(await confirmationOf({ ...order, items })).toMatchObject(refusal)
  })

  it('keeps working when a construction order had already moved to another buyer', async () => {
    const buyer = { ...swedish, id: IDS.otherCustomer }
    const order = {
      ...(await before(swedish, { vat_treatment: 'reverse_charge_domestic' })),
      customer_id: buyer.id,
      customer: buyer,
    }
    expect((await edited(order, buyer, { notes: 'Etapp 2' })).refusal).toBeUndefined()
    expect(booked(await toInvoice(order, buyer))).toEqual([['3004', 'ruta42', 10000]])
  })

  it('follows the customer when it was made without a document', async () => {
    const order = { ...(await toOrder(await sourceDocument('quote', american, {}), american)), vat_statement: null }
    expect(booked(await toInvoice(order, american))).toEqual([['3305', 'ruta40', 10000]])
  })
})

describe('an order for goods sold abroad that gets another customer', () => {
  const exported = async () => toOrder(await sourceDocument('quote', american, { delivery_country: 'US' }), american)

  it('is not saved before the person says where the goods go', async () => {
    const { refusal, saved } = await edited(await exported(), other, {})
    expect(refusal).toMatchObject({ ok: false, code: 'SALES_ORDER_GOODS_DESTINATION_REQUIRED' })
    expect(saved).toBeUndefined()
  })

  it.each([
    ['goods to Germany', 'DE', ['3108', 'ruta35', 10000]],
    ['goods to Norway', 'NO', ['3105', 'ruta36', 10000]],
    ['the card decides', null, ['3308', 'ruta39', 10000]],
  ] as const)('books by the answer: %s', async (_name, country, expected) => {
    const { order } = await edited(await exported(), other, { delivery_country: country })
    expect(booked(await toInvoice(order as SalesOrder, other))).toEqual([expected])
  })

  it('refuses the EU goods treatment for a buyer without a validated VAT number', async () => {
    const { refusal, saved } = await edited(await exported(), { ...other, vat_number_validated: false }, { delivery_country: 'DE' })
    expect(refusal).toMatchObject({ code: 'INVOICE_VAT_TREATMENT_BUYER_VAT_NUMBER_REQUIRED' })
    expect(saved).toBeUndefined()
  })

  it('refuses Swedish VAT rates kept on the lines of an export', async () => {
    const order = await exported()
    const items = (order.items ?? []).map((item) => ({ ...item, vat_rate: 25 }))
    const { refusal } = await edited({ ...order, items }, american, {})
    expect(refusal).toMatchObject({ code: 'INVOICE_CREATE_VAT_RULE_VIOLATION' })
  })

  it('asks again for the next customer, the first one included, after an answer that no country applies', async () => {
    const source = await sourceDocument('quote', american, { delivery_country: 'US' })
    const order = { ...(await toOrder(source, american)), source_vat: sourceVat(source) }
    const moved = (await edited(order, other, { delivery_country: null })).order as SalesOrder
    expect(sellsGoodsAbroad(moved)).toBe(true)

    const back = await edited(moved, american, {})
    expect(back.refusal).toMatchObject({ code: 'SALES_ORDER_GOODS_DESTINATION_REQUIRED' })
    const answered = (await edited(moved, american, { delivery_country: 'US' })).order as SalesOrder
    expect(booked(await toInvoice(answered, american))).toEqual([['3105', 'ruta36', 10000]])
  })

  it('keeps the statement through an edit that does not mention it', async () => {
    const { order, saved } = await edited(await exported(), american, { notes: 'Ring innan' })
    // Not written back: another editor may have changed it since this one read it.
    expect(saved).not.toHaveProperty('vat_statement')
    expect(booked(await toInvoice(order as SalesOrder, american))).toEqual([['3105', 'ruta36', 10000]])
  })
})

it('construction services under omvänd betalningsskyldighet stay with the buyer they were stated for', async () => {
  const order = await toOrder(
    await sourceDocument('quote', swedish, { vat_treatment: 'reverse_charge_domestic' }),
    swedish,
  )
  for (const input of [{}, { delivery_country: null }]) {
    const { refusal, saved } = await edited(order, { ...swedish, id: IDS.otherCustomer }, input)
    expect(refusal).toMatchObject({ ok: false, code: 'SALES_ORDER_VAT_BOUND_TO_CUSTOMER' })
    expect(saved).toBeUndefined()
  }
  expect(booked(await toInvoice((await edited(order, swedish, {})).order as SalesOrder, swedish))).toEqual([
    ['3231', 'ruta41', 10000],
  ])
})
