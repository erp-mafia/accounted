/**
 * gnubok_suggest_categories on a bank row a payout's clearing proposal leads:
 * the sales are already booked on the clearing account, so the categories
 * and the learned counterpart beside the proposals never offer the row as
 * revenue either (the proposals themselves: leadWithClearing).
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase, makeCategorizationTemplate, makeTransaction } from '@/tests/helpers'
import { accountProposal, type BookingProposal } from '@/lib/bookkeeping/proposal'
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

const suggest = tools.find((t) => t.name === 'gnubok_suggest_categories')!

// Texts no keyword pattern or rule knows: only the history and the learned counterpart speak.
const row = (id: string, text: string) =>
  makeTransaction({ id, amount: 512.4, description: text, original_description: text, merchant_name: null })
const tagged = (text: string, category: string) => ({
  category,
  merchant_name: null,
  description: text,
  original_description: text,
  is_booked: true,
})

const historyPayout = row('tx-history-payout', 'Zqxw Pay')
const learnedPayout = row('tx-learned-payout', 'Zqxw Shop')
const sale = row('tx-sale', 'Zqxw Kund')

const learnedSale = makeCategorizationTemplate({
  counterparty_name: 'zqxw shop',
  debit_account: '1930',
  credit_account: '3001',
  category: 'income_services',
  vat_treatment: 'standard_25',
  occurrence_count: 4,
})
const match = { template: learnedSale, confidence: 0.9, matchMethod: 'exact_normalized' } as CounterpartyTemplateMatch

const payoutProposal = (txId: string): BookingProposal => ({
  ...accountProposal({ id: `clearing:webshop-payout:${txId}`, source: 'clearing', account: '1686', label: 'Utbetalning', category: 'income_other', vat_treatment: 'exempt', amount: 512.4, confidence: 0.9 }),
  requires_review: true,
})

type Suggestion = { category: string; account: string | null; source: string }

beforeEach(() => {
  vi.clearAllMocks()
})

async function run() {
  counterparts.mockResolvedValue(new Map([['tx-learned-payout', match]]))
  proposeMock.mockResolvedValue({
    proposals: {
      'tx-history-payout': [payoutProposal('tx-history-payout')],
      'tx-learned-payout': [payoutProposal('tx-learned-payout')],
    },
    assistant_reads: {},
    direct_booking: { enabled: true },
  })
  const { supabase, enqueue } = createQueuedMockSupabase()
  enqueue({ data: [historyPayout, learnedPayout, sale], error: null }) // transactions
  enqueue({ data: [], error: null }) // mapping rules
  enqueue({
    data: [
      tagged('Zqxw Pay', 'income_services'),
      tagged('Zqxw Pay', 'income_services'),
      tagged('Zqxw Kund', 'income_services'),
      tagged('Zqxw Kund', 'income_services'),
    ],
    error: null,
  }) // categorized history
  enqueue({ data: { entity_type: 'aktiebolag' }, error: null }) // companies
  return (await suggest.execute(
    { transaction_ids: ['tx-history-payout', 'tx-learned-payout', 'tx-sale'] },
    'company-1',
    'user-1',
    supabase as never,
  )) as {
    suggestions: Record<string, Suggestion[]>
    counterparty_matches: Record<string, Record<string, unknown>>
    proposals: Record<string, Array<Record<string, unknown>>>
  }
}

describe('gnubok_suggest_categories: a payout row is never offered as sales', () => {
  it('drops the history tag that books it as sales, and keeps it on a row no payout leads', async () => {
    const out = await run()
    expect(out.suggestions['tx-history-payout']).toEqual([])
    expect(out.suggestions['tx-sale']).toEqual([expect.objectContaining({ category: 'income_services', source: 'history' })])
  })

  it('prints no learned counterpart that books it as sales: the payout leads the proposals', async () => {
    const out = await run()
    expect(out.counterparty_matches['tx-learned-payout']).toBeUndefined()
    expect(out.proposals['tx-learned-payout']).toEqual([expect.objectContaining({ source: 'clearing', account: '1686' })])
  })
})
