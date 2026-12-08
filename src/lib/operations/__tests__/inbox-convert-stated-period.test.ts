/**
 * The v1 door's periodisering from the stated period (statedPeriodDefault):
 * a line the caller says nothing about gets the one the reading's service
 * period gives it, by the editor's rule (lib/bookkeeping/accruals/
 * stated-period.ts), and the result says what was applied. The editor's own
 * door never gets it: a person there removed what the editor suggested.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'

const refuseWhenPairBookedMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/operations/inbox-pair-guard', () => ({
  refuseWhenPairBooked: (...args: unknown[]) => refuseWhenPairBookedMock(...args),
}))
const checkPeriodLockMock = vi.hoisted(() => vi.fn())
vi.mock('@/lib/api/v1/check-period-lock', () => ({
  checkPeriodLock: (...args: unknown[]) => checkPeriodLockMock(...args),
}))
vi.mock('@/lib/bookkeeping/supplier-invoice-entries', () => ({
  createSupplierInvoiceRegistrationEntry: vi.fn(),
}))

import { createLogger } from '@/lib/logger'
import {
  createQueuedMockSupabase,
  makeCompanySettings,
  makeInvoiceInboxItem,
  makeSupplier,
} from '@/tests/helpers'
import { CreateSupplierInvoiceSchema } from '@/lib/api/schemas'
import { convertInboxItemToSupplierInvoice } from '../inbox-convert'
import type { SupabaseClient } from '@supabase/supabase-js'

const SUPPLIER_UUID = '00000000-0000-4000-8000-000000000001'

function body(overrides: Record<string, unknown> = {}, item: Record<string, unknown> = {}) {
  return CreateSupplierInvoiceSchema.parse({
    supplier_id: SUPPLIER_UUID,
    supplier_invoice_number: 'F-1001',
    invoice_date: '2026-03-02',
    due_date: '2026-04-01',
    items: [{ description: 'Licens mars till juni', amount: 10000, account_number: '5420', vat_rate: 0.25, ...item }],
    ...overrides,
  })
}

const reading = (start: string | null, end: string | null) => ({
  invoice: { invoiceDate: '2026-03-02', servicePeriodStart: start, servicePeriodEnd: end },
})

interface Setup {
  period?: [string | null, string | null]
  supplierType?: 'swedish_business' | 'eu_business'
  method?: 'accrual' | 'cash'
  framework?: 'k2' | 'k3'
  vatRegistered?: boolean
  /** Where the reading is: the item's own (default), or only its document's. */
  readingOn?: 'item' | 'document'
}

async function convert(input: ReturnType<typeof body>, statedPeriodDefault: boolean, setup: Setup = {}) {
  const { supabase, enqueue, calls } = createQueuedMockSupabase()
  const [start, end] = setup.period ?? ['2026-03-01', '2026-06-30']
  const onDocument = setup.readingOn === 'document'
  enqueue({
    data: makeInvoiceInboxItem({
      status: 'received',
      document_id: onDocument ? 'doc-1' : null,
      extracted_data: (onDocument ? null : reading(start, end)) as never,
    }),
  })
  enqueue({ data: makeSupplier({ id: SUPPLIER_UUID, supplier_type: setup.supplierType ?? 'swedish_business' }) })
  enqueue({
    data: makeCompanySettings({
      accounting_method: setup.method ?? 'accrual',
      defer_invoice_booking: true,
      vat_registered: setup.vatRegistered ?? true,
      entity_type: 'aktiebolag',
    }),
  })
  if (onDocument) enqueue({ data: { extracted_data: reading(start, end) } })
  // The accrual limit: the räkenskapsår of the invoice date, then the framework.
  enqueue({ data: [{ id: 'fp-2026', period_start: '2026-01-01', period_end: '2026-12-31' }] })
  enqueue({ data: { accounting_framework: setup.framework ?? 'k2' } })
  const ctx = {
    supabase: supabase as unknown as SupabaseClient,
    companyId: 'company-1',
    userId: 'user-1',
    log: createLogger('inbox-convert-stated-period-test'),
  }
  const outcome = await convertInboxItemToSupplierInvoice(ctx, 'item-1', input, {
    dryRun: true,
    emit: vi.fn(),
    statedPeriodDefault,
  })
  if (!outcome.ok || !outcome.dryRun) throw new Error(`expected a dry-run preview, got ${JSON.stringify(outcome)}`)
  return { preview: outcome.preview as Record<string, unknown>, calls }
}

type Line = { account_number: string; accrual_period_start: string | null; accrual_period_end: string | null; accrual_balance_account: string | null }
const lineOf = (preview: Record<string, unknown>) => (preview.items as Line[])[0]

describe('inbox convert: periodisering from the stated period (statedPeriodDefault)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    refuseWhenPairBookedMock.mockResolvedValue(null)
    checkPeriodLockMock.mockResolvedValue({ locked: false, fiscal_period_id: 'fp-2026' })
  })

  it('spreads the line of an invoice at or above the limit over the stated months, and says so with the split', async () => {
    const { preview } = await convert(body(), true)

    expect(lineOf(preview)).toMatchObject({
      accrual_period_start: '2026-03-01',
      accrual_period_end: '2026-06-30',
      accrual_balance_account: '1790',
    })
    expect(preview.stated_period).toEqual({
      accruals: [
        {
          line_number: 1,
          account_number: '5420',
          balance_account: '1790',
          period_start: '2026-03-01',
          period_end: '2026-06-30',
          months: [
            { month: '2026-03', amount_sek: 2500 },
            { month: '2026-04', amount_sek: 2500 },
            { month: '2026-05', amount_sek: 2500 },
            { month: '2026-06', amount_sek: 2500 },
          ],
        },
      ],
      skipped: [],
    })
  })

  it('applies nothing on the editor\'s door, and reads nothing for it', async () => {
    const { preview, calls } = await convert(body(), false)

    expect(lineOf(preview).accrual_period_start ?? null).toBeNull()
    expect(preview).not.toHaveProperty('stated_period')
    expect(calls.some((call) => call.table === 'fiscal_periods')).toBe(false)
  })

  it('takes a caller\'s null as none', async () => {
    const { preview } = await convert(body({}, { accrual_period_start: null, accrual_period_end: null }), true)

    expect(lineOf(preview).accrual_period_start ?? null).toBeNull()
    expect(preview).not.toHaveProperty('stated_period')
  })

  it('suggests nothing below the limit of the year (7 000 kr under BFNAR 2025:2)', async () => {
    const { preview } = await convert(body({}, { amount: 6999 }), true)

    expect(lineOf(preview).accrual_period_start ?? null).toBeNull()
    expect(preview).not.toHaveProperty('stated_period')
  })

  it('measures the limit on the invoice: lines each below it, together at or above it, are both spread', async () => {
    const twoLines = (second: number, more: Record<string, unknown> = {}) =>
      body({
        items: [
          { description: 'Licens mars till juni', amount: 3500, account_number: '5420', vat_rate: 0.25, ...more },
          { description: 'Support mars till juni', amount: second, account_number: '6310', vat_rate: 0.25 },
        ],
      })
    const { preview } = await convert(twoLines(3500), true)
    expect((preview.items as Line[]).map((line) => [line.accrual_period_start, line.accrual_balance_account])).toEqual([
      ['2026-03-01', '1790'],
      ['2026-03-01', '1730'],
    ])
    expect((preview.stated_period as { accruals: Array<{ line_number: number }> }).accruals.map((accrual) => accrual.line_number)).toEqual([1, 2])

    // 3 500 + 3 499 kr is below the 7 000 kr limit as a whole: no line is spread.
    const below = await convert(twoLines(3499), true)
    expect((below.preview.items as Line[]).map((line) => line.accrual_period_start ?? null)).toEqual([null, null])
    expect(below.preview).not.toHaveProperty('stated_period')

    // A line the caller said none for is still part of the invoice the limit is measured on.
    const oneNull = await convert(twoLines(3500, { accrual_period_start: null, accrual_period_end: null }), true)
    expect((oneNull.preview.items as Line[]).map((line) => line.accrual_period_start ?? null)).toEqual([null, '2026-03-01'])
  })

  it('suggests any amount under K3, which has no limit', async () => {
    const { preview } = await convert(body({}, { amount: 400 }), true, { framework: 'k3' })

    expect(lineOf(preview).accrual_balance_account).toBe('1790')
  })

  it('suggests nothing for one month, under reverse charge or under kontantmetoden', async () => {
    for (const [input, setup] of [
      [body(), { period: ['2026-03-01', '2026-03-31'] }],
      [body({}, { vat_rate: 0 }), { supplierType: 'eu_business' }],
      [body(), { method: 'cash' }],
    ] as Array<[ReturnType<typeof body>, Setup]>) {
      const { preview } = await convert(input, true, setup)
      expect(lineOf(preview).accrual_period_start ?? null).toBeNull()
      expect(preview).not.toHaveProperty('stated_period')
    }
  })

  it('measures a foreign line in kronor at the invoice\'s rate, and splits the kronor', async () => {
    const { preview } = await convert(body({ currency: 'EUR', exchange_rate: 11.5 }, { amount: 1000 }), true)

    expect(lineOf(preview).accrual_balance_account).toBe('1790')
    const summary = (preview.stated_period as { accruals: Array<{ months: Array<{ amount_sek: number }> }> }).accruals[0]
    expect(summary.months.map((month) => month.amount_sek)).toEqual([2875, 2875, 2875, 2875])

    const below = await convert(body({ currency: 'EUR', exchange_rate: 11.5 }, { amount: 600 }), true)
    expect(lineOf(below.preview).accrual_period_start ?? null).toBeNull()
  })

  it('books a period wholly before the invoice month as an upplupen kostnad on 2990', async () => {
    const { preview } = await convert(body({ invoice_date: '2026-07-10', due_date: '2026-08-09' }, { account_number: '5020' }), true)

    expect(lineOf(preview)).toMatchObject({ accrual_balance_account: '2990', accrual_period_end: '2026-06-30' })
    expect(checkPeriodLockMock).toHaveBeenCalledWith(expect.anything(), 'company-1', '2026-03-31')
  })

  it('leaves the line in the invoice month when the months of an upplupen kostnad are closed', async () => {
    checkPeriodLockMock.mockImplementation(async (_s: unknown, _c: unknown, date: string) =>
      date === '2026-03-31' ? { locked: true, reason: 'period_is_closed' } : { locked: false },
    )
    const { preview } = await convert(body({ invoice_date: '2026-07-10', due_date: '2026-08-09' }, { account_number: '5020' }), true)

    expect(lineOf(preview).accrual_period_start ?? null).toBeNull()
    expect(preview.stated_period).toEqual({ accruals: [], skipped: [{ line_number: 1, reason: 'months_closed' }] })
  })

  it('leaves a period longer than the schema allows', async () => {
    const { preview } = await convert(body(), true, { period: ['2026-03-15', '2036-03-14'] })

    expect(lineOf(preview).accrual_period_start ?? null).toBeNull()
    expect(preview.stated_period).toEqual({ accruals: [], skipped: [{ line_number: 1, reason: 'period_refused' }] })
  })

  it('measures and splits the cost as it books when the company has no avdragsrätt: the seller\'s VAT in it', async () => {
    const { preview } = await convert(body(), true, { vatRegistered: false })

    expect((preview.items as Array<{ line_total: number }>)[0].line_total).toBe(12500)
    expect((preview.stated_period as { accruals: Array<{ months: unknown }> }).accruals[0].months).toEqual([
      { month: '2026-03', amount_sek: 3125 },
      { month: '2026-04', amount_sek: 3125 },
      { month: '2026-05', amount_sek: 3125 },
      { month: '2026-06', amount_sek: 3125 },
    ])
    // 6 000 kr net is under the 7 000 kr limit, its 7 500 kr cost is not.
    const near = await convert(body({}, { amount: 6000 }), true, { vatRegistered: false })
    expect(lineOf(near.preview).accrual_period_start).toBe('2026-03-01')
    const registered = await convert(body({}, { amount: 6000 }), true)
    expect(lineOf(registered.preview).accrual_period_start ?? null).toBeNull()
  })

  it('reads the period off the document when the item has no reading of its own, as the item\'s read does', async () => {
    const { preview, calls } = await convert(body(), true, { readingOn: 'document' })

    expect(lineOf(preview)).toMatchObject({ accrual_period_start: '2026-03-01', accrual_period_end: '2026-06-30' })
    expect(calls.some((call) => call.table === 'document_attachments')).toBe(true)
  })
})
