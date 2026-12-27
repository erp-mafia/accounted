/**
 * Which rows of the cut-off's assessment hold up a move from kontantmetoden
 * (kontantmetod-method-switch.ts). The assessment itself is stubbed here; the
 * whole way through payments, cut-off and payout is in
 * tests/tool-pg/accounting-method-switch.tool.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const assess = vi.hoisted(() => vi.fn())
vi.mock('../kontantmetod-cutoff', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../kontantmetod-cutoff')>()),
  assessKontantmetodCutoff: assess,
}))

import { createRowsMockSupabase } from '@/tests/helpers'
import { leftToBookUnderKontantmetoden } from '../kontantmetod-method-switch'

const COMPANY = 'c1'
const TODAY = '2027-02-10'
const year = (y: number, extra: Record<string, unknown> = {}) => ({
  id: `fp-${y}`,
  company_id: COMPANY,
  name: String(y),
  period_start: `${y}-01-01`,
  period_end: `${y}-12-31`,
  is_closed: false,
  ...extra,
})
const line = (journal_entry_id: string, account_number: string) => ({ id: `${journal_entry_id}-${account_number}`, journal_entry_id, account_number })

const nothing = { carries: [], paidBeforePosting: [], paidBeforePostingManual: [] }
const found = (collection: Record<string, unknown>, mode = 'per_invoice') => ({ mode, collection: { ...nothing, ...collection } })
const manual = (side: string, reference: string, reason: string, entryId: string | null) => ({ side, reference, reason, entryId })

function read(periods: unknown[], lines: unknown[] = []) {
  const { supabase } = createRowsMockSupabase({ fiscal_periods: periods, journal_entry_lines: lines } as never)
  return leftToBookUnderKontantmetoden(supabase as never, COMPANY, 'aktiebolag', TODAY)
}

beforeEach(() => {
  assess.mockReset()
  assess.mockResolvedValue(found({}))
})

describe('leftToBookUnderKontantmetoden', () => {
  it('asks about every open year that has begun, the running one as of today', async () => {
    expect(await read([year(2025, { is_closed: true }), year(2026), year(2027), year(2028)])).toEqual({ cutoffYears: [], deductionShares: [] })
    expect(assess.mock.calls.map((call) => [call[2].id, call[2].period_end])).toEqual([['fp-2026', '2026-12-31'], ['fp-2027', TODAY]])
  })

  it('names the ended year and each invoice once: customer, supplier and share', async () => {
    assess.mockResolvedValueOnce(found({
      paidBeforePosting: [{ side: 'customer', reference: 'F-1' }, { side: 'customer', reference: 'F-1' }, { side: 'supplier', reference: 'L-1' }],
      carries: [
        { side: 'customer', reference: 'F-2', deductionShare: true },
        // Carried by the cut-off, but its payment booked nothing in the new year.
        { side: 'customer', reference: 'F-9' },
      ],
    }))
    expect(await read([year(2026), year(2027)])).toEqual({
      cutoffYears: [{ fiscalPeriodId: 'fp-2026', fiscalYear: '2026', periodEnd: '2026-12-31', references: ['F-1', 'L-1', 'F-2'] }],
      deductionShares: [],
    })
  })

  it("keeps the running year's shares apart: they wait for the payout", async () => {
    assess.mockResolvedValueOnce(found({
      carries: [{ side: 'customer', reference: 'F-3', deductionShare: true }],
      // A payment dated ahead of today is no year's end.
      paidBeforePosting: [{ side: 'customer', reference: 'F-4' }],
    }))
    expect(await read([year(2027)])).toEqual({ cutoffYears: [], deductionShares: ['F-3'] })
  })

  it('judges a payment verifikat the cut-off cannot correct by what it booked', async () => {
    assess.mockResolvedValueOnce(found({
      paidBeforePostingManual: [
        manual('customer', 'shared', 'shared_verifikat', 'je-1'),
        manual('customer', 'sale', 'not_generated_cash_entry', 'je-2'),
        manual('customer', 'cleared less a fee', 'not_generated_cash_entry', 'je-3'),
        manual('supplier', 'cost', 'not_generated_cash_entry', 'je-4'),
        manual('supplier', 'cleared less a bank fee', 'not_generated_cash_entry', 'je-5'),
        manual('customer', 'no verifikat', 'no_verifikat', null),
      ],
    }))
    const { cutoffYears } = await read([year(2026)], [
      line('je-2', '1930'), line('je-2', '3001'), line('je-2', '2611'),
      line('je-3', '1930'), line('je-3', '6060'), line('je-3', '1510'), line('je-3', '3740'),
      line('je-4', '1930'), line('je-4', '6110'), line('je-4', '2641'),
      line('je-5', '1930'), line('je-5', '6570'), line('je-5', '2440'),
    ])
    expect(cutoffYears.map((y) => y.references)).toEqual([['shared', 'sale', 'cost']])
  })

  it('leaves out a year whose older cut-off is posted already', async () => {
    assess.mockResolvedValueOnce(found({ paidBeforePosting: [{ side: 'customer', reference: 'F-1' }] }, 'legacy'))
    expect(await read([year(2026)])).toEqual({ cutoffYears: [], deductionShares: [] })
  })
})
