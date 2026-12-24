/**
 * gnubok_suggest_categories: the extra row of a salary, an invoice or an
 * utlägg that left the account twice (lib/worklist/paid-twice.ts) carries one
 * proposal only, which asks the user. Any booking an agent stages for it as a
 * payment counts the payment twice.
 */
import { describe, it, expect, vi } from 'vitest'
import { createQueuedMockSupabase, makeTransaction } from '@/tests/helpers'
import type { BookingProposal } from '@/lib/bookkeeping/proposal'

const cost = {
  template_id: 'premises_rent', source: 'catalog', name_sv: 'Lokalhyra', confidence: 0.9,
  debit_account: '5010', credit_account: '1930', booking: { kind: 'template' },
} as unknown as BookingProposal
vi.mock('@/lib/transactions/propose', () => ({
  proposeForTransactions: vi.fn(async () => ({
    proposals: { extra: [], own: [cost] },
    assistant_reads: {},
    direct_booking: { enabled: true },
    paid_twice: ['extra'],
  })),
}))
const learned = { template: { counterparty_name: 'Kontorsbolaget', debit_account: '5010', credit_account: '1930', category: 'expense_rent', occurrence_count: 5 }, confidence: 0.9, matchMethod: 'exact' }
vi.mock('@/lib/bookkeeping/counterparty-templates', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/counterparty-templates')>()),
  findCounterpartyTemplatesBatch: vi.fn(async () => new Map([['extra', learned], ['own', learned]])),
}))
vi.mock('@/lib/transactions/salary-run-payouts', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/transactions/salary-run-payouts')>()),
  findSalaryRunPayouts: vi.fn().mockResolvedValue({ links: new Map(), without_run: new Set() }),
}))

import { PAID_TWICE_PROPOSAL } from '@/lib/worklist/paid-twice'
import { tools as mcpTools } from '../server'

const suggest = mcpTools.find((t) => t.name === 'gnubok_suggest_categories')!

describe('gnubok_suggest_categories: a payment that left the account twice', () => {
  it('asks the user about the extra row, and names no account or category for it', async () => {
    const rows = ['extra', 'own'].map((id) => makeTransaction({ id, amount: -8000, description: 'Lokalhyra', original_description: 'Lokalhyra', merchant_name: null }))
    const mock = createQueuedMockSupabase()
    mock.enqueue({ data: rows, error: null }) // transactions
    mock.enqueue({ data: [], error: null }) // mapping rules
    mock.enqueue({ data: [], error: null }) // categorized history
    mock.enqueue({ data: { entity_type: 'aktiebolag' }, error: null }) // companies
    const result = (await suggest.execute({ transaction_ids: ['extra', 'own'] }, 'company-1', 'user-1', mock.supabase as never)) as {
      suggestions: Record<string, unknown[]>
      counterparty_matches: Record<string, unknown>
      proposals: Record<string, unknown[]>
      no_signal_transaction_ids: string[]
    }

    expect(result.proposals.extra).toEqual([PAID_TWICE_PROPOSAL])
    expect(PAID_TWICE_PROPOSAL.books_without_review).toBe(false)
    expect(`${PAID_TWICE_PROPOSAL.label} ${PAID_TWICE_PROPOSAL.why}`).not.toMatch(/\b[1-8]\d{3}\b/)
    expect(result.suggestions.extra).toEqual([])
    expect(result.counterparty_matches).not.toHaveProperty('extra')
    expect(result.no_signal_transaction_ids).toEqual([])
    // The payment's own row is proposed for as ever.
    expect(result.proposals.own).toEqual([expect.objectContaining({ account: '5010' })])
    expect(result.suggestions.own!.length).toBeGreaterThan(0)
    expect(result.counterparty_matches).toHaveProperty('own')
  })
})
