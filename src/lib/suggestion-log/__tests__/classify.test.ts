import { describe, it, expect } from 'vitest'
import { accountProposal, type BookingProposal } from '@/lib/bookkeeping/proposal'
import { businessAccountOfLines, classifyBankLineDecision, type BankLineFinal } from '../classify'
import { businessAccountsOfLines } from '../business-account'
import { finalFromLines } from '../record'

const assistant = accountProposal({
  id: 'assistant:tx-1',
  source: 'assistant',
  account: '6540',
  label: 'IT-tjänster',
  category: 'expense_software',
  vat_treatment: 'standard_25',
  amount: -500,
  confidence: 0.82,
})

const counterparty: BookingProposal = {
  template_id: 'cp:abc',
  source: 'counterparty',
  booking: { kind: 'counterparty', counterparty_template_id: 'abc' },
  name_sv: 'GitHub',
  name_en: 'GitHub',
  group: 'counterparty',
  debit_account: '6230',
  credit_account: '1930',
  confidence: 0.95,
  description_sv: '',
  risk_level: 'LOW',
  requires_review: false,
  vat_treatment: 'standard_25',
}

const picked = accountProposal({
  id: 'account:6540',
  source: 'manual',
  account: '6540',
  label: 'x',
  category: 'expense_software',
  vat_treatment: 'standard_25',
  amount: -500,
})

function final(over: Partial<BankLineFinal> = {}): BankLineFinal {
  return { journal_entry_id: 'je-1', booking: null, account: '6540', vat_treatment: 'standard_25', lines: [], ...over }
}

const read = { model: 'claude-sonnet', prompt_sha256: 'abc123' }

describe('classifyBankLineDecision', () => {
  it('accepted: the named suggestion was booked as offered', () => {
    const out = classifyBankLineDecision({ proposals: [counterparty, assistant], read, actedOn: 'assistant:tx-1', final: final() })
    expect(out.outcome).toBe('accepted')
    expect(out.acted_on).toBe(1)
    expect(out.suggestions.map((s) => s.matches_final)).toEqual([false, true])
  })

  it('logs that a counterpart match was contested, so the veto can be judged against what was booked', () => {
    const out = classifyBankLineDecision({ proposals: [{ ...counterparty, contested: true }, assistant], read, actedOn: null, final: final() })
    expect(out.suggestions.map((s) => s.contested)).toEqual([true, undefined])
  })

  it('changed: the named suggestion was edited to another account', () => {
    const out = classifyBankLineDecision({ proposals: [assistant], read, actedOn: 'assistant:tx-1', final: final({ account: '5410' }) })
    expect(out).toMatchObject({ outcome: 'changed', acted_on: 0 })
  })

  it('changed: same account, other VAT treatment', () => {
    const out = classifyBankLineDecision({ proposals: [assistant], actedOn: 'assistant:tx-1', final: final({ vat_treatment: 'exempt' }) })
    expect(out.outcome).toBe('changed')
  })

  it('accepted by identity: a counterpart booked by its own id, whatever the account read', () => {
    const out = classifyBankLineDecision({
      proposals: [counterparty],
      actedOn: 'cp:abc',
      final: final({ booking: { kind: 'counterparty', counterparty_template_id: 'abc' }, account: null }),
    })
    expect(out.outcome).toBe('accepted')
  })

  it('manual: no suggestion named, while matches_final still shows who agreed', () => {
    const out = classifyBankLineDecision({ proposals: [counterparty, assistant], final: final() })
    expect(out).toMatchObject({ outcome: 'manual', acted_on: null })
    expect(out.suggestions[1].matches_final).toBe(true)
  })

  it('manual: the named suggestion was not on offer when the decision was made', () => {
    const out = classifyBankLineDecision({ proposals: [counterparty], actedOn: 'assistant:tx-1', final: final() })
    expect(out).toMatchObject({ outcome: 'manual', acted_on: null })
  })

  it('dismissed: no final, nothing matches', () => {
    const out = classifyBankLineDecision({ proposals: [assistant], read, actedOn: 'assistant:tx-1', final: null })
    expect(out).toMatchObject({ outcome: 'dismissed', acted_on: null })
    expect(out.suggestions[0].matches_final).toBe(false)
  })

  it('keeps an account the person picked out of the suggestions', () => {
    const out = classifyBankLineDecision({ proposals: [picked, assistant], actedOn: 'account:6540', final: final() })
    expect(out.suggestions.map((s) => s.source_id)).toEqual(['assistant:tx-1'])
    expect(out.outcome).toBe('manual')
  })

  it('carries rank, source vocabulary, and the model and prompt hash on the assistant only', () => {
    const out = classifyBankLineDecision({ proposals: [counterparty, assistant], read, final: final() })
    expect(out.suggestions[0]).toMatchObject({ source: 'counterparty_template', rank: 0, model: null, prompt_sha256: null })
    expect(out.suggestions[1]).toMatchObject({
      source: 'assistant',
      rank: 1,
      confidence: 0.82,
      model: 'claude-sonnet',
      prompt_sha256: 'abc123',
      proposal: { booking: { kind: 'account', account: '6540' }, vat_treatment: 'standard_25' },
    })
  })

  it("keeps the assistant read's agreement, candidate origin and reasoning hash on the assistant only", () => {
    const out = classifyBankLineDecision({
      proposals: [counterparty, assistant],
      read: { ...read, agreement: 0.67, from_candidate: true, reasoning_sha256: 'r'.repeat(64) },
      final: final(),
    })
    expect(out.suggestions[0]).not.toHaveProperty('agreement')
    expect(out.suggestions[1]).toMatchObject({ agreement: 0.67, from_candidate: true, reasoning_sha256: 'r'.repeat(64) })
  })

  it('keeps the evidence the direct-booking policy reads, only the keys the proposal carried', () => {
    const out = classifyBankLineDecision({
      proposals: [{ ...counterparty, seen_count: 4, rule_mode: 'propose' }, assistant],
      final: final(),
    })
    expect(out.suggestions[0].evidence).toEqual({ seen_count: 4, rule_mode: 'propose' })
    expect(out.suggestions[1]).not.toHaveProperty('evidence')
  })

  it('keeps the version of the counterpart rule that offered it', () => {
    const out = classifyBankLineDecision({
      proposals: [{ ...counterparty, seen_count: 4, rule_mode: 'propose', template_version: 3 }],
      final: final(),
    })
    expect(out.suggestions[0].evidence).toEqual({ seen_count: 4, rule_mode: 'propose', template_version: 3 })
  })

  it("bands the acted-on suggestion by the direct-booking policy, on the proposal as offered", () => {
    const on = { enabled: true }
    const habit = { ...counterparty, seen_count: 3, rule_mode: 'propose' as const }
    expect(classifyBankLineDecision({ proposals: [habit], actedOn: 'cp:abc', final: final({ account: '6230' }), directBooking: on }).confidence_band).toBe('direct')
    // Contested by the read: never booked from the row, whatever the habit.
    expect(
      classifyBankLineDecision({ proposals: [{ ...habit, contested: true }], actedOn: 'cp:abc', final: final({ account: '6230' }), directBooking: on }).confidence_band,
    ).toBe('review')
    // The assistant's own 0.82 is backing-floored, but without a receipt behind it the row opens a review.
    expect(classifyBankLineDecision({ proposals: [assistant], actedOn: 'assistant:tx-1', final: final(), directBooking: on }).confidence_band).toBe('review')
    expect(
      classifyBankLineDecision({ proposals: [{ ...assistant, has_underlag: true }], actedOn: 'assistant:tx-1', final: final(), directBooking: on }).confidence_band,
    ).toBe('direct')
  })

  it('bands under the company switch and the rule flags, and keeps the flags as evidence (accounted#130)', () => {
    const habit = { ...counterparty, seen_count: 9, rule_mode: 'propose' as const }
    const decide = (p: typeof habit, directBooking: { enabled: boolean }) =>
      classifyBankLineDecision({ proposals: [p], actedOn: 'cp:abc', final: final({ account: '6230' }), directBooking })
    expect(decide(habit, { enabled: false }).confidence_band).toBe('review')
    const imported = decide({ ...habit, rule_import_unconfirmed: true } as typeof habit, { enabled: true })
    expect(imported.confidence_band).toBe('review')
    expect(imported.suggestions[0].evidence).toMatchObject({ rule_import_unconfirmed: true })
    const asks = decide({ ...habit, rule_always_review: true } as typeof habit, { enabled: true })
    expect(asks.confidence_band).toBe('review')
    expect(asks.suggestions[0].evidence).toMatchObject({ rule_always_review: true })
    // A false flag is not written: the evidence keeps only what asked.
    expect(decide({ ...habit, rule_always_review: false, rule_import_unconfirmed: false } as typeof habit, { enabled: true }).suggestions[0].evidence).toEqual({
      seen_count: 9,
      rule_mode: 'propose',
    })
  })

  it('decides no band without the switch it is read under (a failed snapshot)', () => {
    const habit = { ...counterparty, seen_count: 3, rule_mode: 'propose' as const }
    expect(classifyBankLineDecision({ proposals: [habit], actedOn: 'cp:abc', final: final({ account: '6230' }) }).confidence_band).toBeNull()
  })

  it('has no band without an acted-on suggestion', () => {
    expect(classifyBankLineDecision({ proposals: [counterparty], final: final() }).confidence_band).toBeNull()
    expect(classifyBankLineDecision({ proposals: [counterparty], actedOn: 'cp:abc', final: null }).confidence_band).toBeNull()
  })
})

describe('businessAccountOfLines', () => {
  it('is the one account that is neither bank nor VAT', () => {
    expect(businessAccountOfLines([
      { account: '6540', debit: 400, credit: 0 },
      { account: '2641', debit: 100, credit: 0 },
      { account: '1930', debit: 0, credit: 500 },
    ])).toBe('6540')
  })

  it('is null when the lines split over several business accounts, or carry none', () => {
    expect(businessAccountOfLines([
      { account: '2710', debit: 300, credit: 0 },
      { account: '2731', debit: 200, credit: 0 },
      { account: '1630', debit: 0, credit: 500 },
    ])).toBeNull()
    expect(businessAccountOfLines([])).toBeNull()
  })

  it('leaves a card row\'s own settlement ledger out, like 19xx', () => {
    const cardPurchase = [
      { account: '6540', debit: 400, credit: 0 },
      { account: '2641', debit: 100, credit: 0 },
      { account: '2890', debit: 0, credit: 500 },
    ]
    expect(businessAccountOfLines(cardPurchase, ['2890'])).toBe('6540')
    // Without it 2890 is a second business account (a bank row paying a debt).
    expect(businessAccountOfLines(cardPurchase)).toBeNull()
  })

  /** A purchase under reverse charge as the engine books it: the cost, the fiktiv moms and the basis pair. */
  const reverseCharge = (basis: string, offset = '4598') => [
    { account: '5420', debit: 500, credit: 0 },
    { account: basis, debit: 500, credit: 0 },
    { account: offset, debit: 0, credit: 500 },
    { account: '2645', debit: 125, credit: 0 },
    { account: '2614', debit: 0, credit: 125 },
    { account: '1930', debit: 0, credit: 500 },
  ]

  it('is the cost account of a reverse-charge purchase, whichever box its basis pair reports', () => {
    // EU goods, EU services, services from outside the EU, and Swedish services under omvänd skattskyldighet.
    for (const basis of ['4515', '4535', '4531', '4425']) {
      expect(businessAccountOfLines(reverseCharge(basis))).toBe('5420')
    }
    // A chart that offsets on its own 4599.
    expect(businessAccountOfLines(reverseCharge('4531', '4599'))).toBe('5420')
  })

  it('is the basis account of a purchase booked straight on it, which has no offset', () => {
    expect(businessAccountOfLines([
      { account: '4531', debit: 500, credit: 0 },
      { account: '2645', debit: 125, credit: 0 },
      { account: '2614', debit: 0, credit: 125 },
      { account: '1930', debit: 0, credit: 500 },
    ])).toBe('4531')
  })

  it('counts a basis pair without reverse-charge moms, and one beside two cost accounts', () => {
    const withoutMoms = reverseCharge('4531').filter((l) => !l.account.startsWith('26'))
    expect(businessAccountOfLines(withoutMoms)).toBeNull()
    expect(businessAccountOfLines([...reverseCharge('4531'), { account: '6540', debit: 100, credit: 0 }])).toBeNull()
  })

  it('leaves an öre rounding line out beside one other account, and is 3740 when nothing else is booked', () => {
    const rounding = { account: '3740', debit: 0.4, credit: 0 }
    const purchase = [
      { account: '6540', debit: 399.6, credit: 0 },
      { account: '2641', debit: 100, credit: 0 },
      { account: '1930', debit: 0, credit: 500 },
    ]
    expect(businessAccountOfLines([...purchase, rounding])).toBe('6540')
    expect(businessAccountOfLines([...reverseCharge('4535'), rounding])).toBe('5420')
    expect(businessAccountOfLines([rounding, { account: '1930', debit: 0, credit: 0.4 }])).toBe('3740')
    expect(businessAccountOfLines([...purchase, rounding, { account: '6110', debit: 50, credit: 0 }])).toBeNull()
  })

  it('is the other ledger of a move between two own cash ledgers, told from the row\'s own', () => {
    const move = [
      { account: '1940', debit: 500, credit: 0 },
      { account: '1930', debit: 0, credit: 500 },
    ]
    expect(businessAccountOfLines(move, ['1930'])).toBe('1940')
    expect(businessAccountOfLines(move, ['1940'])).toBe('1930')
    // Which of the two is the row's is not said, or neither is.
    expect(businessAccountOfLines(move)).toBeNull()
    expect(businessAccountOfLines(move, ['1920'])).toBeNull()
    // A bank charge beside the move is an account of its own.
    expect(businessAccountOfLines([...move, { account: '6570', debit: 5, credit: 0 }], ['1930'])).toBe('6570')
    expect(businessAccountOfLines([...move, { account: '1950', debit: 5, credit: 0 }], ['1930'])).toBeNull()
  })
})

describe('a suggestion graded against the posted lines of a booking', () => {
  const gradedOn = (proposal: BookingProposal, lines: BankLineFinal['lines'], ledgers?: string[]) =>
    classifyBankLineDecision({
      proposals: [proposal],
      final: finalFromLines('je-1', lines, ledgers),
    }).suggestions[0].matches_final

  it('is right when the cost account of a reverse-charge purchase is the one it proposed', () => {
    const software = accountProposal({
      id: 'assistant:tx-1', source: 'assistant', account: '5420', label: 'Programvaror',
      category: 'expense_software', vat_treatment: 'reverse_charge', amount: -500,
    })
    const lines = [
      { account: '5420', debit: 500, credit: 0 },
      { account: '4531', debit: 500, credit: 0 },
      { account: '4598', debit: 0, credit: 500 },
      { account: '2645', debit: 125, credit: 0 },
      { account: '2614', debit: 0, credit: 125 },
      { account: '1930', debit: 0, credit: 500 },
    ]
    expect(gradedOn(software, lines)).toBe(true)
    expect(gradedOn(software, lines.map((l) => (l.account === '5420' ? { ...l, account: '6540' } : l)))).toBe(false)
    const withSwedishMoms = accountProposal({
      id: 'assistant:tx-1', source: 'assistant', account: '5420', label: 'Programvaror',
      category: 'expense_software', vat_treatment: 'standard_25', amount: -500,
    })
    expect(gradedOn(withSwedishMoms, lines)).toBe(false)
  })

  it('is right when a proposed transfer was booked to the ledger it named, money out and money in', () => {
    const transfer = (amount: number) =>
      accountProposal({
        id: 'precedent:1940', source: 'precedent', account: '1940', label: 'Sparkonto',
        category: amount < 0 ? 'expense_other' : 'income_other', vat_treatment: 'exempt', amount,
      })
    const out = [{ account: '1940', debit: 500, credit: 0 }, { account: '1930', debit: 0, credit: 500 }]
    const back = [{ account: '1930', debit: 500, credit: 0 }, { account: '1940', debit: 0, credit: 500 }]
    expect(gradedOn(transfer(-500), out, ['1930'])).toBe(true)
    expect(gradedOn(transfer(500), back, ['1930'])).toBe(true)
    const toAnother = [{ account: '1950', debit: 500, credit: 0 }, { account: '1930', debit: 0, credit: 500 }]
    expect(gradedOn(transfer(-500), toAnother, ['1930'])).toBe(false)
  })
})

describe('businessAccountsOfLines', () => {
  it('is every business account by the same rule, each once, sorted', () => {
    const lines = [
      { account: '2731', debit: 200, credit: 0 },
      { account: '2710', debit: 300, credit: 0 },
      { account: '2710', debit: 100, credit: 0 },
      { account: '2641', debit: 50, credit: 0 },
      { account: '1630', debit: 0, credit: 650 },
      { account: '1930', debit: 0, credit: 0 },
    ]
    expect(businessAccountsOfLines(lines)).toEqual(['1630', '2710', '2731'])
    expect(businessAccountsOfLines([{ account: '6540' }, { account: '2890' }], ['2890'])).toEqual(['6540'])
    expect(businessAccountsOfLines([])).toEqual([])
  })

  it('keeps a basis pair and an öre line: a reader that repeats or lists a booking needs them', () => {
    const lines = [{ account: '5420' }, { account: '4531' }, { account: '4598' }, { account: '3740' }, { account: '2614' }, { account: '1930' }]
    expect(businessAccountsOfLines(lines)).toEqual(['3740', '4531', '4598', '5420'])
    expect(businessAccountsOfLines([{ account: '1940' }, { account: '1930' }], ['1930'])).toEqual([])
  })
})
