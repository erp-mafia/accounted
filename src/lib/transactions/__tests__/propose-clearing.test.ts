/**
 * proposeForTransactions and the clearing proposers: a clearing proposal
 * leads the row's list above the catalog and a learned counterpart, never
 * books from the row, and a failing proposer leaves the list as it was.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, makeTransaction } from '@/tests/helpers'
import type { CounterpartyTemplateMatch } from '@/lib/bookkeeping/counterparty-templates'
import { accountProposal, proposalFromTemplate, type BookingProposal } from '@/lib/bookkeeping/proposal'
import { getTemplateById } from '@/lib/bookkeeping/booking-templates'
import { booksWithoutReview } from '../direct-booking'
import { rowProposal } from '../category-suggestions'

const { counterparts, suggested, clearingPropose } = vi.hoisted(() => ({
  counterparts: vi.fn(),
  suggested: vi.fn(),
  clearingPropose: vi.fn(),
}))
vi.mock('@/lib/bookkeeping/counterparty-templates', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/counterparty-templates')>()),
  findCounterpartyTemplatesBatch: counterparts,
}))
vi.mock('@/lib/transactions/category-suggestions', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/transactions/category-suggestions')>()),
  getSuggestedTemplates: suggested,
}))
vi.mock('@/lib/composition/clearing-proposals', () => ({
  CLEARING_PROPOSERS: [{ id: 'fake', module: 'pos', propose: clearingPropose }],
}))

import { leadWithClearing, proposeForTransactions } from '../propose'

const COMPANY_ID = 'company-1'

const swish = makeTransaction({ id: 'tx-swish', amount: 145.5, description: 'REF 1834', merchant_name: null })
const purchase = makeTransaction({ id: 'tx-purchase', amount: -200, description: 'Kontorsbolaget' })
const deposit = makeTransaction({ id: 'tx-deposit', amount: 300, description: 'Insättning', merchant_name: null })

const sale = () => proposalFromTemplate(getTemplateById('financial_tax_account')!, 'catalog', 0.3)
const revenue = () => proposalFromTemplate(getTemplateById('revenue_standard_25')!, 'catalog', 0.4)
const clearing = (): BookingProposal => ({
  ...accountProposal({
    id: 'clearing:pos:swish',
    source: 'clearing',
    account: '1686',
    label: 'Swish från kassan',
    category: 'income_other',
    vat_treatment: 'exempt',
    amount: 145.5,
    confidence: 0.9,
  }),
  requires_review: true,
})

const ledger = () =>
  createTableMockSupabase({
    mapping_rules: { data: [], error: null },
    company_settings: { data: { entity_type: 'aktiebolag' }, error: null },
    transaction_assistant_reads: { data: [], error: null },
  })

beforeEach(() => {
  vi.clearAllMocks()
  counterparts.mockResolvedValue(new Map<string, CounterpartyTemplateMatch>())
  suggested.mockImplementation(async () => [sale()])
})

describe('proposeForTransactions: clearing proposals', () => {
  it('puts a clearing proposal first on its row, which then opens a review', async () => {
    clearingPropose.mockResolvedValue(new Map([['tx-swish', clearing()]]))
    const { supabase } = ledger()
    const { proposals } = await proposeForTransactions(supabase as never, COMPANY_ID, [swish, purchase])
    expect(proposals['tx-swish'].map((p) => p.source)).toEqual(['clearing', 'catalog'])
    expect(proposals['tx-purchase'].map((p) => p.source)).toEqual(['catalog'])
    const chip = rowProposal(proposals['tx-swish'])!
    expect(chip.source).toBe('clearing')
    expect(booksWithoutReview(chip)).toBe(false)
    // Only the candidate row is asked about.
    expect(clearingPropose.mock.calls[0][2].map((r: { id: string }) => r.id)).toEqual(['tx-swish'])
  })

  it('offers no booking as revenue on a row whose money a clearing proposal says is already booked', async () => {
    suggested.mockImplementation(async () => [revenue(), sale()])
    clearingPropose.mockResolvedValue(new Map([['tx-swish', clearing()]]))
    const { supabase } = ledger()
    const { proposals } = await proposeForTransactions(supabase as never, COMPANY_ID, [swish, deposit])
    expect(proposals['tx-swish'].map((p) => p.template_id)).toEqual(['clearing:pos:swish', 'financial_tax_account'])
    // A row no clearing proposal leads keeps its revenue proposal.
    expect(proposals['tx-deposit'].map((p) => p.template_id)).toEqual(['revenue_standard_25', 'financial_tax_account'])
  })

  it("takes the assistant's stored read of a webshop payout as sales with 25 % moms off the row", async () => {
    const payoutRow = makeTransaction({ id: 'tx-payout', amount: 512.4, description: 'STRIPE', merchant_name: null, document_id: null })
    const read = {
      transaction_id: 'tx-payout',
      underlag_key: null,
      has_underlag: false,
      account: '3001',
      category: 'income_services',
      vat_treatment: 'standard_25',
      reverse_charge: false,
      confidence: 0.5,
      model_confidence: 'medium',
      agreement: null,
      from_candidate: false,
      reasoning: 'Inbetalning från en betalväxlare, troligen försäljning.',
      candidates: [],
      model: null,
    }
    const payout: BookingProposal = {
      ...accountProposal({ id: 'clearing:webshop-payout:p1', source: 'clearing', account: '1686', label: 'Utbetalning', category: 'income_other', vat_treatment: 'exempt', amount: 512.4, confidence: 0.9 }),
      requires_review: true,
    }
    suggested.mockImplementation(async () => [])
    clearingPropose.mockResolvedValue(new Map([['tx-payout', payout]]))
    const { supabase } = createTableMockSupabase({
      mapping_rules: { data: [], error: null },
      company_settings: { data: { entity_type: 'aktiebolag' }, error: null },
      transaction_assistant_reads: { data: [read], error: null },
    })
    const { proposals, assistant_reads } = await proposeForTransactions(supabase as never, COMPANY_ID, [payoutRow])
    expect(proposals['tx-payout'].map((p) => p.template_id)).toEqual(['clearing:webshop-payout:p1'])
    // The read still goes along: the review hides its pick (hideRevenuePick).
    expect(assistant_reads['tx-payout']?.account).toBe('3001')
  })

  it('keeps the list as it was when a proposer fails', async () => {
    clearingPropose.mockRejectedValue(new Error('pos tables down'))
    const { supabase } = ledger()
    const { proposals } = await proposeForTransactions(supabase as never, COMPANY_ID, [swish])
    expect(proposals['tx-swish'].map((p) => p.source)).toEqual(['catalog'])
  })
})

describe('leadWithClearing', () => {
  it('leads with the clearing and drops an older copy of it', () => {
    const c = clearing()
    expect(leadWithClearing([sale(), { ...c, confidence: 0.1 }], c)).toEqual([c, sale()])
  })

  it('drops every proposal that books the row as revenue, whatever its source', () => {
    const c = clearing()
    const assistantSale = accountProposal({
      id: 'assistant:tx-swish',
      source: 'assistant',
      account: '3001',
      label: 'Försäljning',
      category: 'income_services',
      vat_treatment: 'standard_25',
      amount: 145.5,
      confidence: 0.5,
    })
    const learnedSale: BookingProposal = {
      ...accountProposal({ id: 'cp:1', source: 'counterparty', account: '6570', label: 'Shop', category: 'expense_bank_fees', vat_treatment: 'exempt', amount: 145.5 }),
      line_pattern: [
        { account: '6570', type: 'business', side: 'debit', ratio: 0.1 },
        { account: '3001', type: 'business', side: 'credit', ratio: 0.9 },
      ],
    }
    const fee = accountProposal({ id: 'account:6570', source: 'memory', account: '6570', label: 'Bankavgifter', category: 'expense_bank_fees', vat_treatment: 'exempt', amount: 145.5 })
    expect(leadWithClearing([learnedSale, revenue(), fee, assistantSale, sale()], c)).toEqual([c, fee, sale()])
  })
})
