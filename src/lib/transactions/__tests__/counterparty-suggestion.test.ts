import { describe, it, expect } from 'vitest'
import { buildCounterpartySuggestion } from '../category-suggestions'
import { accountProposal, categorizeArgsFor, categorizeBodyFor, keepingStatedVat, statedAtShare, whyTextSv, withAccount, withUnknownVat } from '@/lib/bookkeeping/proposal'
import { buildMappingResultFromCategory } from '@/lib/bookkeeping/category-mapping'
import { grossVat } from '@/lib/bookkeeping/gross-split'
import { inputVatAtShare } from '@/lib/bookkeeping/vat-entries'
import { booksWithoutReview } from '../direct-booking'
import { isCounterpartyTemplateId } from '@/lib/bookkeeping/counterparty-templates'
import type { CategorizationTemplate, Transaction } from '@/types'

/**
 * The "Tidigare motparter" suggestion is the only input the review dialog has
 * about a learned counterparty: there is no catalog template to look up by id.
 * Anything missing here surfaces as an undefined field in the dialog, which is
 * how picking a Bankavgift counterparty used to replace the page with the
 * "Något gick fel" error boundary.
 */

function makeTemplate(overrides: Partial<CategorizationTemplate> = {}): CategorizationTemplate {
  return {
    id: '11111111-1111-1111-1111-111111111111',
    user_id: null,
    company_id: '22222222-2222-2222-2222-222222222222',
    counterparty_name: 'fee',
    counterparty_aliases: [],
    debit_account: '6570',
    credit_account: '1930',
    vat_treatment: null,
    vat_account: null,
    category: null,
    line_pattern: null,
    occurrence_count: 4,
    confidence: 0.8,
    last_seen_date: '2026-07-01',
    source: 'sie_import',
    is_active: true,
    mode: 'propose',
    corrections: 0,
    paused_at: null,
    created_at: '2026-01-01T00:00:00Z',
    updated_at: '2026-07-01T00:00:00Z',
    ...overrides,
  }
}

describe('buildCounterpartySuggestion', () => {
  it('carries the accounts the review dialog needs to seed its form', () => {
    const s = buildCounterpartySuggestion(makeTemplate(), 0.9)
    expect(s.debit_account).toBe('6570')
    expect(s.credit_account).toBe('1930')
    expect(isCounterpartyTemplateId(s.template_id)).toBe(true)
    expect(s.name_sv).toBe('Fee')
    expect(s.description_sv).toBe('4 tidigare bokföringar')
    expect(s.source).toBe('counterparty')
    expect(s.seen_count).toBe(4)
  })

  it('names the version of the rule that proposes it, and nothing before the column exists', () => {
    expect(buildCounterpartySuggestion(makeTemplate({ version: 3 }), 0.9).template_version).toBe(3)
    expect(buildCounterpartySuggestion(makeTemplate(), 0.9)).not.toHaveProperty('template_version')
    const onRow = buildCounterpartySuggestion(
      makeTemplate({ debit_account: '5010', vat_treatment: 'unknown', vat_account: '2641', version: 2 }),
      0.9,
      { amount: -725, entityType: 'aktiebolag', vatRegistered: true },
    )
    expect(onRow.template_version).toBe(2)
  })

  it('carries the learned VAT treatment so the preview matches the booking', () => {
    const s = buildCounterpartySuggestion(
      makeTemplate({ debit_account: '5420', vat_treatment: 'standard_25', vat_account: '2641' }),
      0.9,
    )
    expect(s.vat_treatment).toBe('standard_25')
  })

  it('a template whose moms is unknown is never offered as momsfri: no treatment, flagged, reviewed', () => {
    const s = buildCounterpartySuggestion(
      makeTemplate({ debit_account: '5010', vat_treatment: 'unknown', vat_account: '2641', occurrence_count: 7 }),
      0.75,
    )
    expect(s.vat_treatment).toBeNull()
    expect(s.vat_unknown).toBe(true)
    expect(s.requires_review).toBe(true)
  })

  it('on a row, a template whose moms is unknown is proposed on its account, so the review books the underlag\'s moms', () => {
    const s = buildCounterpartySuggestion(
      makeTemplate({ debit_account: '5010', vat_treatment: 'unknown', vat_account: '2641', occurrence_count: 7, mode: 'auto' }),
      0.9,
      { amount: -725, entityType: 'aktiebolag', vatRegistered: true },
    )
    // An account booking: the dialog shows the moms and offers the
    // document's (applyVatAmountOverride needs a rate-based line); the
    // template's own replay has no moms line for unknown moms.
    expect(s.booking).toMatchObject({ kind: 'account', account: '5010', vat_treatment: 'standard_25' })
    expect(s).toMatchObject({ source: 'counterparty', vat_unknown: true, requires_review: true, seen_count: 7, debit_account: '5010' })
    expect(categorizeBodyFor(s)).toMatchObject({ account_override: '5010', vat_treatment: 'standard_25' })
    expect(categorizeBodyFor(s)).not.toHaveProperty('counterparty_template_id')
    expect(categorizeBodyFor(s, { vatAmount: 125 })).toMatchObject({ vat_amount: 125 })
  })

  it('an unknown-moms counterpart on a refund keeps saying it is a refund', () => {
    const s = buildCounterpartySuggestion(
      makeTemplate({ debit_account: '5010', vat_treatment: 'unknown', vat_account: '2641', occurrence_count: 3 }),
      0.9,
      { amount: 725, vatRegistered: true, directionMismatch: true },
    )
    expect(s).toMatchObject({ direction_mismatch: true, vat_unknown: true, credit_account: '5010' })
    expect(s.description_sv).toContain('trolig återbetalning')
  })

  it('a company known not to be VAT-registered books no moms: its unknown-moms template stays the template, unflagged', () => {
    const s = buildCounterpartySuggestion(
      makeTemplate({ debit_account: '5010', vat_treatment: 'unknown', vat_account: '2641' }),
      0.9,
      { amount: -725, vatRegistered: false },
    )
    expect(s.booking.kind).toBe('counterparty')
    expect(s).not.toHaveProperty('vat_unknown')
    expect(s.requires_review).toBe(false)
  })

  it('a template without moms, or at a rate, carries no unknown flag', () => {
    expect(buildCounterpartySuggestion(makeTemplate(), 0.9)).not.toHaveProperty('vat_unknown')
    expect(buildCounterpartySuggestion(makeTemplate({ vat_treatment: 'standard_25', vat_account: '2641' }), 0.9)).not.toHaveProperty('vat_unknown')
  })

  it('passes a multi-line pattern through untouched', () => {
    const pattern = [
      { account: '5010', side: 'debit' as const, type: 'business' as const, ratio: 1 },
      { account: '2641', side: 'debit' as const, type: 'vat' as const, vat_rate: 0.25 },
    ]
    const s = buildCounterpartySuggestion(makeTemplate({ line_pattern: pattern }), 0.9)
    expect(s.line_pattern).toEqual(pattern)
  })

  it('normalises an empty dimension bag to null', () => {
    expect(buildCounterpartySuggestion(makeTemplate({ default_dimensions: {} }), 0.9).default_dimensions).toBeNull()
    expect(
      buildCounterpartySuggestion(makeTemplate({ default_dimensions: { '1': 'KS01' } }), 0.9).default_dimensions,
    ).toEqual({ '1': 'KS01' })
  })

  it('previews and books as the learned counterpart, never as a bare category', () => {
    // Exactly the reported case: a Bankavgift line, a "Fee" counterparty with
    // four prior bookings. The review previews, and the booking posts, the
    // one body that names the counterparty rule: the learned pair, never a
    // category.
    const s = buildCounterpartySuggestion(makeTemplate(), 0.9)
    expect(s).toMatchObject({ debit_account: '6570', credit_account: '1930' })
    expect(categorizeBodyFor(s)).toEqual({
      is_business: true,
      counterparty_template_id: '11111111-1111-1111-1111-111111111111',
      proposal_id: s.template_id,
    })
  })
})

// Leasing or hiring a personbil: half the moms is ingående moms (ML 2023:200
// 13 kap. 22 §). A hire booked at the half teaches moms of no one rate; the
// counterpart then books through the template that books the half, never on
// its account at the whole rate.
describe('buildCounterpartySuggestion: a personbil hire learned at its deductible half', () => {
  const lease = (overrides: Partial<CategorizationTemplate> = {}) =>
    makeTemplate({ counterparty_name: 'leasebolaget', debit_account: '5615', vat_treatment: 'unknown', vat_account: '2641', occurrence_count: 3, source: 'user_approved', ...overrides })
  const row = { amount: -1250, entityType: 'aktiebolag' as const, vatRegistered: true }

  it('opens its review on the Billeasing template, keeping the counterpart\'s name, count and unknown moms', () => {
    const s = buildCounterpartySuggestion(lease({ mode: 'auto' }), 0.9, row)
    expect(s.booking).toEqual({ kind: 'template', template_id: 'vehicle_leasing', category: 'expense_travel' })
    expect(s).toMatchObject({ source: 'counterparty', seen_count: 3, name_sv: 'Leasebolaget', vat_unknown: true, requires_review: true })
    // Never one click, whatever the counterpart's mode: the underlag's moms is read first.
    expect(booksWithoutReview(s)).toBe(false)
    expect(categorizeBodyFor(s)).toMatchObject({ template_id: 'vehicle_leasing', proposal_id: s.template_id })
  })

  it('does the same for a hire on 5820 learned at a lower rate from a small sum', () => {
    const s = buildCounterpartySuggestion(lease({ debit_account: '5820', vat_treatment: 'reduced_12' }), 0.9, row)
    expect(s.booking).toMatchObject({ kind: 'template', template_id: 'vehicle_rental' })
  })

  it('keeps a counterpart learned at the whole rate or without moms: a taxi or a car hired out deducts all of it', () => {
    expect(buildCounterpartySuggestion(lease({ vat_treatment: 'standard_25' }), 0.9, row).booking.kind).toBe('counterparty')
    expect(buildCounterpartySuggestion(lease({ vat_treatment: null, vat_account: null }), 0.9, row).booking.kind).toBe('counterparty')
  })

  it('leaves a refund, a company that is not VAT-registered and an account no template halves as they were', () => {
    expect(buildCounterpartySuggestion(lease(), 0.9, { ...row, amount: 1250, directionMismatch: true }).booking.kind).not.toBe('template')
    expect(buildCounterpartySuggestion(lease(), 0.9, { ...row, vatRegistered: false }).booking.kind).toBe('counterparty')
    expect(buildCounterpartySuggestion(lease({ debit_account: '5010' }), 0.9, row)).toMatchObject({ vat_unknown: true, booking: { kind: 'account' } })
    // A learned split beside the hire (a tax line) is the counterpart's own.
    const split = lease({
      line_pattern: [
        { account: '5615', type: 'business', side: 'debit', ratio: 0.9 },
        { account: '5616', type: 'tax', side: 'debit', ratio: 0.1 },
        { account: '2641', type: 'vat', side: 'debit' },
      ],
    })
    expect(buildCounterpartySuggestion(split, 0.9, row).booking.kind).not.toBe('template')
  })

  // A refund of the hire takes back the moms that was deducted, which was the
  // half (ML 2023:200 7 kap. 48 §, 13 kap. 22 §).
  const reversedVat = (s: ReturnType<typeof buildCounterpartySuggestion>, amount: number) => {
    const body = categorizeBodyFor(s)
    const tx = { amount, currency: 'SEK', amount_sek: null, exchange_rate: null, description: 'Leasing' } as unknown as Transaction
    return buildMappingResultFromCategory(body.category!, tx, true, 'aktiebolag', body.vat_treatment, body.vat_amount, true).vat_lines
  }
  const refund = { ...row, amount: 1250, directionMismatch: true }

  it('proposes a refund of the hire taking back the half on 2641, which the person can still change', () => {
    const s = buildCounterpartySuggestion(lease(), 0.9, refund)
    expect(s).toMatchObject({ booking: { kind: 'account', account: '5615' }, direction_mismatch: true, vat_unknown: true, requires_review: true })
    expect(reversedVat(s, 1250)).toEqual([expect.objectContaining({ account_number: '2641', credit_amount: 125, debit_amount: 0 })])
    // An odd öre rounds as the hire's half did (roundOre).
    expect(reversedVat(buildCounterpartySuggestion(lease(), 0.9, { ...refund, amount: 1250.05 }), 1250.05))
      .toEqual([expect.objectContaining({ account_number: '2641', credit_amount: 125.01 })])
    expect(reversedVat(buildCounterpartySuggestion(lease({ debit_account: '5820' }), 0.9, refund), 1250))
      .toEqual([expect.objectContaining({ account_number: '2641', credit_amount: 125 })])
    // Learned at a lower rate from the half (12 % on 5615): mirrored at that rate it took back 133,93.
    expect(reversedVat(buildCounterpartySuggestion(lease({ vat_treatment: 'reduced_12' }), 0.9, refund), 1250))
      .toEqual([expect.objectContaining({ account_number: '2641', credit_amount: 125 })])
    // An agent gets the half as vat_amount, and the why says so.
    expect(categorizeArgsFor(s, 'aktiebolag', undefined, { amount: 1250, vatRegistered: true }))
      .toEqual({ category: s.booking.kind === 'account' ? s.booking.category : '', account_override: '5615', vat_treatment: 'standard_25', vat_amount: 125, proposal_id: s.template_id })
    expect(whyTextSv(s)).toContain('samma del av momsen som hyran drog av')
    // The assistant's read of the credit note, naming the same account with unknown moms, keeps the half.
    const read = (account: string) => withUnknownVat(accountProposal({ id: 'assistant:tx', source: 'assistant', account, label: 'x', category: 'expense_travel', vat_treatment: 'standard_25', amount: 1250 }))
    expect(categorizeBodyFor(keepingStatedVat(s, read('5615')))).toMatchObject({ vat_amount: 125 })
    expect(categorizeBodyFor(keepingStatedVat(s, read('5611')))).not.toHaveProperty('vat_amount')
    // The person's own pick of account or moms books what they pick: the whole, for a taxi or a car hired out.
    const changed = withAccount(s, '5615', 'standard_25', 1250)
    expect(categorizeBodyFor(changed)).not.toHaveProperty('vat_amount')
    expect(reversedVat(changed, 1250)).toEqual([expect.objectContaining({ account_number: '2641', credit_amount: 250 })])
  })

  it('works a foreign-currency refund\'s share out on its SEK gross, as the template books the hire', () => {
    const s = buildCounterpartySuggestion(lease(), 0.9, { ...refund, amount: 1250.05, amountSek: 14000.56 })
    const body = categorizeBodyFor(s)
    const tx = { amount: 1250.05, currency: 'EUR', amount_sek: 14000.56, exchange_rate: 11.2, description: 'Leasing' } as unknown as Transaction
    const lines = buildMappingResultFromCategory(body.category!, tx, true, 'aktiebolag', body.vat_treatment, body.vat_amount, true).vat_lines
    // The template's half of 14 000,56 kr: 25 % moms in the gross is 2 800,11, half of it 1 400,06.
    expect(lines).toEqual([expect.objectContaining({ account_number: '2641', credit_amount: 1400.06 })])

    // Proposed before the rate is read: the share waits for it, then is stated on the SEK gross.
    const unread = buildCounterpartySuggestion(lease(), 0.9, { ...refund, amount: 1250.05, amountSek: null })
    expect(unread.booking).toMatchObject({ kind: 'account', vat_share: 0.5 })
    expect(categorizeBodyFor(unread)).not.toHaveProperty('vat_amount')
    expect(whyTextSv(unread)).toContain('samma del av momsen som hyran drog av')
    expect(categorizeBodyFor(statedAtShare(unread, 1250.05, 14000.56)).vat_amount).toBeCloseTo(body.vat_amount!, 9)
    // A share already stated stays when the caller's copy of the row has no SEK value yet.
    expect(categorizeBodyFor(statedAtShare(s, 1250.05, null)).vat_amount).toBe(body.vat_amount)

    // An öre share of a gross in a currency of small units would exceed what the row can hold: left unstated.
    expect(inputVatAtShare(grossVat(0.04, 0.25), 0.5)).toBe(0.01)
    expect(categorizeBodyFor(statedAtShare(unread, 4, 0.04))).not.toHaveProperty('vat_amount')
  })

  it('takes back no share where none was deducted: another account, or a registration that could not be read', () => {
    // Learned at the whole rate (a taxi, a car hired out): the refund mirrors it whole, as before.
    expect(buildCounterpartySuggestion(lease({ vat_treatment: 'standard_25' }), 0.9, refund)).toMatchObject({ booking: { kind: 'counterparty' }, direction_mismatch: true })
    expect(categorizeBodyFor(buildCounterpartySuggestion(lease({ debit_account: '5010' }), 0.9, refund))).not.toHaveProperty('vat_amount')
    expect(categorizeBodyFor(buildCounterpartySuggestion(lease(), 0.9, { ...refund, vatRegistered: undefined }))).not.toHaveProperty('vat_amount')
    // Not VAT-registered: the counterpart replays without moms, as on money out.
    const unregistered = buildCounterpartySuggestion(lease(), 0.9, { ...refund, vatRegistered: false })
    expect(unregistered.booking.kind).toBe('counterparty')
    expect(categorizeBodyFor(unregistered)).not.toHaveProperty('vat_amount')
  })
})
