import { describe, expect, it } from 'vitest'
import type { TaxAdjustmentSnapshot } from '../../types'
import {
  createTaxAdjustmentDraft,
  taxAdjustmentInput,
  taxAdjustmentsDiffer,
  withTaxAdjustmentEdit,
  type TaxAdjustmentDraft,
} from '../tax-adjustment-draft'

/** What is saved: representation of 10 000 kr on 6072 and a dividend of 5 000 kr on 8210, with the ticks and the typed cost given. */
function saved(ticks: { '6072'?: boolean; '8210'?: boolean; '8370'?: boolean }, typedCost = 0): TaxAdjustmentDraft {
  const items = [
    ...Object.entries(ticks).map(([accountNumber, included]) => ({
      sourceKey: `account:${accountNumber}`,
      source: 'detected',
      accountNumber,
      amount: accountNumber === '6072' ? 10_000 : 5_000,
      included,
    })),
    { sourceKey: 'manual:non_deductible_expenses', source: 'manual', accountNumber: null, amount: typedCost, included: typedCost > 0 },
  ]
  return createTaxAdjustmentDraft({ items } as unknown as TaxAdjustmentSnapshot)
}

const tick = (draft: TaxAdjustmentDraft, account: string, ticked: boolean): TaxAdjustmentDraft => ({
  ...draft,
  detectedAccounts: { ...draft.detectedAccounts, [account]: ticked },
})

/** The step holds the booking while this is so. */
const unsaved = (before: TaxAdjustmentDraft, draft: TaxAdjustmentDraft) =>
  taxAdjustmentsDiffer(taxAdjustmentInput(before), taxAdjustmentInput(draft))

describe('the adjustments on a page that is open while somebody else saves', () => {
  const opened = saved({ '6072': true, '8210': false })

  /** What the page shows of `draft`, made on the page as it was opened, once `now` is saved. */
  const shown = (now: TaxAdjustmentDraft, draft: TaxAdjustmentDraft) => withTaxAdjustmentEdit(now, { before: opened, draft })

  it('shows the untick a colleague saved, beside what the user has changed and not saved', () => {
    const now = saved({ '6072': false, '8210': false }, 2_000)
    expect(shown(now, { ...tick(opened, '8210', true), nonTaxableIncome: '700' })).toEqual({
      nonDeductibleExpenses: '2000',
      nonTaxableIncome: '700',
      deficitCarryforward: '0',
      detectedAccounts: { '6072': false, '8210': true },
    })
  })

  it('takes a tick that was changed back as no change', () => {
    const changedBack = tick(shown(opened, tick(opened, '6072', false)), '6072', true)
    expect(shown(saved({ '6072': false, '8210': false }), changedBack).detectedAccounts['6072']).toBe(false)
  })

  it.each(['0.0', ''])('shows an amount as it is typed (%j), and a colleague\'s in its place when it is no other amount', (typed) => {
    const draft = { ...opened, nonDeductibleExpenses: typed }
    expect(shown(opened, draft).nonDeductibleExpenses).toBe(typed)
    expect(shown(saved({ '6072': true, '8210': false }, 2_000), draft).nonDeductibleExpenses).toBe('2000')
  })

  it('keeps an answer about an account whose voucher is reversed meanwhile', () => {
    expect(taxAdjustmentInput(shown(saved({ '6072': true }), tick(opened, '8210', true))).detectedAccounts).toEqual({ '6072': true, '8210': true })
  })
})

describe('adjustments that differ from the saved ones', () => {
  const before = saved({ '6072': true, '8210': false }, 1_000)

  it.each([
    ['a tick taken away', tick(before, '6072', false)],
    ['a tick given', tick(before, '8210', true)],
    ['another cost', { ...before, nonDeductibleExpenses: '1000.01' }],
    ['a tax free income', { ...before, nonTaxableIncome: '1' }],
    ['a deficit', { ...before, deficitCarryforward: '40000' }],
    ['an emptied cost', { ...before, nonDeductibleExpenses: '' }],
    ['an answer about an account with no balance left', tick(before, '8370', true)],
  ])('%s is unsaved', (_what, draft) => {
    expect(unsaved(before, draft)).toBe(true)
  })

  it.each([
    ['nothing changed', before],
    ['the same cost written another way', { ...before, nonDeductibleExpenses: '1000.00' }],
    ['an emptied field that is saved as 0', { ...before, nonTaxableIncome: '' }],
  ])('%s is not', (_what, draft) => {
    expect(unsaved(before, draft)).toBe(false)
  })

  it.each([
    ['came to', saved({ '6072': true, '8210': false, '8370': false }, 1_000)],
    ['left', saved({ '6072': true }, 1_000)],
  ])('an account that %s the page since it was opened makes it out of date', (_what, now) => {
    expect(unsaved(before, now)).toBe(true)
  })
})

it('an amount that is no amount, or is below zero, is sent as 0', () => {
  expect(taxAdjustmentInput({ ...saved({}), nonDeductibleExpenses: '-500', nonTaxableIncome: 'abc' }).manualAdjustments).toEqual({
    nonDeductibleExpenses: 0,
    nonTaxableIncome: 0,
    deficitCarryforward: 0,
  })
})
