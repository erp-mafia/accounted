import { describe, expect, it } from 'vitest'
import { isKeepableInk2rCode } from '@/lib/bookkeeping/bas-data/sru-mapping'
import { INK2R_ACCOUNT_MAPPINGS } from '@/lib/reports/ink2/account-mappings'
import { ink2rFieldChoice } from '@/lib/reports/ink2/field-choices'
import {
  INK2R_ASSET_CODES,
  INK2R_EQUITY_LIABILITY_CODES,
  INK2R_INCOME_CODES,
  INK2R_SIGN_TWINS,
} from '@/lib/reports/ink2/types'

const coveredByBas = (account: string) =>
  INK2R_ACCOUNT_MAPPINGS.some((m) => m.accountRanges.some((r) => account >= r.start && account <= r.end))

/** Every four-digit account of classes 1-8 that no BAS range puts on INK2R. */
const uncovered = Array.from({ length: 8000 }, (_, i) => String(1000 + i)).filter((account) => !coveredByBas(account))

// The finansiella poster's rows on INK2R, each by its plus box.
const FINANCIAL_ITEMS = ['7414', '7415', '7423', '7416', '7417', '7521', '7522']

describe('ink2rFieldChoice', () => {
  it.each<[string, string, string[]]>([
    // The årsredovisning shows 1600-1609 under Övriga fordringar, as most of that post's BAS accounts are on 7261.
    ['1601', '7261', ['7252', '7261', '7262']],
    ['1400', '7241', ['7241', '7242', '7243', '7244', '7245', '7246']],
    ['1599', '7251', ['7251', '7252', '7261']],
    ['1396', '7235', ['7230', '7231', '7233', '7232', '7234', '7235']],
    ['2305', '7350', ['7350', '7351', '7352', '7353', '7354']],
    ['2405', '7369', ['7360', '7361', '7362', '7363', '7364', '7365', '7366', '7367', '7369']],
    ['8500', '7521', FINANCIAL_ITEMS],
  ])('proposes for %s the field of its årsredovisning post, %s, among its kontogrupp fields', (account, suggested, choices) => {
    expect(ink2rFieldChoice(account, 'aktiebolag')).toEqual({ choices, suggested, rebook: false })
    expect(ink2rFieldChoice(account, 'ekonomisk_forening')).toEqual({ choices, suggested, rebook: false })
  })

  it.each(['1300', '2005', '2205'])('proposes nothing for %s, which the årsredovisning has no post for', (account) => {
    const choice = ink2rFieldChoice(account, 'aktiebolag')
    expect(choice.suggested).toBeNull()
    expect(choice.choices.length).toBeGreaterThan(0)
  })

  it.each(['8650', '8705'])('offers %s only the finansiella poster, as class 8 outside 88 and 89 is one of them', (account) => {
    expect(ink2rFieldChoice(account, 'aktiebolag')).toEqual({ choices: FINANCIAL_ITEMS, suggested: null, rebook: false })
  })

  it('offers a row with a plus box and a minus box by its plus box, which the engine turns by the sign', () => {
    // 8811 is on the minus box 7525 by BAS; a custom 88xx gets the row through 7420.
    expect(ink2rFieldChoice('8805', 'aktiebolag').choices).toEqual(['7524', '7419', '7420', '7421', '7422'])
    expect(ink2rFieldChoice('8815', 'aktiebolag')).toEqual({ choices: ['7524', '7419', '7420', '7421', '7422'], suggested: '7420', rebook: false })
  })

  it.each(['2105', '2141', '2145', '8960'])(
    'offers %s nothing and says to rebook it: its kontogrupp holds a field only a BAS range puts an account on',
    (account) => {
      expect(ink2rFieldChoice(account, 'aktiebolag')).toEqual({ choices: [], suggested: null, rebook: true })
    },
  )

  // A five-digit sub-account may still get a code in Kontoplan, which the engine reads whatever the number.
  it.each(['9997', '0100', '123', '', '16x1', '16011'])('offers %j nothing outside four-digit classes 1-8, and does not say to rebook it', (account) => {
    expect(ink2rFieldChoice(account, 'aktiebolag')).toEqual({ choices: [], suggested: null, rebook: false })
  })

  it('offers only keepable plus boxes, in the form order, with the proposal among them, for every account no BAS range covers', () => {
    const order = [...INK2R_ASSET_CODES, ...INK2R_EQUITY_LIABILITY_CODES, ...INK2R_INCOME_CODES]
    const minusBoxes = new Set(INK2R_SIGN_TWINS.map(([, minus]) => minus))
    const wrong: string[] = []
    for (const account of uncovered) {
      const { choices, suggested } = ink2rFieldChoice(account, 'aktiebolag')
      for (const code of choices) {
        if (!isKeepableInk2rCode(account, code)) wrong.push(`${account}: ${code} not keepable`)
        if (minusBoxes.has(code)) wrong.push(`${account}: ${code} is a minus box`)
      }
      const positions = choices.map((code) => order.indexOf(code))
      if (positions.some((p, i) => p < 0 || (i > 0 && p < positions[i - 1]))) wrong.push(`${account}: out of form order`)
      if (suggested && !choices.includes(suggested)) wrong.push(`${account}: proposal ${suggested} not offered`)
    }
    expect(wrong).toEqual([])
  })
})
