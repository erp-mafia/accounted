/**
 * An invoice under a VAT registration in another country, made and handled by
 * an agent: what is staged is what the approval saves, a draft keeps its
 * registration through an edit, and nothing is staged that an approval would
 * refuse.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { eventBus } from '@/lib/events/bus'
import { commitPendingOperation } from '@/lib/pending-operations/commit'
import {
  createRowsMockSupabase,
  makeCompanySettings,
  makeCustomer,
  makeVatRegistration,
  vatRegistrationChart,
  vatRegistrationRow,
} from '@/tests/helpers'
import type { PendingOperation } from '@/types'
import { stagedIssueVerdict } from '../invoice-stage-preview'
import { tools } from '../server'

vi.mock('@/lib/currency/riksbanken', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/currency/riksbanken')>()),
  fetchExchangeRate: vi.fn(async () => ({ rate: 11.4523, date: '2027-01-14' })),
}))

const COMPANY_ID = 'company-1'
const INVOICE_ID = '22222222-2222-4222-8222-222222222222'
const NL = makeVatRegistration({ vat_registration_id: '6f1c2a3e-0000-4000-8000-000000000009' })
const buyer = makeCustomer({
  id: '11111111-1111-4111-8111-111111111111',
  customer_type: 'eu_business',
  country: 'NL',
  vat_number: 'NL811234567B01',
  vat_number_validated: true,
})

const draft = {
  id: INVOICE_ID,
  company_id: COMPANY_ID,
  customer_id: buyer.id,
  customer: buyer,
  document_type: 'invoice',
  status: 'draft',
  invoice_number: null,
  journal_entry_id: null,
  credited_invoice_id: null,
  is_self_billed: false,
  invoice_date: '2027-01-15',
  due_date: '2027-02-14',
  currency: 'EUR',
  exchange_rate: 11.4523,
  subtotal: 1000,
  vat_amount: 210,
  total: 1210,
  vat_treatment: 'foreign_registration',
  vat_treatment_override: 'standard',
  delivery_country: null,
  vat_registration_id: NL.vat_registration_id,
  seller_vat_number: NL.vat_number,
  payment_details: { iban: 'SE4550000000058398257466', bic: 'ESSESESS' },
}
const row = {
  invoice_id: INVOICE_ID,
  sort_order: 0,
  line_type: 'product',
  description: 'Hundfoder 12 kg',
  quantity: 10,
  unit: 'st',
  unit_price: 100,
  line_total: 1000,
  vat_rate: 21,
  vat_amount: 210,
  revenue_account: '3110',
  vat_account: '2680',
}

function company({
  invoice = draft,
  registration = NL,
  articles = [],
}: { invoice?: Record<string, unknown>; registration?: typeof NL; articles?: Record<string, unknown>[] } = {}) {
  const writes: { table: string; method: string; row: unknown }[] = []
  const { supabase, setTable } = createRowsMockSupabase(
    {
      customers: [{ ...buyer, company_id: COMPANY_ID }],
      company_settings: [
        { ...makeCompanySettings({ vat_registered: true, vat_number: 'SE556677889901', accounting_method: 'accrual' }), company_id: COMPANY_ID },
      ],
      chart_of_accounts: vatRegistrationChart(registration, COMPANY_ID),
      vat_registrations: [vatRegistrationRow(registration, COMPANY_ID)],
      invoices: [{ ...invoice, items: [row] }],
      invoice_items: [row],
      sales_orders: [],
      articles,
      pending_operations: [],
    },
    writes,
    { answerWrite: ({ table }) => (table === 'pending_operations' ? { data: { id: 'op-1' } } : undefined) },
  )
  return { supabase, setTable, writes, written: (table: string) => writes.filter((write) => write.table === table && write.method === 'insert').map((write) => write.row) }
}

type Company = ReturnType<typeof company>
const call = (name: string, args: Record<string, unknown>, { supabase }: Company) =>
  tools.find((tool) => tool.name === name)!.execute(args, COMPANY_ID, 'user-1', supabase as never, { type: 'api_key' } as never) as Promise<
    Record<string, unknown> & { preview: Record<string, unknown> }
  >

const approve = (at: Company, operation_type: PendingOperation['operation_type'], params: Record<string, unknown>) =>
  commitPendingOperation(at.supabase as never, 'user-1', COMPANY_ID, {
    id: 'op-1',
    company_id: COMPANY_ID,
    user_id: 'user-1',
    operation_type,
    status: 'pending',
    params,
    risk_level: 'medium',
  } as PendingOperation)

const sale = {
  customer_id: buyer.id,
  invoice_date: '2027-01-15',
  currency: 'EUR',
  vat_registration_id: NL.vat_registration_id,
  vat_treatment: 'standard',
  items: [{ description: 'Hundfoder 12 kg', quantity: 10, unit: 'st', unit_price: 100 }],
}

beforeEach(() => {
  eventBus.clear()
  vi.useFakeTimers({ toFake: ['Date'], now: new Date('2027-01-15T10:00:00Z') })
})
afterEach(() => {
  vi.useRealTimers()
})

describe('gnubok_create_invoice', () => {
  it("stages the country's VAT, number and accounts, and the approval saves exactly that", async () => {
    const at = company()
    const { staged, preview } = await call('gnubok_create_invoice', sale, at)
    expect(staged).toBe(true)
    expect(preview).toMatchObject({
      subtotal: 1000,
      vat_amount: 210,
      total: 1210,
      vat_treatment: 'foreign_registration',
      vat_registration_id: NL.vat_registration_id,
      seller_vat_number: 'NL123456789B13',
      items: [{ vat_rate: 21, vat_amount: 210, revenue_account: '3110', vat_account: '2680' }],
    })

    const [operation] = at.written('pending_operations') as { params: Record<string, unknown> }[]
    const approval = company()
    const result = await approve(approval, 'create_invoice', operation.params)
    expect(result.status).toBe('committed')
    expect(approval.written('invoices')).toEqual([
      expect.objectContaining({
        vat_treatment: 'foreign_registration',
        vat_registration_id: NL.vat_registration_id,
        seller_vat_number: 'NL123456789B13',
        moms_ruta: null,
        total: 1210,
      }),
    ])
    expect(approval.written('invoice_items')).toEqual([
      [expect.objectContaining({ vat_rate: 21, revenue_account: '3110', vat_account: '2680' })],
    ])
  })

  it.each([
    ['no kind of sale', { vat_treatment: undefined }, 'INVOICE_VAT_REGISTRATION_TREATMENT_REQUIRED'],
    ["another currency than the country's", { currency: 'SEK' }, 'INVOICE_VAT_REGISTRATION_CURRENCY'],
    ['a registration the company does not have', { vat_registration_id: '6f1c2a3e-0000-4000-8000-00000000000a' }, 'VAT_REGISTRATION_NOT_FOUND'],
  ])('stages nothing with %s', async (_label, over, code) => {
    const at = company()
    await expect(call('gnubok_create_invoice', { ...sale, ...over }, at)).rejects.toMatchObject({ code })
    expect(at.writes).toEqual([])
  })
})

describe("an article's rate", () => {
  // 12 % is food in Sweden and passenger transport in Norway.
  const NO = makeVatRegistration({ ...NL, country: 'NO', vat_number: 'NO123456789MVA', currency: 'NOK', rates: [25, 15, 12] })
  const norway = {
    ...NO,
    accounts: [25, 15, 12].map((rate, i) => ({ account_number: `312${i}`, account_name: `Konto ${rate}`, purpose: 'sales_local' as const, rate, is_default: true }))
      .concat(NL.accounts.filter(({ purpose }) => purpose === 'output_vat') as never),
  }
  const article = {
    id: '6f1c2a3e-0000-4000-8000-0000000000a1',
    company_id: COMPANY_ID,
    article_number: 'A-1',
    name: 'Kaffe',
    unit: 'st',
    price_excl_vat: 100,
    vat_rate: 12,
    type: 'goods',
    revenue_account: null,
    active: true,
  }
  const line = { article_id: article.id, quantity: 1 }

  it("is a Swedish one: the line takes the country's own default instead", async () => {
    const created = await call('gnubok_create_invoice', { ...sale, currency: 'NOK', items: [line] }, company({ registration: norway, articles: [article] }))
    expect(created.preview).toMatchObject({ items: [{ vat_rate: 25, revenue_account: '3120', vat_account: '2680' }] })

    const invoice = { ...draft, currency: 'NOK', seller_vat_number: NO.vat_number }
    const updated = await call('gnubok_update_invoice', { invoice_id: INVOICE_ID, items: [line] }, company({ invoice, registration: norway, articles: [article] }))
    expect(updated.preview).toMatchObject({ items: [{ vat_rate: 25, revenue_account: '3120', vat_account: '2680' }] })
  })
})

describe('a draft under a registration', () => {
  it('is read with its registration and the number it prints', async () => {
    expect(await call('gnubok_get_invoice', { invoice_id: INVOICE_ID }, company())).toMatchObject({
      vat_registration_id: NL.vat_registration_id,
      seller_vat_number: 'NL123456789B13',
    })
  })

  it("keeps it through an edit: a new line takes the country's rate", async () => {
    const { preview } = await call(
      'gnubok_update_invoice',
      { invoice_id: INVOICE_ID, items: [{ description: 'Kattmat', quantity: 1, unit: 'st', unit_price: 100 }] },
      company(),
    )
    // The accounts are those the approval books on, not the Swedish one the line asked for.
    expect(preview).toMatchObject({ total: 121, items: [{ vat_rate: 21, revenue_account: '3110', vat_account: '2680' }] })
  })

  it.each([
    ['a row it cannot hold', {}, { deduction_type: 'rot', work_type: 'BYGG', labor_hours: 1 }, NL, 'INVOICE_VAT_REGISTRATION_LINE_UNSUPPORTED'],
    ['a date it does not cover', { invoice_date: '2026-06-30' }, {}, { ...NL, valid_from: '2026-07-01' }, 'INVOICE_VAT_REGISTRATION_NOT_VALID_ON_DATE'],
    [
      'a rate it has no account for',
      {},
      { vat_rate: 9 },
      { ...NL, accounts: NL.accounts.filter(({ account_number }) => account_number !== '3111') },
      'INVOICE_VAT_REGISTRATION_ACCOUNT_MISSING',
    ],
  ])('stages no edit with %s: the approval would refuse it', async (_label, args, over, registration, code) => {
    const at = company({ registration })
    const items = [{ description: 'Kattmat', quantity: 1, unit: 'st', unit_price: 100, ...over }]
    await expect(call('gnubok_update_invoice', { invoice_id: INVOICE_ID, ...args, items }, at)).rejects.toMatchObject({ code })
    expect(at.writes).toEqual([])
  })

  it('stages no new date alone that the registration does not cover', async () => {
    const at = company({ registration: { ...NL, valid_from: '2026-07-01' } })
    const move = (invoice_date: string) => call('gnubok_update_invoice', { invoice_id: INVOICE_ID, invoice_date }, at)
    await expect(move('2026-06-30')).rejects.toMatchObject({ code: 'INVOICE_VAT_REGISTRATION_NOT_VALID_ON_DATE' })
    expect(at.writes).toEqual([])
    expect((await move('2026-07-01')).preview).toBeDefined()
  })

  it('is credited under the number it was made with, and the proposal says so', async () => {
    const sent = { ...draft, status: 'sent', invoice_number: '1001', journal_entry_id: 'entry-1', credit_notes: [] }
    const { preview } = await call('gnubok_credit_invoice', { invoice_id: INVOICE_ID }, company({ invoice: sent }))
    expect(preview).toMatchObject({ vat_registration_id: NL.vat_registration_id, seller_vat_number: 'NL123456789B13' })
  })

  it('keeps the approval to mark it sent waiting when the registration cannot be read, and closes it on an answer', async () => {
    const unread = company()
    unread.setTable('vat_registrations', { error: { message: 'connection lost' } })
    expect(await approve(unread, 'mark_invoice_sent', { invoice_id: INVOICE_ID })).toMatchObject({
      code: 'INVOICE_VAT_REGISTRATION_UNREADABLE',
      operation_status: 'pending',
    })
    expect(unread.writes.filter(({ table }) => table !== 'pending_operations')).toEqual([])
    const ended = company({ registration: { ...NL, valid_to: '2027-01-14' } })
    expect(await approve(ended, 'mark_invoice_sent', { invoice_id: INVOICE_ID })).toMatchObject({
      code: 'INVOICE_VAT_REGISTRATION_NOT_VALID_ON_DATE',
      operation_status: 'rejected',
    })
  })

  it('is not staged for sending once the registration no longer supports it', async () => {
    const verdict = ({ supabase }: Company) => stagedIssueVerdict(supabase as never, COMPANY_ID, draft as never)
    const refusals = await Promise.all([
      verdict(company()),
      verdict(company({ registration: { ...NL, vat_number: 'NL999999999B01' } })),
      verdict(company({ registration: { ...NL, valid_to: '2027-01-14' } })),
    ])
    expect(refusals.map(({ refusal }) => refusal?.code)).toEqual([
      undefined,
      'INVOICE_VAT_REGISTRATION_CHANGED',
      'INVOICE_VAT_REGISTRATION_NOT_VALID_ON_DATE',
    ])
  })

  it('is not staged for sending as a Swedish invoice that still holds a line of a registration abroad', async () => {
    const at = company()
    // As a save that stopped between the header and the lines leaves it, at a
    // rate Sweden has too. The database answers with the columns asked for.
    const line = { ...row, vat_rate: 25, vat_amount: 250 } as Record<string, unknown>
    at.setTable('invoice_items', (chain) => {
      const asked = String(chain.find((call) => call.method === 'select')?.args[0]).split(',').map((name) => name.trim())
      return { data: [Object.fromEntries(asked.map((name) => [name, line[name]]))] }
    })
    const swedish = { ...draft, vat_treatment: 'standard_25', vat_registration_id: null, seller_vat_number: null, vat_amount: 250, total: 1250 }

    const { refusal } = await stagedIssueVerdict(at.supabase as never, COMPANY_ID, swedish as never)

    expect(refusal?.code).toBe('INVOICE_VAT_REGISTRATION_CHANGED')
  })
})

describe('gnubok_convert_invoice', () => {
  const quote = { ...draft, document_type: 'quote', status: 'sent', quote_status: 'open', invoice_number: 'OF-003', invoice_date: '2026-12-15' }

  it('stages the invoice of a quote under a registration that still supports it, with the number it will print', async () => {
    const corrected = { ...NL, vat_number: 'NL999999999B01' }
    for (const registration of [NL, corrected]) {
      expect(await call('gnubok_convert_invoice', { invoice_id: INVOICE_ID }, company({ invoice: quote, registration }))).toMatchObject({
        staged: true,
        preview: { vat_registration_id: NL.vat_registration_id, seller_vat_number: registration.vat_number },
      })
    }
  })

  it('keeps the approval waiting when the registration cannot be read', async () => {
    const unread = company({ invoice: quote })
    unread.setTable('vat_registrations', { error: { message: 'connection lost' } })
    expect(await approve(unread, 'convert_invoice', { invoice_id: INVOICE_ID })).toMatchObject({
      code: 'INVOICE_VAT_REGISTRATION_UNREADABLE',
      operation_status: 'pending',
    })
    expect(unread.written('invoices')).toEqual([])
  })

  it.each([
    ['the registration has ended', {}, { ...NL, valid_to: '2027-01-14' }, 'INVOICE_VAT_REGISTRATION_NOT_VALID_ON_DATE'],
    ['it would become a sales order', { target: 'order' }, NL, 'SALES_ORDER_SOURCE_VAT_REGISTRATION'],
  ])('stages nothing when %s', async (_label, args, registration, code) => {
    const at = company({ invoice: quote, registration })
    await expect(call('gnubok_convert_invoice', { invoice_id: INVOICE_ID, ...args }, at)).rejects.toMatchObject({ code })
    expect(at.writes).toEqual([])
  })
})
