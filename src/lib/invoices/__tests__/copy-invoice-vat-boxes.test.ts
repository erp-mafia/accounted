/**
 * A copy of an invoice for goods sold abroad, followed from the original
 * through the copy to the booked accounts and the boxes of the
 * momsdeklaration. Skatteverket: ruta 35 is goods to another EU country, 36
 * goods outside the EU, 39 and 40 the same for services, so goods may not
 * move to a services box because the invoice was copied. Only the supabase
 * lookups are mocked.
 */
import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase, makeCustomer, makeInvoice } from '@/tests/helpers'
import { resolveLineVatRates, planVatPlanSnap } from '@/components/invoices/line-vat-rates'
import { buildInvoiceRegistrationLines } from '@/lib/bookkeeping/invoice-lines'
import { buildInvoiceWriteData, type InvoiceWriteInput } from '@/lib/invoices/build-invoice-write'
import {
  buildInvoiceCopyInitial,
  carriedInvoiceVat,
  type InvoiceCopyInitial,
  type InvoiceCopySource,
} from '@/lib/invoices/copy-invoice'
import { buildInvoiceWritePayload } from '@/lib/invoices/editor-payload'
import type { InvoiceVatOverride } from '@/lib/invoices/vat-rules'
import { ACCOUNT_RUTA } from '@/lib/reports/vat-declaration'
import type { Customer, Invoice } from '@/types'

const american = makeCustomer({ id: 'us', customer_type: 'non_eu_business', country: 'US', vat_number: null })
const german = makeCustomer({
  id: 'de',
  customer_type: 'eu_business',
  country: 'DE',
  vat_number: 'DE811234567',
  vat_number_validated: true,
})
const swedish = makeCustomer({ id: 'se', customer_type: 'swedish_business', country: 'SE', vat_number: 'SE556677889901' })

const goods = { description: 'Pallställ', quantity: 2, unit: 'st', unit_price: 5000 }

async function build(customer: Customer, input: Partial<InvoiceWriteInput>) {
  const { supabase, enqueue } = createQueuedMockSupabase()
  enqueue({ data: { vat_registered: true }, error: null })
  return buildInvoiceWriteData({
    supabase: supabase as unknown as SupabaseClient,
    companyId: 'company-1',
    customer,
    documentType: 'invoice',
    input: {
      customer_id: customer.id,
      invoice_date: '2026-12-01',
      due_date: '2026-12-31',
      currency: 'SEK',
      ...input,
    } as InvoiceWriteInput,
  })
}

/** The invoice as saved and issued. */
async function issue(customer: Customer, input: Partial<InvoiceWriteInput>): Promise<InvoiceCopySource> {
  const built = await build(customer, input)
  if (!built.ok) throw new Error(JSON.stringify(built))
  return {
    ...makeInvoice({ status: 'sent', customer_id: customer.id }),
    ...built.invoiceFields,
    items: built.items,
  } as unknown as InvoiceCopySource
}

/** The sales accounts its verifikat credits, each with its box and amount. */
function booked(invoice: InvoiceCopySource) {
  return buildInvoiceRegistrationLines(invoice as unknown as Invoice, 'aktiebolag')
    .filter((line) => line.account_number.startsWith('3'))
    .map((line) => [line.account_number, ACCOUNT_RUTA[line.account_number]?.box, line.credit_amount])
}

/**
 * What the editor sends for the copy: the statement it carries for the
 * customer, the rows moved to that statement's rates. 'choose' when it waits
 * for the person.
 */
function editorBody(
  copy: InvoiceCopyInitial,
  customer: Customer,
  answer?: { delivery_country: string | null },
): Partial<InvoiceWriteInput> | 'choose' {
  const carried = carriedInvoiceVat(copy, customer.id, answer ? { customer_id: customer.id, ...answer } : null)
  if (carried.kind === 'choose') return 'choose'
  const pair: InvoiceVatOverride | null = carried.kind === 'stated' ? carried.pair : null
  const items = copy.items.map((item) => ({ ...item }))
  for (const snap of planVatPlanSnap({ items, previousDefaultRate: 0, next: resolveLineVatRates(customer, pair) })) {
    items[snap.index].vat_rate = snap.rate
  }
  return buildInvoiceWritePayload(
    { ...copy, document_type: 'invoice', items },
    { oreRounding: false, defaultDims: {}, vatStatement: pair ?? undefined },
  ) as unknown as Partial<InvoiceWriteInput>
}

function pairOf(body: Partial<InvoiceWriteInput> | 'choose') {
  if (body === 'choose') throw new Error('the copy waits for the goods destination')
  return { vat_treatment: body.vat_treatment, delivery_country: body.delivery_country, items: body.items }
}

const ORIGINALS = [
  ['goods export, buyer outside the EU', american, { vat_treatment: 'export', delivery_country: 'US' }, ['3105', 'ruta36', 10000]],
  ['goods export named by its country alone', american, { delivery_country: 'NO' }, ['3105', 'ruta36', 10000]],
  ['goods export for a Swedish buyer', swedish, { vat_treatment: 'export', delivery_country: 'NO' }, ['3105', 'ruta36', 10000]],
  ['EU goods sale', german, { vat_treatment: 'reverse_charge', delivery_country: 'DE' }, ['3108', 'ruta35', 10000]],
  ['Swedish VAT on purpose for a buyer outside the EU', american, { vat_treatment: 'standard' }, ['3001', 'ruta05', 10000]],
  ['services to a buyer outside the EU', american, {}, ['3305', 'ruta40', 10000]],
  ['services to an EU business', german, {}, ['3308', 'ruta39', 10000]],
] as const

describe('a copy to the same customer books in the box of the original', () => {
  it.each(ORIGINALS)('%s', async (_name, customer, pair, expected) => {
    const original = await issue(customer, { ...pair, items: [{ ...goods }] })
    expect(booked(original)).toEqual([expected])

    const copy = await issue(customer, pairOf(editorBody(buildInvoiceCopyInitial(original), customer)))
    expect(booked(copy)).toEqual([expected])
    expect(copy.moms_ruta).toBe(original.moms_ruta)
    expect(copy.reverse_charge_text).toBe(original.reverse_charge_text)
  })
})

describe('a copy of goods sold abroad to another customer', () => {
  async function exportCopy() {
    return buildInvoiceCopyInitial(
      await issue(american, { vat_treatment: 'export', delivery_country: 'US', items: [{ ...goods }] }),
    )
  }

  it('is never saved before the person says where the goods go', async () => {
    const copy = await exportCopy()
    expect(editorBody(copy, german)).toBe('choose')
    expect(editorBody(copy, swedish)).toBe('choose')
  })

  it.each([
    ['an EU buyer, goods to Germany', german, 'DE', ['3108', 'ruta35', 10000]],
    ['an EU buyer, goods to Norway', german, 'NO', ['3105', 'ruta36', 10000]],
    ['an EU buyer, the card decides', german, null, ['3308', 'ruta39', 10000]],
    ['a Swedish buyer, goods to Norway', swedish, 'NO', ['3105', 'ruta36', 10000]],
    ['a Swedish buyer, goods stay in Sweden', swedish, 'SE', ['3001', 'ruta05', 10000]],
    ['a Swedish buyer, the card decides', swedish, null, ['3001', 'ruta05', 10000]],
  ] as const)('%s', async (_name, customer, country, expected) => {
    const body = editorBody(await exportCopy(), customer, { delivery_country: country })
    expect(booked(await issue(customer, pairOf(body)))).toEqual([expected])
  })

  it('refuses an EU goods sale to a buyer without a validated VAT number', async () => {
    const unvalidated = { ...german, id: 'de-2', vat_number_validated: false }
    const body = editorBody(await exportCopy(), unvalidated, { delivery_country: 'DE' })
    expect(await build(unvalidated, pairOf(body))).toMatchObject({
      ok: false,
      code: 'INVOICE_VAT_TREATMENT_BUYER_VAT_NUMBER_REQUIRED',
    })
  })
})
