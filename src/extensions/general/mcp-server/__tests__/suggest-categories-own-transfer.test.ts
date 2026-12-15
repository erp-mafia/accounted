/**
 * gnubok_suggest_categories: a transfer between two of the company's own
 * accounts, proposed from its two open bank rows (source 'transfer',
 * lib/transactions/own-transfer.ts), reaches an agent as the app shows it:
 * its why, never bookable without a review, the arguments that book it, and
 * the other row, which is linked to the same verifikat and never booked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase, makeTransaction } from '@/tests/helpers'
import { ownTransferProposal } from '@/lib/transactions/own-transfer'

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

const sent = makeTransaction({ id: 'tx-out', date: '2026-12-03', amount: -5000, description: 'Zqxw', original_description: 'Zqxw', merchant_name: null })

beforeEach(() => {
  vi.clearAllMocks()
})

describe('gnubok_suggest_categories: a transfer read from its two bank rows', () => {
  it('names the other account and the other row, and says it is booked once', async () => {
    const transfer = ownTransferProposal(sent, { id: 'tx-in', date: '2026-12-04' }, { ledger: '1940', name: 'Sparkonto' })
    counterparts.mockResolvedValue(new Map())
    proposeMock.mockResolvedValue({ proposals: { 'tx-out': [transfer] }, assistant_reads: {}, direct_booking: { enabled: true } })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [sent], error: null }) // transactions
    enqueue({ data: [], error: null }) // mapping rules
    enqueue({ data: [], error: null }) // categorized history
    enqueue({ data: { entity_type: 'aktiebolag' }, error: null }) // companies

    const out = (await suggest.execute({ transaction_ids: ['tx-out'] }, 'company-1', 'user-1', supabase as never)) as {
      proposals: Record<string, Array<Record<string, unknown>>>
      no_signal_transaction_ids: string[]
    }

    expect(out.proposals['tx-out']).toEqual([
      {
        id: 'transfer:1940',
        source: 'transfer',
        label: 'Överföring mellan egna konton',
        why: expect.stringContaining('Samma belopp kom in på 1940 Sparkonto 2026-12-04'),
        confidence: transfer.confidence,
        books_without_review: false,
        hint: expect.stringContaining('den bokförs en gång'),
        other_row: { transaction_id: 'tx-in', date: '2026-12-04', account: '1940', account_name: 'Sparkonto', way: 'to' },
        account: '1940',
        vat_treatment: 'exempt',
        categorize_args: { category: 'expense_other', account_override: '1940', vat_treatment: 'exempt', proposal_id: 'transfer:1940' },
      },
    ])
    expect(out.no_signal_transaction_ids).toEqual([])
  })
})
