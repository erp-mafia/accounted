/**
 * proposeForTransactions and a row of a sale Stripe made as the seller
 * (Stripe Managed Payments): Stripe has handled the end customer's moms, and
 * how the company books the row is not decided in Accounted, so the row gets
 * no proposal at all: not a learned rule, not the catalog, not the
 * assistant's read. The same row without the mark proposes as before.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, makeTransaction } from '@/tests/helpers'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { CounterpartyTemplateMatch } from '@/lib/bookkeeping/counterparty-templates'

const { counterparts } = vi.hoisted(() => ({ counterparts: vi.fn() }))
vi.mock('@/lib/bookkeeping/counterparty-templates', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/counterparty-templates')>()),
  findCounterpartyTemplatesBatch: counterparts,
}))
vi.mock('@/lib/composition/clearing-proposals', () => ({ CLEARING_PROPOSERS: [] }))

import { proposeForTransactions } from '../propose'

const COMPANY = 'company-1'

/** A Stripe fee row a learned rule books to bank costs. */
const feeRow = (marked: boolean) =>
  makeTransaction({
    id: marked ? 'tx-mp-fee' : 'tx-fee',
    amount: -7.7,
    merchant_name: 'Stripe',
    description: 'Stripe-avgift (Stripe-betalning Lab AB)',
    original_description: 'Stripe-avgift (Stripe-betalning Lab AB)',
    import_source: 'stripe',
    transaction_method: 'fee',
    stripe_managed_payments: marked,
  })

const learnedStripeFee = {
  id: 'rule-stripe',
  user_id: null,
  company_id: COMPANY,
  rule_name: 'Learned: Stripe',
  rule_type: 'merchant_name',
  priority: 10,
  mcc_codes: null,
  merchant_pattern: 'Stripe',
  description_pattern: null,
  amount_min: null,
  amount_max: null,
  debit_account: '6570',
  credit_account: '1686',
  vat_treatment: null,
  vat_debit_account: null,
  vat_credit_account: null,
  risk_level: 'NONE',
  default_private: false,
  requires_review: false,
  confidence_score: 0.95,
  capitalization_threshold: null,
  capitalized_debit_account: null,
  is_active: true,
  source: 'user',
  user_description: null,
  template_id: null,
  created_at: '2026-01-01',
  updated_at: '2026-01-01',
}

function supabase() {
  return createTableMockSupabase({
    mapping_rules: (chain) => ({ data: chain.some((c) => c.method === 'is') ? [] : [learnedStripeFee], error: null }),
    categorization_templates: { data: [], error: null },
    company_settings: { data: { entity_type: 'aktiebolag', direct_booking_enabled: true }, error: null },
    transaction_assistant_reads: { data: [], error: null },
  }).supabase as unknown as SupabaseClient
}

beforeEach(() => {
  vi.clearAllMocks()
  counterparts.mockResolvedValue(new Map<string, CounterpartyTemplateMatch>())
})

describe('proposeForTransactions: Stripe Managed Payments', () => {
  it('proposes nothing for a Managed Payments row, and as before for the same row unmarked', async () => {
    const { proposals } = await proposeForTransactions(supabase(), COMPANY, [feeRow(true), feeRow(false)])

    expect(proposals['tx-mp-fee']).toEqual([])
    expect(proposals['tx-fee'].length).toBeGreaterThan(0)
  })
})
