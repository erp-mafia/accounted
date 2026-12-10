import { describe, expect, it } from 'vitest'
import { manualCounterAccountProblem } from '../manual-counter-account'

const account = (account_number: string) => ({ account_number, account_class: Number(account_number[0]), is_active: true })
const BANK_LEDGERS: ReadonlySet<string> = new Set(['1930'])

// The rule the Ny betalning dialog lists accounts by and the service refuses by.
describe('manualCounterAccountProblem', () => {
  it('refuses the årets resultat accounts: only the year-end closing writes them', () => {
    // Aktiebolag, ekonomisk förening and bostadsrättsförening close to 2099, an ideell förening to 2069.
    expect(manualCounterAccountProblem(account('2099'), BANK_LEDGERS)).toBe('owned_by_another_flow')
    expect(manualCounterAccountProblem(account('2069'), BANK_LEDGERS)).toBe('owned_by_another_flow')
  })

  it('still takes what a dividend, a loan or a debt is paid from', () => {
    // A decided dividend is paid from 2898 (swedish-daily-bookkeeping, skattekonto-and-owner.md 2.4).
    for (const number of ['2898', '2893', '2393', '2890']) {
      expect(manualCounterAccountProblem(account(number), BANK_LEDGERS)).toBeNull()
    }
  })
})
