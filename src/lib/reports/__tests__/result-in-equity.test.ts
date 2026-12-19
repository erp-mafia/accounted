import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { AccountLinesEntry } from '@/lib/bookkeeping/entry-lines'
import { createTableMockSupabase } from '@/tests/helpers'
import { emptiedIncomeStatement, loadEquityVerifikat, resultMovedToEquity, type EquityVerifikat } from '../result-in-equity'
import { tbRow, verifikat } from './closed-year-fixture'

describe('resultMovedToEquity: what the year moved of its result to the row of eget kapital', () => {
  const CLOSING = { '8999': 794, '2099': -794 }
  const movedBy = (entries: EquityVerifikat[]) =>
    resultMovedToEquity(entries, { closingAccount: '2099', equityAccounts: ['2090', '2091', '2093', '2098', '2099'] })
  const moved = (...balances: Record<string, number>[]) => movedBy(balances.map((b) => verifikat(b)))

  it.each<[string, Record<string, number>[], number]>([
    ['8999 against 2099', [CLOSING], 794],
    ['a loss', [{ '8999': -500, '2099': 500 }], -500],
    ['the tax and the transfer in one verifikat', [{ '8910': 206, '2510': -206, ...CLOSING }], 794],
    ['every result account straight against 2099', [{ '3010': 1_000, '5010': -206, '2099': -794 }], 794],
    ['the same, with the tax to a debt in the same verifikat', [{ '3010': 1_000, '2510': -206, '2099': -794 }], 794],
    ['another account of the row than 2099', [{ '8999': 794, '2091': -794 }], 794],
    ["last year's result moved on in the same verifikat", [{ '8999': 794, '2099': -294, '2091': -500 }], 794],
    ['a transfer that was reversed and booked again', [{ '8999': 700, '2099': -700 }, { '8999': -700, '2099': 700 }, CLOSING], 794],
    ['one straight from the result accounts, after one through 8999 was reversed', [CLOSING, { '8999': -794, '2099': 794 }, { '3010': 1_000, '5010': -206, '2099': -794 }], 794],
    ['öre that a float sum would leave over', [{ '8999': 0.1, '2099': -0.1 }, { '8999': 0.2, '2099': -0.2 }], 0.3],
  ])('counts %s', (_what, balances, expected) => {
    expect(moved(...balances)).toBe(expected)
  })

  it.each<[string, Record<string, number>]>([
    ["last year's result moved on", { '2099': 300, '2091': -300 }],
    ["a dividend of last year's result", { '2099': 300, '2091': 200, '2898': -500 }],
    ['a tillskott', { '1930': 100, '2093': -100 }],
    ["a cost of last year's booked against balanserat resultat", { '2091': 50, '2990': -50 }],
    ['the same beside a cost of this year', { '2091': 131, '7510': 170, '2731': -301 }],
    ["a correction of last year's tax and of a cost of this year", { '2091': 210, '2512': 276, '6990': -276, '1630': -210 }],
    ['a credit note for a sale of this year and one of last year', { '3010': 60, '2091': 40, '2611': 25, '1510': -125 }],
    ['months in one verifikat, with an öresavrundning and a refunded cost', { '1930': 500, '3010': -900, '3740': 1, '5010': 300, '6062': -20, '2091': 119 }],
    ['a write-off that frees fond för utvecklingsutgifter', { '7811': 514, '1019': -514, '2089': 514, '2091': -514 }],
  ])('does not count %s', (_what, balances) => {
    expect(moved(CLOSING, balances)).toBe(794)
  })

  // The income statement lacks what these took, so the transfer alone is not the year's result.
  it.each<[string, Record<string, number>, number]>([
    ["a half-year's result", { '3010': 100, '5010': -40, '2099': -60 }, 854],
    ['the same to 2091', { '3010': 100, '5010': -40, '2091': -60 }, 854],
    ['the same to another row, reservfonden', { '3010': 100, '5010': -40, '2086': -60 }, 854],
    ['the same to 2091, with the tax on it in the same verifikat', { '3010': 100, '5010': -40, '2512': -12, '2091': -48 }, 854],
    ['the tax', { '8910': -206, '2099': 206 }, 588],
    ['a cost', { '5010': -158, '2099': 158 }, 636],
  ])('counts %s moved straight from the result accounts, beside a transfer through 8999', (_what, balances, expected) => {
    expect(moved(CLOSING, balances)).toBe(expected)
  })

  it('counts one that the pre-closing view leaves out only in a year without a transfer through 8999', () => {
    const leftOut = (balances: Record<string, number>) => verifikat(balances, { leftOutOfPreClosing: true })
    // The resultatavslut itself.
    expect(movedBy([leftOut({ '3010': 1_000, '5010': -206, '2099': -794 })])).toBe(794)
    // To an enskild firma's 2019, which INK2R has on another row.
    expect(movedBy([leftOut({ '3010': 1_000, '5010': -206, '2019': -794 })])).toBe(0)
    // A cost corrected against 2099 on the last day: 8999 moved it, and the income statement lacks it.
    expect(movedBy([leftOut({ '8460': 108, '2099': -108 }), leftOut(CLOSING)])).toBe(794)
  })

  // The income statement lacks these, so the form must not agree with the amount.
  it.each<[string, Record<string, number>, number]>([
    ['the tax', { '2099': 206, '2510': -206 }, 588],
    ['a late cost', { '2099': 150, '2641': 30, '2990': -180 }, 644],
    ['a sale', { '1930': 500, '2099': -500 }, 1_294],
    ['a cost, beside one on its own account', { '5010': 100, '2099': 50, '2440': -150 }, 744],
    ['the result itself, on to a debt', { '2099': 794, '2893': -794 }, 0],
    ['the tax, with the rest moved on to 2091 in the same verifikat', { '2099': 500, '2091': -400, '2510': -100 }, 694],
    ["a half-year's result, with the tax on it", { '3010': 100, '5010': -40, '2512': -12, '2099': -48 }, 842],
  ])('counts %s booked straight on 2099 from outside eget kapital', (_what, balances, expected) => {
    expect(moved(CLOSING, balances)).toBe(expected)
  })

  it('leaves out what the transfer put on another row', () => {
    // An enskild firma's 2019 in an aktiebolag: INK2R has it under Bundet eget kapital.
    expect(moved({ '8999': 794, '2019': -794, '2091': 5, '2099': -5 })).toBe(0)
  })
})

describe('loadEquityVerifikat', () => {
  type ReadError = { code: string; message: string }
  const load = (
    entries: AccountLinesEntry[],
    error: ReadError | null = null,
    transfers: { data: string[] | null; error?: ReadError } = { data: [] },
  ) => {
    const mock = createTableMockSupabase({
      'rpc:get_entries_with_account_lines': { data: entries, error },
      'rpc:result_closing_entry_ids': transfers,
    })
    const result = loadEquityVerifikat(mock.supabase as unknown as SupabaseClient, 'company-1', {
      id: 'period-1',
      period_start: '2025-01-01',
      period_end: '2025-12-31',
      opening_balance_entry_id: 'opening-1',
    })
    return { result, findCall: mock.findCall }
  }

  it("reads the year's posted and reversed verifikat on eget kapital and 899x, every line of them", async () => {
    const closing = verifikat({ '8999': 794, '2099': -794 })
    const { result, findCall } = load([closing])
    expect(await result).toEqual([closing])
    expect(findCall('rpc:get_entries_with_account_lines', 'rpc')).toEqual([
      {
        p_company_id: 'company-1',
        p_start: '2025-01-01',
        p_end: '2025-12-31',
        p_accounts: [
          ...Array.from({ length: 100 }, (_, i) => String(2000 + i)),
          ...Array.from({ length: 10 }, (_, i) => String(8990 + i)),
        ],
        p_statuses: ['posted', 'reversed'],
        p_all_lines: true,
      },
    ])
  })

  it('marks those the pre-closing view leaves out', async () => {
    const june = verifikat({ '3010': 100, '2099': -100 }, { id: 'june', entry_date: '2025-06-30' })
    const closing = verifikat({ '8999': 794, '2099': -794 }, { id: 'closing' })
    const { result, findCall } = load([june, closing], null, { data: ['closing'] })
    expect(await result).toEqual([june, { ...closing, leftOutOfPreClosing: true }])
    expect(findCall('rpc:result_closing_entry_ids', 'rpc')).toEqual([{ p_company_id: 'company-1', p_fiscal_period_id: 'period-1' }])
  })

  it('leaves out the ingående balans, linked to the year or not, and one that was replaced', async () => {
    const opening = { '1930': 1_300, '2081': -1_000, '2099': -300 }
    const closing = verifikat({ '8999': 794, '2099': -794 })
    const { result } = load([
      verifikat(opening, { id: 'opening-1' }),
      verifikat(opening, { id: 'opening-2', source_type: 'opening_balance', status: 'reversed' }),
      verifikat({ '1930': -1_300, '2081': 1_000, '2099': 300 }, { id: 'storno', source_type: 'storno', reverses_id: 'opening-2' }),
      closing,
    ])
    expect(await result).toEqual([closing])
  })

  it('keeps a verifikat that was reversed, and its storno', async () => {
    const reversed = verifikat({ '8999': 700, '2099': -700 }, { id: 'first', status: 'reversed' })
    const storno = verifikat({ '8999': -700, '2099': 700 }, { id: 'storno', source_type: 'storno', reverses_id: 'first' })
    expect(await load([reversed, storno]).result).toEqual([reversed, storno])
  })

  it('answers null in a database without the function, and fails when a read does', async () => {
    const missing = { code: 'PGRST202', message: 'no such function' }
    expect(await load([], missing).result).toBeNull()
    expect(await load([], missing, { data: null, error: missing }).result).toBeNull()
    const timeout = { code: '57014', message: 'statement timeout' }
    await expect(load([], timeout).result).rejects.toThrow('statement timeout')
    await expect(load([], null, { data: null, error: timeout }).result).rejects.toThrow('statement timeout')
  })
})

describe('emptiedIncomeStatement', () => {
  const row = (account: string, balance: number) => tbRow(account, `Konto ${account}`, balance)
  /** An account booked with `amount` and taken back to zero. */
  const atZero = (account: string, amount: number) => ({ ...row(account, 0), period_debit: amount, period_credit: amount })

  it.each<[string, Record<string, number>, ReturnType<typeof tbRow>[], number]>([
    ['2099 and the tax', { '3010': 1_000, '2510': -206, '2099': -794 }, [], 0],
    ['2091, with a bank fee after it', { '3010': 1_000, '2091': -1_000 }, [row('6570', 45)], 45],
    ['8999', { '3010': 1_000, '8999': -1_000 }, [row('8999', -1_000)], 0],
  ])('finds one emptied against %s', (_where, balances, others, left) => {
    expect(emptiedIncomeStatement([atZero('3010', 1_000), ...others], [verifikat(balances)])).toEqual({ booked: 1_000, left })
  })

  it('does not take a credited sale for one, also beside a tillskott, a new share capital or a resultatavslut', () => {
    const rows = [atZero('3010', 10_000), row('5010', 4_000)]
    // Accounts at zero are enough to have to look; the verifikat say that nothing went to eget kapital.
    expect(emptiedIncomeStatement(rows)).toEqual({ booked: 10_000, left: 4_000 })
    const onEquity = [
      verifikat({ '1930': 25_000, '2081': -25_000 }),
      verifikat({ '1930': 5_000, '2093': -5_000 }),
      verifikat({ '8999': -4_000, '2099': 4_000 }),
      verifikat({ '5010': -4_000, '2099': 4_000 }),
    ]
    expect(emptiedIncomeStatement(rows, onEquity)).toBeNull()
    expect(emptiedIncomeStatement(rows, [])).toBeNull()
  })

  it('does not count what a storno undid, unless the storno is in the next year', () => {
    // A transfer reversed, and the sale then credited: nothing went to eget kapital.
    const rows = [atZero('3010', 10_000), row('5010', 4_000)]
    const transfer = verifikat({ '3010': 10_000, '2099': -10_000 }, { id: 'transfer', status: 'reversed' })
    const storno = verifikat({ '3010': -10_000, '2099': 10_000 }, { id: 'storno', reverses_id: 'transfer' })
    expect(emptiedIncomeStatement(rows, [transfer, storno])).toBeNull()
    expect(emptiedIncomeStatement(rows, [transfer])).toEqual({ booked: 10_000, left: 4_000 })
  })

  it('does not count an account at zero beside others that hold as much', () => {
    expect(emptiedIncomeStatement([atZero('3990', 10_000), row('3010', -10_000)])).toBeNull()
    expect(emptiedIncomeStatement([])).toBeNull()
  })
})
