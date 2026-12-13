import { describe, it, expect, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { enqueueLedger, type Enqueue, type LedgerEntry, type LedgerMock } from './ledger-read-fixture'
import { findMatchSuggestionsBulk } from '../lib/skattekonto-match'

// The company's skattekonto account (lib/skatteverket/skattekonto-account.ts):
// 1630 here, what every company resolved to before the setting existed.
vi.mock('@/lib/skatteverket/skattekonto-account', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/skatteverket/skattekonto-account')>()),
  resolveSkattekontoAccount: vi.fn(async () => '1630'),
}))

const COMPANY = 'company-1'

function lineRow(opts: {
  entryId: string
  debit?: number
  credit?: number
  entryDate?: string
  voucherNumber?: number
}) {
  return {
    debit_amount: opts.debit ?? 0,
    credit_amount: opts.credit ?? 0,
    journal_entries: {
      id: opts.entryId,
      voucher_number: opts.voucherNumber ?? 1,
      voucher_series: 'A',
      entry_date: opts.entryDate ?? '2026-08-11',
      description: `Verifikat ${opts.entryId}`,
      status: 'posted' as const,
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

function row(id: string, belopp: number, datum = '2026-08-12', text = 'Inbetalning bokförd') {
  return { id, transaktionsdatum: datum, transaktionstext: text, belopp_skatteverket: belopp, journal_entry_id: null }
}

describe('findMatchSuggestionsBulk: one-to-one assignment and split-line fallback', () => {
  it('never proposes the same verifikat to two rows', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueLines(supabase, enqueue, [lineRow({ entryId: 'E1', debit: 5000 })])

    const out = await findMatchSuggestionsBulk(supabase as never, COMPANY, [
      row('r1', 5000),
      row('r2', 5000),
    ])

    expect(out.size).toBe(1)
    expect(out.get('r1')?.journal_entry_id).toBe('E1')
    expect(out.has('r2')).toBe(false)
  })

  it('assigns the nearer-dated row first when rows compete for one entry', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueLines(supabase, enqueue, [lineRow({ entryId: 'E1', debit: 5000, entryDate: '2026-08-20' })])

    const out = await findMatchSuggestionsBulk(supabase as never, COMPANY, [
      row('r-early', 5000, '2026-08-10'),
      row('r-late', 5000, '2026-08-19'),
    ])

    // Rows are assigned in date order; the earlier row claims the only candidate.
    expect(out.get('r-early')?.journal_entry_id).toBe('E1')
    expect(out.has('r-late')).toBe(false)
  })

  it('proposes an entry whose 1630 lines net to the amount when no single line does', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueLines(supabase, enqueue, [
      lineRow({ entryId: 'E2', debit: 3000 }),
      lineRow({ entryId: 'E2', debit: 2000 }),
    ])

    const out = await findMatchSuggestionsBulk(supabase as never, COMPANY, [row('r1', 5000)])

    expect(out.get('r1')).toMatchObject({
      journal_entry_id: 'E2',
      matched_via_entry_total: true,
      matched_amount: 5000,
      matched_side: 'debit',
    })
  })

  it('a single-line exact match outranks a split-line one', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueLines(supabase, enqueue, [
      lineRow({ entryId: 'E1', debit: 5000 }),
      lineRow({ entryId: 'E2', debit: 3000 }),
      lineRow({ entryId: 'E2', debit: 2000 }),
    ])

    const out = await findMatchSuggestionsBulk(supabase as never, COMPANY, [row('r1', 5000)])
    expect(out.get('r1')?.journal_entry_id).toBe('E1')
    expect(out.get('r1')?.matched_via_entry_total).toBe(false)
  })

  it('two exact candidates for one row stay ambiguous (no proposal)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueueLines(supabase, enqueue, [lineRow({ entryId: 'E1', debit: 5000 }), lineRow({ entryId: 'E2', debit: 5000 })])

    const out = await findMatchSuggestionsBulk(supabase as never, COMPANY, [row('r1', 5000)])
    expect(out.size).toBe(0)
  })

  it('a credit-side row matches credit lines only', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    // Of different days, or the two would be an imported storno pair.
    enqueueLines(supabase, enqueue, [
      lineRow({ entryId: 'E1', debit: 5447, entryDate: '2026-08-10' }),
      lineRow({ entryId: 'E2', credit: 5447, entryDate: '2026-08-11' }),
    ])

    const out = await findMatchSuggestionsBulk(supabase as never, COMPANY, [row('r1', -5447)])
    expect(out.get('r1')?.journal_entry_id).toBe('E2')
    expect(out.get('r1')?.matched_side).toBe('credit')
  })
})
