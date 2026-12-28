/**
 * proposeForTransactions and the company's saved memory (agent_memory, the
 * facts an agent is given): a fact that names one account for the row's
 * counterparty is weighed before the catalog's guess.
 *
 * The case behind it: an agent had saved that a trip's foreign per diem
 * payouts are booked on 7323. The weekly run then got the catalog's 7321
 * (domestic per diem) as the best proposal, and the company's own 7323 was
 * taken off the row because the assistant's read, which never saw the
 * memory, booked the row on 7321.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, makeCategorizationTemplate, makeTransaction } from '@/tests/helpers'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { CounterpartyTemplateMatch } from '@/lib/bookkeeping/counterparty-templates'

const { counterparts } = vi.hoisted(() => ({ counterparts: vi.fn() }))
vi.mock('@/lib/bookkeeping/counterparty-templates', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/counterparty-templates')>()),
  findCounterpartyTemplatesBatch: counterparts,
}))
vi.mock('@/lib/composition/clearing-proposals', () => ({ CLEARING_PROPOSERS: [] }))

import { proposeForTransactions } from '../propose'
import { rowProposal } from '../category-suggestions'
import { booksWithoutReview } from '../direct-booking'

const COMPANY = 'company-1'
const BANK = 'cash-bank'

/** Shaped like the saved fact: the topic first, the booking after it, the bank leg named too. */
const PER_DIEM_FACT =
  'Reseräkningar för tjänsteresan 2026-10-26–2026-11-06 (två konferenser): skattefritt utlandstraktamente 10 280,20 kr per person ' +
  '(dokument 378b16c6-0ea3-4d31-a35b-12cfc0c248b6). Beloppen betalas ut manuellt från 1930; varje utbetalning bokas 7323 D / 1930 K ' +
  'och respektive reseräkning bifogas banktransaktionen. Kvitton och utlägg från resan kommer separat.'

const perDiem = makeTransaction({
  id: 'tx-per-diem',
  amount: -10280.2,
  description: 'Traktamente P',
  original_description: 'Traktamente P',
  merchant_name: null,
  document_id: null,
  cash_account_id: BANK,
})

interface Scene {
  facts?: Array<{ id: string; content: string }>
  chart?: Array<{ account_number: string; account_name: string }>
  reads?: unknown[]
}

function ledger(scene: Scene) {
  return createTableMockSupabase({
    mapping_rules: { data: [], error: null },
    company_settings: { data: { entity_type: 'aktiebolag', vat_registered: true }, error: null },
    transaction_assistant_reads: { data: scene.reads ?? [], error: null },
    agent_memory: { data: scene.facts ?? [], error: null },
    chart_of_accounts: {
      data: scene.chart ?? [
        { account_number: '7321', account_name: 'Skattefria traktamenten, Sverige' },
        { account_number: '7323', account_name: 'Skattefria traktamenten, utlandet' },
      ],
      error: null,
    },
    cash_accounts: { data: [{ id: BANK, ledger_account: '1930' }], error: null },
  })
}

/** The read of the report: it saw the company's 7323 on its slate and booked the row on 7321. */
const readOn7321 = {
  company_id: COMPANY,
  transaction_id: perDiem.id,
  underlag_key: null,
  has_underlag: false,
  account: '7321',
  category: 'expense_travel',
  vat_treatment: null,
  reverse_charge: false,
  reverse_charge_kind: null,
  confidence: '0.6',
  model_confidence: 'medium',
  agreement: 1,
  from_candidate: true,
  reasoning: 'Traktamente.',
  candidates: [{ account: '7323', label: 'traktamente', source: 'counterparty_template', vatTreatment: null, confidence: 0.45 }],
  model: 'm',
}

const learnedPerDiem = makeCategorizationTemplate({
  id: 'cp-per-diem',
  counterparty_name: 'traktamente',
  counterparty_aliases: ['traktamente', 'traktamente p'],
  debit_account: '7323',
  credit_account: '1930',
  vat_treatment: null,
  vat_account: null,
  category: null as never,
  occurrence_count: 1,
  confidence: 0.45,
})

beforeEach(() => {
  vi.clearAllMocks()
  counterparts.mockResolvedValue(new Map<string, CounterpartyTemplateMatch>())
})

describe('proposeForTransactions: the company\'s saved memory', () => {
  it('keeps the company\'s own 7323 on the row when the saved fact names it, whatever the read booked', async () => {
    counterparts.mockResolvedValue(
      new Map([[perDiem.id, { template: learnedPerDiem, matchMethod: 'exact_alias', confidence: 0.45 } satisfies CounterpartyTemplateMatch]]),
    )
    const { supabase } = ledger({ facts: [{ id: 'fact-per-diem', content: PER_DIEM_FACT }], reads: [readOn7321] })

    const { proposals } = await proposeForTransactions(supabase as unknown as SupabaseClient, COMPANY, [perDiem])
    const list = proposals[perDiem.id]!

    const counterpart = list.find((p) => p.source === 'counterparty')!
    expect(counterpart.debit_account).toBe('7323')
    expect(counterpart.contested).toBeUndefined()
    expect(rowProposal(list)?.debit_account).toBe('7323')
  })

  it('proposes the account the fact names ahead of the catalog\'s guess when the company has no history for the row', async () => {
    const { supabase } = ledger({ facts: [{ id: 'fact-per-diem', content: PER_DIEM_FACT }] })

    const { proposals } = await proposeForTransactions(supabase as unknown as SupabaseClient, COMPANY, [perDiem])
    const list = proposals[perDiem.id]!

    const first = rowProposal(list)!
    expect(first.source).toBe('memory')
    expect(first.debit_account).toBe('7323')
    expect(first.credit_account).toBe('1930')
    // The catalog's own guess (domestic per diem) stays below it, for the picker.
    expect(list.map((p) => p.debit_account)).toContain('7321')
    expect(list.findIndex((p) => p.debit_account === '7321')).toBeGreaterThan(list.indexOf(first))
    // A saved fact is no rule: a person, or the agent's approval, reviews it.
    expect(booksWithoutReview(first)).toBe(false)
  })

  it('reads only the facts an agent is given: active, and not replaced by a later one', async () => {
    const { supabase, findCalls } = ledger({ facts: [] })

    await proposeForTransactions(supabase as unknown as SupabaseClient, COMPANY, [perDiem])

    expect(findCalls('agent_memory', 'select')).toEqual([['id, content, source_ref, is_pinned']])
    expect(findCalls('agent_memory', 'eq')).toEqual([['company_id', COMPANY], ['is_active', true]])
    expect(findCalls('agent_memory', 'is')).toEqual([['superseded_by', null]])
    // No fact speaks of the row: the chart is never read for it.
    expect(findCalls('chart_of_accounts', 'select')).toEqual([])
  })

  it('leaves the list as it was when the facts name two accounts for the row', async () => {
    const twoAccounts = 'Traktamente: inrikes resor bokas på 7321, utlandsresor bokas på 7323.'
    const [withFact, without] = await Promise.all([
      proposeForTransactions(ledger({ facts: [{ id: 'fact-both', content: twoAccounts }] }).supabase as unknown as SupabaseClient, COMPANY, [perDiem]),
      proposeForTransactions(ledger({ facts: [] }).supabase as unknown as SupabaseClient, COMPANY, [perDiem]),
    ])
    expect(withFact.proposals[perDiem.id]).toEqual(without.proposals[perDiem.id])
    expect(withFact.proposals[perDiem.id]!.some((p) => p.source === 'memory')).toBe(false)
  })

  it('never takes the list down when the memory or the chart cannot be read', async () => {
    const without = await proposeForTransactions(ledger({ facts: [] }).supabase as unknown as SupabaseClient, COMPANY, [perDiem])
    for (const broken of [
      { agent_memory: { data: null, error: { message: 'permission denied' } } },
      { chart_of_accounts: { data: null, error: { message: 'statement timeout' } } },
    ]) {
      const { supabase, setTable } = ledger({ facts: [{ id: 'fact-per-diem', content: PER_DIEM_FACT }] })
      for (const [table, answer] of Object.entries(broken)) setTable(table, answer)
      const out = await proposeForTransactions(supabase as unknown as SupabaseClient, COMPANY, [perDiem])
      expect(out.proposals[perDiem.id]).toEqual(without.proposals[perDiem.id])
    }
  })
})
