/**
 * loadTaxInputs with endedVatOnly: a moms period due inside the window that
 * is still running is left out instead of computed from the books; every
 * period that has ended is read, filed or not.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

const mocks = vi.hoisted(() => ({
  vatPeriodDeadline: vi.fn(),
  resolveSkattekontoSource: vi.fn(),
}))

vi.mock('@/lib/vat/filing-record-store', async (orig) => ({ ...(await orig<object>()), vatPeriodDeadline: mocks.vatPeriodDeadline }))
vi.mock('@/lib/payments/orders/skattekonto-sources', async (orig) => ({
  ...(await orig<object>()),
  resolveSkattekontoSource: mocks.resolveSkattekontoSource,
}))

import { loadTaxInputs, type ReadTax } from '../adapters/tax'

const read: ReadTax = (_source, load) => load()

const WINDOW = { today: '2026-11-30', end: '2026-12-31' }

// August is filed, September has ended but is not filed, November is still
// running (its last day is today). Each is placed due inside the window.
const PERIODS: Record<number, { end: string; due_date: string; filed: boolean }> = {
  8: { end: '2026-08-31', due_date: '2026-12-01', filed: true },
  9: { end: '2026-09-30', due_date: '2026-12-14', filed: false },
  11: { end: '2026-11-30', due_date: '2026-12-28', filed: false },
}

function tables() {
  return createTableMockSupabase({
    company_settings: {
      data: {
        vat_registered: true,
        moms_period: 'monthly',
        vat_taxable_base_over_40m: false,
        preliminary_tax_monthly: null,
        preliminary_tax_first_due_date: null,
      },
    },
    extension_data: { data: null },
    skattekonto_transactions: { data: [] },
  }).supabase as never
}

const label = (period: number) => `2026-${String(period).padStart(2, '0')}`

beforeEach(() => {
  vi.clearAllMocks()
  mocks.vatPeriodDeadline.mockImplementation(async (_s: unknown, _c: unknown, input: { period: number }) => {
    const placed = PERIODS[input.period]
    return {
      tax_period: label(input.period),
      period_end: placed?.end ?? '2026-10-31',
      // A period with no entry above falls due outside the window.
      due_date: placed?.due_date ?? '2027-06-01',
      filed: placed?.filed ?? false,
    }
  })
  mocks.resolveSkattekontoSource.mockImplementation(async (_s: unknown, _c: unknown, source: { kind: string; period?: number }) => {
    if (source.kind === 'agi') return { ok: false, code: 'SKATTEKONTO_PAYMENT_AGI_NOT_FOUND' }
    const placed = PERIODS[source.period ?? 0]
    return {
      ok: true,
      due: {
        kind: 'vat_declaration',
        tax_period: label(source.period ?? 0),
        declared: 34100,
        due_date: placed.due_date,
        filed: placed.filed,
        paid_at: null,
        payable: 34100,
        nothing_due: placed.end < WINDOW.today ? null : 'period_not_ended',
        paid_from: placed.end,
      },
    }
  })
})

const vatResolved = () =>
  mocks.resolveSkattekontoSource.mock.calls
    .map(([, , source]) => source as { kind: string; period?: number })
    .filter((source) => source.kind === 'vat_declaration')
    .map((source) => source.period)

describe('loadTaxInputs, ended VAT periods only', () => {
  it('computes every moms period due inside the window by default, the running one too', async () => {
    const inputs = await loadTaxInputs(tables(), 'company-1', WINDOW, read)
    expect(vatResolved()).toEqual([8, 9, 11])
    expect(inputs.vat.map((v) => [v.period, v.filed, v.open])).toEqual([
      ['2026-08', true, false],
      ['2026-09', false, false],
      ['2026-11', false, true],
    ])
    expect(inputs.caveats.map((c) => c.code)).toContain('VAT_ESTIMATED')
  })

  it('reads every ended period, filed or not, and leaves the running one unread', async () => {
    const inputs = await loadTaxInputs(tables(), 'company-1', WINDOW, read, { endedVatOnly: true })
    expect(vatResolved()).toEqual([8, 9])
    expect(inputs.vat).toEqual([
      { period: '2026-08', due_date: '2026-12-01', declared: 34100, filed: true, open: false },
      { period: '2026-09', due_date: '2026-12-14', declared: 34100, filed: false, open: false },
    ])
    expect(inputs.caveats.map((c) => c.code)).not.toContain('VAT_ESTIMATED')
  })
})
