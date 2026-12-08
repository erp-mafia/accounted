/**
 * gnubok_suggest_categories: a row whose newest earlier booking of the same
 * counterparty and amount was on several lines (pension with särskild
 * löneskatt) gets that verifikat's lines, with the arguments of
 * gnubok_bulk_book_transactions that book them for this one row. Never
 * bookable by one click, never a categorize_args, after a learned
 * counterpart and ahead of the rest.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase, makeTransaction } from '@/tests/helpers'
import type { PrecedentLines } from '@/lib/transactions/booking-precedent'
import { accountProposal, type BookingProposal } from '@/lib/bookkeeping/proposal'
import { BulkBookSchema } from '@/lib/api/schemas'

const { proposeMock, counterparts } = vi.hoisted(() => ({ proposeMock: vi.fn(), counterparts: vi.fn() }))
vi.mock('@/lib/transactions/propose', () => ({
  proposeForTransactions: (...args: unknown[]) => proposeMock(...args),
}))
vi.mock('@/lib/bookkeeping/counterparty-templates', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/counterparty-templates')>()),
  findCounterpartyTemplatesBatch: counterparts,
}))
vi.mock('@/lib/transactions/salary-run-payouts', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/transactions/salary-run-payouts')>()),
  findSalaryRunPayouts: vi.fn().mockResolvedValue({ links: new Map(), without_run: new Set() }),
}))

import { tools } from '../server'

const suggest = tools.find((t) => t.name === 'gnubok_suggest_categories')!

const TX = '0d5d3c39-5d2b-4a8e-9d2e-6a1f0b2c3d4e'
const row = makeTransaction({ id: TX, amount: -14614, description: 'Livbolaget', original_description: 'Livbolaget', merchant_name: null })

const replay: PrecedentLines = {
  journal_entry_id: 'entry-nov',
  transaction_id: 'earlier-nov',
  date: '2026-11-02',
  lines: [
    { account: '7412', debit: 14614, credit: 0 },
    { account: '7533', debit: 3546, credit: 0 },
    { account: '2514', debit: 0, credit: 3546 },
    { account: '1930', debit: 0, credit: 14614 },
  ],
  bank_account: '1930',
  seen_count: 5,
}

async function run(proposals: BookingProposal[], lines: Record<string, PrecedentLines> | null = { [TX]: replay }) {
  proposeMock.mockResolvedValue({ proposals: { [TX]: proposals }, assistant_reads: {}, direct_booking: { enabled: true }, ...(lines ? { precedent_lines: lines } : {}) })
  const { supabase, enqueue } = createQueuedMockSupabase()
  enqueue({ data: [row], error: null }) // transactions
  enqueue({ data: [], error: null }) // mapping rules
  enqueue({ data: [], error: null }) // categorized history
  enqueue({ data: { entity_type: 'aktiebolag' }, error: null }) // companies
  return (await suggest.execute({ transaction_ids: [TX] }, 'company-1', 'user-1', supabase as never)) as {
    proposals: Record<string, Array<Record<string, unknown>>>
    no_signal_transaction_ids: string[]
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  counterparts.mockResolvedValue(new Map())
})

describe('gnubok_suggest_categories: an earlier verifikat on several lines', () => {
  it('asks for the lines, and answers them with the arguments that stage the booking', async () => {
    const out = await run([])

    expect(proposeMock).toHaveBeenCalledWith(expect.anything(), 'company-1', [row], { withPrecedentLines: true })
    expect(out.proposals[TX]).toEqual([
      {
        id: 'precedent_lines:entry-nov',
        source: 'precedent',
        label: 'Som förra gången: 7412, 7533, 2514',
        why: expect.stringContaining('samma motpart och samma belopp bokfördes senast 2026-11-02 på flera konton, 5 gånger med samma rader'),
        confidence: 0.69,
        books_without_review: false,
        journal_entry_id: 'entry-nov',
        lines: replay.lines,
        categorize_args: null,
        bulk_book_args: {
          tx_ids: [TX],
          entry_description: 'Livbolaget',
          manual_lines: [
            { account_number: '7412', debit_amount: 14614, credit_amount: 0 },
            { account_number: '7533', debit_amount: 3546, credit_amount: 0 },
            { account_number: '2514', debit_amount: 0, credit_amount: 3546 },
            { account_number: '1930', debit_amount: 0, credit_amount: 14614 },
          ],
        },
      },
    ])
    // A row with these lines is no longer said to have no signal.
    expect(out.no_signal_transaction_ids).toEqual([])
    // The arguments are a body gnubok_bulk_book_transactions takes as they stand.
    expect(BulkBookSchema.safeParse(out.proposals[TX][0].bulk_book_args).success).toBe(true)
  })

  it('stands after a learned counterpart and ahead of the rest', async () => {
    const counterpart: BookingProposal = {
      ...accountProposal({ id: 'counterparty:tpl-1', source: 'counterparty', account: '7412', label: 'Pension', category: 'expense_other', vat_treatment: 'exempt', amount: -14614 }),
      seen_count: 1,
    }
    const catalog = accountProposal({ id: 'insurance', source: 'catalog', account: '6310', label: 'Försäkring', category: 'expense_other', vat_treatment: 'exempt', amount: -14614 })
    const out = await run([counterpart, catalog])
    expect(out.proposals[TX].map((p) => p.id)).toEqual(['counterparty:tpl-1', 'precedent_lines:entry-nov', 'insurance'])
  })

  it('stands first when no counterpart leads', async () => {
    const catalog = accountProposal({ id: 'insurance', source: 'catalog', account: '6310', label: 'Försäkring', category: 'expense_other', vat_treatment: 'exempt', amount: -14614 })
    const out = await run([catalog])
    expect(out.proposals[TX].map((p) => p.id)).toEqual(['precedent_lines:entry-nov', 'insurance'])
  })

  it('is absent when the proposals carry no lines for the row', async () => {
    const out = await run([], null)
    expect(out.proposals[TX]).toEqual([])
    expect(out.no_signal_transaction_ids).toEqual([TX])
  })
})
