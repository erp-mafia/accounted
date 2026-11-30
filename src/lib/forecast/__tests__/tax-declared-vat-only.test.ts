/**
 * loadTaxInputs with declaredVatOnly: a moms period due inside the window
 * that is not declared yet is left out instead of computed from the books;
 * a declared one is read as before.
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

import { loadTaxInputs } from '../adapters/tax'

const WINDOW = { today: '2026-11-30', end: '2026-12-31' }

// September is declared and due 1 December; October is not declared yet and due 14 December.
const DEADLINES: Record<number, { due_date: string; filed: boolean }> = {
  9: { due_date: '2026-12-01', filed: true },
  10: { due_date: '2026-12-14', filed: false },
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

beforeEach(() => {
  vi.clearAllMocks()
  mocks.vatPeriodDeadline.mockImplementation(async (_s: unknown, _c: unknown, input: { year: number; period: number }) => {
    const placed = DEADLINES[input.period]
    return {
      tax_period: `${input.year}-${String(input.period).padStart(2, '0')}`,
      due_date: placed?.due_date ?? `${input.year}-01-01`,
      filed: placed?.filed ?? false,
    }
  })
  mocks.resolveSkattekontoSource.mockImplementation(async (_s: unknown, _c: unknown, source: { kind: string; period?: number }) => {
    if (source.kind === 'agi') return { ok: false, code: 'SKATTEKONTO_PAYMENT_AGI_NOT_FOUND' }
    const placed = DEADLINES[source.period ?? 0]
    return {
      ok: true,
      due: {
        kind: 'vat_declaration',
        tax_period: `2026-${String(source.period).padStart(2, '0')}`,
        declared: 34100,
        due_date: placed.due_date,
        filed: placed.filed,
        paid_at: null,
        payable: 34100,
        nothing_due: null,
        paid_from: '2026-10-01',
      },
    }
  })
})

const vatResolved = () =>
  mocks.resolveSkattekontoSource.mock.calls
    .map(([, , source]) => source as { kind: string; period?: number })
    .filter((source) => source.kind === 'vat_declaration')
    .map((source) => source.period)

describe('loadTaxInputs, declared VAT only', () => {
  it('computes every moms period due inside the window by default', async () => {
    const inputs = await loadTaxInputs(tables(), 'company-1', WINDOW)
    expect(vatResolved()).toEqual([9, 10])
    expect(inputs.vat.map((v) => [v.period, v.filed])).toEqual([
      ['2026-09', true],
      ['2026-10', false],
    ])
  })

  it('leaves a period not declared yet unread and uncounted', async () => {
    const inputs = await loadTaxInputs(tables(), 'company-1', WINDOW, { declaredVatOnly: true })
    expect(vatResolved()).toEqual([9])
    expect(inputs.vat).toEqual([{ period: '2026-09', due_date: '2026-12-01', declared: 34100, filed: true, open: false }])
  })
})
