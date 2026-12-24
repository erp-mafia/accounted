import { describe, expect, it } from 'vitest'
import {
  buildMerchantHistory,
  getSuggestedCategories,
  getSuggestedTemplates,
  mappingRuleMatches,
  merchantHistoryFor,
  rowProposal,
  type MerchantHistoryMap,
  type SuggestedTemplate,
} from '../category-suggestions'
import { makeTransaction } from '@/tests/helpers'
import type { Transaction } from '@/types'

/**
 * Suggestions must carry signal tied to THIS
 * transaction. The old company-wide frequency fallback emitted an identical
 * ~0.5 four-way spread on every transaction: noise agents correctly
 * distrusted. History is now counterparty-keyed with provenance; when no
 * source matches, the honest answer is an empty list.
 */

const tx = (overrides: Partial<Transaction> = {}): Transaction =>
  ({
    id: 'tx-1',
    company_id: 'company-1',
    date: '2026-06-01',
    description: 'KORTKÖP POLARN O PYRET',
    amount: -500,
    currency: 'SEK',
    merchant_name: 'Polarn O. Pyret',
    ...overrides,
  }) as Transaction

describe('buildMerchantHistory / merchantHistoryFor', () => {
  const rows = [
    { merchant_name: 'Polarn O. Pyret', category: 'expense_office' },
    { merchant_name: 'polarn o. pyret', category: 'expense_office' },
    { merchant_name: 'Polarn O. Pyret', category: 'expense_consumables' },
    { merchant_name: 'DNB Bank', category: 'expense_bank_fees' },
    { merchant_name: null, category: 'expense_other' },
    { merchant_name: 'Ghost AB', category: null },
  ]

  it('groups case-insensitively by merchant and ignores null merchants/categories', () => {
    const map = buildMerchantHistory(rows)
    expect(merchantHistoryFor(map, 'POLARN O. PYRET')).toEqual({
      expense_office: 2,
      expense_consumables: 1,
    })
    expect(merchantHistoryFor(map, 'DNB Bank')).toEqual({ expense_bank_fees: 1 })
    expect(merchantHistoryFor(map, 'Unknown Vendor')).toEqual({})
    expect(merchantHistoryFor(map, null)).toEqual({})
  })

  it('falls back to the description when merchant_name is null (card purchases)', () => {
    // Bank feeds only carry counterparty names for transfers; card purchases
    // arrive with merchant_name null and the merchant buried in a descriptor
    // whose tail (product, city) changes between charges. All of these are
    // one counterparty: the reported Anthropic no-signal bug.
    const map = buildMerchantHistory([
      { merchant_name: null, description: 'ANTHROPIC* CLAUDE SUB SAN FRANCISCO', category: 'expense_software' },
      { merchant_name: null, description: 'ANTHROPIC*CLAUDE SUB +14155551234', category: 'expense_software' },
      { merchant_name: 'Anthropic', description: 'irrelevant when merchant_name set', category: 'expense_software' },
    ])
    expect(merchantHistoryFor(map, null, 'ANTHROPIC* CLAUDE SUB LONDON')).toEqual({
      expense_software: 3,
    })
    expect(merchantHistoryFor(map, 'Anthropic')).toEqual({ expense_software: 3 })
  })

  it('anchors on original_description so user renames do not sever history', () => {
    // description is a mutable working title; a user renaming the row to
    // "Software" must not detach it from the raw bank descriptor identity.
    const map = buildMerchantHistory([
      {
        merchant_name: null,
        description: 'Software',
        original_description: 'ANTHROPIC* CLAUDE SUB SAN FRANCISCO',
        category: 'expense_software',
      },
    ])
    expect(merchantHistoryFor(map, null, 'ANTHROPIC*CLAUDE SUB +14155551234')).toEqual({
      expense_software: 1,
    })
    // Renamed title itself is NOT a key when the raw descriptor exists.
    expect(merchantHistoryFor(map, null, 'Software')).toEqual({})
  })
})

describe('getSuggestedCategories: mapping rules on custom accounts', () => {
  const rule = (over: Record<string, unknown> = {}) =>
    ({
      id: 'rule-1',
      company_id: 'company-1',
      is_active: true,
      merchant_pattern: 'Myrorna',
      description_pattern: null,
      mcc_codes: null,
      debit_account: '4020',
      credit_account: '1930',
      default_private: false,
      confidence_score: 0.9,
      priority: 10,
      source: 'user',
      user_description: null,
      ...over,
      // MappingRule carries many more columns; only the fields the suggestion
      // engine reads are modelled here.
    }) as never

  it('surfaces a rule booking on a custom account instead of silently dropping it', async () => {
    const result = getSuggestedCategories(
      tx({ merchant_name: 'Myrorna', description: 'MYRORNA BUTIK 1' }),
      [rule()],
      {},
      null,
    )
    // 4020 is outside the fixed category maps: the old reverse-lookup
    // returned null and the rule vanished with no diagnostic.
    expect(result.length).toBe(1)
    expect(result[0]).toMatchObject({
      category: 'expense_other',
      account: '4020',
      source: 'mapping_rule',
      confidence: 0.9,
    })
    expect(result[0].match_reason).toMatch(/konto 4020/)
  })

  it('surfaces an unmapped INCOME account with the custom-account diagnostic', async () => {
    const result = getSuggestedCategories(
      tx({ amount: 100, merchant_name: 'Myrorna', description: 'SWISH MYRORNA' }),
      [rule({ debit_account: '3020' })],
      {},
      null,
    )
    expect(result.length).toBe(1)
    expect(result[0]).toMatchObject({
      category: 'income_other',
      account: '3020',
      source: 'mapping_rule',
    })
    expect(result[0].match_reason).toMatch(/konto 3020/)
  })

  it('accumulates the user_description reason with the custom-account reason', async () => {
    const result = getSuggestedCategories(
      tx({ merchant_name: 'Myrorna', description: 'MYRORNA BUTIK 1' }),
      [rule({ source: 'user_description', user_description: 'Second hand-inköp till butiken' })],
      {},
      null,
    )
    expect(result.length).toBe(1)
    expect(result[0].match_reason).toMatch(/Matchad på din beskrivning: Second hand-inköp till butiken/)
    expect(result[0].match_reason).toMatch(/konto 4020/)
  })

  it('keeps the exact category for rules on accounts inside the fixed maps', async () => {
    const result = getSuggestedCategories(
      tx({ merchant_name: 'Anthropic', description: 'ANTHROPIC* CLAUDE' }),
      [rule({ merchant_pattern: 'Anthropic', debit_account: '5420' })],
      {},
      null,
    )
    expect(result.length).toBe(1)
    expect(result[0]).toMatchObject({
      category: 'expense_software',
      account: '5420',
      source: 'mapping_rule',
    })
    expect(result[0].match_reason).toBeUndefined()
  })
})

describe('getSuggestedCategories: counterparty history', () => {
  it('returns an empty list (not a fabricated spread) when nothing matches', () => {
    const result = getSuggestedCategories(
      tx({ merchant_name: 'Helt Okänd Motpart', description: 'XYZ 123' }),
      [],
      {},
      null,
    )
    expect(result).toEqual([])
  })

  it('surfaces merchant history with provenance and occurrence-scaled confidence', () => {
    const result = getSuggestedCategories(tx({ description: 'XYZ 123' }), [], {
      expense_office: 3,
      expense_consumables: 1,
    }, null)
    expect(result.length).toBe(2)
    expect(result[0]).toMatchObject({
      category: 'expense_office',
      source: 'history',
      confidence: Math.min(0.85, 0.5 + 3 * 0.06),
    })
    expect(result[0].match_reason).toMatch(/3 gånger tidigare för denna motpart/)
    expect(result[1].category).toBe('expense_consumables')
    expect(result[1].match_reason).toMatch(/1 gång tidigare/)
  })

  it('caps history confidence at 0.85', () => {
    const result = getSuggestedCategories(tx({ description: 'XYZ 123' }), [], {
      expense_office: 50,
    }, null)
    expect(result[0].confidence).toBe(0.85)
  })

  it('filters history to the transaction direction', () => {
    const result = getSuggestedCategories(
      tx({ amount: 1000, description: 'XYZ 123' }), // income direction
      [],
      { expense_office: 5 },
      null,
    )
    expect(result).toEqual([])
  })
})

describe('counterparty history follows the learned counterpart guards (crm#1920)', () => {
  // A bank's wording for how the money moved, on every such payment whoever
  // was paid: no counterparty, so no key to gather tags under.
  const generic = (text: string, category: string) => ({
    merchant_name: null,
    description: text,
    original_description: text,
    category,
  })

  it('gathers nothing under a bank text that names no one', () => {
    const map = buildMerchantHistory([
      generic('INTERNET BET 1', 'expense_other'),
      generic('INTERNET BET 1', 'expense_other'),
      generic('INSÄTTNING', 'income_other'),
    ])
    expect(map.size).toBe(0)
    expect(merchantHistoryFor(map, null, 'INTERNET BET 1')).toEqual({})
  })

  it('reads nothing for a row whose text names no one, whatever the map holds', () => {
    // Before the guard both rows keyed on the bank's own words.
    const map: MerchantHistoryMap = new Map([
      ['internet bet 1', { expense_other: 2 }],
      ['internet bet', { expense_other: 2 }],
    ])
    expect(merchantHistoryFor(map, null, 'INTERNET BET 1')).toEqual({})
    expect(merchantHistoryFor(map, 'INTERNET BET 4')).toEqual({})
  })

  it('counts no tag on a row no live verifikat books any more', () => {
    const map = buildMerchantHistory([
      { merchant_name: 'Zqxw Vrpt', category: 'expense_office', is_booked: true },
      { merchant_name: 'Zqxw Vrpt', category: 'expense_other', is_booked: false },
    ])
    expect(merchantHistoryFor(map, 'Zqxw Vrpt')).toEqual({ expense_office: 1 })
  })

  it('still gathers history when the line names someone beside the wording', () => {
    const map = buildMerchantHistory([generic('INTERNET BET 1 ZQXW FÖRSÄKRING', 'expense_other')])
    expect(merchantHistoryFor(map, null, 'INTERNET BET 1 ZQXW FÖRSÄKRING')).toEqual({ expense_other: 1 })
  })

  it('gives a key shorter than two characters no history', () => {
    const map = buildMerchantHistory([{ merchant_name: 'X', category: 'expense_office' }])
    expect(merchantHistoryFor(map, 'X')).toEqual({})
  })

  it('offers no history for a payment to Skatteverket: the skattekonto rule books it', () => {
    // The catalog template that books these rows tags them expense_other.
    const payment = tx({ merchant_name: 'Skatteverket', description: 'SKATTEVERKET', amount: -5000 })
    const result = getSuggestedCategories(payment, [], { expense_other: 5 }, null)
    expect(result.some((s) => s.source === 'history')).toBe(false)
  })

  it('keeps history for money in from Skatteverket, which the rule leaves alone', () => {
    const payout = tx({ merchant_name: 'Skatteverket', description: 'SKATTEVERKET', amount: 5000 })
    const result = getSuggestedCategories(payout, [], { income_other: 2 }, null)
    expect(result).toEqual([expect.objectContaining({ category: 'income_other', source: 'history' })])
  })
})

describe('getSuggestedTemplates: rules that matched vs templates used lately', () => {
  const tx = makeTransaction({ description: 'Autogiro Telia 4471028', merchant_name: 'Telia', amount: -2487.5, mcc_code: null })
  const base = {
    id: 'r1', user_id: 'u1', company_id: 'co-1', rule_name: 'Telia', rule_type: 'description_pattern' as const, priority: 100,
    mcc_codes: null, merchant_pattern: null, description_pattern: null, amount_min: null, amount_max: null,
    debit_account: null, credit_account: null, vat_treatment: null, vat_debit_account: null, vat_credit_account: null,
    risk_level: 'LOW', default_private: false, requires_review: false, confidence_score: 0.9,
    capitalization_threshold: null, capitalized_debit_account: null, source: 'user_description' as const,
    user_description: null, template_id: null, is_active: true, created_at: '', updated_at: '',
  }

  it('marks a rule that matched the row as rule, first, with the template it names', async () => {
    const out = await getSuggestedTemplates(tx, 'aktiebolag', [
      { ...base, description_pattern: 'telia', template_id: 'telecom_mobile' },
    ] as never)
    expect(out[0]).toMatchObject({ template_id: 'telecom_mobile', source: 'rule', rule_own: true, rule_requires_review: false })
  })

  it('finds the catalog template for a rule that only names an account', async () => {
    const out = await getSuggestedTemplates(tx, 'aktiebolag', [
      { ...base, merchant_pattern: '^telia', debit_account: '6212' },
    ] as never)
    expect(out[0]?.source).toBe('rule')
    expect(out[0]?.debit_account).toBe('6212')
  })

  // The owner's own pension template books 2013 too (eget uttag, NE R38); a
  // rule that names only 2013 still reads as the plain owner withdrawal.
  it('reads a rule on 2013 as the owner withdrawal, not as the pension template that books there too', async () => {
    const out = await getSuggestedTemplates(tx, 'enskild_firma', [
      { ...base, merchant_pattern: '^telia', debit_account: '2013' },
    ] as never)
    expect(out[0]).toMatchObject({ source: 'rule', template_id: 'private_withdrawal_ef' })
  })

  it('offers a template a rule points at but did not match as recent, below a keyword match', async () => {
    const out = await getSuggestedTemplates(tx, 'aktiebolag', [
      { ...base, description_pattern: 'spotify', template_id: 'representation_external' },
    ] as never)
    const recent = out.find((s: SuggestedTemplate) => s.template_id === 'representation_external')
    expect(recent?.source).toBe('recent')
    expect(out[out.length - 1]?.source).toBe('recent')
    expect(out.some((s: SuggestedTemplate) => s.source === 'rule')).toBe(false)
    // The row never wears it: without a match the chip says Välj kategori.
    expect(rowProposal(out)?.source).not.toBe('recent')
    expect(rowProposal([recent!])).toBeUndefined()
  })
})

describe('mapping rules learned from a generic bank text (crm#1707)', () => {
  const rule = (merchant_pattern: string, over: Record<string, unknown> = {}) =>
    ({
      id: 'rule-g', user_id: null, company_id: 'co-1', rule_name: `Learned: ${merchant_pattern}`, rule_type: 'merchant_name', priority: 10,
      mcc_codes: null, merchant_pattern, description_pattern: null, amount_min: null, amount_max: null,
      debit_account: '1930', credit_account: '2081', vat_treatment: null, vat_debit_account: null, vat_credit_account: null,
      risk_level: 'NONE', default_private: false, requires_review: false, confidence_score: 0.95,
      capitalization_threshold: null, capitalized_debit_account: null, source: 'auto',
      user_description: null, template_id: null, is_active: true, created_at: '', updated_at: '',
      ...over,
    }) as never

  it.each(['INSÄTTNING', 'KORTKÖP', 'ÖVERFÖRING', 'BG-BETALNING'])('a rule on %j matches no row', (text) => {
    expect(mappingRuleMatches(rule(text), tx({ merchant_name: text, description: `${text} 4455`, amount: 14000 }))).toBe(false)
  })

  it('a rule on a real merchant or a mixed text still matches', () => {
    expect(mappingRuleMatches(rule('Telia'), tx({ merchant_name: 'Telia' }))).toBe(true)
    expect(mappingRuleMatches(rule('KORTKÖP ICA MAXI'), tx({ merchant_name: 'KORTKÖP ICA MAXI' }))).toBe(true)
    expect(mappingRuleMatches(rule('Test \\(Pty\\) Ltd\\.'), tx({ merchant_name: 'Test (Pty) Ltd.' }))).toBe(true)
  })

  it('the generic rule is offered neither as the row proposal nor as a suggested category', async () => {
    const deposit = tx({ merchant_name: 'INSÄTTNING', description: 'STRIPE Shopi', amount: 14000 })
    const generic = rule('INSÄTTNING', { template_id: 'share_capital_deposit' })

    const templates = await getSuggestedTemplates(deposit, 'aktiebolag', [generic])
    expect(templates.some((s: SuggestedTemplate) => s.source === 'rule')).toBe(false)
    expect(rowProposal(templates)?.template_id).not.toBe('share_capital_deposit')
    expect(getSuggestedCategories(deposit, [generic], {}, null).some((s) => s.source === 'mapping_rule')).toBe(false)
  })
})

describe('a rule learned on an incoming row is read by its counter leg', () => {
  // saveUserMappingRule stores the booked legs as they were: on money in, the
  // bank is the debit and the account the row was booked to is the credit.
  const incomingRule = (over: Record<string, unknown> = {}) =>
    ({
      id: 'rule-in', user_id: null, company_id: 'co-1', rule_name: 'Learned: Shop payout', rule_type: 'merchant_name', priority: 10,
      mcc_codes: null, merchant_pattern: 'Shop payout', description_pattern: null, amount_min: null, amount_max: null,
      debit_account: '1930', credit_account: '3001', vat_treatment: null, vat_debit_account: null, vat_credit_account: null,
      risk_level: 'NONE', default_private: false, requires_review: false, confidence_score: 0.95,
      capitalization_threshold: null, capitalized_debit_account: null, source: 'auto',
      user_description: null, template_id: null, is_active: true, created_at: '', updated_at: '',
      ...over,
    }) as never
  const payout = tx({ merchant_name: 'Shop payout', description: 'Shop payout', amount: 8180.1 })

  it('proposes a template that credits the rule account, never one that pays money out of the bank', async () => {
    const out = await getSuggestedTemplates(payout, 'aktiebolag', [incomingRule()])
    const fromRule = out.filter((s: SuggestedTemplate) => s.source === 'rule')
    expect(fromRule.length).toBe(1)
    expect(fromRule[0].credit_account).toBe('3001')
    expect(fromRule[0].template_id).not.toBe('financial_loan_repayment')
    expect(out.some((s: SuggestedTemplate) => s.debit_account === '2350')).toBe(false)
  })

  it('suggests the rule account as the category account, not the bank', () => {
    const result = getSuggestedCategories(payout, [incomingRule()], {}, null)
    expect(result.length).toBe(1)
    expect(result[0]).toMatchObject({ account: '3001', source: 'mapping_rule' })
  })

  it('a purchase rule on a refund reads the purchase account, never the bank', async () => {
    const refund = tx({ merchant_name: 'Telia', description: 'Telia', amount: 300 })
    const purchaseRule = incomingRule({ merchant_pattern: 'Telia', debit_account: '6212', credit_account: '1930' })
    for (const form of ['aktiebolag', 'enskild_firma'] as const) {
      const out = await getSuggestedTemplates(refund, form, [purchaseRule])
      expect(out.some((s: SuggestedTemplate) => s.source === 'rule' && (s.debit_account === '2350' || s.credit_account === '1930'))).toBe(false)
    }
    expect(getSuggestedCategories(refund, [purchaseRule], {}, null)[0]).toMatchObject({ account: '6212', source: 'mapping_rule' })
    // A row of 0 kr is read the same way.
    expect(getSuggestedCategories(tx({ merchant_name: 'Telia', amount: 0 }), [purchaseRule], {}, null)[0]?.account).toBe('6212')
  })

  it('an income rule on money out reads the income account, never the bank', async () => {
    const back = tx({ merchant_name: 'Shop payout', description: 'Shop payout', amount: -500 })
    for (const form of ['aktiebolag', 'enskild_firma'] as const) {
      const out = await getSuggestedTemplates(back, form, [incomingRule()])
      expect(out.some((s: SuggestedTemplate) => s.source === 'rule' && s.debit_account === '1930')).toBe(false)
    }
    expect(getSuggestedCategories(back, [incomingRule()], {}, null)[0]).toMatchObject({ account: '3001', source: 'mapping_rule' })
  })

  it('a rule between two own bank ledgers proposes no catalog template either way', async () => {
    for (const legs of [{ debit_account: '1940', credit_account: '1930' }, { debit_account: '1930', credit_account: '1940' }]) {
      const transfer = incomingRule({ merchant_pattern: 'Sparkonto', ...legs })
      for (const amount of [-1000, 1000]) {
        for (const form of ['aktiebolag', 'enskild_firma'] as const) {
          const out = await getSuggestedTemplates(tx({ merchant_name: 'Sparkonto', description: 'Sparkonto', amount }), form, [transfer])
          expect(out.some((s: SuggestedTemplate) => s.source === 'rule')).toBe(false)
        }
      }
    }
  })

  it('an outgoing rule still reads its debit leg', async () => {
    const purchase = tx({ merchant_name: 'Telia', description: 'Telia', amount: -2487.5 })
    const outgoing = incomingRule({ merchant_pattern: 'Telia', debit_account: '6212', credit_account: '1930' })
    const out = await getSuggestedTemplates(purchase, 'aktiebolag', [outgoing])
    expect(out.find((s: SuggestedTemplate) => s.source === 'rule')?.debit_account).toBe('6212')
    expect(getSuggestedCategories(purchase, [outgoing], {}, null)[0]).toMatchObject({ account: '6212', source: 'mapping_rule' })
  })
})
