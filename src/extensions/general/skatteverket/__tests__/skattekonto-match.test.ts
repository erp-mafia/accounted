import { describe, it, expect, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { enqueueLedger, type Enqueue, type LedgerEntry, type LedgerMock } from './ledger-read-fixture'
import {
  findMatchCandidates,
  findMatchSuggestionsBulk,
  matchSkattekontoToEntry,
  SkattekontoMatchError,
} from '../lib/skattekonto-match'

// The company's skattekonto account (lib/skatteverket/skattekonto-account.ts):
// 1630 here, what every company resolved to before the setting existed.
// The company runs its skattekonto in the books (the default): the choice is
// read through its own module, tested in lib/skatteverket/__tests__.
vi.mock('@/lib/company/skattekonto-in-books', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/skattekonto-in-books')>()),
  readSkattekontoInBooks: async () => true,
  readSkattekontoInBooksOrDefault: async () => true,
  assertSkattekontoInBooks: async () => {},
}))
vi.mock('@/lib/skatteverket/skattekonto-account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/skatteverket/skattekonto-account')>()),
  resolveSkattekontoAccount: vi.fn(async () => '1630'),
}))

const COMPANY = 'company-1'
const TX_ID = 'skv-tx-1'

function txRow(overrides: Record<string, unknown> = {}) {
  return {
    id: TX_ID,
    company_id: COMPANY,
    transaktionsdatum: '2026-03-17',
    belopp_skatteverket: 5000,
    journal_entry_id: null,
    transaktionstext: 'Inbetalning bokförd',
    status: 'booked',
    ...overrides,
  }
}

function lineRow(opts: {
  entryId: string
  debit?: number
  credit?: number
  voucherNumber?: number | null
  entryDate?: string
  description?: string
  status?: 'draft' | 'posted' | 'reversed'
}) {
  return {
    debit_amount: opts.debit ?? 0,
    credit_amount: opts.credit ?? 0,
    journal_entries: {
      id: opts.entryId,
      voucher_number: opts.voucherNumber ?? 12,
      voucher_series: 'A',
      entry_date: opts.entryDate ?? '2026-03-16',
      description: opts.description ?? 'Test verifikat',
      status: opts.status ?? 'posted',
      company_id: COMPANY,
    },
  }
}

/** The ledger read's answer: the verifikat `rows` are lines of, each with those lines on 1630. */
function enqueueLines(
  supabase: LedgerMock,
  enqueue: Enqueue,
  rows: ReturnType<typeof lineRow>[],
  answers: Parameters<typeof enqueueLedger>[3] = {},
) {
  const entries = new Map<string, LedgerEntry>()
  for (const { debit_amount, credit_amount, journal_entries: e } of rows) {
    const entry = entries.get(e.id) ?? {
      id: e.id,
      voucher: e.voucher_number,
      date: e.entry_date,
      description: e.description,
      lines: [],
    }
    entry.lines.push(['1630', debit_amount, credit_amount])
    entries.set(e.id, entry)
  }
  enqueueLedger(supabase, enqueue, [...entries.values()], answers)
}

// ──────────────────────────────────────────────────────────────────────
// findMatchCandidates
// ──────────────────────────────────────────────────────────────────────

describe('findMatchCandidates', () => {
  it('returns candidate verifikat that debits 1630 with matching amount (positive SKV → looks for debit on 1630)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: txRow() })
    enqueueLines(supabase, enqueue, [lineRow({ entryId: 'je-1', debit: 5000, credit: 0 })])

    const result = await findMatchCandidates(supabase as never, COMPANY, TX_ID)
    expect(result.candidates).toHaveLength(1)
    expect(result.candidates[0]).toMatchObject({
      journal_entry_id: 'je-1',
      matched_amount: 5000,
      matched_side: 'debit',
    })
  })

  it('uses credit 1630 lookup when SKV amount is negative (money leaving skattekontot)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: txRow({ belopp_skatteverket: -8333, transaktionstext: 'Debiterad F-skatt' }) })
    enqueueLines(supabase, enqueue, [lineRow({ entryId: 'je-7', debit: 0, credit: 8333 })])

    const result = await findMatchCandidates(supabase as never, COMPANY, TX_ID)
    expect(result.candidates).toHaveLength(1)
    expect(result.candidates[0].matched_side).toBe('credit')
    expect(result.candidates[0].matched_amount).toBe(8333)
  })

  it('throws TRANSACTION_NOT_FOUND when the SKV row does not exist', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null })

    await expect(findMatchCandidates(supabase as never, COMPANY, TX_ID)).rejects.toMatchObject({
      code: 'TRANSACTION_NOT_FOUND',
    })
  })

  it('refuses a Kronofogden-only row: it is no Skatteverket event, so there is no candidate to look for', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: txRow({ status: 'kronofogden', belopp_skatteverket: 0, belopp_kronofogden: 800 }) })

    await expect(findMatchCandidates(supabase as never, COMPANY, TX_ID)).rejects.toMatchObject({
      code: 'INVALID_CANDIDATE',
      message: 'Händelsen hör till Kronofogden, inte till Skatteverket, och hanteras inte här.',
    })
    expect(supabase.from).toHaveBeenCalledTimes(1)
  })

  it('throws ALREADY_BOOKED when the SKV row is already linked', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: txRow({ journal_entry_id: 'je-existing' }) })

    await expect(findMatchCandidates(supabase as never, COMPANY, TX_ID)).rejects.toMatchObject({
      code: 'ALREADY_BOOKED',
    })
  })

  it('filters out entries already linked to another SKV row', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: txRow() })
    enqueueLines(supabase, enqueue, [
      lineRow({ entryId: 'je-1', debit: 5000, credit: 0 }),
      lineRow({ entryId: 'je-2', debit: 5000, credit: 0 }),
    ], { linked: { data: [{ journal_entry_id: 'je-1' }] } })

    const result = await findMatchCandidates(supabase as never, COMPANY, TX_ID)
    expect(result.candidates.map(c => c.journal_entry_id)).toEqual(['je-2'])
  })

  it('returns an empty list when no candidate lines match', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: txRow() })
    enqueue({ data: [] }) // no candidate lines

    const result = await findMatchCandidates(supabase as never, COMPANY, TX_ID)
    expect(result.candidates).toEqual([])
  })

  it('throws a SkattekontoMatchError (not a plain Error) so callers can switch on code', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: txRow({ journal_entry_id: 'je-existing' }) })

    await expect(findMatchCandidates(supabase as never, COMPANY, TX_ID)).rejects.toBeInstanceOf(
      SkattekontoMatchError,
    )
  })

  it('orders candidates by date proximity to the SKV row', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: txRow({ transaktionsdatum: '2026-03-17' }) })
    enqueueLines(supabase, enqueue, [
      lineRow({ entryId: 'je-far', debit: 5000, entryDate: '2026-03-08' }), // 9 days
      lineRow({ entryId: 'je-close', debit: 5000, entryDate: '2026-03-16' }), // 1 day
      lineRow({ entryId: 'je-mid', debit: 5000, entryDate: '2026-03-12' }), // 5 days
    ])

    const result = await findMatchCandidates(supabase as never, COMPANY, TX_ID)
    expect(result.candidates.map(c => c.journal_entry_id)).toEqual([
      'je-close',
      'je-mid',
      'je-far',
    ])
  })
})

// ──────────────────────────────────────────────────────────────────────
// matchSkattekontoToEntry
// ──────────────────────────────────────────────────────────────────────

describe('matchSkattekontoToEntry', () => {
  it('writes the journal_entry_id when the candidate has a valid 1630 line', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: txRow() })
    enqueue({
      data: {
        id: 'je-1',
        status: 'posted',
        lines: [
          { account_number: '1630', debit_amount: 5000, credit_amount: 0 },
          { account_number: '1930', debit_amount: 0, credit_amount: 5000 },
        ],
      },
    })
    enqueue({ data: null }) // not already linked
    enqueue({ data: null }) // update result

    await expect(
      matchSkattekontoToEntry(supabase as never, COMPANY, TX_ID, 'je-1'),
    ).resolves.toBeUndefined()
  })

  it('refuses to link when the rows already on the verifikat cannot be read (accounted#58)', async () => {
    // Read as "none linked", a verifikat another row already explains would
    // settle this row too and take a second link.
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: txRow() })
    enqueue({
      data: {
        id: 'je-1',
        status: 'posted',
        lines: [{ account_number: '1630', debit_amount: 5000, credit_amount: 0 }],
      },
    })
    enqueue({ data: null, error: { message: 'canceling statement due to statement timeout' } })

    await expect(matchSkattekontoToEntry(supabase as never, COMPANY, TX_ID, 'je-1')).rejects.toThrow(
      /redan är kopplade till verifikatet/,
    )
    expect(findCalls('skattekonto_transactions', 'update')).toHaveLength(0)
  })

  it('throws TRANSACTION_NOT_FOUND when the SKV row is missing', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null })

    await expect(
      matchSkattekontoToEntry(supabase as never, COMPANY, TX_ID, 'je-1'),
    ).rejects.toMatchObject({ code: 'TRANSACTION_NOT_FOUND' })
  })

  it('throws ALREADY_BOOKED when the SKV row already has a journal_entry_id', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: txRow({ journal_entry_id: 'je-other' }) })

    await expect(
      matchSkattekontoToEntry(supabase as never, COMPANY, TX_ID, 'je-1'),
    ).rejects.toMatchObject({ code: 'ALREADY_BOOKED' })
  })

  it('refuses to link a Kronofogden-only row before touching the candidate entry', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: txRow({ status: 'kronofogden', belopp_skatteverket: 0, belopp_kronofogden: 800 }) })

    await expect(
      matchSkattekontoToEntry(supabase as never, COMPANY, TX_ID, 'je-1'),
    ).rejects.toMatchObject({ code: 'INVALID_CANDIDATE' })
    expect(supabase.from).toHaveBeenCalledTimes(1)
    expect(supabase.from).toHaveBeenCalledWith('skattekonto_transactions')
  })

  it('throws ROW_IGNORED for an ignored row before touching the candidate entry', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: txRow({ is_ignored: true }) })

    await expect(
      matchSkattekontoToEntry(supabase as never, COMPANY, TX_ID, 'je-1'),
    ).rejects.toMatchObject({
      code: 'ROW_IGNORED',
      message: 'Transaktionen är ignorerad. Återställ den innan du bokför.',
    })
    // Only the tx fetch ran: the guard fires before the journal_entries read
    // and before any update.
    expect(supabase.from).toHaveBeenCalledTimes(1)
    expect(supabase.from).toHaveBeenCalledWith('skattekonto_transactions')
  })

  it('throws ENTRY_NOT_FOUND when the candidate verifikat does not exist', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: txRow() })
    enqueue({ data: null })

    await expect(
      matchSkattekontoToEntry(supabase as never, COMPANY, TX_ID, 'je-missing'),
    ).rejects.toMatchObject({ code: 'ENTRY_NOT_FOUND' })
  })

  it('throws INVALID_CANDIDATE when the verifikat has no 1630 line matching amount + side', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: txRow() }) // expects debit 5000 on 1630
    enqueue({
      data: {
        id: 'je-1',
        status: 'posted',
        lines: [
          // Wrong side: credit 5000 on 1630 (doesn't match a positive SKV)
          { account_number: '1630', debit_amount: 0, credit_amount: 5000 },
        ],
      },
    })

    await expect(
      matchSkattekontoToEntry(supabase as never, COMPANY, TX_ID, 'je-1'),
    ).rejects.toMatchObject({ code: 'INVALID_CANDIDATE' })
  })

  it('throws INVALID_CANDIDATE when the verifikat is reversed (makulerat)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: txRow() })
    enqueue({
      data: {
        id: 'je-1',
        status: 'reversed',
        lines: [{ account_number: '1630', debit_amount: 5000, credit_amount: 0 }],
      },
    })

    await expect(
      matchSkattekontoToEntry(supabase as never, COMPANY, TX_ID, 'je-1'),
    ).rejects.toMatchObject({ code: 'INVALID_CANDIDATE' })
  })

  it('throws ENTRY_ALREADY_LINKED when another SKV row is already linked to this verifikat', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: txRow() })
    enqueue({
      data: {
        id: 'je-1',
        status: 'posted',
        lines: [{ account_number: '1630', debit_amount: 5000, credit_amount: 0 }],
      },
    })
    enqueue({ data: { id: 'skv-other' } }) // already linked

    await expect(
      matchSkattekontoToEntry(supabase as never, COMPANY, TX_ID, 'je-1'),
    ).rejects.toMatchObject({ code: 'ENTRY_ALREADY_LINKED' })
  })
})

// ──────────────────────────────────────────────────────────────────────
// findMatchSuggestionsBulk
// ──────────────────────────────────────────────────────────────────────

describe('findMatchSuggestionsBulk', () => {
  it('returns a suggestion only when exactly one candidate matches per row', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueLines(supabase, enqueue, [
      lineRow({ entryId: 'je-unique', debit: 5000, entryDate: '2026-03-16' }),
      // unrelated different-amount line that should not match
      lineRow({ entryId: 'je-other', debit: 9999, entryDate: '2026-03-16' }),
    ])

    const suggestions = await findMatchSuggestionsBulk(supabase as never, COMPANY, [
      {
        id: 'skv-1',
        transaktionsdatum: '2026-03-17',
        belopp_skatteverket: 5000,
        journal_entry_id: null,
      },
    ])

    expect(suggestions.size).toBe(1)
    expect(suggestions.get('skv-1')).toMatchObject({ journal_entry_id: 'je-unique' })
  })

  it('proposes nothing when the rows already linked to the candidates cannot be read (accounted#58)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueLines(supabase, enqueue, [lineRow({ entryId: 'je-unique', debit: 5000, entryDate: '2026-03-16' })], {
      linked: { error: { message: 'canceling statement due to statement timeout' } },
    })

    const suggestions = await findMatchSuggestionsBulk(supabase as never, COMPANY, [
      { id: 'skv-1', transaktionsdatum: '2026-03-17', belopp_skatteverket: 5000, journal_entry_id: null },
    ])
    expect(suggestions.size).toBe(0)
  })

  it('returns no suggestion when there are TWO candidates (ambiguous)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueLines(supabase, enqueue, [
      lineRow({ entryId: 'je-a', debit: 5000, entryDate: '2026-03-15' }),
      lineRow({ entryId: 'je-b', debit: 5000, entryDate: '2026-03-16' }),
    ])

    const suggestions = await findMatchSuggestionsBulk(supabase as never, COMPANY, [
      {
        id: 'skv-1',
        transaktionsdatum: '2026-03-17',
        belopp_skatteverket: 5000,
        journal_entry_id: null,
      },
    ])
    expect(suggestions.size).toBe(0)
  })

  it('returns no suggestion when zero candidates match', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [] })

    const suggestions = await findMatchSuggestionsBulk(supabase as never, COMPANY, [
      {
        id: 'skv-1',
        transaktionsdatum: '2026-03-17',
        belopp_skatteverket: 5000,
        journal_entry_id: null,
      },
    ])
    expect(suggestions.size).toBe(0)
  })

  it('skips rows that are already linked to a verifikat', async () => {
    // already-linked rows shouldn't even reach the candidate query: but
    // verify by passing no other unmatched rows; the queue stays empty.
    const { supabase } = createQueuedMockSupabase()

    const suggestions = await findMatchSuggestionsBulk(supabase as never, COMPANY, [
      {
        id: 'skv-1',
        transaktionsdatum: '2026-03-17',
        belopp_skatteverket: 5000,
        journal_entry_id: 'je-existing',
      },
    ])
    expect(suggestions.size).toBe(0)
  })

  it('skips candidates whose entry_date is outside the per-row ±14 day window', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueLines(supabase, enqueue, [
      // 20 days before the SKV row: too far
      lineRow({ entryId: 'je-far', debit: 5000, entryDate: '2026-02-25' }),
    ])

    const suggestions = await findMatchSuggestionsBulk(supabase as never, COMPANY, [
      {
        id: 'skv-1',
        transaktionsdatum: '2026-03-17',
        belopp_skatteverket: 5000,
        journal_entry_id: null,
      },
    ])
    expect(suggestions.size).toBe(0)
  })

  it('excludes entries that are already linked to a different SKV row', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueLines(supabase, enqueue, [lineRow({ entryId: 'je-linked', debit: 5000, entryDate: '2026-03-16' })
    ], { linked: { data: [{ journal_entry_id: 'je-linked' }] } })

    const suggestions = await findMatchSuggestionsBulk(supabase as never, COMPANY, [
      {
        id: 'skv-1',
        transaktionsdatum: '2026-03-17',
        belopp_skatteverket: 5000,
        journal_entry_id: null,
      },
    ])
    expect(suggestions.size).toBe(0)
  })

  it('respects sign convention per row: negative SKV needs a credit on 1630', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueLines(supabase, enqueue, [
      // Debit-side line: wrong side for a -8333 SKV row
      lineRow({ entryId: 'je-wrong-side', debit: 8333, entryDate: '2026-03-16' }),
    ])

    const suggestions = await findMatchSuggestionsBulk(supabase as never, COMPANY, [
      {
        id: 'skv-1',
        transaktionsdatum: '2026-03-17',
        belopp_skatteverket: -8333,
        journal_entry_id: null,
      },
    ])
    expect(suggestions.size).toBe(0)
  })

  it('returns empty map immediately when no unmatched rows are provided', async () => {
    // No queue interaction expected: function should short-circuit.
    const { supabase } = createQueuedMockSupabase()
    const fromSpy = vi.spyOn(supabase, 'from')

    const suggestions = await findMatchSuggestionsBulk(supabase as never, COMPANY, [])

    expect(suggestions.size).toBe(0)
    expect(fromSpy).not.toHaveBeenCalled()
  })
})

// A read that fails (a statement timeout) is no answer about the row or the
// verifikat: the candidate list and the match throw the database error and
// write nothing, never TRANSACTION_NOT_FOUND / ENTRY_NOT_FOUND (a 404 to the
// page). An id that is no uuid (22P02) still answers not found.
describe('skattekonto match: a failed read is not "not found"', () => {
  const timeout = { code: '57014', message: 'canceling statement due to statement timeout' }

  it('findMatchCandidates: a failed row read throws the read error', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: timeout })
    const failed = findMatchCandidates(supabase as never, COMPANY, TX_ID)
    await expect(failed).rejects.toMatchObject({ code: '57014' })
    await expect(failed).rejects.not.toBeInstanceOf(SkattekontoMatchError)
  })

  it('matchSkattekontoToEntry: a failed row read throws the read error and writes nothing', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: null, error: timeout })
    const failed = matchSkattekontoToEntry(supabase as never, COMPANY, TX_ID, 'je-1')
    await expect(failed).rejects.toMatchObject({ code: '57014' })
    await expect(failed).rejects.not.toBeInstanceOf(SkattekontoMatchError)
    expect(findCalls('skattekonto_transactions', 'update')).toHaveLength(0)
  })

  it('matchSkattekontoToEntry: a failed verifikat read throws the read error and writes nothing', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: txRow() })
    enqueue({ data: null, error: timeout })
    const failed = matchSkattekontoToEntry(supabase as never, COMPANY, TX_ID, 'je-1')
    await expect(failed).rejects.toMatchObject({ code: '57014' })
    await expect(failed).rejects.not.toBeInstanceOf(SkattekontoMatchError)
    expect(findCalls('skattekonto_transactions', 'update')).toHaveLength(0)
  })

  it('an id that is no uuid still answers not found', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: null, error: { code: '22P02', message: 'invalid input syntax for type uuid' } })
    await expect(findMatchCandidates(supabase as never, COMPANY, 'nope')).rejects.toMatchObject({ code: 'TRANSACTION_NOT_FOUND' })
  })
})
