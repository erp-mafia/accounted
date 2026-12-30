import { describe, expect, it } from 'vitest'
import {
  amountLimitOf,
  AUTOPILOT_GATE_VERSION,
  AUTOPILOT_MIN_DECISIONS,
  AUTOPILOT_WINDOW,
  lineFitsRule,
  ruleEarnsAutopilot,
  type RuleDecision,
} from '../autopilot-gate'

const hit = (amount: number | null = -499, version: number | null = 1): RuleDecision => ({ asProposed: true, boxUnconfirmed: false, amount, counterparty: 'google cloud', version })
const miss = (amount: number | null = -499, version: number | null = 1): RuleDecision => ({ asProposed: false, boxUnconfirmed: false, amount, counterparty: 'google cloud', version })
const hits = (n: number, amount = -499) => Array.from({ length: n }, () => hit(amount))

describe('ruleEarnsAutopilot', () => {
  it('is earned at the minimum when every decision was booked as proposed', () => {
    expect(ruleEarnsAutopilot(hits(AUTOPILOT_MIN_DECISIONS), 1)).toEqual({ earned: true, decided: 5, window: AUTOPILOT_WINDOW })
  })

  it('needs the minimum number of decisions', () => {
    expect(ruleEarnsAutopilot(hits(4), 1)).toEqual({ earned: false, reason: 'too_few', decided: 4, clean: 4, needed: 1 })
    expect(ruleEarnsAutopilot([], 1)).toEqual({ earned: false, reason: 'too_few', decided: 0, clean: 0, needed: 5 })
  })

  it('reads only the newest window: an older miss has left it', () => {
    const decisions = [...hits(AUTOPILOT_WINDOW), miss(), miss()]
    expect(ruleEarnsAutopilot(decisions, 1)).toMatchObject({ earned: true, decided: AUTOPILOT_WINDOW })
  })

  it('a miss in the window closes it until enough clean decisions push it out', () => {
    const decisions = [hit(), hit(), miss(), ...hits(7)]
    expect(ruleEarnsAutopilot(decisions, 1)).toEqual({ earned: false, reason: 'not_clean', decided: 10, clean: 2, needed: 8 })
    // The newest decision a miss: the whole window must turn over.
    expect(ruleEarnsAutopilot([miss(), ...hits(9)], 1)).toMatchObject({ reason: 'not_clean', clean: 0, needed: 10 })
    // Few decisions with a miss: still the whole window, which also meets the minimum.
    expect(ruleEarnsAutopilot([hit(), miss()], 1)).toMatchObject({ reason: 'not_clean', clean: 1, needed: 9 })
  })

  it('a decision on another version of the rule does not vouch for this one', () => {
    const decisions = [hit(-499, 3), hit(-499, 3), hit(-499, 3), hit(-499, 2), hit(-499, 3)]
    expect(ruleEarnsAutopilot(decisions, 3)).toMatchObject({ earned: false, reason: 'not_clean', clean: 3 })
    expect(ruleEarnsAutopilot(decisions, 2)).toMatchObject({ earned: false, clean: 0 })
  })

  it('a decision from before versions were recorded vouches for a rule not changed since, and any does when the current version is unknown', () => {
    const decisions = [hit(-499, 1), hit(-499, null), hit(-499, null), hit(-499, null), hit(-499, null)]
    expect(ruleEarnsAutopilot(decisions, 1).earned).toBe(true)
    expect(ruleEarnsAutopilot([hit(-499, 3), ...decisions.slice(1)], 3)).toMatchObject({ earned: false, reason: 'not_clean', clean: 1 })
    expect(ruleEarnsAutopilot([hit(-1, 7), ...hits(4)], null).earned).toBe(true)
  })

  it('waits for the reverse-charge box while the newest decision had it unconfirmed, however clean the record', () => {
    const unconfirmed = { ...hit(), boxUnconfirmed: true }
    const waiting = { earned: false, reason: 'box_unconfirmed' }
    expect(ruleEarnsAutopilot([unconfirmed, ...hits(9)], 1)).toEqual(waiting)
    // It comes before the count: more hits alone never end it.
    expect(ruleEarnsAutopilot([unconfirmed], 1)).toEqual(waiting)
    expect(ruleEarnsAutopilot([{ ...miss(), boxUnconfirmed: true }, ...hits(9)], 1)).toEqual(waiting)
  })

  it('has the box behind it once a newer decision was made with it confirmed, or on another version of the rule', () => {
    const unconfirmed = { ...hit(), boxUnconfirmed: true }
    expect(ruleEarnsAutopilot([...hits(4), unconfirmed], 1).earned).toBe(true)
    expect(ruleEarnsAutopilot([{ ...unconfirmed, version: 1 }, ...hits(9)], 2)).toMatchObject({ earned: false, reason: 'not_clean', clean: 0 })
  })

  it('names its thresholds in its version', () => {
    expect(AUTOPILOT_GATE_VERSION).toBe('rule-autopilot.2;min=5;window=10;slack=0.25')
  })
})

describe('lineFitsRule', () => {
  const line = (amount: number, counterparty: string | null = 'google cloud') => ({ amount, counterparty })
  const decisions = [hit(-500), hit(-450), hit(-520), hit(-480), hit(-500)]

  it('fits a line in the same direction within the window’s amounts, widened by a quarter', () => {
    expect(lineFitsRule(decisions, line(-500))).toEqual({ fits: true })
    // 450 × 0.75 = 337.50 and 520 × 1.25 = 650: both edges included.
    expect(lineFitsRule(decisions, line(-337.5))).toEqual({ fits: true })
    expect(lineFitsRule(decisions, line(-650))).toEqual({ fits: true })
  })

  it('refuses an amount outside the widened range', () => {
    expect(lineFitsRule(decisions, line(-337.49))).toEqual({ fits: false, reason: 'amount' })
    expect(lineFitsRule(decisions, line(-650.01))).toEqual({ fits: false, reason: 'amount' })
    expect(lineFitsRule(decisions, line(-5000))).toEqual({ fits: false, reason: 'amount' })
  })

  it('refuses money moving the other way than the newest decision (a refund)', () => {
    expect(lineFitsRule(decisions, line(500))).toEqual({ fits: false, reason: 'direction' })
  })

  it('refuses without amounts to compare, and a zero line', () => {
    expect(lineFitsRule([hit(null), hit(null)], line(-500))).toEqual({ fits: false, reason: 'no_amounts' })
    expect(lineFitsRule([], line(-500))).toEqual({ fits: false, reason: 'counterparty' })
    expect(lineFitsRule(decisions, line(0))).toEqual({ fits: false, reason: 'no_amounts' })
  })

  it('refuses a line naming a counterparty none of them named, however the rule matched it', () => {
    expect(lineFitsRule(decisions, line(-500, 'google clouds'))).toEqual({ fits: false, reason: 'counterparty' })
    expect(lineFitsRule(decisions, line(-500, null))).toEqual({ fits: false, reason: 'counterparty' })
    // A decision whose line named no one vouches for no name.
    expect(lineFitsRule([{ ...hit(-500), counterparty: null }], line(-500, null))).toEqual({ fits: false, reason: 'counterparty' })
    // One booking on the rule by a person puts the name in the window.
    expect(lineFitsRule([{ ...hit(-500), counterparty: 'google ireland' }, ...decisions], line(-500, 'google ireland'))).toEqual({ fits: true })
  })

  it('waits at a tenth outside the window’s amounts where the rule’s limit is 10', () => {
    // 450 × 0.9 = 405 and 520 × 1.1 = 572.
    expect(lineFitsRule(decisions, line(-405), 10)).toEqual({ fits: true })
    expect(lineFitsRule(decisions, line(-572), 10)).toEqual({ fits: true })
    expect(lineFitsRule(decisions, line(-404.99), 10)).toEqual({ fits: false, reason: 'amount' })
    expect(lineFitsRule(decisions, line(-572.01), 10)).toEqual({ fits: false, reason: 'amount' })
  })

  it('waits at any difference from the last time where the rule’s limit is 0', () => {
    const bill = [hit(-499.5), hit(-579.5), ...hits(4, -499.5)]
    expect(lineFitsRule(bill, line(-499.5), 0)).toEqual({ fits: true })
    // 80 kr more, though it was once booked at that: the last time is what counts.
    expect(lineFitsRule(bill, line(-579.5), 0)).toEqual({ fits: false, reason: 'amount' })
    expect(lineFitsRule(bill, line(-499.49), 0)).toEqual({ fits: false, reason: 'amount' })
    // A person booked the new price: it is the last time from then on.
    expect(lineFitsRule([hit(-549), ...bill], line(-549), 0)).toEqual({ fits: true })
    expect(lineFitsRule(bill, line(499.5), 0)).toEqual({ fits: false, reason: 'direction' })
  })

  it('compares with the window only', () => {
    const older = [...hits(AUTOPILOT_WINDOW, -100), hit(-10_000)]
    expect(lineFitsRule(older, line(-10_000))).toEqual({ fits: false, reason: 'amount' })
  })
})

describe('amountLimitOf', () => {
  it('reads the rule’s own limit, and 25 where the row has none', () => {
    expect([0, 10, 25].map((auto_amount_limit) => amountLimitOf({ auto_amount_limit }))).toEqual([0, 10, 25])
    expect([undefined, null, {}, { auto_amount_limit: null }].map(amountLimitOf)).toEqual([25, 25, 25, 25])
  })
})
