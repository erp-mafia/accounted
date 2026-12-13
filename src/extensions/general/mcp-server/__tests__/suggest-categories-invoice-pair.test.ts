/**
 * gnubok_suggest_categories on the payment of a counterparty learned from its
 * invoices' own verifikat (D 5410 / K 2440, 25 % moms). The cost account with
 * moms was the first proposal and its categorize_args: booked by an agent, the
 * purchase and its ingående moms were in the books twice.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase, makeCategorizationTemplate, makeTransaction } from '@/tests/helpers'
import type { CounterpartyTemplateMatch } from '@/lib/bookkeeping/counterparty-templates'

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
import { buildCounterpartySuggestion } from '@/lib/transactions/category-suggestions'

const suggest = tools.find((t) => t.name === 'gnubok_suggest_categories')!

const registered = makeCategorizationTemplate({
  counterparty_name: 'zqxw vrpt',
  debit_account: '5410',
  credit_account: '2440',
  category: 'expense_equipment',
  vat_treatment: 'standard_25',
  vat_account: '2641',
  occurrence_count: 12,
  source: 'sie_import',
})
const row = (id: string, amount: number) =>
  makeTransaction({ id, amount, description: 'Zqxw Vrpt', original_description: 'Zqxw Vrpt', merchant_name: null })
const paid = row('tx-paid', -1250)
const refunded = row('tx-refunded', 1250)
const match = { template: registered, confidence: 0.95, matchMethod: 'exact_normalized' } as CounterpartyTemplateMatch

beforeEach(() => {
  vi.clearAllMocks()
})

describe('gnubok_suggest_categories: a counterparty whose invoices are learned', () => {
  it('offers the payable and no moms, and names the cost account nowhere', async () => {
    counterparts.mockResolvedValue(new Map([['tx-paid', match], ['tx-refunded', match]]))
    proposeMock.mockResolvedValue({
      proposals: {
        'tx-paid': [buildCounterpartySuggestion(registered, 0.95, { amount: -1250 })],
        'tx-refunded': [buildCounterpartySuggestion(registered, 0.95, { amount: 1250, directionMismatch: true })],
      },
      assistant_reads: {},
      direct_booking: { enabled: true },
    })
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: [paid, refunded], error: null }) // transactions
    enqueue({ data: [], error: null }) // mapping rules
    enqueue({ data: [], error: null }) // categorized history
    enqueue({ data: { entity_type: 'aktiebolag' }, error: null }) // companies
    const out = JSON.parse(
      JSON.stringify(await suggest.execute({ transaction_ids: ['tx-paid', 'tx-refunded'] }, 'company-1', 'user-1', supabase as never)),
    ) as {
      counterparty_matches: Record<string, Record<string, unknown>>
      proposals: Record<string, Array<Record<string, unknown>>>
    }

    expect(out.proposals['tx-paid'][0]).toMatchObject({
      source: 'counterparty',
      account: '2440',
      vat_treatment: 'exempt',
      books_without_review: false,
      categorize_args: { category: 'expense_other', account_override: '2440', vat_treatment: 'exempt' },
    })
    expect(out.proposals['tx-paid'][0].why).toContain('2440')
    expect(out.counterparty_matches['tx-paid']).toMatchObject({ debit_account: '2440', credit_account: '1930', category: 'expense_other' })
    expect(out.counterparty_matches['tx-paid']).not.toHaveProperty('direction_mismatch')
    expect(out.counterparty_matches['tx-refunded']).toMatchObject({
      debit_account: '1930',
      credit_account: '2440',
      category: 'income_other',
      direction_mismatch: true,
    })
    expect(out.proposals['tx-refunded'][0]).toMatchObject({ account: '2440', direction_mismatch: true, books_without_review: false })
    expect(JSON.stringify([out.proposals, out.counterparty_matches])).not.toContain('5410')
  })
})
