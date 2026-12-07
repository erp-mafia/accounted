import { describe, expect, it } from 'vitest'
import {
  AUTOPILOT_GATE_VERSION,
  AUTOPILOT_MIN_DECISIONS,
  AUTOPILOT_WINDOW,
  lineFitsRule,
  ruleEarnsAutopilot,
  type RuleDecision,
} from '../autopilot-gate'

const hit = (amount: number | null = -499, version: number | null = 1): RuleDecision => ({ asProposed: true, amount, version })
const miss = (amount: number | null = -499, version: number | null = 1): RuleDecision => ({ asProposed: false, amount, version })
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

  it('a decision from before versions were recorded vouches, and so does any when the current version is unknown', () => {
    const decisions = [hit(-499, 3), hit(-499, null), hit(-499, null), hit(-499, null), hit(-499, null)]
    expect(ruleEarnsAutopilot(decisions, 3).earned).toBe(true)
    expect(ruleEarnsAutopilot([hit(-1, 7), ...hits(4)], null).earned).toBe(true)
  })

  it('names its thresholds in its version', () => {
    expect(AUTOPILOT_GATE_VERSION).toBe('rule-autopilot.1;min=5;window=10;slack=0.25')
  })
})

describe('lineFitsRule', () => {
  const decisions = [hit(-500), hit(-450), hit(-520), hit(-480), hit(-500)]

  it('fits a line in the same direction within the window’s amounts, widened by a quarter', () => {
    expect(lineFitsRule(decisions, -500)).toEqual({ fits: true })
    // 450 × 0.75 = 337.50 and 520 × 1.25 = 650: both edges included.
    expect(lineFitsRule(decisions, -337.5)).toEqual({ fits: true })
    expect(lineFitsRule(decisions, -650)).toEqual({ fits: true })
  })

  it('refuses an amount outside the widened range', () => {
    expect(lineFitsRule(decisions, -337.49)).toEqual({ fits: false, reason: 'amount' })
    expect(lineFitsRule(decisions, -650.01)).toEqual({ fits: false, reason: 'amount' })
    expect(lineFitsRule(decisions, -5000)).toEqual({ fits: false, reason: 'amount' })
  })

  it('refuses money moving the other way than the newest decision (a refund)', () => {
    expect(lineFitsRule(decisions, 500)).toEqual({ fits: false, reason: 'direction' })
  })

  it('refuses without amounts to compare, and a zero line', () => {
    expect(lineFitsRule([hit(null), hit(null)], -500)).toEqual({ fits: false, reason: 'no_amounts' })
    expect(lineFitsRule([], -500)).toEqual({ fits: false, reason: 'no_amounts' })
    expect(lineFitsRule(decisions, 0)).toEqual({ fits: false, reason: 'no_amounts' })
  })

  it('compares with the window only', () => {
    const older = [...hits(AUTOPILOT_WINDOW, -100), hit(-10_000)]
    expect(lineFitsRule(older, -10_000)).toEqual({ fits: false, reason: 'amount' })
  })
})
