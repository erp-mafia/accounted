/**
 * A pair learned from an invoice's own verifikat (a SIE history registered
 * under faktureringsmetoden: D 5410 / D 2641 / K 2440, or D 1510 / K 3001 /
 * K 2611) says where the counterparty's invoices are booked, never how their
 * payment is. Offered on the bank row as learned, it booked the cost and its
 * moms a second time.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase, makeCategorizationTemplate, makeTransaction } from '@/tests/helpers'
import type { CategorizationTemplate, Transaction } from '@/types'

const { counterparts } = vi.hoisted(() => ({ counterparts: vi.fn() }))
vi.mock('@/lib/bookkeeping/counterparty-templates', async (importActual) => ({
  ...(await importActual<typeof import('@/lib/bookkeeping/counterparty-templates')>()),
  findCounterpartyTemplatesBatch: counterparts,
}))

import { proposeForTransactions } from '../propose'
import { booksWithoutReview } from '../direct-booking'
import { fillsUnasked } from '../booking-screen-fill'
import { categorizeArgsFor, categorizeBodyFor, whyKeyFor, whyTextSv, type BookingProposal } from '@/lib/bookkeeping/proposal'
import { buildMappingResultFromCategory } from '@/lib/bookkeeping/category-mapping'
import { applyAccountOverride } from '@/lib/bookkeeping/account-override'
import { candidateFromProposal } from '@/lib/agent/categorize/candidates'

const registration = (overrides: Partial<CategorizationTemplate> = {}) =>
  makeCategorizationTemplate({
    id: '11111111-1111-4111-8111-111111111111',
    counterparty_name: 'zqxw vrpt',
    counterparty_aliases: [],
    debit_account: '5410',
    credit_account: '2440',
    vat_treatment: 'standard_25',
    vat_account: '2641',
    category: 'expense_equipment',
    occurrence_count: 12,
    source: 'sie_import',
    ...overrides,
  })

const sale = (overrides: Partial<CategorizationTemplate> = {}) =>
  registration({ debit_account: '1510', credit_account: '3001', vat_account: '2611', category: 'income_services', ...overrides })

const row = (amount: number): Transaction =>
  makeTransaction({ id: 'tx-1', amount, description: 'Zqxw Vrpt', original_description: 'Zqxw Vrpt', merchant_name: 'Zqxw Vrpt' })

async function counterpartOn(
  amount: number,
  template: CategorizationTemplate,
  settings: Record<string, unknown> = { accounting_method: 'accrual' },
): Promise<BookingProposal> {
  counterparts.mockResolvedValue(new Map([['tx-1', { template, confidence: 0.9, matchMethod: 'exact_normalized' }]]))
  const { supabase, enqueue } = createQueuedMockSupabase()
  enqueue({ data: [], error: null }) // the company's mapping rules
  enqueue({ data: [], error: null }) // the global ones
  enqueue({ data: { direct_booking_enabled: true }, error: null })
  enqueue({ data: { entity_type: 'aktiebolag', vat_registered: true, ...settings }, error: null })
  const { proposals } = await proposeForTransactions(supabase as never, 'company-1', [row(amount)], { withReads: false })
  const proposal = proposals['tx-1'].find((p) => p.source === 'counterparty')
  expect(proposal).toBeDefined()
  return proposal!
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('a bank row of a counterparty whose invoices are learned', () => {
  it('money out clears the payable, without the cost and its moms', async () => {
    const p = await counterpartOn(-1250, registration())
    expect(p).toMatchObject({ debit_account: '2440', credit_account: '1930', vat_treatment: 'exempt' })
    expect(p.booking).toEqual({ kind: 'account', account: '2440', vat_treatment: 'exempt', category: 'expense_other' })
  })

  it('money in clears the receivable, without the revenue and its moms', async () => {
    const p = await counterpartOn(1250, sale())
    expect(p).toMatchObject({ debit_account: '1930', credit_account: '1510', vat_treatment: 'exempt' })
    expect(p.booking).toEqual({ kind: 'account', account: '1510', vat_treatment: 'exempt', category: 'income_other' })
  })

  it('a credit paid back moves the same ledger the other way, and is said to be a refund', async () => {
    const back = await counterpartOn(1250, registration())
    expect(back).toMatchObject({ debit_account: '1930', credit_account: '2440', vat_treatment: 'exempt', direction_mismatch: true })
    expect(whyKeyFor(back)).toEqual({ key: 'rec_why_counterparty_invoiced_refund', values: { account: '2440' } })
    expect(whyTextSv(back)).toContain('Kostnaden och eventuell moms minskas av kreditfakturans')
    // Only offered: the booking screen fills in nothing that is likely a refund.
    expect(fillsUnasked(back)).toBe(false)

    const repaid = await counterpartOn(-1250, sale())
    expect(repaid).toMatchObject({ debit_account: '1510', credit_account: '1930', vat_treatment: 'exempt', direction_mismatch: true })
    expect(whyTextSv(repaid)).toContain('Intäkten och eventuell moms minskas av kreditfakturans')
  })

  it('tells a refund by the ledger and the sign, whatever direction the pair was learned in', async () => {
    // An invoice with a discount line has a line on each side: no one direction.
    const discounted = registration({
      line_pattern: [
        { account: '4010', type: 'business', side: 'debit', ratio: 1 },
        { account: '4731', type: 'business', side: 'credit', ratio: 0.1 },
        { account: '2641', type: 'vat', side: 'debit', ratio: 0.2 },
      ],
    })
    expect(await counterpartOn(1250, discounted)).toMatchObject({ credit_account: '2440', direction_mismatch: true })
    expect(await counterpartOn(-1250, discounted)).not.toHaveProperty('direction_mismatch')
    // Learned from a credit note, D 2440 / K 5410: money out still pays.
    const credited = registration({ debit_account: '2440', credit_account: '5410' })
    expect(await counterpartOn(-1250, credited)).not.toHaveProperty('direction_mismatch')
    expect(await counterpartOn(1250, credited)).toMatchObject({ direction_mismatch: true })
  })

  it('hands an agent and the app the clearing account, never the cost account', async () => {
    const p = await counterpartOn(-1250, registration())
    const args = categorizeArgsFor(p, 'aktiebolag')
    expect(args).toMatchObject({ category: 'expense_other', account_override: '2440', vat_treatment: 'exempt' })
    expect(categorizeBodyFor(p)).toMatchObject({ account_override: '2440', vat_treatment: 'exempt' })
    expect(categorizeBodyFor(p)).not.toHaveProperty('counterparty_template_id')
    expect(candidateFromProposal(p)).toMatchObject({ account: '2440', vatTreatment: 'exempt' })
    expect(JSON.stringify(p)).not.toContain('5410')
  })

  it.each([
    ['a supplier paid', -1250, registration(), { debit: '2440', credit: '1930' }],
    ['a supplier paying back', 1250, registration(), { debit: '1930', credit: '2440' }],
    ['a customer paying', 1250, sale(), { debit: '1930', credit: '1510' }],
    ['a customer paid back', -1250, sale(), { debit: '1510', credit: '1930' }],
  ])('books %s on those two accounts and no moms line', async (_name, amount, template, expected) => {
    const args = categorizeArgsFor(await counterpartOn(amount, template), 'aktiebolag')!
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { account_number: args.account_override, account_class: Number(args.account_override[0]), is_active: true }, error: null })
    const booked = await applyAccountOverride(
      supabase as never,
      'company-1',
      args.account_override,
      amount,
      buildMappingResultFromCategory(args.category, row(amount), true, 'aktiebolag', 'exempt'),
      true,
    )
    expect([booked.debit_account, booked.credit_account, booked.vat_lines]).toEqual([expected.debit, expected.credit, []])
  })

  it('never books without a review, even where the company set the rule to book on its own', async () => {
    for (const template of [registration(), registration({ source: 'user_approved' }), registration({ source: 'user_approved', mode: 'auto' })]) {
      expect(booksWithoutReview(await counterpartOn(-1250, template))).toBe(false)
    }
  })

  it('says why it is the clearing account and not the cost again', async () => {
    const p = await counterpartOn(-1250, registration())
    expect(whyKeyFor(p)).toEqual({ key: 'rec_why_counterparty_invoiced', values: { account: '2440' } })
    expect(whyTextSv(p)).toContain('bokförs mot 2440 utan moms')
    expect(whyTextSv(p)).toContain('registrera den först')
    expect(whyTextSv(p)).not.toContain('Bokförd så')
    expect(p).not.toHaveProperty('direction_mismatch')
  })

  it('carries neither the invoice lines nor their dimensions onto the payment', async () => {
    const p = await counterpartOn(
      -1250,
      registration({
        vat_treatment: 'unknown',
        default_dimensions: { '1': 'KS01' },
        line_pattern: [
          { account: '5410', type: 'business', side: 'debit', ratio: 0.9 },
          { account: '2641', type: 'vat', side: 'debit', ratio: 0.1 },
        ],
      }),
    )
    expect(p).toMatchObject({ debit_account: '2440', credit_account: '1930', vat_treatment: 'exempt' })
    expect(p.vat_unknown).toBeUndefined()
    expect(p.line_pattern ?? null).toBeNull()
    expect(p.default_dimensions ?? null).toBeNull()
  })
})

describe('a learned pair that is left as it was', () => {
  it('a cost paid from the bank', async () => {
    const p = await counterpartOn(-1250, registration({ credit_account: '1930' }))
    expect(p).toMatchObject({ debit_account: '5410', vat_treatment: 'standard_25', booking: { kind: 'counterparty' } })
  })

  it('a payment that already clears the payable', async () => {
    const p = await counterpartOn(-1250, registration({ debit_account: '2440', credit_account: '1930', vat_treatment: null, vat_account: null }))
    expect(p).toMatchObject({ debit_account: '2440', booking: { kind: 'counterparty' } })
    expect(whyKeyFor(p).key).toBe('rec_why_counterparty')
  })

  it('kontantmetoden: an invoice is booked when it is paid, so its cost account is the row\'s', async () => {
    const p = await counterpartOn(-1250, registration(), { accounting_method: 'cash' })
    expect(p).toMatchObject({ debit_account: '5410', vat_treatment: 'standard_25', booking: { kind: 'counterparty' } })
  })
})
