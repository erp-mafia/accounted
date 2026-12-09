import { describe, expect, it } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { k3DeferredTaxState, loadK3DeferredTaxState } from '../k3-deferred-tax'
import type { Asset } from '@/types'

/**
 * What the K3 scope checks read about uppskjuten skatt (eligibility.ts): the
 * net deferred tax the balance sheet carries on its own posts (K3 29.19 sista
 * stycket), the net the year-end computed and posted, and the real property
 * whose temporary difference nobody could compute for want of a tax plan
 * (K3 29.14).
 */

const Y2026 = { id: 'fy-2026', period_start: '2026-01-01', period_end: '2026-12-31' }

function tb(account: string, debit: number, credit: number) {
  return { account_number: account, closing_debit: debit, closing_credit: credit }
}

function building(name: string, overrides: Partial<Asset> = {}): Asset {
  return {
    id: name,
    name,
    category: 'building',
    acquisition_date: '2020-01-01',
    acquisition_cost: 1_000_000,
    disposed_at: null,
    components: [],
    value_adjustments: [],
    k3_components: null,
    tax_depreciation_rate: 2,
    tax_depreciation_from: null,
    tax_primary_allowance: false,
    tax_plan_applies_from: null,
    ...overrides,
  } as Asset
}

describe('k3DeferredTaxState', () => {
  it('nets the skatteskuld against the skattefordran on the K3 posts, to the öre', () => {
    const state = k3DeferredTaxState({
      // Both posts' whole BAS ranges count, as the balance sheet shows them.
      tbRows: [tb('2240', 0, 2_543.07), tb('2241', 0, 400), tb('1370', 1_000, 0), tb('1930', 50_000, 0)],
      byKind: [{ kind: 'building', opening: 0, closing: 1_943.07 }],
      assets: [],
      period: Y2026,
    })
    expect(state).toEqual({ balanceSheet: 1_943.07, items: 1_943.07, booked: true, withoutTaxPlan: [] })
  })

  it('sums the posted items of every kind, a skattefordran negative', () => {
    const state = k3DeferredTaxState({
      tbRows: [tb('1370', 5_150, 0)],
      byKind: [
        { kind: 'loss_carryforward', opening: 0, closing: -10_300 },
        { kind: 'manual', opening: 0, closing: 5_150 },
      ],
      assets: [],
      period: Y2026,
    })
    expect(state.balanceSheet).toBe(-5_150)
    expect(state.items).toBe(-5_150)
  })

  it('is booked once the balance sheet or the posted items carry any deferred tax', () => {
    const none = k3DeferredTaxState({ tbRows: [tb('1930', 1_000, 0)], byKind: [], assets: [], period: Y2026 })
    expect(none).toEqual({ balanceSheet: 0, items: 0, booked: false, withoutTaxPlan: [] })
    const handBooked = k3DeferredTaxState({ tbRows: [tb('2240', 0, 12_000)], byKind: [], assets: [], period: Y2026 })
    expect(handBooked).toMatchObject({ balanceSheet: 12_000, items: 0, booked: true })
    // Posted away to zero this year: the earlier items still say it was booked.
    const postedAway = k3DeferredTaxState({
      tbRows: [],
      byKind: [{ kind: 'loss_carryforward', opening: -5_150, closing: 0 }],
      assets: [],
      period: Y2026,
    })
    expect(postedAway).toMatchObject({ balanceSheet: 0, items: 0, booked: true })
  })

  it('names the real property held on the balansdag whose tax plan does not reach the year', () => {
    const state = k3DeferredTaxState({
      tbRows: [],
      byKind: [],
      assets: [
        building('Kontorshus'),
        building('Lagerhus', { tax_depreciation_rate: null }),
        building('Verkstad', { tax_plan_applies_from: '2027-01-01' }),
        building('Tomt', { category: 'land', tax_depreciation_rate: null }),
        building('Sålt hus', { tax_depreciation_rate: null, disposed_at: '2026-03-31' }),
      ],
      period: Y2026,
    })
    expect(state.withoutTaxPlan).toEqual(['Lagerhus', 'Verkstad'])
  })
})

describe('loadK3DeferredTaxState', () => {
  it("reads the year's posted items and holds them against the trial balance it is given", async () => {
    const { supabase, tables } = createTableMockSupabase({
      deferred_tax_items: {
        data: [
          {
            kind: 'building',
            deferred_tax: '41200.00',
            fiscal_period_id: 'fy-2026',
            fiscal_period: { period_end: '2026-12-31' },
            journal_entry: { status: 'posted' },
          },
        ],
      },
      journal_entries: {
        data: [
          {
            id: 'je-1',
            fiscal_period_id: 'fy-2026',
            fiscal_period: { period_end: '2026-12-31' },
            lines: [{ account_number: '8940' }, { account_number: '2240' }],
          },
        ],
      },
    })
    const state = await loadK3DeferredTaxState(supabase as never, 'co-1', Y2026, [tb('2240', 0, 41_200)], [])
    expect(state).toEqual({ balanceSheet: 41_200, items: 41_200, booked: true, withoutTaxPlan: [] })
    // The trial balance and the register come from the report build; only the items are read here.
    expect(tables().sort()).toEqual(['deferred_tax_items', 'journal_entries'])
  })
})
