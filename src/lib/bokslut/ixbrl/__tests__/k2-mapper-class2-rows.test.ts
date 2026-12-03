import { describe, expect, it } from 'vitest'
import {
  K2_BR_MAPPINGS,
  mapTrialBalancesToK2,
  type TrialBalanceRowLike,
} from '../k2-mapper'
import { CLASS_2_ACCOUNTS } from '@/lib/bookkeeping/bas-data/class-2-equity-liabilities'

// Each BAS account lands on the balance sheet post its own name points to
// (BAS 2026 kontoplan; ÅRL bilaga 1 D. Skulder 6-8, 10; K2 taxonomy labels).
// The official INK2R kopplingstabell (bas.se, 2024-11-19) gives the same
// split for obeskattade reserver and avsättningar, field by field.
const SRU_TO_CONCEPT: Record<string, string> = {
  '7321': 'Periodiseringsfonder',
  '7322': 'AckumuleradeOveravskrivningar',
  '7323': 'OvrigaObeskattadeReserver',
  '7331': 'AvsattningarPensionerLiknandeForpliktelserEnligtLag',
  '7332': 'OvrigaAvsattningarPensionerLiknandeForpliktelser',
  '7333': 'OvrigaAvsattningar',
}

// A short-term debt to a group or associated company is the mirror of the
// short-term receivable: 246x-247x of 156x-157x, 286x-287x of 166x-167x.
const RECEIVABLE_TO_LIABILITY: Record<string, string> = {
  FordringarKoncernforetagKortfristiga: 'SkulderKoncernforetagKortfristiga',
  FordringarIntresseforetagGemensamtStyrdaForetagKortfristiga:
    'SkulderIntresseforetagGemensamtStyrdaForetagKortfristiga',
  FordringarOvrigaforetagAgarintresseKortfristiga: 'SkulderOvrigaForetagAgarintresseKortfristiga',
}

function k2ConceptsFor(account: string): string[] {
  return K2_BR_MAPPINGS.filter((m) =>
    m.ranges.some((range) => account >= range.start && account <= range.end),
  ).map((m) => m.concept)
}

const row = (account: string, debit: number, credit: number): TrialBalanceRowLike => ({
  account_number: account,
  account_name: `Konto ${account}`,
  closing_debit: debit,
  closing_credit: credit,
})

describe('K2 BR class 2 posts', () => {
  it('maps every BAS account of obeskattade reserver and avsättningar to the post of its INK2R field', () => {
    const accounts = CLASS_2_ACCOUNTS.filter(
      (a) => a.account_number >= '2100' && a.account_number <= '2299',
    )
    expect(accounts.length).toBeGreaterThan(30)
    const mismatches: string[] = []
    for (const account of accounts) {
      const expected = SRU_TO_CONCEPT[account.sru_code ?? '']
      const concepts = k2ConceptsFor(account.account_number)
      if (concepts.length !== 1 || concepts[0] !== expected) {
        mismatches.push(
          `${account.account_number} ${account.account_name}: k2=${concepts.join('|') || '-'} expected=${expected ?? '-'}`,
        )
      }
    }
    expect(mismatches).toEqual([])
  })

  it('maps every short-term debt to a group or associated company like its receivable mirror', () => {
    const mismatches: string[] = []
    const mirrors: Array<[number, number, number]> = [
      [2460, 2479, 900],
      [2860, 2879, 1200],
    ]
    for (const [start, end, offset] of mirrors) {
      for (let n = start; n <= end; n++) {
        const account = String(n)
        const receivable = String(n - offset)
        const receivableConcepts = k2ConceptsFor(receivable)
        const expected =
          receivableConcepts.length === 1 ? RECEIVABLE_TO_LIABILITY[receivableConcepts[0]] : undefined
        const concepts = k2ConceptsFor(account)
        if (!expected || concepts.length !== 1 || concepts[0] !== expected) {
          mismatches.push(
            `${account}: k2=${concepts.join('|') || '-'} mirror ${receivable}=${receivableConcepts.join('|') || '-'}`,
          )
        }
      }
    }
    expect(mismatches).toEqual([])
  })

  it.each([
    ['2129', 'Periodiseringsfonder'],
    ['2130', 'Periodiseringsfonder'],
    ['2139', 'Periodiseringsfonder'],
    ['2150', 'AckumuleradeOveravskrivningar'],
    ['2160', 'OvrigaObeskattadeReserver'],
    ['2210', 'AvsattningarPensionerLiknandeForpliktelserEnligtLag'],
    ['2220', 'OvrigaAvsattningar'],
    ['2229', 'OvrigaAvsattningar'],
    ['2230', 'OvrigaAvsattningarPensionerLiknandeForpliktelser'],
    ['2239', 'OvrigaAvsattningarPensionerLiknandeForpliktelser'],
    ['2240', 'OvrigaAvsattningar'],
    ['2290', 'OvrigaAvsattningar'],
    ['2859', 'OvrigaKortfristigaSkulder'],
    ['2860', 'SkulderKoncernforetagKortfristiga'],
    ['2863', 'SkulderKoncernforetagKortfristiga'],
    ['2870', 'SkulderIntresseforetagGemensamtStyrdaForetagKortfristiga'],
    ['2872', 'SkulderIntresseforetagGemensamtStyrdaForetagKortfristiga'],
    ['2873', 'SkulderOvrigaForetagAgarintresseKortfristiga'],
    ['2880', 'OvrigaKortfristigaSkulder'],
    ['2899', 'OvrigaKortfristigaSkulder'],
  ])('account %s maps to %s', (account, concept) => {
    expect(k2ConceptsFor(account)).toEqual([concept])
  })

  it('reports a debt to the parent company on 2861 under skulder till koncernföretag', () => {
    const full = [row('1930', 100_000, 0), row('2081', 0, 25_000), row('2861', 0, 75_000)]
    const result = mapTrialBalancesToK2({ full, preClosing: full }, { full: [], preClosing: [] })
    expect(result.br['SkulderKoncernforetagKortfristiga']?.current).toBe(75_000)
    expect(result.br['OvrigaKortfristigaSkulder']?.current ?? 0).toBe(0)
  })
})
