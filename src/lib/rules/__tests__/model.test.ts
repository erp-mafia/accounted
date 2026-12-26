import { describe, it, expect } from 'vitest'
import {
  aliasPatterns,
  postgrestFilterValue,
  hitsUntilAuto,
  ruleCategoryAccount,
  ruleDirection,
  asksOnEveryHit,
  autopilotHindrance,
  bookedByRule,
  offersAutopilot,
  RULE_AUTOPILOT_ACTOR_LABEL,
  ruleOneClick,
  ruleOrigin,
  ruleStep,
  ruleThen,
  ruleWhen,
} from '../model'

describe('rules model', () => {
  it('maps template sources to origins the user understands', () => {
    expect(ruleOrigin('user_approved')).toBe('confirmation')
    expect(ruleOrigin('auto_learned')).toBe('repetition')
    expect(ruleOrigin('sie_import')).toBe('import')
    expect(ruleOrigin('sni_default')).toBe('system')
  })

  it('reads the direction from the cash side', () => {
    expect(ruleDirection('6540', '1930')).toBe('out')
    expect(ruleDirection('1930', '3001')).toBe('in')
    expect(ruleDirection('1930', '1940')).toBe('transfer')
    expect(ruleDirection('2440', '6540')).toBe('unknown')
  })

  it('categorises to the non-cash account', () => {
    expect(ruleCategoryAccount({ debit_account: '6540', credit_account: '1930' })).toBe('6540')
    expect(ruleCategoryAccount({ debit_account: '1930', credit_account: '3001' })).toBe('3001')
  })

  it('builds when and then tokens', () => {
    const row = {
      counterparty_name: 'google cloud emea',
      debit_account: '6540',
      credit_account: '1930',
      vat_treatment: 'reverse_charge' as const,
      category: 'expense_software',
    }
    expect(ruleWhen(row)).toEqual([
      { kind: 'counterparty', value: 'google cloud emea' },
      { kind: 'direction', value: 'out' },
    ])
    expect(ruleThen(row)).toEqual([
      { kind: 'account', value: '6540' },
      { kind: 'vat', value: 'reverse_charge' },
      { kind: 'settlement', value: '1930' },
    ])
  })

  it('places modes on the ladder and counts clean hits to auto', () => {
    expect(ruleStep('proposed')).toBe(0)
    expect(ruleStep('propose')).toBe(1)
    expect(ruleStep('paused')).toBe(1)
    expect(ruleStep('auto')).toBe(2)
    expect(hitsUntilAuto({ occurrence_count: 3, corrections: 0 })).toBe(2)
    expect(hitsUntilAuto({ occurrence_count: 8, corrections: 1 })).toBe(0)
    expect(hitsUntilAuto({ occurrence_count: 2, corrections: 3 })).toBe(6)
  })

  it('turns aliases into safe ilike patterns, deduplicated and capped', () => {
    const patterns = aliasPatterns({
      counterparty_name: 'google cloud emea',
      counterparty_aliases: ['GOOGLE CLOUD EMEA', 'google*cloud,(emea)', 'g', 'Google Cloud EMEA Ltd'],
    })
    // ilike is case-insensitive, so the first spelling of each alias survives as written.
    expect(patterns).toEqual(['google cloud emea', 'Google Cloud EMEA Ltd'])
    expect(patterns.every((p) => !/[(),*%]/.test(p))).toBe(true)
  })
})

describe('postgrestFilterValue', () => {
  it('quotes the value so reserved characters read as text', () => {
    expect(postgrestFilterValue('%booking.com%')).toBe('"%booking.com%"')
    expect(postgrestFilterValue('%Nunnan (Bageriet), Visby%')).toBe('"%Nunnan (Bageriet), Visby%"')
  })

  it('escapes quotes and backslashes inside the value', () => {
    expect(postgrestFilterValue('a"b')).toBe('"a\\"b"')
    expect(postgrestFilterValue('a\\b')).toBe('"a\\\\b"')
  })
})

describe('ruleOneClick: the Ett klick column (accounted#130)', () => {
  const ON = { enabled: true }
  const rule = { mode: 'propose' as const, occurrence_count: 5, source: 'user_approved' as const, always_review: false, debit_account: '5410', credit_account: '1930' }

  it('says yes for a confirmed rule booked the same way three times or more', () => {
    expect(ruleOneClick(rule, ON)).toEqual({ kind: 'yes' })
    expect(ruleOneClick({ ...rule, occurrence_count: 3 }, ON)).toEqual({ kind: 'yes' })
  })

  it('counts the hits still needed, never zero', () => {
    expect(ruleOneClick({ ...rule, occurrence_count: 1 }, ON)).toEqual({ kind: 'hits', remaining: 2 })
    expect(ruleOneClick({ ...rule, occurrence_count: 2 }, ON)).toEqual({ kind: 'hits', remaining: 1 })
  })

  it('says why not, in the order the decision asks: company, rule, import, ladder', () => {
    expect(ruleOneClick({ ...rule, always_review: true }, { enabled: false })).toEqual({ kind: 'company_off' })
    expect(ruleOneClick({ ...rule, always_review: true, source: 'sie_import' }, ON)).toEqual({ kind: 'always_review' })
    expect(ruleOneClick({ ...rule, occurrence_count: 140, source: 'sie_import' }, ON)).toEqual({ kind: 'import' })
    expect(ruleOneClick({ ...rule, mode: 'paused' }, ON)).toEqual({ kind: 'paused' })
    expect(ruleOneClick({ ...rule, mode: 'proposed' }, ON)).toEqual({ kind: 'proposed' })
  })

  it('says no for a rule whose moms is unknown, however often it was booked', () => {
    expect(ruleOneClick({ ...rule, vat_treatment: 'unknown' }, ON)).toEqual({ kind: 'vat_unknown' })
    expect(ruleOneClick({ ...rule, mode: 'auto', occurrence_count: 40, vat_treatment: 'unknown' }, ON)).toEqual({ kind: 'vat_unknown' })
    expect(ruleOneClick({ ...rule, vat_treatment: 'standard_25' }, ON)).toEqual({ kind: 'yes' })
  })

  it('a rule that repeats another reverse-charge box than the default is always reviewed', () => {
    const boxed = { ...rule, vat_treatment: 'reverse_charge' as const, reverse_charge_kind: 'non_eu_services' as const }
    expect(ruleOneClick({ ...boxed, occurrence_count: 40 }, ON)).toEqual({ kind: 'always_review' })
    expect(ruleOneClick({ ...boxed, mode: 'paused' }, ON)).toEqual({ kind: 'paused' })
    expect(ruleOneClick({ ...boxed, reverse_charge_kind: 'eu_services' }, ON)).toEqual({ kind: 'yes' })
    // A box left behind by a booking since corrected to other moms.
    expect(ruleOneClick({ ...boxed, vat_treatment: 'standard_25' }, ON)).toEqual({ kind: 'yes' })
  })

  it('tells the rules that are reviewed whatever their switch says from the ones that can book with one click', () => {
    const plain = { debit_account: '5420', credit_account: '1930', vat_treatment: 'reverse_charge' as const }
    expect(asksOnEveryHit(plain)).toBe(false)
    expect(asksOnEveryHit({ ...plain, reverse_charge_kind: 'eu_services' })).toBe(false)
    expect(asksOnEveryHit({ ...plain, reverse_charge_kind: 'non_eu_services' })).toBe(true)
    expect(asksOnEveryHit({ ...plain, vat_treatment: 'unknown' })).toBe(true)
    expect(asksOnEveryHit({ ...plain, credit_account: '2440' })).toBe(true)
  })

  it('a pair learned from the invoices themselves is always reviewed on their payment', () => {
    const invoiced = { ...rule, credit_account: '2440' }
    expect(ruleOneClick(invoiced, ON)).toEqual({ kind: 'always_review' })
    expect(ruleOneClick({ ...invoiced, mode: 'auto' }, ON)).toEqual({ kind: 'always_review' })
    expect(ruleOneClick({ ...invoiced, source: 'sie_import' }, ON)).toEqual({ kind: 'always_review' })
    expect(ruleOneClick(invoiced, { enabled: false })).toEqual({ kind: 'company_off' })
  })

  it('names what keeps a rule from booking on its own whatever it has earned, and nothing else', () => {
    expect(autopilotHindrance(rule, ON)).toBeNull()
    // The count is the gate's to judge, not a hindrance.
    expect(autopilotHindrance({ ...rule, occurrence_count: 0 }, ON)).toBeNull()
    expect(autopilotHindrance({ ...rule, mode: 'auto' }, ON)).toBeNull()
    expect(autopilotHindrance(rule, { enabled: false })).toBe('company_off')
    expect(autopilotHindrance({ ...rule, always_review: true }, ON)).toBe('always_review')
    expect(autopilotHindrance({ ...rule, source: 'sie_import' }, ON)).toBe('import')
    expect(autopilotHindrance({ ...rule, vat_treatment: 'unknown' }, ON)).toBe('vat_unknown')
    expect(autopilotHindrance({ ...rule, vat_treatment: 'reverse_charge', reverse_charge_kind: 'non_eu_services' }, ON)).toBe('always_review')
    expect(autopilotHindrance({ ...rule, credit_account: '2440' }, ON)).toBe('always_review')
  })

  it('agrees with the 3 the transactions page books after, not the 5 the old help text said', () => {
    // A confirmed rule seen three times books with one click; the autopilot's five is another step.
    expect(ruleOneClick({ ...rule, occurrence_count: 3 }, ON).kind).toBe('yes')
  })
})

describe('offersAutopilot: whether booking on its own is there to offer', () => {
  const ON = { enabled: true }
  const rule = {
    mode: 'propose' as const,
    source: 'user_approved' as const,
    occurrence_count: 8,
    always_review: false,
    vat_treatment: null,
    debit_account: '6540',
    credit_account: '1930',
  }

  it('offers it on a proposing rule that has earned it', () => {
    expect(offersAutopilot(rule, ON, true)).toBe(true)
    expect(offersAutopilot(rule, ON, false)).toBe(false)
  })

  it('offers it on no other step', () => {
    for (const mode of ['proposed', 'auto', 'paused'] as const) expect(offersAutopilot({ ...rule, mode }, ON, true)).toBe(false)
  })

  it('offers nothing on a rule that is reviewed on every hit', () => {
    expect(offersAutopilot(rule, { enabled: false }, true)).toBe(false)
    expect(offersAutopilot({ ...rule, always_review: true }, ON, true)).toBe(false)
    expect(offersAutopilot({ ...rule, source: 'sie_import' }, ON, true)).toBe(false)
  })
})

describe('bookedByRule', () => {
  it('is the system under the autopilot label, never the system alone or a person', () => {
    expect(bookedByRule({ committed_actor_type: 'system', committed_actor_label: RULE_AUTOPILOT_ACTOR_LABEL })).toBe(true)
    expect(bookedByRule({ committed_actor_type: 'system', committed_actor_label: null })).toBe(false)
    expect(bookedByRule({ committed_actor_type: 'user', committed_actor_label: RULE_AUTOPILOT_ACTOR_LABEL })).toBe(false)
    expect(bookedByRule({})).toBe(false)
  })
})
