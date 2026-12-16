import { describe, it, expect } from 'vitest'
import { createQueuedMockSupabase, makeCategorizationTemplate, makeTransaction } from '@/tests/helpers'
import {
  buildMappingResultFromCounterpartyTemplate,
  calculateConfidence,
  hasUnknownVat,
  reviewsUnknownVat,
  insertOrUpdateTemplate,
  learnedMoms,
  unlearnCounterpartyTemplate,
  upsertCounterpartyTemplate,
  verifikatTemplateShape,
  type TemplateUpsertParams,
} from '../counterparty-templates'
import { buildMappingResultFromCategory } from '../category-mapping'
import { generateReverseChargePurchaseLines } from '../vat-entries'

/**
 * A learned single pair replays its stored moms (vat_treatment) on the next
 * row. A booking on the template's own accounts with another kind of moms is
 * the person saying the stored moms is wrong, as a booking on another account
 * says the stored account is wrong: the template follows the booking instead
 * of counting it as one more approval of the old moms. So is a reverse charge
 * in another box, which the pair then remembers
 * (counterparty-template-reverse-charge-box.test.ts). A reverse-charge
 * purchase at 12 % teaches no pair (the replay books 25 %, crm#1028), but it
 * still takes an occurrence back from a habit it rejects.
 */

const SAAS_PAIR = { debit_account: '5420', credit_account: '1930' }

function reverseChargePurchase(merchant: string, kind: 'eu_services' | 'non_eu_services', costAccount: string) {
  const tx = makeTransaction({ merchant_name: merchant, amount: -250, date: '2026-11-03' })
  const booked = buildMappingResultFromCategory('expense_software', tx, true, 'aktiebolag', 'reverse_charge', null, null, kind)
  booked.debit_account = costAccount
  return { tx, booked }
}

/** An EU purchase self-assessed at 12 % with its basis on 4536: no learned pair replays it. */
function twelvePercentPurchase(merchant: string, costAccount: string) {
  const { tx, booked } = reverseChargePurchase(merchant, 'eu_services', costAccount)
  booked.vat_lines = generateReverseChargePurchaseLines({ base: 250, rate: 0.12, kind: 'eu_services' }).map((l) => ({
    account_number: l.account_number,
    debit_amount: l.debit_amount,
    credit_amount: l.credit_amount,
    description: l.line_description ?? '',
  }))
  return { tx, booked }
}

describe('insertOrUpdateTemplate: the moms of a booking on the template\'s own pair', () => {
  const params: TemplateUpsertParams = {
    counterpartyName: 'saas vendor',
    aliases: ['saas vendor'],
    debitAccount: '5420',
    creditAccount: '1930',
    vatTreatment: 'reverse_charge',
    vatAccount: '2645',
    category: null,
    occurrenceCount: 1,
    confidence: 0.45,
    lastSeenDate: '2026-11-03',
    source: 'user_approved',
  }

  async function learn(existing: ReturnType<typeof makeCategorizationTemplate>, overrides: Partial<TemplateUpsertParams> = {}) {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: null }) // update
    await insertOrUpdateTemplate(supabase as never, 'company-1', { ...params, ...overrides }, existing)
    const [payload] = findCalls('categorization_templates', 'update')[0] as [Record<string, unknown>]
    return payload
  }

  it('reverse charge on a pair learned without moms is a correction: the template takes the booked moms', async () => {
    const payload = await learn(makeCategorizationTemplate({ ...SAAS_PAIR, vat_treatment: null, vat_account: null, occurrence_count: 3, corrections: 0 }))
    expect(payload).toMatchObject({ vat_treatment: 'reverse_charge', vat_account: '2645', occurrence_count: 1, corrections: 1 })
  })

  it('a rate on a reverse-charge pair is a correction', async () => {
    const payload = await learn(
      makeCategorizationTemplate({ ...SAAS_PAIR, vat_treatment: 'reverse_charge', vat_account: '2645', occurrence_count: 2, corrections: 0 }),
      { vatTreatment: 'standard_25', vatAccount: '2641' },
    )
    expect(payload).toMatchObject({ vat_treatment: 'standard_25', vat_account: '2641', occurrence_count: 1, corrections: 1 })
  })

  it('a booking without moms is a correction of a reverse-charge pair', async () => {
    const payload = await learn(
      makeCategorizationTemplate({ ...SAAS_PAIR, vat_treatment: 'reverse_charge', vat_account: '2645', occurrence_count: 2, corrections: 0 }),
      { vatTreatment: null, vatAccount: null },
    )
    expect(payload).toMatchObject({ vat_treatment: null, occurrence_count: 1, corrections: 1 })
  })

  it('a booking without moms re-approves a rated pair: a company not VAT-registered replays it without moms', async () => {
    const payload = await learn(
      makeCategorizationTemplate({ ...SAAS_PAIR, vat_treatment: 'standard_25', vat_account: '2641', occurrence_count: 8, corrections: 0 }),
      { vatTreatment: null, vatAccount: null },
    )
    expect(payload.occurrence_count).toBe(9)
    expect(payload).not.toHaveProperty('corrections')
    expect(payload).not.toHaveProperty('vat_treatment')
  })

  it('another rate is a correction: the whole booking is compared, moms included', async () => {
    const payload = await learn(
      makeCategorizationTemplate({ debit_account: '5800', credit_account: '1930', vat_treatment: 'reduced_12', vat_account: '2641', occurrence_count: 6, corrections: 0 }),
      { debitAccount: '5800', vatTreatment: 'standard_25', vatAccount: '2641' },
    )
    expect(payload).toMatchObject({ vat_treatment: 'standard_25', occurrence_count: 1, corrections: 1 })
  })

  it('unknown moms on a pair learned without moms is a correction, never one more approval of none', async () => {
    const payload = await learn(
      makeCategorizationTemplate({ debit_account: '5010', credit_account: '1930', vat_treatment: null, vat_account: null, occurrence_count: 7, corrections: 0 }),
      { debitAccount: '5010', vatTreatment: 'unknown', vatAccount: '2641' },
    )
    expect(payload).toMatchObject({ vat_treatment: 'unknown', vat_account: '2641', occurrence_count: 1, corrections: 1 })
  })

  it('a booking without moms corrects a rated pair when the company is VAT-registered', async () => {
    const payload = await learn(
      makeCategorizationTemplate({ ...SAAS_PAIR, vat_treatment: 'standard_25', vat_account: '2641', occurrence_count: 8, corrections: 0 }),
      { vatTreatment: null, vatAccount: null, vatRegistered: true },
    )
    expect(payload).toMatchObject({ vat_treatment: null, occurrence_count: 1, corrections: 1 })
  })

  it('a booking without moms corrects a pair whose moms is unknown', async () => {
    const payload = await learn(
      makeCategorizationTemplate({ ...SAAS_PAIR, vat_treatment: 'unknown', vat_account: '2641', occurrence_count: 2, corrections: 0 }),
      { vatTreatment: null, vatAccount: null },
    )
    expect(payload).toMatchObject({ vat_treatment: null, occurrence_count: 1, corrections: 1 })
  })

  it('the template\'s own replay is no correction: a pair with unknown moms booked as it replays stays unknown', async () => {
    const payload = await learn(
      makeCategorizationTemplate({ ...SAAS_PAIR, vat_treatment: 'unknown', vat_account: '2641', occurrence_count: 2, corrections: 0 }),
      { vatTreatment: null, vatAccount: null, momsAsTemplate: true },
    )
    expect(payload.occurrence_count).toBe(3)
    expect(payload).not.toHaveProperty('vat_treatment')
    expect(payload).not.toHaveProperty('corrections')
  })

  it('unknown moms again on a pair whose moms is unknown is a re-approval', async () => {
    const payload = await learn(
      makeCategorizationTemplate({ ...SAAS_PAIR, vat_treatment: 'unknown', vat_account: '2641', occurrence_count: 2, corrections: 0 }),
      { vatTreatment: 'unknown', vatAccount: '2641' },
    )
    expect(payload.occurrence_count).toBe(3)
    expect(payload).not.toHaveProperty('vat_treatment')
  })

  it('the same moms on the same accounts stays a re-approval', async () => {
    const payload = await learn(makeCategorizationTemplate({ ...SAAS_PAIR, vat_treatment: 'reverse_charge', vat_account: '2645', occurrence_count: 3, corrections: 0 }))
    expect(payload.occurrence_count).toBe(4)
    expect(payload).not.toHaveProperty('corrections')
    expect(payload).not.toHaveProperty('vat_treatment')
  })

  it('an SIE import with other moms on the same accounts is a correction, as other accounts are: never a count of the old moms', async () => {
    const payload = await learn(
      makeCategorizationTemplate({ ...SAAS_PAIR, vat_treatment: 'reverse_charge', vat_account: '2645', occurrence_count: 2, corrections: 0, source: 'user_approved' }),
      { vatTreatment: null, vatAccount: null, source: 'sie_import', occurrenceCount: 5 },
    )
    expect(payload).toMatchObject({ occurrence_count: 5, corrections: 1, vat_treatment: null, source: 'user_approved' })
  })

  it('SIE history of unknown moms corrects a template learned without moms: it no longer counts as one more booking without', async () => {
    const payload = await learn(
      makeCategorizationTemplate({ ...SAAS_PAIR, vat_treatment: null, vat_account: null, occurrence_count: 3, corrections: 0 }),
      { vatTreatment: 'unknown', vatAccount: '2641', source: 'sie_import', occurrenceCount: 9 },
    )
    expect(payload).toMatchObject({ occurrence_count: 9, corrections: 1, vat_treatment: 'unknown' })
  })

  it('SIE history at 6 % corrects a 12 % template instead of moving its last_seen_date past the rate change', async () => {
    const payload = await learn(
      makeCategorizationTemplate({ ...SAAS_PAIR, vat_treatment: 'reduced_12', vat_account: '2641', occurrence_count: 4, corrections: 0, last_seen_date: '2026-02-10' }),
      { vatTreatment: 'reduced_6', vatAccount: '2641', source: 'sie_import', occurrenceCount: 6, lastSeenDate: '2026-05-31' },
    )
    expect(payload).toMatchObject({ occurrence_count: 6, corrections: 1, vat_treatment: 'reduced_6' })
  })

  it('SIE history without moms re-approves a 25 % pair for a company not known to be registered, and keeps its rate', async () => {
    const payload = await learn(
      makeCategorizationTemplate({ ...SAAS_PAIR, vat_treatment: 'standard_25', vat_account: '2641', occurrence_count: 2, corrections: 0, source: 'user_approved' }),
      { vatTreatment: null, vatAccount: null, linePattern: null, source: 'sie_import', occurrenceCount: 3 },
    )
    expect(payload).toMatchObject({ occurrence_count: 5 })
    expect(payload).not.toHaveProperty('vat_treatment')
    expect(payload).not.toHaveProperty('vat_account')
  })

  it('SIE history without moms corrects a 25 % pair for a VAT-registered company', async () => {
    const payload = await learn(
      makeCategorizationTemplate({ ...SAAS_PAIR, vat_treatment: 'standard_25', vat_account: '2641', occurrence_count: 2, corrections: 0 }),
      { vatTreatment: null, vatAccount: null, linePattern: null, source: 'sie_import', occurrenceCount: 3, vatRegistered: true },
    )
    expect(payload).toMatchObject({ occurrence_count: 3, corrections: 1, vat_treatment: null })
  })

  it('a re-approval that writes a pattern writes its moms fields beside it', async () => {
    const pattern = [
      { account: '5420', side: 'debit', type: 'business', ratio: 1 },
      { account: '2641', side: 'debit', type: 'vat', vat_rate: 0.25 },
    ] as never
    const payload = await learn(
      makeCategorizationTemplate({ ...SAAS_PAIR, vat_treatment: null, vat_account: null, occurrence_count: 3, corrections: 0, line_pattern: pattern }),
      { vatTreatment: 'standard_25', vatAccount: '2641', linePattern: pattern, source: 'sie_import', occurrenceCount: 2 },
    )
    expect(payload).toMatchObject({ occurrence_count: 5, line_pattern: pattern, vat_treatment: 'standard_25', vat_account: '2641' })
    expect(payload).not.toHaveProperty('corrections')
  })

  const RATED_PATTERN = [
    { account: '5420', side: 'debit', type: 'business', ratio: 1 },
    { account: '2641', side: 'debit', type: 'vat', vat_rate: 0.25 },
  ] as never

  it('a pattern template is compared on the moms of its pattern, not its field', async () => {
    const payload = await learn(
      makeCategorizationTemplate({ ...SAAS_PAIR, vat_treatment: null, vat_account: null, occurrence_count: 3, corrections: 0, line_pattern: RATED_PATTERN }),
      { vatTreatment: 'standard_25', vatAccount: '2641' },
    )
    expect(payload.occurrence_count).toBe(4)
    expect(payload).not.toHaveProperty('corrections')
  })

  it('a booking without moms leaves a pattern of several rated moms lines alone unless the company is known to be VAT-registered', async () => {
    const SALES_PATTERN = [
      { account: '3001', side: 'credit', type: 'business', ratio: 0.5 },
      { account: '3002', side: 'credit', type: 'business', ratio: 0.5 },
      { account: '2611', side: 'credit', type: 'vat', vat_rate: 0.25 },
      { account: '2621', side: 'credit', type: 'vat', vat_rate: 0.12 },
    ] as never
    const held = makeCategorizationTemplate({ debit_account: '1930', credit_account: '3001', vat_treatment: 'standard_25', vat_account: '2611', occurrence_count: 4, corrections: 0, line_pattern: SALES_PATTERN })
    const kept = await learn(held, { debitAccount: '1930', creditAccount: '3001', vatTreatment: null, vatAccount: null })
    expect(kept.occurrence_count).toBe(5)
    expect(kept).not.toHaveProperty('line_pattern')
    const corrected = await learn(held, { debitAccount: '1930', creditAccount: '3001', vatTreatment: null, vatAccount: null, vatRegistered: true })
    expect(corrected).toMatchObject({ occurrence_count: 1, corrections: 1, line_pattern: null })
  })

  it('other moms on a pattern template is a correction that replaces the pattern with the booked pair', async () => {
    const payload = await learn(
      makeCategorizationTemplate({ ...SAAS_PAIR, vat_treatment: null, vat_account: null, occurrence_count: 3, corrections: 0, line_pattern: RATED_PATTERN }),
    )
    expect(payload).toMatchObject({ vat_treatment: 'reverse_charge', occurrence_count: 1, corrections: 1, line_pattern: null })
  })
})

describe('upsertCounterpartyTemplate: the moms is read off the booked amounts', () => {
  /** A purchase booked with its underlag's moms: 2641 states no rate in its text. */
  function statedMomsPurchase(merchant: string, amount: number, moms: number, account = '5010') {
    const tx = makeTransaction({ merchant_name: merchant, amount: -amount, date: '2026-10-27' })
    const booked = buildMappingResultFromCategory('expense_other', tx, true, 'aktiebolag', 'standard_25', moms, null)
    booked.debit_account = account
    return { tx, booked }
  }

  async function upsert(existing: ReturnType<typeof makeCategorizationTemplate> | null, tx: ReturnType<typeof makeTransaction>, booked: ReturnType<typeof buildMappingResultFromCategory>, options = {}) {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: existing }) // findTemplateByKey by name
    if (!existing) enqueue({ data: null }) // by alias
    enqueue({ data: null }) // write
    await upsertCounterpartyTemplate(supabase as never, 'company-1', tx, booked, 'user_approved', options)
    return { updates: findCalls('categorization_templates', 'update'), inserts: findCalls('categorization_templates', 'insert') }
  }

  it('a mixed invoice\'s moms (125 kr on 725 kr) is learned as unknown, not as 25 % and not as none', async () => {
    const { tx, booked } = statedMomsPurchase('FORRADSHYRA AB', 725, 125)
    expect(booked.vat_lines).toEqual([expect.objectContaining({ account_number: '2641', debit_amount: 125 })])
    const { inserts } = await upsert(null, tx, booked)
    expect(inserts[0][0]).toMatchObject({ vat_treatment: 'unknown', vat_account: '2641', debit_account: '5010' })
  })

  it('a booking with moms corrects a pair learned without it: the reported case, counted as a confirmation before', async () => {
    const { tx, booked } = statedMomsPurchase('FORRADSHYRA AB', 725, 125)
    const held = makeCategorizationTemplate({ counterparty_name: 'forradshyra', debit_account: '5010', credit_account: '1930', vat_treatment: null, vat_account: null, occurrence_count: 7 })
    const { updates } = await upsert(held, tx, booked)
    expect(updates[0][0]).toMatchObject({ vat_treatment: 'unknown', vat_account: '2641', occurrence_count: 1, corrections: 1 })
  })

  it('an underlag\'s moms at 12 % reads as 12 % off the amounts: a 12 % template is re-approved', async () => {
    // 12 % of the net 647,32 kr is 77,68 kr; the line says "enligt underlag", not 12 %.
    const { tx, booked } = statedMomsPurchase('RESTAURANG X', 725, 77.68, '5800')
    expect(booked.vat_lines[0].description).toBe('Ingående moms (enligt underlag)')
    const held = makeCategorizationTemplate({ counterparty_name: 'restaurang x', debit_account: '5800', credit_account: '1930', vat_treatment: 'reduced_12', vat_account: '2641', occurrence_count: 6 })
    const { updates } = await upsert(held, tx, booked)
    expect(updates[0][0]).toMatchObject({ occurrence_count: 7 })
    expect(updates[0][0]).not.toHaveProperty('vat_treatment')
  })

  it('a 25 % booking on a pair whose moms is unknown is a correction to 25 %', async () => {
    const { tx, booked } = statedMomsPurchase('FORRADSHYRA AB', 725, 145)
    const held = makeCategorizationTemplate({ counterparty_name: 'forradshyra', debit_account: '5010', credit_account: '1930', vat_treatment: 'unknown', vat_account: '2641', occurrence_count: 2 })
    const { updates } = await upsert(held, tx, booked)
    expect(updates[0][0]).toMatchObject({ vat_treatment: 'standard_25', occurrence_count: 1, corrections: 1 })
  })

  it('booked on the template itself, a pair with unknown moms stays unknown: its replay books none, and that is no evidence of none', async () => {
    const held = makeCategorizationTemplate({ id: 'tmpl-store', counterparty_name: 'forradshyra', debit_account: '5010', credit_account: '1930', vat_treatment: 'unknown', vat_account: '2641', occurrence_count: 2 })
    const tx = makeTransaction({ merchant_name: 'FORRADSHYRA AB', amount: -725, date: '2026-11-26' })
    const booked = buildMappingResultFromCounterpartyTemplate({ template: held, matchMethod: 'exact_alias', confidence: 0.6 }, tx, 'aktiebolag', true)
    expect(booked.vat_lines).toEqual([])
    const { updates } = await upsert(held, tx, booked, { bookedOnTemplateId: 'tmpl-store', vatRegistered: true })
    expect(updates[0][0]).toMatchObject({ occurrence_count: 3 })
    expect(updates[0][0]).not.toHaveProperty('vat_treatment')
  })
})

describe('buildMappingResultFromCounterpartyTemplate: unknown moms is never booked as none on its own', () => {
  it('a pair with unknown moms books no moms line and asks for a review', () => {
    const template = makeCategorizationTemplate({ debit_account: '5010', credit_account: '1930', vat_treatment: 'unknown', vat_account: '2641', occurrence_count: 9 })
    const tx = makeTransaction({ merchant_name: 'FORRADSHYRA AB', amount: -725 })
    const result = buildMappingResultFromCounterpartyTemplate({ template, matchMethod: 'exact_alias', confidence: 0.9 }, tx, 'aktiebolag', true)
    expect(result.vat_lines).toEqual([])
    expect(result.requires_review).toBe(true)
  })

  it('a pattern with a moms line without a rate asks for a review', () => {
    const template = makeCategorizationTemplate({
      debit_account: '5010',
      credit_account: '1930',
      vat_treatment: 'unknown',
      line_pattern: [
        { account: '5010', type: 'business', side: 'debit', ratio: 0.6 },
        { account: '5060', type: 'business', side: 'debit', ratio: 0.4 },
        { account: '2641', type: 'vat', side: 'debit' },
      ],
    })
    const tx = makeTransaction({ merchant_name: 'FORRADSHYRA AB', amount: -725 })
    const result = buildMappingResultFromCounterpartyTemplate({ template, matchMethod: 'exact_alias', confidence: 0.9 }, tx, 'aktiebolag', true)
    expect(result.requires_review).toBe(true)
    expect(result.vat_lines.some((l) => l.account_number === '2641')).toBe(false)
  })

  it('a rated pair still books its moms without a review', () => {
    const template = makeCategorizationTemplate({ debit_account: '5010', credit_account: '1930', vat_treatment: 'standard_25', vat_account: '2641', occurrence_count: 9 })
    const tx = makeTransaction({ merchant_name: 'FORRADSHYRA AB', amount: -725 })
    const result = buildMappingResultFromCounterpartyTemplate({ template, matchMethod: 'exact_alias', confidence: 0.9 }, tx, 'aktiebolag', true)
    expect(result.vat_lines).toEqual([expect.objectContaining({ account_number: '2641', debit_amount: 145 })])
    expect(result.requires_review).toBe(false)
  })
})

describe('verifikatTemplateShape: a voucher\'s moms of no one rate', () => {
  it('reads it as unknown on the moms account, never dropping the moms line', () => {
    const shape = verifikatTemplateShape([
      { account: '1930', amount: -725 },
      { account: '5010', amount: 600 },
      { account: '2641', amount: 125 },
    ])
    expect(shape).toMatchObject({ debitAccount: '5010', creditAccount: '1930', vatTreatment: 'unknown', vatAccount: '2641', accountSet: '2641+5010' })
  })

  it('still reads a clean 25 % voucher as 25 %', () => {
    const shape = verifikatTemplateShape([
      { account: '1930', amount: -725 },
      { account: '5010', amount: 580 },
      { account: '2641', amount: 145 },
    ])
    expect(shape).toMatchObject({ vatTreatment: 'standard_25', vatAccount: '2641' })
  })

  it('reads utgående moms at the rate its account names: a payout with a fee beside it stays 25 %', () => {
    const shape = verifikatTemplateShape([
      { account: '1930', amount: 970 },
      { account: '6570', amount: 30 },
      { account: '3001', amount: -800 },
      { account: '2611', amount: -200 },
    ])
    expect(shape).toMatchObject({ vatTreatment: 'standard_25' })
    expect(shape?.linePattern?.filter((e) => e.type === 'vat')).toEqual([
      { account: '2611', type: 'vat', side: 'credit', vat_rate: 0.25 },
    ])
  })

  it('reads two 2641 lines as one moms: 25 % of the purchase is 25 %, booked once', () => {
    const shape = verifikatTemplateShape([
      { account: '1930', amount: -1000 },
      { account: '4010', amount: 400 },
      { account: '2641', amount: 100 },
      { account: '5410', amount: 400 },
      { account: '2641', amount: 100 },
    ])
    expect(shape).toMatchObject({ vatTreatment: 'standard_25' })
    expect(shape?.linePattern?.filter((e) => e.type === 'vat')).toEqual([
      { account: '2641', type: 'vat', side: 'debit', vat_rate: 0.25 },
    ])
  })

  it('reads 2641 beside another moms account as unknown: the base of each is unknowable', () => {
    const shape = verifikatTemplateShape([
      { account: '1930', amount: -1000 },
      { account: '4010', amount: 800 },
      { account: '2641', amount: 250 },
      { account: '2611', amount: -50 },
    ])
    expect(shape).toMatchObject({ vatTreatment: 'unknown' })
  })
})

describe('reviewsUnknownVat', () => {
  it('asks for the moms of an unknown-moms template unless the company is known not to book moms', () => {
    const unknown = { vat_treatment: 'unknown' as const, line_pattern: null }
    expect(reviewsUnknownVat(unknown, true)).toBe(true)
    expect(reviewsUnknownVat(unknown, undefined)).toBe(true)
    expect(reviewsUnknownVat(unknown, false)).toBe(false)
    expect(reviewsUnknownVat({ vat_treatment: 'standard_25', line_pattern: null }, true)).toBe(false)
  })
})

describe('learnedMoms and hasUnknownVat', () => {
  it('reads a pair off its field and a pattern off its moms lines', () => {
    expect(learnedMoms({ vat_treatment: null, line_pattern: null })).toBe('none')
    expect(learnedMoms({ vat_treatment: 'exempt', line_pattern: null })).toBe('none')
    expect(learnedMoms({ vat_treatment: 'reduced_12', line_pattern: null })).toBe('reduced_12')
    expect(learnedMoms({ vat_treatment: 'reverse_charge_domestic', line_pattern: null })).toBe('reverse_charge')
    expect(learnedMoms({ vat_treatment: 'unknown', line_pattern: null })).toBe('unknown')
    expect(learnedMoms({ vat_treatment: null, line_pattern: [{ account: '2641', type: 'vat', side: 'debit', vat_rate: 0.06 }, { account: '4010', type: 'business', side: 'debit', ratio: 1 }] })).toBe('reduced_6')
    expect(learnedMoms({ vat_treatment: 'standard_25', line_pattern: [{ account: '2641', type: 'vat', side: 'debit' }, { account: '4010', type: 'business', side: 'debit', ratio: 1 }] })).toBe('unknown')
  })

  it('a template is unknown-moms only when its moms could not be read', () => {
    expect(hasUnknownVat({ vat_treatment: 'unknown', line_pattern: null })).toBe(true)
    expect(hasUnknownVat({ vat_treatment: null, line_pattern: null })).toBe(false)
    expect(hasUnknownVat({ vat_treatment: 'standard_25', line_pattern: null })).toBe(false)
  })
})

describe('upsertCounterpartyTemplate: a booking whose moms contradicts the learned pair', () => {
  it('an EU reverse-charge purchase on a pair learned without moms teaches the template reverse charge', async () => {
    const { tx, booked } = reverseChargePurchase('ANTHROPIC IRELAND', 'eu_services', '5420')
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeCategorizationTemplate({ counterparty_name: 'anthropic ireland', ...SAAS_PAIR, vat_treatment: null, vat_account: null, occurrence_count: 2 }) })
    enqueue({ data: null }) // update

    await upsertCounterpartyTemplate(supabase as never, 'company-1', tx, booked, 'user_approved')

    const [payload] = findCalls('categorization_templates', 'update')[0] as [Record<string, unknown>]
    expect(payload).toMatchObject({ vat_treatment: 'reverse_charge', occurrence_count: 1, corrections: 1 })
  })

  it('a reverse-charge purchase at 12 % takes an occurrence back from a template on another account without moms', async () => {
    const { tx, booked } = twelvePercentPurchase('CLOUDFLARE', '5420')
    expect(booked.vat_lines.map((l) => l.account_number)).toContain('4536')
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeCategorizationTemplate({ id: 'tmpl-cf', counterparty_name: 'cloudflare', debit_account: '6110', credit_account: '1930', vat_treatment: null, occurrence_count: 2 }) })
    enqueue({ data: null }) // update

    await upsertCounterpartyTemplate(supabase as never, 'company-1', tx, booked, 'user_approved')

    expect(findCalls('categorization_templates', 'update')).toEqual([[{ occurrence_count: 1, confidence: calculateConfidence(1) }]])
    expect(findCalls('categorization_templates', 'eq')).toContainEqual(['id', 'tmpl-cf'])
    expect(findCalls('categorization_templates', 'insert')).toHaveLength(0)
  })

  it('switches off a template on the same account without moms when its last occurrence comes off', async () => {
    const { tx, booked } = twelvePercentPurchase('GitHub', '5420')
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeCategorizationTemplate({ counterparty_name: 'github', ...SAAS_PAIR, vat_treatment: null, occurrence_count: 1 }) })
    enqueue({ data: null }) // update

    await upsertCounterpartyTemplate(supabase as never, 'company-1', tx, booked, 'user_approved')

    expect(findCalls('categorization_templates', 'update')).toEqual([[{ is_active: false }]])
  })

  it('a habit with a long history loses one occurrence, not the template', async () => {
    const { tx, booked } = twelvePercentPurchase('ATLASSIAN', '5420')
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeCategorizationTemplate({ counterparty_name: 'atlassian', ...SAAS_PAIR, vat_treatment: null, occurrence_count: 10 }) })
    enqueue({ data: null }) // update

    await upsertCounterpartyTemplate(supabase as never, 'company-1', tx, booked, 'user_approved')

    expect(findCalls('categorization_templates', 'update')).toEqual([[{ occurrence_count: 9, confidence: calculateConfidence(9) }]])
  })

  it('leaves a reverse-charge template on another account: it may be right for the same name\'s other purchases', async () => {
    const { tx, booked } = twelvePercentPurchase('GOOGLE', '6540')
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeCategorizationTemplate({ counterparty_name: 'google', ...SAAS_PAIR, vat_treatment: 'reverse_charge', vat_account: '2645', occurrence_count: 1 }) })

    await upsertCounterpartyTemplate(supabase as never, 'company-1', tx, booked, 'user_approved')

    expect(findCalls('categorization_templates', 'update')).toHaveLength(0)
  })

  it('leaves a template that already books reverse charge on the same account', async () => {
    const { tx, booked } = twelvePercentPurchase('GitHub', '5420')
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeCategorizationTemplate({ counterparty_name: 'github', ...SAAS_PAIR, vat_treatment: 'reverse_charge', vat_account: '2645' }) })

    await upsertCounterpartyTemplate(supabase as never, 'company-1', tx, booked, 'user_approved')

    expect(findCalls('categorization_templates', 'update')).toHaveLength(0)
    expect(findCalls('categorization_templates', 'insert')).toHaveLength(0)
  })

  it('leaves a rule the person set to book on its own, and a switched-off template', async () => {
    for (const held of [{ mode: 'auto' as const }, { is_active: false }]) {
      const { tx, booked } = twelvePercentPurchase('GitHub', '5420')
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: makeCategorizationTemplate({ counterparty_name: 'github', ...SAAS_PAIR, vat_treatment: null, ...held }) })

      await upsertCounterpartyTemplate(supabase as never, 'company-1', tx, booked, 'user_approved')

      expect(findCalls('categorization_templates', 'update')).toHaveLength(0)
    }
  })

  it('leaves a template that is not an expense: a supplier payment or a transfer books no moms of its own', async () => {
    for (const pair of [{ debit_account: '2440', credit_account: '1930' }, { debit_account: '1940', credit_account: '1930' }]) {
      const { tx, booked } = twelvePercentPurchase('GitHub', '5420')
      const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
      enqueue({ data: makeCategorizationTemplate({ counterparty_name: 'github', ...pair, vat_treatment: null, occurrence_count: 1 }) })

      await upsertCounterpartyTemplate(supabase as never, 'company-1', tx, booked, 'user_approved')

      expect(findCalls('categorization_templates', 'update')).toHaveLength(0)
    }
  })

  it('writes nothing when no template holds the counterparty', async () => {
    const { tx, booked } = twelvePercentPurchase('GitHub', '5420')
    const { supabase, findCalls } = createQueuedMockSupabase()

    await upsertCounterpartyTemplate(supabase as never, 'company-1', tx, booked, 'user_approved')

    expect(findCalls('categorization_templates', 'update')).toHaveLength(0)
    expect(findCalls('categorization_templates', 'insert')).toHaveLength(0)
  })
})

describe('unlearnCounterpartyTemplate: only what the template holds now', () => {
  const BANK_ROW = { merchant_name: 'GitHub', original_description: 'GitHub', description: 'GitHub' }
  const WITHOUT_MOMS = [
    { account_number: '5420', debit_amount: 40.72, credit_amount: 0 },
    { account_number: '1930', debit_amount: 0, credit_amount: 40.72 },
  ]

  it('an old booking without moms does not switch off a template since corrected to reverse charge', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeCategorizationTemplate({ counterparty_name: 'github', ...SAAS_PAIR, vat_treatment: 'reverse_charge', vat_account: '2645', occurrence_count: 1 }) })

    const outcome = await unlearnCounterpartyTemplate(supabase as never, 'company-1', BANK_ROW, WITHOUT_MOMS)

    expect(outcome).toBeNull()
    expect(findCalls('categorization_templates', 'update')).toHaveLength(0)
  })

  it('a booking without moms still takes its occurrence back from a template without moms', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: makeCategorizationTemplate({ counterparty_name: 'github', ...SAAS_PAIR, vat_treatment: null, occurrence_count: 1 }) })
    enqueue({ data: null }) // update

    expect(await unlearnCounterpartyTemplate(supabase as never, 'company-1', BANK_ROW, WITHOUT_MOMS)).toBe('deactivated')
  })

  it('a booking without moms takes its occurrence back from a rated template (a company not VAT-registered)', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: makeCategorizationTemplate({ counterparty_name: 'github', ...SAAS_PAIR, vat_treatment: 'standard_25', vat_account: '2641', occurrence_count: 4 }) })
    enqueue({ data: null }) // update

    expect(await unlearnCounterpartyTemplate(supabase as never, 'company-1', BANK_ROW, WITHOUT_MOMS)).toBe('decremented')
  })

  it('for a VAT-registered company an old booking without moms does not switch off a template since corrected to a rate', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeCategorizationTemplate({ counterparty_name: 'github', ...SAAS_PAIR, vat_treatment: 'standard_25', vat_account: '2641', occurrence_count: 1 }) })

    expect(await unlearnCounterpartyTemplate(supabase as never, 'company-1', BANK_ROW, WITHOUT_MOMS, true)).toBeNull()
    expect(findCalls('categorization_templates', 'update')).toHaveLength(0)
  })

  it('for a company not VAT-registered a booking without moms is an unknown-moms template\'s own: its occurrence comes back', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: makeCategorizationTemplate({ counterparty_name: 'github', ...SAAS_PAIR, vat_treatment: 'unknown', vat_account: '2641', occurrence_count: 2 }) })
    enqueue({ data: null }) // update

    expect(await unlearnCounterpartyTemplate(supabase as never, 'company-1', BANK_ROW, WITHOUT_MOMS, false)).toBe('decremented')
  })

  it('an old booking without moms does not switch off a template since corrected to unknown moms', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeCategorizationTemplate({ counterparty_name: 'github', ...SAAS_PAIR, vat_treatment: 'unknown', vat_account: '2641', occurrence_count: 1 }) })

    expect(await unlearnCounterpartyTemplate(supabase as never, 'company-1', BANK_ROW, WITHOUT_MOMS)).toBeNull()
    expect(findCalls('categorization_templates', 'update')).toHaveLength(0)
  })

  it('a booking at another rate does not switch off a template since corrected to it', async () => {
    const { supabase, enqueue, findCalls } = createQueuedMockSupabase()
    enqueue({ data: makeCategorizationTemplate({ counterparty_name: 'github', ...SAAS_PAIR, vat_treatment: 'reduced_12', vat_account: '2641', occurrence_count: 1 }) })

    const at25 = [
      { account_number: '5420', debit_amount: 80, credit_amount: 0 },
      { account_number: '2641', debit_amount: 20, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: 100 },
    ]
    expect(await unlearnCounterpartyTemplate(supabase as never, 'company-1', BANK_ROW, at25)).toBeNull()
    expect(findCalls('categorization_templates', 'update')).toHaveLength(0)
  })

  it('a booking with the template\'s own moms of no one rate takes its occurrence back', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: makeCategorizationTemplate({ counterparty_name: 'github', ...SAAS_PAIR, vat_treatment: 'unknown', vat_account: '2641', occurrence_count: 3 }) })
    enqueue({ data: null }) // update

    const mixed = [
      { account_number: '5420', debit_amount: 600, credit_amount: 0 },
      { account_number: '2641', debit_amount: 125, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: 725 },
    ]
    expect(await unlearnCounterpartyTemplate(supabase as never, 'company-1', BANK_ROW, mixed)).toBe('decremented')
  })

  it('moms lines that take part of each other back are read net: a 25 % booking with an inline correction is still 25 %', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: makeCategorizationTemplate({ counterparty_name: 'github', ...SAAS_PAIR, vat_treatment: 'standard_25', vat_account: '2641', occurrence_count: 3 }) })
    enqueue({ data: null }) // update

    const corrected = [
      { account_number: '5420', debit_amount: 580, credit_amount: 0 },
      { account_number: '2641', debit_amount: 170, credit_amount: 0 },
      { account_number: '2641', debit_amount: 0, credit_amount: 25 },
      { account_number: '1930', debit_amount: 0, credit_amount: 725 },
    ]
    expect(await unlearnCounterpartyTemplate(supabase as never, 'company-1', BANK_ROW, corrected)).toBe('decremented')
  })

  it('the pair\'s own accounts are not read as moms: a template booked on a moms account is still unlearned', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: makeCategorizationTemplate({ counterparty_name: 'github', debit_account: '2641', credit_account: '1930', vat_treatment: null, vat_account: null, occurrence_count: 2 }) })
    enqueue({ data: null }) // update

    const lines = [
      { account_number: '2641', debit_amount: 100, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: 100 },
    ]
    expect(await unlearnCounterpartyTemplate(supabase as never, 'company-1', BANK_ROW, lines)).toBe('decremented')
  })
})
