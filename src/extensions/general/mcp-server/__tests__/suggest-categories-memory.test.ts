/**
 * gnubok_suggest_categories: the account a fact in the company's saved memory
 * names (source 'memory', lib/transactions/memory-account.ts) reaches an
 * agent as the app shows it: its source and why, the facts behind it, never
 * bookable without a review, and the arguments that book it when the moms is
 * known. A row it is the only proposal for is no longer called empty.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase, makeTransaction } from '@/tests/helpers'
import { memoryProposal } from '@/lib/transactions/memory-account'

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

const perDiem = makeTransaction({ id: 'tx-1', amount: -10280.2, description: 'Zqxw P', original_description: 'Zqxw P', merchant_name: null })
const fund = makeTransaction({ id: 'tx-2', amount: -15000, description: 'Zqxw Fond', original_description: 'Zqxw Fond', merchant_name: null })

async function run(rows: ReturnType<typeof makeTransaction>[], proposals: Record<string, unknown[]>) {
  counterparts.mockResolvedValue(new Map())
  proposeMock.mockResolvedValue({ proposals, assistant_reads: {}, direct_booking: { enabled: true } })
  const { supabase, enqueue } = createQueuedMockSupabase()
  enqueue({ data: rows, error: null }) // transactions
  enqueue({ data: [], error: null }) // mapping rules
  enqueue({ data: [], error: null }) // categorized history
  enqueue({ data: { entity_type: 'aktiebolag' }, error: null }) // companies
  return (await suggest.execute({ transaction_ids: rows.map((r) => r.id) }, 'company-1', 'user-1', supabase as never)) as {
    proposals: Record<string, Array<Record<string, unknown>>>
    no_signal_transaction_ids: string[]
  }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('gnubok_suggest_categories: a saved fact\'s account', () => {
  it('names its source, why and facts, never books without a review, and books through the catalog template', async () => {
    const p = memoryProposal(perDiem, { account: '7323', account_name: 'Skattefria traktamenten, utlandet', fact_ids: ['fact-1'] }, 'aktiebolag')
    const out = await run([perDiem], { 'tx-1': [p] })

    expect(out.proposals['tx-1']).toEqual([
      expect.objectContaining({
        id: 'personnel_per_diem_abroad_taxfree',
        source: 'memory',
        why: expect.stringContaining('Bolagets sparade minne säger konto 7323'),
        books_without_review: false,
        memory_fact_ids: ['fact-1'],
        account: '7323',
        categorize_args: expect.objectContaining({ account_override: '7323' }),
      }),
    ])
    expect(out.no_signal_transaction_ids).toEqual([])
  })

  it('says the moms is unknown and leaves the arguments to the agent when no single template books the account', async () => {
    const p = memoryProposal(fund, { account: '1351', account_name: 'Andelar i noterade företag', fact_ids: ['fact-2'] }, 'aktiebolag')
    const out = await run([fund], { 'tx-2': [p] })

    expect(out.proposals['tx-2']).toEqual([
      expect.objectContaining({
        id: 'memory:1351',
        source: 'memory',
        label: 'Andelar i noterade företag',
        why: expect.stringContaining('minnet säger inte vilken moms'),
        books_without_review: false,
        memory_fact_ids: ['fact-2'],
        account: '1351',
        vat_treatment: 'unknown',
        categorize_args: null,
      }),
    ])
  })
})
