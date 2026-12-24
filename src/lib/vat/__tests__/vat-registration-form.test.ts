import { describe, expect, it } from 'vitest'
import {
  accountChanges,
  accountRows,
  accountUses,
  parseRegistrationRates,
  placeDraft,
  registrationRatesText,
  type AccountDraft,
} from '../vat-registration-form'

const draft = (
  account_number: string,
  purpose: AccountDraft['purpose'],
  rate: number | null = null,
  is_default: boolean | null = true,
): AccountDraft => ({ id: account_number || 'new', account_number, purpose, rate, is_default })

describe('parseRegistrationRates', () => {
  it.each([
    ['21 9', [21, 9]],
    ['9, 21', [21, 9]],
    ['20; 10; 5,5; 2,1', [20, 10, 5.5, 2.1]],
    ['20 % 5.5 %', [20, 5.5]],
    ['21', [21]],
  ])('reads %s', (text, rates) => {
    expect(parseRegistrationRates(text)).toEqual(rates)
  })

  it.each(['', '  ', 'tjugoett', '21 0', '21 100', '-9', '5,555'])('refuses %j', (text) => {
    expect(parseRegistrationRates(text)).toBeNull()
  })

  it('reads back what it writes, in both languages', () => {
    expect(registrationRatesText([20, 5.5], 'sv')).toBe('20 5,5')
    expect(registrationRatesText([20, 5.5], 'en')).toBe('20 5.5')
    expect(parseRegistrationRates(registrationRatesText([20, 5.5], 'sv'))).toEqual([20, 5.5])
    expect(parseRegistrationRates(registrationRatesText([20, 5.5], 'en'))).toEqual([20, 5.5])
  })
})

describe('accountRows', () => {
  it('has a row per use with its account, and the rest below', () => {
    const { needed, others } = accountRows('NL', [21], [draft('3110', 'sales_local', 21), draft('3119', 'sales_local', 21, false)])
    expect(needed[0]).toEqual({ slot: { purpose: 'sales_local', rate: 21 }, draft: expect.objectContaining({ account_number: '3110' }) })
    expect(needed.slice(1).every((row) => row.draft === null)).toBe(true)
    expect(others.map((row) => row.account_number)).toEqual(['3119'])
  })

  it('keeps an account whose rate is no longer used', () => {
    const { needed, others } = accountRows('NL', [21], [draft('3110', 'sales_local', 21), draft('3111', 'sales_local', 9)])
    expect(needed.filter((row) => row.slot.purpose === 'sales_local')).toHaveLength(1)
    expect(others.map((row) => row.account_number)).toEqual(['3111'])
  })

  it('asks for no shared output VAT account when every rate has its own', () => {
    const perRate = [draft('2680', 'output_vat', 21), draft('2681', 'output_vat', 9)]
    const { needed, others } = accountRows('NL', [21, 9], perRate)
    expect(needed.map((row) => row.slot.purpose)).not.toContain('output_vat')
    expect(others).toHaveLength(2)
    expect(accountRows('NL', [21, 9], perRate.slice(0, 1)).needed.map((row) => row.slot.purpose)).toContain('output_vat')
  })
})

describe('accountUses', () => {
  it('offers output VAT per rate only when there is more than one', () => {
    const uses = (rates: number[]) => accountUses('NL', rates).map((use) => `${use.purpose} ${use.rate ?? ''}`.trim())
    expect(uses([21])).not.toContain('output_vat 21')
    expect(uses([21, 9])).toEqual(expect.arrayContaining(['output_vat', 'output_vat 21', 'output_vat 9', 'input_vat_self']))
  })
})

describe('placeDraft', () => {
  const saved = [
    { account_number: '3110', purpose: 'sales_local' as const, rate: 21, is_default: true },
    { account_number: '2680', purpose: 'output_vat' as const, rate: null, is_default: true },
  ]
  const drafts = saved.map((account) => ({ ...account, id: account.account_number }))
  const place = (from: readonly AccountDraft[], account_number: string) =>
    placeDraft(saved, from, { id: `placed ${account_number}`, account_number, purpose: 'sales_local', rate: 21, is_default: true })
  const sales = (rows: readonly AccountDraft[]) =>
    rows.filter((row) => row.purpose === 'sales_local').map((row) => [row.account_number, row.is_default])

  it('keeps the account the registration had there, no longer the default', () => {
    const placed = place(drafts, '3113')
    expect(sales(placed)).toEqual([['3110', false], ['3113', true]])
    expect(accountRows('NL', [21], placed).others.map((row) => row.account_number)).toEqual(['3110'])
    expect(accountChanges(saved, placed)).toEqual([
      { account_number: '3110', purpose: 'sales_local', rate: 21, is_default: false },
      { account_number: '3113', purpose: 'sales_local', rate: 21, is_default: true },
    ])
  })

  it('replaces an account chosen in the same edit, and takes the first one back whole', () => {
    const changed = place(place(drafts, '3113'), '3114')
    expect(sales(changed)).toEqual([['3110', false], ['3114', true]])
    const back = place(changed, '3110')
    expect(sales(back)).toEqual([['3110', true]])
    expect(accountChanges(saved, back)).toEqual([])
  })
})

describe('accountChanges', () => {
  const saved = [draft('3110', 'sales_local', 21), draft('2680', 'output_vat')].map((row) => ({ ...row, is_default: true }))

  it('sends nothing when nothing changed', () => {
    expect(accountChanges(saved, saved)).toEqual([])
  })

  it('sends an account on two rows twice, so the save refuses it by name', () => {
    expect(accountChanges(saved, [...saved, draft('3110', 'sales_export', null, null)])).toEqual([
      { account_number: '3110', purpose: 'sales_local', rate: 21, is_default: true },
      { account_number: '3110', purpose: 'sales_export', rate: null },
    ])
  })

  it('takes out an account whose row is gone before it places the others', () => {
    expect(accountChanges(saved, [draft('3115', 'sales_local', 21), saved[1]!])).toEqual([
      { account_number: '3110', purpose: null },
      { account_number: '3115', purpose: 'sales_local', rate: 21, is_default: true },
    ])
  })

  it('leaves the default to the server on a row the person added, and skips an empty one', () => {
    expect(accountChanges(saved, [...saved, draft('3116', 'sales_eu', null, null), draft('', 'sales_export', null, null)])).toEqual([
      { account_number: '3116', purpose: 'sales_eu', rate: null },
    ])
  })
})
