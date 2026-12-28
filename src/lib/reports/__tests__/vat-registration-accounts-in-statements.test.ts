/**
 * Where the VAT of a registration in another country is presented: among the
 * short-term debts of every statement, on every number such an account can
 * have.
 */
import { describe, expect, it } from 'vitest'
import { toK3Presentation } from '@/lib/bokslut/arsredovisning/k3-presentation'
import { k1PostForAccount } from '@/lib/bokslut/forenklat-arsbokslut/account-mapping'
import { mapTrialBalancesToK2, type TrialBalancePair } from '@/lib/bokslut/ixbrl/k2-mapper'
import { computeSRUCode } from '@/lib/bookkeeping/bas-data/sru-mapping'
import { ink3AccountTarget } from '@/lib/reports/ink3/account-mapping'
import { neBalansRutaForAccount } from '@/lib/reports/ne-bilaga/ne-engine'
import { accountSuitsPurpose } from '@/lib/vat/vat-registration-rules'

const VAT_NUMBERS = Array.from({ length: 100 }, (_, i) => String(2600 + i)).filter((account) => accountSuitsPurpose(account, 'output_vat'))

/** Both variants of a year's trial balance from debit-positive balances. */
function year(balances: Record<string, number>): TrialBalancePair {
  const rows = Object.entries(balances).map(([account_number, balance]) => ({
    account_number,
    account_name: account_number,
    closing_debit: Math.max(balance, 0),
    closing_credit: Math.max(-balance, 0),
  }))
  return { full: rows, preClosing: rows }
}

/** The posts of a balance sheet that hold an amount. */
const posts = (br: Record<string, { current: number }>) =>
  Object.fromEntries(Object.entries(br).flatMap(([post, { current }]) => (current === 0 ? [] : [[post, current]])))

describe('VAT owed under a registration in another country, in the statements', () => {
  it('can be on 2651-2699, but not on the OSS account', () => {
    expect(VAT_NUMBERS).toHaveLength(48)
    expect([VAT_NUMBERS[0], VAT_NUMBERS.at(-1), VAT_NUMBERS.includes('2670')]).toEqual(['2651', '2699', false])
  })

  it.each(VAT_NUMBERS)('%s is a short-term debt in the årsredovisning, INK2, INK3, NE and the förenklat årsbokslut', (account) => {
    const books = year({ '1930': 21_651, [account]: -21_651 })
    const k2 = mapTrialBalancesToK2(books, null, { legalForm: 'aktiebolag' })
    expect(posts(k2.br)).toEqual({ KassaBankExklRedovisningsmedel: 21_651, OvrigaKortfristigaSkulder: 21_651 })
    expect(posts(toK3Presentation(k2, books, null).br)).toEqual(posts(k2.br))
    expect(computeSRUCode(account)).toBe('7369')
    expect(ink3AccountTarget(account)).toEqual({ kind: 'field', code: '8743' })
    expect(neBalansRutaForAccount(account)).toBe('B16')
    expect(neBalansRutaForAccount(account, 'forenklat')).toBe('B14')
    expect(k1PostForAccount(account, -21_651)).toBe('skatteskulder')
  })

  it('ties when the other country owes the company', () => {
    // Swedish VAT 38 000 to pay (50 000 - 12 000), Dutch VAT 15 000 to get back (25 000 - 10 000).
    const books = year({ '1930': 73_000, '2081': -50_000, '2611': -50_000, '2641': 12_000, '2680': -10_000, '2682': 25_000 })
    const k2 = mapTrialBalancesToK2(books, null, { legalForm: 'aktiebolag' })
    expect(k2.unmappedAccounts).toEqual([])
    expect(k2.totals.tillgangar.current).toBe(k2.totals.egetKapitalSkulder.current)
  })
})
