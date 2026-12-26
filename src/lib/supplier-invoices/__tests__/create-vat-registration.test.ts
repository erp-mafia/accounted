/**
 * Registering a supplier invoice reported under a VAT registration in another
 * country: what is stored, the verifikat the dry run shows, what is refused,
 * and that an ordinary invoice asks nothing about registrations.
 *
 * The kronor are worked out by hand at 11.4523: 1 000.00 EUR is 11 452.30 and
 * 210.00 EUR is 2 404.983, so 2 404.98.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase, makeSupplier, type TableMockResolver } from '@/tests/helpers'
import type { Logger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { registrationSlots, planRegistrationAccounts } from '@/lib/vat/vat-registration-rules'

const mockRegistrationEntry = vi.fn()
vi.mock('@/lib/bookkeeping/supplier-invoice-entries', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bookkeeping/supplier-invoice-entries')>(
    '@/lib/bookkeeping/supplier-invoice-entries',
  )
  return { ...actual, createSupplierInvoiceRegistrationEntry: (...args: unknown[]) => mockRegistrationEntry(...args) }
})

const mockReverse = vi.fn()
vi.mock('@/lib/posting/port', async () => {
  const actual = await vi.importActual<typeof import('@/lib/posting/port')>('@/lib/posting/port')
  return { ...actual, postingPort: { ...actual.postingPort, reverseJournalEntry: (...args: unknown[]) => mockReverse(...args) } }
})

import { createSupplierInvoice, type CreateSupplierInvoiceInput } from '../create'

const { supabase, setTable, reset, calls } = createTableMockSupabase()

const SUPPLIER_ID = '550e8400-e29b-41d4-a716-446655440000'
const NL = '7a0c9a52-0b0f-4b0e-8a3b-1d1a5a7d9f01'
const NO = '7a0c9a52-0b0f-4b0e-8a3b-1d1a5a7d9f02'

const openPeriod = (id: string): TableMockResolver => (chain) =>
  chain.some((c) => c.method === 'limit') ? { data: [{ id }] } : { data: { id, is_closed: false, locked_at: null } }

const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => log }
const ctx = () => ({ supabase: supabase as unknown as SupabaseClient, companyId: 'company-1', userId: 'user-1', log })

/** A registration as the table and its embed answer it. */
function registration(id: string, country: string, vat_number: string, rates: number[], overrides: Record<string, unknown> = {}) {
  return {
    id, country, vat_number, currency: null, rates, valid_from: null, valid_to: null, archived_at: null,
    accounts: planRegistrationAccounts(country, registrationSlots(country, rates), () => false),
    ...overrides,
  }
}

const chartRow = (account_number: string, overrides: Record<string, unknown> = {}) => ({
  account_number, account_name: account_number, account_class: Number(account_number[0]), is_active: true,
  default_vat_rate: null, default_vat_treatment: null, vat_box: null, ...overrides,
})

function body(overrides: Partial<CreateSupplierInvoiceInput> = {}): CreateSupplierInvoiceInput {
  return {
    supplier_id: SUPPLIER_ID,
    supplier_invoice_number: 'NL-1',
    invoice_date: '2026-03-01',
    due_date: '2026-03-31',
    currency: 'EUR',
    exchange_rate: 11.4523,
    vat_registration_id: NL,
    items: [{ description: 'Goods', amount: 1000, account_number: '4010' }],
    ...overrides,
  } as CreateSupplierInvoiceInput
}

async function preview(input: CreateSupplierInvoiceInput) {
  const result = await createSupplierInvoice(ctx(), input, { dryRun: true })
  if (!result.ok || !result.dryRun) throw new Error(`expected a preview: ${JSON.stringify(result)}`)
  return result.preview
}
/** Debit minus credit per account, in kronor. */
const net = (lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }> | undefined) => {
  const byAccount: Record<string, number> = {}
  for (const line of lines ?? []) {
    byAccount[line.account_number] = roundOre((byAccount[line.account_number] ?? 0) + line.debit_amount - line.credit_amount)
  }
  return byAccount
}
const WRITES = new Set(['insert', 'update', 'upsert', 'delete'])
const expectNothingWritten = () => {
  expect(calls.filter((c) => WRITES.has(c.method))).toEqual([])
  expect(supabase.rpc).not.toHaveBeenCalled()
  expect(mockRegistrationEntry).not.toHaveBeenCalled()
}

beforeEach(() => {
  vi.clearAllMocks()
  reset()
  setTable('suppliers', { data: makeSupplier({ id: SUPPLIER_ID, supplier_type: 'eu_business', country: 'NL' }) })
  setTable('fiscal_periods', openPeriod('fp-1'))
  setTable('company_settings', { data: { accounting_method: 'accrual', vat_registered: true } })
  // The registration's accounts are in the kontoplan (a foreign key holds them there).
  setTable('chart_of_accounts', { data: ['2681', '2682'].map((account_number) => chartRow(account_number)) })
  setTable('vat_registrations', {
    data: [
      registration(NL, 'NL', 'NL123456789B01', [21, 9]),
      registration(NO, 'NO', '123456785MVA', [25, 15]),
    ],
  })
})

describe('the verifikat and the amounts', () => {
  it('local_vat: cost, the Dutch input VAT account and leverantörsskuld', async () => {
    const shown = await preview(body())
    expect(shown).toMatchObject({
      vat_treatment: 'foreign_registration', reverse_charge: false, reverse_charge_kind: null,
      vat_registration_id: NL, registration_purchase: 'local_vat',
      subtotal: 1000, vat_amount: 210, total: 1210, total_sek: 13857.28,
    })
    expect(shown.items[0]).toMatchObject({ vat_rate: 0.21, vat_amount: 210, vat_account: '2682', self_assessed_vat_account: null })
    expect(net(shown.verifikat?.lines)).toEqual({ '4010': 11452.3, '2682': 2404.98, '2440': -13857.28 })
    expectNothingWritten()
  })

  it.each(['eu_acquisition', 'local_reverse_charge', 'import'] as const)('%s: the VAT is owed and deducted', async (purchase) => {
    const shown = await preview(body({ registration_purchase: purchase }))
    expect(shown).toMatchObject({ registration_purchase: purchase, reverse_charge: false, vat_amount: 0, total: 1000 })
    expect(shown.items[0]).toMatchObject({
      vat_rate: 0, vat_amount: 0, reverse_charge_rate: 0.21, vat_account: '2682', self_assessed_vat_account: '2681',
    })
    expect(net(shown.verifikat?.lines)).toEqual({ '4010': 11452.3, '2681': -2404.98, '2682': 2404.98, '2440': -11452.3 })
  })

  it('takes the part of the VAT that is deductible, and import VAT alone on a row', async () => {
    // 1 000 + 105 of 210 deductible: the caller sends the rest in the amount, as on a Swedish invoice.
    const partly = await preview(body({
      items: [{ description: 'Dinner', amount: 1105, account_number: '6071', vat_rate: 0.21, vat_amount: 105 }],
    } as Partial<CreateSupplierInvoiceInput>))
    expect(partly).toMatchObject({ subtotal: 1105, vat_amount: 105, total: 1210 })
    // No REPRESENTATION_VAT_CAP: the 300 kr cap is Swedish law.
    const warned = await createSupplierInvoice(ctx(), body({
      items: [{ description: 'Dinner', amount: 1105, account_number: '6071', vat_rate: 0.21, vat_amount: 105 }],
    } as Partial<CreateSupplierInvoiceInput>), { dryRun: true })
    expect(warned.ok && warned.dryRun && warned.warnings).toEqual([])

    const customs = await preview(body({
      items: [{ description: 'Import VAT', amount: 0, account_number: '4010', vat_rate: 0.21, vat_amount: 2100 }],
    } as Partial<CreateSupplierInvoiceInput>))
    expect(customs).toMatchObject({ subtotal: 0, vat_amount: 2100, total: 2100 })
    // 2 100 × 11.4523 = 24 049.83; no cost line of 0 kr.
    expect(net(customs.verifikat?.lines)).toEqual({ '2682': 24049.83, '2440': -24049.83 })
    expect(customs.verifikat?.lines).toHaveLength(2)
  })

  it('spreads the document\'s VAT over its rows per rate', async () => {
    const shown = await preview(body({
      items: [
        { description: 'A', amount: 10.01, account_number: '4010', vat_rate: 0.21 },
        { description: 'B', amount: 10.01, account_number: '4010', vat_rate: 0.21 },
        { description: 'C', amount: 10.01, account_number: '4010', vat_rate: 0.21 },
      ],
      vat_breakdown: [{ vat_rate: 0.21, vat_amount: 6.31 }],
    } as Partial<CreateSupplierInvoiceInput>))
    // 30.03 × 21 % = 6.3063: 3 × 2.10 is 6.30, the document says 6.31.
    expect(shown.vat_amount).toBe(6.31)
    expect(shown.items.map((item) => item.vat_amount)).toEqual([2.11, 2.1, 2.1])
  })

  it('books an acquisition no later than the 15th of the month after the delivery', async () => {
    const shown = await preview(body({
      registration_purchase: 'eu_acquisition', invoice_date: '2026-03-28', due_date: '2026-04-28', delivery_date: '2026-01-20',
    } as Partial<CreateSupplierInvoiceInput>))
    expect(shown.verifikat?.entry_date).toBe('2026-02-15')
    const local = await preview(body({ invoice_date: '2026-03-28', due_date: '2026-04-28', delivery_date: '2026-01-20' } as Partial<CreateSupplierInvoiceInput>))
    expect(local.verifikat?.entry_date).toBe('2026-03-28')
  })

  it('books it on that day when a person paid it too, and asks whether that day is open', async () => {
    setTable('companies', { data: { entity_type: 'aktiebolag' } })
    const paid = { paid_with_private_funds: true, invoice_date: '2026-03-28', due_date: '2026-04-28', delivery_date: '2026-01-20' }
    const acquisition = { ...paid, registration_purchase: 'eu_acquisition' } as Partial<CreateSupplierInvoiceInput>
    const shown = await preview(body(acquisition))
    expect(shown.verifikat?.entry_date).toBe('2026-02-15')
    expect(net(shown.verifikat?.lines)).toMatchObject({ '4010': 11452.3, '2681': -2404.98, '2682': 2404.98 })
    expect((await preview(body(paid as Partial<CreateSupplierInvoiceInput>))).verifikat?.entry_date).toBe('2026-03-28')

    setTable('company_settings', { data: { accounting_method: 'accrual', vat_registered: true, bookkeeping_locked_through: '2026-02-28' } })
    expect(await createSupplierInvoice(ctx(), body(acquisition))).toMatchObject({ ok: false, code: 'PERIOD_LOCKED' })
  })

  it('periodiserar the cost and books the VAT now', async () => {
    const shown = await preview(body({
      registration_purchase: 'eu_acquisition',
      items: [{ description: 'Hyra', amount: 1200, account_number: '5010', accrual_period_start: '2026-03-01', accrual_period_end: '2026-05-31' }],
    } as Partial<CreateSupplierInvoiceInput>))
    // 1 200 × 11.4523 = 13 742.76; 252.00 × 11.4523 = 2 885.98.
    expect(net(shown.verifikat?.lines)).toEqual({ '1710': 13742.76, '2681': -2885.98, '2682': 2885.98, '2440': -13742.76 })
  })

  it('deducts the VAT in a company that is not VAT-registered in Sweden', async () => {
    setTable('company_settings', { data: { accounting_method: 'accrual', vat_registered: false } })
    const shown = await preview(body())
    expect(net(shown.verifikat?.lines)).toEqual({ '4010': 11452.3, '2682': 2404.98, '2440': -13857.28 })
  })
})

describe('what is stored', () => {
  beforeEach(() => {
    setTable('rpc:get_next_arrival_number', { data: 7 })
    setTable('supplier_invoices', { data: { id: 'si-new', invoice_date: '2026-03-01', currency: 'EUR' } })
    setTable('supplier_invoice_items', { data: [{ id: 'i-1', sort_order: 0 }] })
    mockRegistrationEntry.mockResolvedValue({ id: 'je-1' })
  })
  const inserted = (table: string) => calls.find((c) => c.table === table && c.method === 'insert')?.args[0]

  it('the registration and the kind on the invoice, the accounts on its rows', async () => {
    await createSupplierInvoice(ctx(), body({ registration_purchase: 'eu_acquisition' }))
    expect(inserted('supplier_invoices')).toMatchObject({
      vat_registration_id: NL, registration_purchase: 'eu_acquisition', vat_treatment: 'foreign_registration',
      reverse_charge: false, reverse_charge_kind: null, vat_amount: 0, total: 1000,
    })
    expect((inserted('supplier_invoice_items') as unknown[])[0]).toMatchObject({
      vat_rate: 0, vat_amount: 0, reverse_charge_rate: 0.21, vat_account: '2682', self_assessed_vat_account: '2681',
    })
  })

  it('the registration under its own id, whichever case the caller wrote it in', async () => {
    await createSupplierInvoice(ctx(), body({ vat_registration_id: NL.toUpperCase() }))
    expect(inserted('supplier_invoices')).toMatchObject({ vat_registration_id: NL })
  })

  it('no verifikat on another day than the invoice: a date edited while it was booked undoes the booking', async () => {
    const stored = { id: 'si-new', invoice_date: '2026-03-28', delivery_date: '2026-01-20', currency: 'EUR' }
    let answer: unknown[] = [{ id: 'si-new' }]
    setTable('supplier_invoices', (chain) =>
      chain.some((c) => c.method === 'update' && 'registration_journal_entry_id' in (c.args[0] as object)) ? { data: answer } : { data: stored })
    const linkedOn = () => {
      const from = calls.findLastIndex((c) => c.method === 'update' && 'registration_journal_entry_id' in (c.args[0] as object))
      return calls.slice(from).filter((c) => /_date$/.test(String(c.args[0]))).map((c) => [c.method, ...c.args])
    }
    const dated = { registration_purchase: 'eu_acquisition', invoice_date: '2026-03-28', due_date: '2026-04-28', delivery_date: '2026-01-20' } as Partial<CreateSupplierInvoiceInput>
    expect(await createSupplierInvoice(ctx(), body(dated))).toMatchObject({ ok: true })
    expect(linkedOn()).toEqual([['eq', 'invoice_date', '2026-03-28'], ['eq', 'delivery_date', '2026-01-20']])

    answer = []
    expect(await createSupplierInvoice(ctx(), body(dated))).toMatchObject({
      ok: false, code: 'SI_CREATE_FAILED', details: { step: 'registration_journal_entry_link' },
    })
    expect(mockReverse).toHaveBeenCalledWith(expect.objectContaining({ entryId: 'je-1', reversalDate: '2026-02-15' }))
    expect(calls.some((c) => c.method === 'update' && (c.args[0] as { status?: string }).status === 'reversed')).toBe(true)

    // The storno failed as well: the invoice stands with its verifikat, and is not to be registered again.
    mockReverse.mockRejectedValueOnce(new Error('storno failed'))
    expect(await createSupplierInvoice(ctx(), body(dated))).toEqual({
      ok: false, code: 'SI_CREATE_KEPT_UNBOOKED', details: { supplier_invoice_id: 'si-new' },
    })
  })

  it('an ordinary invoice has no registration and reads none', async () => {
    setTable('suppliers', { data: makeSupplier({ id: SUPPLIER_ID }) })
    await createSupplierInvoice(ctx(), body({
      vat_registration_id: undefined, currency: 'SEK', exchange_rate: undefined,
      items: [{ description: 'Material', amount: 1000, account_number: '4010', vat_rate: 0.25 }],
    } as Partial<CreateSupplierInvoiceInput>))
    const header = inserted('supplier_invoices') as Record<string, unknown>
    expect(header.vat_treatment).toBe('standard_25')
    expect(header).toMatchObject({ vat_registration_id: null, registration_purchase: null })
    const row = (inserted('supplier_invoice_items') as Array<Record<string, unknown>>)[0]
    expect(row).not.toHaveProperty('vat_account')
    expect(row).not.toHaveProperty('self_assessed_vat_account')
    expect(calls.some((c) => c.table === 'vat_registrations')).toBe(false)
  })
})

describe('what is refused, with nothing written', () => {
  const refused = async (overrides: Partial<CreateSupplierInvoiceInput> | Record<string, unknown>) => {
    const result = await createSupplierInvoice(ctx(), body(overrides as Partial<CreateSupplierInvoiceInput>))
    expectNothingWritten()
    if (result.ok) throw new Error('expected a refusal')
    return result
  }

  it('a registration the company does not have; the read is scoped to the company', async () => {
    expect((await refused({ vat_registration_id: '7a0c9a52-0b0f-4b0e-8a3b-1d1a5a7d9f99' })).code).toBe('VAT_REGISTRATION_NOT_FOUND')
    expect(calls).toContainEqual({ table: 'vat_registrations', method: 'eq', args: ['company_id', 'company-1'] })
  })

  it('an archived registration, and one not yet valid on the invoice date', async () => {
    setTable('vat_registrations', { data: [registration(NL, 'NL', 'NL123456789B01', [21], { archived_at: '2026-01-01T00:00:00Z' })] })
    expect(await refused({})).toMatchObject({ code: 'SI_VAT_REGISTRATION_NOT_ACTIVE', details: { reason: 'archived' } })
    setTable('vat_registrations', { data: [registration(NL, 'NL', 'NL123456789B01', [21], { valid_from: '2026-04-01' })] })
    expect(await refused({})).toMatchObject({ code: 'SI_VAT_REGISTRATION_NOT_ACTIVE', details: { reason: 'outside_dates' } })
  })

  it.each([
    ['a Swedish treatment', { vat_treatment: 'standard_25' }, 'SI_VAT_REGISTRATION_TREATMENT'],
    ['Swedish reverse charge', { reverse_charge: true }, 'SI_VAT_REGISTRATION_TREATMENT'],
    ['a Swedish reverse-charge kind', { reverse_charge_kind: 'eu_goods' }, 'SI_VAT_REGISTRATION_TREATMENT'],
    ['an EU acquisition outside the EU', { vat_registration_id: NO, registration_purchase: 'eu_acquisition' }, 'SI_VAT_REGISTRATION_PURCHASE'],
    ['a kind without a registration', { vat_registration_id: undefined, registration_purchase: 'import' }, 'SI_VAT_REGISTRATION_PURCHASE'],
    ['a rate the country does not have', { items: [{ description: 'A', amount: 1000, account_number: '4010', vat_rate: 0.25 }] }, 'SI_VAT_REGISTRATION_RATE'],
    ['a self-billing invoice', { is_self_billed: true }, 'SI_VAT_REGISTRATION_SELF_BILLED'],
  ])('%s', async (_label, overrides, code) => {
    expect((await refused(overrides)).code).toBe(code)
  })

  it('a company on kontantmetoden', async () => {
    setTable('company_settings', { data: { accounting_method: 'cash', vat_registered: true } })
    expect((await refused({})).code).toBe('SI_VAT_REGISTRATION_CASH_METHOD')
  })

  it('a registration without an account for the VAT, naming what is missing', async () => {
    const row = registration(NL, 'NL', 'NL123456789B01', [21])
    setTable('vat_registrations', { data: [{ ...row, accounts: row.accounts!.filter((a) => a.purpose !== 'output_vat_self') }] })
    const result = await refused({ registration_purchase: 'eu_acquisition' })
    expect(result).toMatchObject({ code: 'SI_VAT_REGISTRATION_ACCOUNT_MISSING', details: { purpose: 'output_vat_self', rate: 21 } })
    expect(!result.ok && result.messageSv).toContain('Momsregistreringen i Nederländerna saknar konto för utgående moms 21 %')
  })

  it.each([
    ['4515', '20'],
    ['4056', '20'],
    ['4531', '22'],
    ['4545', '50'],
    ['2641', '48'],
  ])('a row on %s, which the Swedish return reads (ruta %s)', async (account, box) => {
    if (account === '4056') {
      setTable('chart_of_accounts', {
        data: [chartRow('4056', { default_vat_rate: 0.25, default_vat_treatment: 'reverse_charge_eu_goods' })],
      })
    }
    const result = await refused({ items: [{ description: 'A', amount: 1000, account_number: account }] })
    expect(result).toMatchObject({ code: 'SI_VAT_REGISTRATION_SWEDISH_ACCOUNT', details: { account_number: account, box } })
  })

  it('a row on 4211, whose cost lowers ruta 07 in a company that sells under the margin scheme', async () => {
    const goods = { items: [{ description: 'A', amount: 1000, account_number: '4211' }] } as Partial<CreateSupplierInvoiceInput>
    const chart = [chartRow('3211', { default_vat_treatment: 'vmb' }), chartRow('4211'), chartRow('2682')]
    setTable('chart_of_accounts', (chain) => {
      const asked = chain.find((c) => c.method === 'in' && c.args[0] === 'account_number')?.args[1] as string[] | undefined
      return { data: chart.filter((row) => !asked || asked.includes(row.account_number)) }
    })
    expect(await refused(goods)).toMatchObject({ code: 'SI_VAT_REGISTRATION_SWEDISH_ACCOUNT', details: { account_number: '4211', box: '07' } })
    // Without such sales it is a cost account like any other.
    chart[0] = chartRow('3211')
    expect((await preview(body(goods))).items[0]).toMatchObject({ account_number: '4211', vat_account: '2682' })
  })
})
