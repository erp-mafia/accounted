import { describe, it, expect } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import {
  findTaxEventAccounts,
  findYearTaxLiabilityAccount,
  pickTaxEventAccount,
  taxEventSide,
  type TaxEventEntry,
} from '../lib/tax-event-account'

const PRELIMINARY_TAX = {
  accounts: ['2510', '2518'],
  words: ['debiterad preliminärskatt', 'preliminärskatt', 'f-skatt', 'fskatt'],
}

const entry = (account: string, entryDate: string, description: string, debit = 1571, credit = 0): TaxEventEntry => ({
  entry_date: entryDate,
  description,
  lines: [{ id: `l-${account}-${entryDate}`, account_number: account, debit_amount: debit, credit_amount: credit }],
})

describe('pickTaxEventAccount', () => {
  it('takes the account of the newest booking of the event', () => {
    expect(
      pickTaxEventAccount(
        [entry('2518', '2026-11-12', 'F-skatt november'), entry('2510', '2026-10-12', 'Debiterad preliminärskatt')],
        PRELIMINARY_TAX,
        'charge',
      ),
    ).toBe('2518')
  })

  it('reads the text case-insensitively and passes over verifikat that are not the event', () => {
    expect(
      pickTaxEventAccount(
        [
          entry('2518', '2026-12-31', 'Skatt på årets resultat', 0, 13596),
          entry('2510', '2026-11-12', 'PRELIMINÄRSKATT NOVEMBER'),
        ],
        PRELIMINARY_TAX,
        'charge',
      ),
    ).toBe('2510')
  })

  it('passes over a verifikat whose lines on the account net to nothing', () => {
    const netZero: TaxEventEntry = {
      entry_date: '2026-11-20',
      description: 'Debiterad preliminärskatt, rättad',
      lines: [
        { id: 'a', account_number: '2518', debit_amount: 1571, credit_amount: 0 },
        { id: 'b', account_number: '2518', debit_amount: 0, credit_amount: 1571 },
      ],
    }
    expect(pickTaxEventAccount([netZero, entry('2510', '2026-11-12', 'Debiterad preliminärskatt')], PRELIMINARY_TAX, 'charge')).toBe(
      '2510',
    )
  })

  it('answers nothing when none is the event, or the newest date holds both accounts', () => {
    expect(pickTaxEventAccount([], PRELIMINARY_TAX, 'charge')).toBeNull()
    expect(
      pickTaxEventAccount(
        [entry('2510', '2026-11-12', 'Debiterad preliminärskatt'), entry('2518', '2026-11-12', 'Debiterad preliminärskatt')],
        PRELIMINARY_TAX,
        'charge',
      ),
    ).toBeNull()
  })
})

describe('pickTaxEventAccount for a credit', () => {
  // A company on the old seed's 2510 whose November charge was booked on 2518
  // after the seed moved: last year's credit clears last year's charges.
  const mixed = [
    entry('2518', '2026-11-12', 'Skattekonto: Debiterad preliminärskatt'),
    entry('2510', '2026-10-12', 'Skattekonto: Debiterad preliminärskatt'),
    entry('2510', '2025-12-06', 'Tillgodoförd debiterad preliminärskatt', 0, 18852),
    entry('2510', '2025-11-12', 'Debiterad preliminärskatt'),
  ]

  it('follows the oldest charge in the window, the year the credit closes', () => {
    expect(pickTaxEventAccount(mixed, PRELIMINARY_TAX, 'credit')).toBe('2510')
    // A charge still follows the newest charge.
    expect(pickTaxEventAccount(mixed, PRELIMINARY_TAX, 'charge')).toBe('2518')
  })

  it('leaves the next charge where the charges went, after a credit booked on the other account', () => {
    // A company that moved its charges to 2518: last year's credit on 2510
    // must not pull next month's charge back to 2510.
    expect(
      pickTaxEventAccount(
        [
          entry('2510', '2026-12-15', 'Tillgodoförd debiterad preliminärskatt', 0, 18852),
          entry('2518', '2026-12-12', 'Debiterad preliminärskatt'),
          entry('2510', '2026-05-12', 'Debiterad preliminärskatt'),
        ],
        PRELIMINARY_TAX,
        'charge',
      ),
    ).toBe('2518')
  })

  it('passes over credits: only a charge says where the year was booked', () => {
    expect(
      pickTaxEventAccount(
        [entry('2510', '2026-11-12', 'Debiterad preliminärskatt'), entry('2518', '2025-12-06', 'Tillgodoförd debiterad preliminärskatt', 0, 18852)],
        PRELIMINARY_TAX,
        'credit',
      ),
    ).toBe('2510')
  })

  it('answers nothing when the oldest charge date holds both accounts', () => {
    expect(
      pickTaxEventAccount(
        [entry('2518', '2026-11-12', 'Debiterad preliminärskatt'), entry('2510', '2025-11-12', 'F-skatt'), entry('2518', '2025-11-12', 'F-skatt')],
        PRELIMINARY_TAX,
        'credit',
      ),
    ).toBeNull()
  })
})

describe('findTaxEventAccounts', () => {
  const verifikat = (account: string, entryDate: string) => ({
    id: `je-${account}-${entryDate}`,
    voucher_series: 'A',
    voucher_number: 1,
    entry_date: entryDate,
    description: 'Debiterad preliminärskatt',
    status: 'posted',
    source_type: 'import',
    source_id: null,
    reverses_id: null,
    correction_of_id: null,
    lines: [{ id: `l-${account}-${entryDate}`, account_number: account, debit_amount: 1571, credit_amount: 0 }],
  })

  it('answers each date from its own 13 months, in one read', async () => {
    let calls = 0
    const { supabase } = createTableMockSupabase({
      'rpc:get_entries_with_account_lines': () => {
        calls += 1
        return { data: [verifikat('2518', '2026-11-12'), verifikat('2510', '2025-11-12')] }
      },
    })

    const accounts = await findTaxEventAccounts(supabase as unknown as SupabaseClient, 'company-1', PRELIMINARY_TAX, [
      '2026-12-05',
      '2026-10-12',
      '2024-04-12',
      'not-a-date',
    ])

    expect(calls).toBe(1)
    expect(Object.fromEntries(accounts)).toEqual({
      // The newest charge is November's; the oldest in its 13 months is November 2025's.
      '2026-12-05': { charge: '2518', credit: '2510' },
      // The November 2026 booking comes after it; November 2025 is inside its 13 months.
      '2026-10-12': { charge: '2510', credit: '2510' },
      // Nothing in its window.
      '2024-04-12': { charge: null, credit: null },
      'not-a-date': { charge: null, credit: null },
    })
  })

  it('passes over a cancelled charge: a storno moved out of a locked year, and an imported storno pair', async () => {
    const line = (id: string, account: string, debit: number, credit: number) => ({
      id,
      account_number: account,
      debit_amount: debit,
      credit_amount: credit,
    })
    // The original stays posted when its storno was moved out of a locked year.
    const movedOriginal = verifikat('2510', '2025-11-12')
    const movedStorno = {
      ...verifikat('2510', '2026-01-15'),
      id: 'je-storno',
      source_type: 'storno',
      reverses_id: movedOriginal.id,
      lines: [line('s1', '2510', 0, 1571)],
    }
    // An import from another system: a charge and its mirror on the same date.
    const imported = {
      ...verifikat('2510', '2025-12-12'),
      id: 'je-imported',
      voucher_number: 2,
      lines: [line('i1', '2510', 1571, 0), line('i2', '1630', 0, 1571)],
    }
    const mirror = {
      ...imported,
      id: 'je-mirror',
      voucher_number: 3,
      description: 'Korrigering debiterad preliminärskatt',
      lines: [line('m1', '2510', 0, 1571), line('m2', '1630', 1571, 0)],
    }
    const { supabase } = createTableMockSupabase({
      'rpc:get_entries_with_account_lines': () => ({
        data: [movedOriginal, imported, mirror, movedStorno, verifikat('2518', '2026-01-15'), verifikat('2518', '2026-11-12')],
      }),
    })

    const accounts = await findTaxEventAccounts(supabase as unknown as SupabaseClient, 'company-1', PRELIMINARY_TAX, [
      '2026-12-05',
    ])

    expect(Object.fromEntries(accounts)).toEqual({ '2026-12-05': { charge: '2518', credit: '2518' } })
  })

  it('answers null for every date when the read fails', async () => {
    const { supabase } = createTableMockSupabase({
      'rpc:get_entries_with_account_lines': { error: { message: 'timeout' } },
    })

    const accounts = await findTaxEventAccounts(supabase as unknown as SupabaseClient, 'company-1', PRELIMINARY_TAX, [
      '2026-12-05',
    ])

    expect(Object.fromEntries(accounts)).toEqual({ '2026-12-05': { charge: null, credit: null } })
  })
})

describe('findYearTaxLiabilityAccount', () => {
  const yearTax = (entryDate: string, account: string, id = `je-${entryDate}-${account}`) => ({
    id,
    voucher_series: 'A',
    voucher_number: 1,
    entry_date: entryDate,
    description: 'Årets skattekostnad',
    status: 'posted',
    source_type: 'import',
    source_id: null,
    reverses_id: null,
    correction_of_id: null,
    lines: [
      { id: `${id}-1`, account_number: '8910', debit_amount: 40000, credit_amount: 0 },
      { id: `${id}-2`, account_number: account, debit_amount: 0, credit_amount: 40000 },
    ],
  })
  // Answers as the database does: only the verifikat inside the asked span.
  const ask = async (entries: ReturnType<typeof yearTax>[], eventDate: string) => {
    const { supabase, findCalls } = createTableMockSupabase({
      'rpc:get_entries_with_account_lines': () => {
        const [args] = findCalls('rpc:get_entries_with_account_lines', 'rpc').at(-1) as [{ p_start: string; p_end: string }]
        return { data: entries.filter((e) => e.entry_date >= args.p_start && e.entry_date <= args.p_end) }
      },
    })
    const account = await findYearTaxLiabilityAccount(supabase as unknown as SupabaseClient, 'company-1', eventDate)
    return { account, calls: findCalls('rpc:get_entries_with_account_lines', 'rpc') }
  }

  it('reads 16 months back, on 2512 and 2510, with every line', async () => {
    expect(await ask([yearTax('2024-12-31', '2510')], '2026-03-12')).toEqual({
      account: '2510',
      calls: [
        [
          {
            p_company_id: 'company-1',
            p_start: '2024-11-12',
            p_end: '2026-03-12',
            p_accounts: ['2512', '2510'],
            p_statuses: ['posted'],
            p_all_lines: true,
          },
        ],
      ],
    })
  })

  // A bokslut date with the latest charge SFL allows: the besked on the 15th
  // of the twelfth month after, 90 days, and the next förfallodag. The year
  // before is on the other account and must stay out of the window.
  it('reaches the year the charge closes at the latest date it can fall due, for a calendar year and broken years', async () => {
    for (const [closing, yearBefore, charge] of [
      ['2024-12-31', '2023-12-31', '2026-04-13'],
      ['2025-04-30', '2024-04-30', '2026-08-17'],
      ['2025-06-30', '2024-06-30', '2026-10-12'],
      ['2025-08-31', '2024-08-31', '2026-12-14'],
      ['2025-09-30', '2024-09-30', '2027-01-18'],
    ]) {
      const { account } = await ask([yearTax(yearBefore, '2512'), yearTax(closing, '2510')], charge)
      expect(account, closing).toBe('2510')
    }
  })

  it('answers nothing when the lookback holds both accounts, or the date cannot be read', async () => {
    expect((await ask([yearTax('2024-12-31', '2510'), yearTax('2025-12-31', '2512')], '2026-03-12')).account).toBeNull()
    expect((await ask([yearTax('2024-12-31', '2510'), yearTax('2024-12-31', '2512')], '2026-03-12')).account).toBeNull()
    expect(await ask([yearTax('2024-12-31', '2510')], '20260312')).toEqual({ account: null, calls: [] })
  })
})

describe('taxEventSide', () => {
  it("reads only Skatteverket's tillgodoförd row as the credit of a year's charges", () => {
    expect(taxEventSide('Tillgodoförd debiterad preliminärskatt', 18852)).toBe('credit')
    expect(taxEventSide('TILLGODOFÖRD DEBITERAD PRELIMINÄRSKATT', 18852)).toBe('credit')
  })

  it('reads a charge, and a debitering lowered during the year, as the charge side', () => {
    expect(taxEventSide('Debiterad preliminärskatt', -1571)).toBe('charge')
    expect(taxEventSide('Debiterad preliminärskatt', 3000)).toBe('charge')
    expect(taxEventSide('Tillgodoförd debiterad preliminärskatt', -18852)).toBe('charge')
    expect(taxEventSide('Tillgodoförd debiterad preliminärskatt', undefined)).toBe('charge')
  })
})
