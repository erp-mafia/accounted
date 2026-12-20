import { describe, it, expect, vi } from 'vitest'
import { createQueuedMockSupabase, createTableMockSupabase } from '@/tests/helpers'
import { enqueueLedger, ledgerAnswer, type LedgerEntry } from './ledger-read-fixture'
import {
  findMatchCandidates,
  findMatchSuggestionsBulk,
  parseAgiPeriod,
} from '../lib/skattekonto-match'

// The company's skattekonto account (lib/skatteverket/skattekonto-account.ts):
// 1630 here, what every company resolved to before the setting existed.
vi.mock('@/lib/skatteverket/skattekonto-account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/skatteverket/skattekonto-account')>()),
  resolveSkattekontoAccount: vi.fn(async () => '1630'),
}))

const COMPANY = 'company-1'

describe('parseAgiPeriod', () => {
  it('extracts year and month from "Arbetsgivardeklaration YYYYMM"', () => {
    expect(parseAgiPeriod('Arbetsgivardeklaration 202605')).toEqual({
      year: 2026,
      month: 5,
    })
  })

  it('accepts the dash variant "YYYY-MM"', () => {
    expect(parseAgiPeriod('arbetsgivardeklaration 2026-05')).toEqual({
      year: 2026,
      month: 5,
    })
  })

  it('is case-insensitive and tolerates leading whitespace', () => {
    expect(parseAgiPeriod('   ARBETSGIVARDEKLARATION 202611')).toEqual({
      year: 2026,
      month: 11,
    })
  })

  it('falls back to a numeric YYYYMM after any AGI-adjacent keyword', () => {
    expect(parseAgiPeriod('AGI 202607 inbetalning')).toEqual({
      year: 2026,
      month: 7,
    })
    expect(parseAgiPeriod('Arbetsgivaravgift januari 202601')).toEqual({
      year: 2026,
      month: 1,
    })
  })

  it('returns null when the period token is missing', () => {
    // AGI keyword present, no period digits
    expect(parseAgiPeriod('Arbetsgivardeklaration')).toBeNull()
  })

  it('returns null when there is no AGI keyword at all', () => {
    expect(parseAgiPeriod('Inbetalning bokförd 240412')).toBeNull()
    // OCR-style numerics on a moms row should not match.
    expect(parseAgiPeriod('Moms 202605')).toBeNull()
  })

  it('rejects months outside 1-12', () => {
    expect(parseAgiPeriod('Arbetsgivardeklaration 202613')).toBeNull()
    expect(parseAgiPeriod('Arbetsgivardeklaration 202600')).toBeNull()
  })

  it('rejects implausible years', () => {
    expect(parseAgiPeriod('Arbetsgivardeklaration 199912')).toBeNull()
  })

  it('parses production month-name rows', () => {
    expect(parseAgiPeriod('Avdragen skatt maj 2026')).toEqual({
      year: 2026,
      month: 5,
    })
    expect(parseAgiPeriod('Arbetsgivaravgift maj 2026')).toEqual({
      year: 2026,
      month: 5,
    })
    expect(parseAgiPeriod('ARBETSGIVARAVGIFT December 2026')).toEqual({
      year: 2026,
      month: 12,
    })
  })

  it('parses the months as the skattekonto shortens them', () => {
    const asWritten = ['jan', 'febr', 'mars', 'april', 'maj', 'juni', 'juli', 'aug', 'sept', 'okt', 'nov', 'dec']
    asWritten.forEach((month, i) => {
      expect(parseAgiPeriod(`Avdragen skatt ${month} 2026`)).toEqual({ year: 2026, month: i + 1 })
      expect(parseAgiPeriod(`Arbetsgivaravgift ${month} 2026`)).toEqual({ year: 2026, month: i + 1 })
    })
    expect(parseAgiPeriod('Avdragen skatt oktan 2026')).toBeNull()
  })

  it('parses the period from production beslut rows', () => {
    // The 6-digit beslut date must not be mistaken for a YYYYMM period; the
    // month-name token is the real period.
    expect(parseAgiPeriod('Beslut 260703 arbetsgivaravgift mars 2026')).toEqual({
      year: 2026,
      month: 3,
    })
  })

  it('does not treat unrelated month-name rows as AGI periods', () => {
    expect(parseAgiPeriod('Intäktsränta maj 2026')).toBeNull()
    expect(parseAgiPeriod('Moms maj 2026')).toBeNull()
  })
})

// ──────────────────────────────────────────────────────────────────────
// AGI period disambiguation in findMatchSuggestionsBulk
// ──────────────────────────────────────────────────────────────────────

function lineRow(opts: {
  entryId: string
  debit?: number
  credit?: number
  voucherNumber?: number | null
  entryDate?: string
  description?: string
  status?: 'draft' | 'posted' | 'reversed'
  source?: string
}) {
  return {
    debit_amount: opts.debit ?? 0,
    credit_amount: opts.credit ?? 0,
    journal_entries: {
      id: opts.entryId,
      voucher_number: opts.voucherNumber ?? 12,
      voucher_series: 'A',
      entry_date: opts.entryDate ?? '2026-06-12',
      description: opts.description ?? 'AGI maj 2026',
      status: opts.status ?? 'posted',
      source: opts.source,
      company_id: COMPANY,
    },
  }
}

/** The verifikat `rows` are lines of, each with those lines on 1630. */
function ledgerEntries(rows: ReturnType<typeof lineRow>[]): LedgerEntry[] {
  const entries = new Map<string, LedgerEntry>()
  for (const { debit_amount, credit_amount, journal_entries: e } of rows) {
    const entry = entries.get(e.id) ?? {
      id: e.id,
      voucher: e.voucher_number,
      date: e.entry_date,
      description: e.description,
      source: e.source,
      lines: [],
    }
    entry.lines.push(['1630', debit_amount, credit_amount])
    entries.set(e.id, entry)
  }
  return [...entries.values()]
}

/** A database with those verifikat, the AGI declarations and their salary runs. */
function books(rows: ReturnType<typeof lineRow>[], agi: unknown[] = [], salaryRuns: unknown[] = []) {
  return createTableMockSupabase({
    'rpc:get_entries_with_account_lines': ledgerAnswer(ledgerEntries(rows)),
    agi_declarations: { data: agi },
    salary_runs: { data: salaryRuns },
  }).supabase
}

describe('findMatchSuggestionsBulk: AGI period disambiguation', () => {
  it('picks the AGI-linked entry even when two amount-matches exist', async () => {
    // Two journal entries credit 1630 with the same amount: without period
    // disambiguation, this would be ambiguous and return no suggestion.
    const supabase = books(
      [
        lineRow({ entryId: 'je-other-month', credit: 12345, entryDate: '2026-06-10' }),
        lineRow({ entryId: 'je-agi-may', credit: 12345, entryDate: '2026-06-12' }),
      ],
      [{ period_year: 2026, period_month: 5, salary_run_id: 'sr-may-2026' }],
      [{ id: 'sr-may-2026', salary_entry_id: null, avgifter_entry_id: 'je-agi-may', vacation_entry_id: null }],
    )

    const suggestions = await findMatchSuggestionsBulk(supabase as never, COMPANY, [
      {
        id: 'skv-1',
        transaktionsdatum: '2026-06-12',
        transaktionstext: 'Arbetsgivardeklaration 202605',
        belopp_skatteverket: -12345,
        journal_entry_id: null,
      },
    ])

    expect(suggestions.size).toBe(1)
    expect(suggestions.get('skv-1')).toMatchObject({
      journal_entry_id: 'je-agi-may',
      matched_via_agi_period: true,
    })
  })

  it('falls back to amount-only matching when no AGI declaration exists for the period', async () => {
    // No AGI declaration for 2026-05, so no salary run to look up either.
    const supabase = books([lineRow({ entryId: 'je-unique', credit: 9999, entryDate: '2026-06-12' })])

    const suggestions = await findMatchSuggestionsBulk(supabase as never, COMPANY, [
      {
        id: 'skv-1',
        transaktionsdatum: '2026-06-12',
        transaktionstext: 'Arbetsgivardeklaration 202605',
        belopp_skatteverket: -9999,
        journal_entry_id: null,
      },
    ])

    expect(suggestions.size).toBe(1)
    expect(suggestions.get('skv-1')).toMatchObject({
      journal_entry_id: 'je-unique',
      matched_via_agi_period: false,
    })
  })

  it('returns no suggestion when AGI-linked entries do not match the amount', async () => {
    // Two amount-matching entries, neither is the AGI-linked one.
    const supabase = books(
      [
        lineRow({ entryId: 'je-a', credit: 5000, entryDate: '2026-06-12' }),
        lineRow({ entryId: 'je-b', credit: 5000, entryDate: '2026-06-13' }),
      ],
      [{ period_year: 2026, period_month: 5, salary_run_id: 'sr-may-2026' }],
      [{ id: 'sr-may-2026', salary_entry_id: 'je-different-amount', avgifter_entry_id: null, vacation_entry_id: null }],
    )

    const suggestions = await findMatchSuggestionsBulk(supabase as never, COMPANY, [
      {
        id: 'skv-1',
        transaktionsdatum: '2026-06-12',
        transaktionstext: 'Arbetsgivardeklaration 202605',
        belopp_skatteverket: -5000,
        journal_entry_id: null,
      },
    ])

    expect(suggestions.size).toBe(0)
  })
})

// ──────────────────────────────────────────────────────────────────────
// AGI period boost in findMatchCandidates
// ──────────────────────────────────────────────────────────────────────

function txRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'skv-tx-1',
    company_id: COMPANY,
    transaktionsdatum: '2026-06-12',
    belopp_skatteverket: -12345,
    journal_entry_id: null,
    transaktionstext: 'Arbetsgivardeklaration 202605',
    status: 'booked',
    ...overrides,
  }
}

describe('findMatchCandidates: AGI period boost', () => {
  it('moves the AGI-linked entry to position 0 even when a closer-by-date entry exists', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: txRow() })
    enqueueLedger(
      supabase,
      enqueue,
      ledgerEntries([
        // closer to SKV date but unrelated
        lineRow({ entryId: 'je-close', credit: 12345, entryDate: '2026-06-12' }),
        // further from SKV date but AGI-linked
        lineRow({ entryId: 'je-agi', credit: 12345, entryDate: '2026-06-05' }),
      ]),
    )
    enqueue({
      data: [
        { period_year: 2026, period_month: 5, salary_run_id: 'sr-may-2026' },
      ],
    })
    enqueue({
      data: [
        {
          id: 'sr-may-2026',
          salary_entry_id: null,
          avgifter_entry_id: 'je-agi',
          vacation_entry_id: null,
        },
      ],
    })

    const result = await findMatchCandidates(supabase as never, COMPANY, 'skv-tx-1')
    expect(result.candidates.map(c => c.journal_entry_id)).toEqual([
      'je-agi',
      'je-close',
    ])
    expect(result.candidates[0].matched_via_agi_period).toBe(true)
    expect(result.candidates[1].matched_via_agi_period).toBe(false)
  })
})

describe('findMatchSuggestionsBulk: an earlier open verifikat of the same amount', () => {
  const skv = (id: string, date: string, text: string, belopp = -5000) => ({
    id,
    transaktionsdatum: date,
    transaktionstext: text,
    belopp_skatteverket: belopp,
    journal_entry_id: null,
  })
  const moms = (entryId: string, entryDate: string, description: string, credit = 5000) =>
    lineRow({ entryId, credit, entryDate, description })
  const propose = async (rows: ReturnType<typeof skv>[], entries: ReturnType<typeof lineRow>[], agi: unknown[] = [], runs: unknown[] = []) => {
    const out = await findMatchSuggestionsBulk(books(entries, agi, runs) as never, COMPANY, rows)
    return Object.fromEntries([...out].map(([id, s]) => [id, s.journal_entry_id]))
  }
  const MARCH = moms('v-march', '2026-03-31', 'Moms mars')
  const APRIL = moms('v-april', '2026-04-30', 'Moms april')

  it.each(['Moms mars 2026', 'Avdragen skatt mars 2026', 'Debiterad preliminärskatt'])(
    'does not propose the next month\'s verifikat for "%s" while the earlier one is open',
    async (text) => {
      expect(await propose([skv('may', '2026-05-12', text)], [MARCH, APRIL])).toEqual({})
    },
  )

  it('withholds the months after it too: one shifted month shifts the next', async () => {
    const rows = [skv('may', '2026-05-12', 'Moms mars 2026'), skv('june', '2026-06-12', 'Moms april 2026')]
    expect(await propose(rows, [MARCH, APRIL, moms('v-may', '2026-05-31', 'Moms maj')])).toEqual({})
  })

  it('does not withhold the months after a verifikat dated on the draw itself', async () => {
    const tax = (id: string, date: string, month: string) => skv(id, date, `Avdragen skatt ${month} 2026`)
    const rows = [tax('may', '2026-05-12', 'april'), tax('june', '2026-06-12', 'maj')]
    const entries = [moms('v-left', '2026-04-12', 'Skatt'), moms('v-may', '2026-05-12', 'Skatt'), moms('v-june', '2026-06-12', 'Skatt')]
    expect(await propose(rows, entries)).toEqual({ june: 'v-june' })
  })

  it('a verifikat dated on the draw stands while the earlier one fits another open row, or the row is moms', async () => {
    const tax = (id: string, date: string, month: string) => skv(id, date, `Avdragen skatt ${month} 2026`)
    const own = moms('v-own', '2026-05-12', 'Skatt')
    const twoForApril = [moms('v-a', '2026-04-12', 'Skatt'), moms('v-b', '2026-04-14', 'Skatt')]
    const rows = [tax('april', '2026-04-12', 'mars'), tax('may', '2026-05-12', 'april')]
    expect(await propose(rows, [...twoForApril, own])).toEqual({ may: 'v-own' })
    expect(await propose([skv('may', '2026-05-12', 'Moms mars 2026')], [twoForApril[0], own])).toEqual({ may: 'v-own' })
  })

  it('a verifikat that names the row\'s moms period stands, unless an earlier one names it too', async () => {
    const row = skv('may', '2026-05-12', 'Moms mars 2026')
    const named = moms('v-named', '2026-04-30', 'Moms mars 2026')
    expect(await propose([row], [moms('v-other', '2026-03-31', 'Moms'), named])).toEqual({ may: 'v-named' })
    expect(await propose([row], [moms('v-other', '2026-03-31', 'Moms mars 2026'), named])).toEqual({})
  })

  it('near the row too, a verifikat that names another declaration does not pass over the row\'s own', async () => {
    const entries = [moms('v-own', '2026-03-31', 'Moms mars 2026'), moms('v-near', '2026-05-10', 'Moms april 2026')]
    expect(await propose([skv('may', '2026-05-12', 'Moms mars 2026')], entries)).toEqual({})
  })

  it('that holds also when the row\'s own verifikat fits another open row', async () => {
    const rows = [skv('april', '2026-04-12', 'Moms febr 2026'), skv('may', '2026-05-12', 'Moms mars 2026')]
    const entries = [
      moms('v-mars', '2026-03-31', 'Moms mars 2026'),
      moms('v-febr', '2026-04-05', 'Moms febr 2026'),
      moms('v-near', '2026-05-10', 'Moms april 2026'),
    ]
    expect(await propose(rows, entries)).not.toHaveProperty('may')
  })

  it('sees the earlier verifikat when tax and fee are lines of one verifikat a month', async () => {
    const salary = (entryId: string, entryDate: string) => [2000, 3000].map((credit) => lineRow({ entryId, credit, entryDate, description: 'Lön' }))
    const rows = [skv('tax', '2026-04-13', 'Avdragen skatt mars 2026', -2000), skv('fee', '2026-04-13', 'Arbetsgivaravgift mars 2026', -3000)]
    const proposed = await propose(rows, [...salary('v-march', '2026-03-25'), ...salary('v-april', '2026-04-25')])
    expect(Object.values(proposed)).not.toContain('v-april')
  })

  it('reads a quarter by its last month, and the text of a verifikat booked here', async () => {
    const quarter = skv('may', '2026-05-12', 'Moms jan 2026 - mars 2026')
    expect(await propose([quarter], [moms('v-own', '2026-03-31', 'Moms mars 2026'), moms('v-next', '2026-04-30', 'Skatt')])).toEqual({})
    const here = [moms('v-febr', '2026-03-31', 'Skattekonto: Moms febr 2026'), moms('v-mars', '2026-04-30', 'Skattekonto: Moms mars 2026')]
    expect(await propose([skv('may', '2026-05-12', 'Moms mars 2026')], here)).toEqual({ may: 'v-mars' })
  })

  it('a group of two declarations is held back by a verifikat that names one of them', async () => {
    const rows = [skv('tax', '2026-05-12', 'Avdragen skatt april 2026', -2000), skv('vat', '2026-05-12', 'Moms mars 2026', -3000)]
    expect(await propose(rows, [moms('v-own', '2026-04-02', 'Moms mars 2026'), moms('v-next', '2026-05-04', 'Skatt')])).toEqual({})
  })

  it('an earlier verifikat whose whole movement is another amount is no rival', async () => {
    const twoLines = [lineRow({ entryId: 'v-other', credit: 5000, entryDate: '2026-04-12' }), lineRow({ entryId: 'v-other', credit: 700, entryDate: '2026-04-12' })]
    const own = moms('v-own', '2026-05-12', 'Skatt')
    expect(await propose([skv('may', '2026-05-12', 'Avdragen skatt april 2026')], [...twoLines, own])).toEqual({ may: 'v-own' })
  })

  it('keeps the proposals when every earlier verifikat has its own row', async () => {
    const rows = [skv('april', '2026-04-12', 'Moms feb 2026'), skv('may', '2026-05-12', 'Moms mars 2026')]
    expect(await propose(rows, [MARCH, APRIL])).toEqual({ april: 'v-march', may: 'v-april' })
  })

  it('withholds a combined proposal the same way', async () => {
    const rows = [skv('tax', '2026-05-12', 'Skatt', -2000), skv('fee', '2026-05-12', 'Avgift', -3000)]
    expect(await propose(rows, [APRIL])).toEqual({ tax: 'v-april', fee: 'v-april' })
    expect(await propose(rows, [MARCH, APRIL])).toEqual({})
  })

  it.each([
    ['another amount', moms('v-other', '2026-03-31', 'Moms mars', 4999)],
    ['the opposite side', lineRow({ entryId: 'v-other', debit: 5000, entryDate: '2026-03-31' })],
    ['the ingående balans', lineRow({ entryId: 'v-other', credit: 5000, entryDate: '2026-03-31', source: 'opening_balance' })],
    ['a verifikat that names another declaration', moms('v-other', '2026-03-31', 'Moms febr 2026')],
    ['dated before the month the row names', moms('v-other', '2026-02-28', 'Moms februari')],
  ])('is no rival: %s', async (_why, other) => {
    expect(await propose([skv('may', '2026-05-12', 'Moms mars 2026')], [other, APRIL])).toEqual({ may: 'v-april' })
  })

  it('reaches 62 days back for a row that names no month, and lets a verifikat of its own days stand', async () => {
    const row = skv('may', '2026-05-12', 'Debiterad preliminärskatt')
    const at = (date: string) => propose([row], [moms('v-other', date, 'Skatt'), APRIL])
    expect(await at('2026-03-11')).toEqual({})
    expect(await at('2026-03-10')).toEqual({ may: 'v-april' })
    expect(await propose([row], [MARCH, moms('v-own', '2026-05-09', 'Skatt')])).toEqual({ may: 'v-own' })
  })

  it('proposes the verifikat that names the row\'s month, or that its salary run booked', async () => {
    const row = skv('may', '2026-05-12', 'Avdragen skatt april 2026')
    const older = moms('v-older', '2026-04-12', 'Avdragen skatt')
    const named = moms('v-named', '2026-05-11', 'Avdragen skatt april 2026')
    expect(await propose([row], [older, named])).toEqual({ may: 'v-named' })
    expect(
      await propose(
        [row],
        [older, moms('v-run', '2026-05-11', 'Lön')],
        [{ period_year: 2026, period_month: 4, salary_run_id: 'run' }],
        [{ id: 'run', salary_entry_id: 'v-run', avgifter_entry_id: null, vacation_entry_id: null }],
      ),
    ).toEqual({ may: 'v-run' })
  })
})

describe('findMatchSuggestionsBulk: a failed AGI read proposes nothing', () => {
  const TIMEOUT = { message: 'canceling statement due to statement timeout', code: '57014' }

  it('gives no suggestion when the AGI declarations cannot be read, instead of matching on amount alone', async () => {
    const supabase = createTableMockSupabase({
      'rpc:get_entries_with_account_lines': ledgerAnswer(ledgerEntries([lineRow({ entryId: 'je-unique', credit: 9999, entryDate: '2026-06-12' })])),
      agi_declarations: { data: null, error: TIMEOUT },
      salary_runs: { data: [] },
    }).supabase

    const suggestions = await findMatchSuggestionsBulk(supabase as never, COMPANY, [
      {
        id: 'skv-1',
        transaktionsdatum: '2026-06-12',
        transaktionstext: 'Arbetsgivardeklaration 202605',
        belopp_skatteverket: -9999,
        journal_entry_id: null,
      },
    ])

    expect(suggestions.size).toBe(0)
  })

  it('gives no suggestion when the salary runs cannot be read', async () => {
    const supabase = createTableMockSupabase({
      'rpc:get_entries_with_account_lines': ledgerAnswer(ledgerEntries([lineRow({ entryId: 'je-unique', credit: 9999, entryDate: '2026-06-12' })])),
      agi_declarations: { data: [{ period_year: 2026, period_month: 5, salary_run_id: 'sr-may-2026' }] },
      salary_runs: { data: null, error: TIMEOUT },
    }).supabase

    const suggestions = await findMatchSuggestionsBulk(supabase as never, COMPANY, [
      {
        id: 'skv-1',
        transaktionsdatum: '2026-06-12',
        transaktionstext: 'Arbetsgivardeklaration 202605',
        belopp_skatteverket: -9999,
        journal_entry_id: null,
      },
    ])

    expect(suggestions.size).toBe(0)
  })
})
