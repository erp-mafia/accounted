/**
 * The invoice builder for a customer whose services are supplied abroad (ML
 * 6 kap. 58-59 §§). A line that states no rate takes 0 % only as a service:
 * a goods article's line (10 kap. 64 § is the goods rule) and a ROT/RUT line
 * (work in a home in Sweden, 6 kap. 38 §) take the domestic default. A line
 * that states its rate keeps it. Real VAT rules and booking; only the
 * supabase lookups are mocked.
 */
import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase, makeCustomer } from '@/tests/helpers'
import { buildInvoiceWriteData, type InvoiceWriteInput } from '@/lib/invoices/build-invoice-write'
import { PRIVATE_SERVICES_ABROAD_NOTICE_SV } from '@/lib/invoices/vat-rules'
import { buildInvoiceRegistrationLines, type InvoiceRegistrationLinesSource } from '@/lib/bookkeeping/invoice-lines'
import { getBoxForAccount } from '@/lib/vat/moms-box-mapping'
import { roundOre } from '@/lib/money'
import type { CreateJournalEntryLineInput, Customer, InvoiceItem } from '@/types'

const VARA = 'a1000000-0000-4000-8000-000000000012'
const TJANST = 'a1000000-0000-4000-8000-000000000011'

const abroad = makeCustomer({
  customer_type: 'individual',
  country: 'US',
  org_number: null,
  vat_number: null,
  vat_number_validated: false,
  services_supplied_abroad: true,
})

const header = { customer_id: 'customer-1', invoice_date: '2026-12-04', due_date: '2026-12-31', currency: 'SEK' as const }

function call(supabase: unknown, customer: Customer, input: InvoiceWriteInput, extra: Record<string, unknown> = {}) {
  return buildInvoiceWriteData({
    supabase: supabase as SupabaseClient,
    companyId: 'company-1',
    customer,
    documentType: 'invoice',
    input,
    ...extra,
  })
}

describe('buildInvoiceWriteData: services supplied abroad are services only', () => {
  it('gives a service line without a rate 0 %, export, ruta 40 and the 58-59 §§ notice', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true, fiscal_year_start_month: 1 }, error: null }) // company_settings

    const result = await call(supabase, abroad, {
      ...header,
      items: [{ description: 'Rådgivning', quantity: 4, unit: 'tim', unit_price: 1250 }],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.items[0].vat_rate).toBe(0)
    expect(result.invoiceFields).toMatchObject({
      vat_treatment: 'export',
      moms_ruta: '40',
      reverse_charge_text: PRIVATE_SERVICES_ABROAD_NOTICE_SV,
      vat_amount: 0,
    })
    // No article on any line: no article read.
    expect(findCalls('articles', 'select')).toEqual([])
  })

  it('gives a goods article line without a rate the domestic 25 %, beside a 0 % service line', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true, fiscal_year_start_month: 1 }, error: null }) // company_settings
    enqueue({ data: [{ id: VARA, type: 'vara' }, { id: TJANST, type: 'tjanst' }], error: null }) // article types
    enqueue({
      data: [
        { id: VARA, article_number: '2', type: 'vara', revenue_account: null },
        { id: TJANST, article_number: '1', type: 'tjanst', revenue_account: null },
      ],
      error: null,
    }) // articles
    enqueue({ data: [], error: null }) // chart_of_accounts: no tjänst/vara accounts

    const result = await call(supabase, abroad, {
      ...header,
      items: [
        { description: 'Bok', quantity: 2, unit: 'st', unit_price: 300, article_id: VARA },
        { description: 'Konsult', quantity: 1, unit: 'tim', unit_price: 1000, article_id: TJANST },
      ],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.items.map((item) => item.vat_rate)).toEqual([25, 0])
    // A 0 % line is still on the invoice, so it keeps the services' notice.
    expect(result.invoiceFields).toMatchObject({ vat_treatment: 'export', moms_ruta: '40', vat_amount: 150 })
  })

  it('heads an invoice of goods only as a Swedish sale, without the notice', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true, fiscal_year_start_month: 1 }, error: null })
    enqueue({ data: [{ id: VARA, type: 'vara' }], error: null }) // article types
    enqueue({ data: [{ id: VARA, article_number: '2', type: 'vara', revenue_account: null }], error: null })
    enqueue({ data: [], error: null }) // chart_of_accounts

    const result = await call(supabase, abroad, {
      ...header,
      items: [{ description: 'Bok', quantity: 1, unit: 'st', unit_price: 300, article_id: VARA }],
    })

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.items[0].vat_rate).toBe(25)
    expect(result.invoiceFields).toMatchObject({ vat_treatment: 'standard_25', moms_ruta: '05', reverse_charge_text: null })
  })

  it('gives a RUT line without a rate the domestic 25 %', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true, fiscal_year_start_month: 1 }, error: null })

    const result = await call(
      supabase,
      abroad,
      {
        ...header,
        items: [
          { description: 'Städning', quantity: 2, unit: 'tim', unit_price: 500, deduction_type: 'rut', work_type: 'STAD', labor_hours: 2 },
        ],
      },
      { existingPersonnummer: { encrypted: 'stored-ciphertext', last4: '1234' } },
    )

    expect(result.ok).toBe(true)
    if (!result.ok) return
    expect(result.items[0].vat_rate).toBe(25)
  })

  it('keeps a rate the line states, and changes nothing for a customer without the choice', async () => {
    const stated = createQueuedMockSupabase()
    stated.enqueue({ data: { vat_registered: true, fiscal_year_start_month: 1 }, error: null })
    stated.enqueue({ data: [{ id: VARA, article_number: '2', type: 'vara', revenue_account: null }], error: null })
    stated.enqueue({ data: [], error: null })
    const statedResult = await call(stated.supabase, abroad, {
      ...header,
      items: [{ description: 'Bok', quantity: 1, unit: 'st', unit_price: 300, vat_rate: 0, article_id: VARA }],
    })
    expect(statedResult.ok && statedResult.items[0].vat_rate).toBe(0)

    const plain = createQueuedMockSupabase()
    plain.enqueue({ data: { vat_registered: true, fiscal_year_start_month: 1 }, error: null })
    const plainResult = await call(plain.supabase, { ...abroad, services_supplied_abroad: false }, {
      ...header,
      items: [{ description: 'Rådgivning', quantity: 1, unit: 'tim', unit_price: 1000 }],
    })
    expect(plainResult.ok && plainResult.items[0].vat_rate).toBe(25)
    expect(plain.findCalls('articles', 'select')).toEqual([])
  })
})

describe("the builder's own output books in its rutor", () => {
  const net = (lines: CreateJournalEntryLineInput[], account: string) =>
    roundOre(lines.filter((l) => l.account_number === account).reduce((s, l) => s + l.debit_amount - l.credit_amount, 0))

  it('the goods line on 3001 with 2611 (ruta 05 and 10), the service line on 3305 (ruta 40)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { vat_registered: true, fiscal_year_start_month: 1 }, error: null }) // company_settings
    enqueue({ data: [{ id: VARA, type: 'vara' }], error: null }) // article types
    enqueue({ data: [{ id: VARA, article_number: '2', type: 'vara', revenue_account: null }], error: null }) // articles
    enqueue({ data: [], error: null }) // chart_of_accounts

    const built = await call(supabase, abroad, {
      ...header,
      items: [
        { description: 'Bok', quantity: 2, unit: 'st', unit_price: 300, article_id: VARA },
        { description: 'Rådgivning', quantity: 1, unit: 'tim', unit_price: 1000 },
      ],
    })
    expect(built.ok).toBe(true)
    if (!built.ok) return

    const fields = built.invoiceFields as unknown as InvoiceRegistrationLinesSource
    const lines = buildInvoiceRegistrationLines(
      {
        ...fields,
        id: 'inv-1',
        invoice_number: '1001',
        items: built.items.map((item, sort_order) => ({ ...item, id: `i-${sort_order}`, invoice_id: 'inv-1' })) as unknown as InvoiceItem[],
      },
      'aktiebolag',
    )

    expect(net(lines, '3001')).toBe(-600)
    expect(net(lines, '2611')).toBe(-150)
    expect(net(lines, '3305')).toBe(-1000)
    expect(net(lines, '1510')).toBe(1750)
    expect(getBoxForAccount('3001')).toBe('05')
    expect(getBoxForAccount('2611')).toBe('10')
    expect(getBoxForAccount('3305')).toBe('40')
  })
})
