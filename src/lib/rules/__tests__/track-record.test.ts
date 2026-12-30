import { beforeEach, describe, expect, it } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import {
  autopilotVerdicts,
  bookedAsProposed,
  EARNED_RULES_WINDOW,
  lineCounterparty,
  readDecisionHeads,
  readRuleRecentDecisions,
  readRuleTrackRecord,
  readRuleVersion,
  ruleDecisionsFrom,
  trackRecordFrom,
  TRACK_RECORD_WINDOW,
} from '../track-record'
import { AUTOPILOT_MIN_DECISIONS, AUTOPILOT_WINDOW } from '../autopilot-gate'

const RULE = '11111111-1111-4111-8111-111111111111'
const OTHER = '22222222-2222-4222-8222-222222222222'

/** The first suggestion of a decided bank line, as suggestion_log keeps it. */
function top(ruleId: string, matchesFinal: boolean, templateVersion?: number) {
  return {
    top: {
      source: 'counterparty_template',
      source_id: `counterparty:${ruleId}`,
      rank: 0,
      matches_final: matchesFinal,
      ...(templateVersion !== undefined ? { evidence: { seen_count: 4, template_version: templateVersion } } : {}),
    },
  }
}

const line = (account: string, debit: number, credit = 0) => ({ account, debit, credit })
/** The lines of a 100 kr reverse-charge purchase on 5420 with its basis on `basis`. */
const reverseCharge = (basis: string) => [line('5420', 100), line('1930', 0, 100), line(basis, 100), line('4598', 0, 100), line('2645', 25), line('2614', 0, 25)]
/** The first suggestion of a learned reverse-charge pair, which books ruta 21 unless it remembers another box. */
const pair = (evidence: Record<string, unknown> = {}) => ({
  source_id: `counterparty:${RULE}`,
  matches_final: true,
  proposal: { booking: { kind: 'counterparty', counterparty_template_id: RULE }, debit_account: '5420', credit_account: '1930', vat_treatment: 'reverse_charge' },
  evidence: { template_version: 1, ...evidence },
})

describe('bookedAsProposed: the account, the moms and the reverse-charge box', () => {
  it('is not as proposed when the basis was booked in another box than the rule proposed', () => {
    expect(bookedAsProposed(pair(), reverseCharge('4535'))).toBe(true)
    expect(bookedAsProposed(pair(), reverseCharge('4531'))).toBe(false)
    expect(bookedAsProposed(pair(), reverseCharge('4515'))).toBe(false)
  })

  it('holds a pair that remembers another box to that one', () => {
    const remembers = pair({ remembered_reverse_charge_kind: 'non_eu_services' })
    expect(bookedAsProposed(remembers, reverseCharge('4531'))).toBe(true)
    expect(bookedAsProposed(remembers, reverseCharge('4535'))).toBe(false)
  })

  it('reads the box of a rule on a basis account, or with a learned pattern, off its own accounts', () => {
    const onBasis = { ...pair(), proposal: { ...pair().proposal, debit_account: '4531' } }
    expect(bookedAsProposed(onBasis, [line('4531', 100), line('1930', 0, 100), line('2645', 25), line('2614', 0, 25)])).toBe(true)
    const pattern = { ...pair(), proposal: { ...pair().proposal, line_pattern: [{ account: '4531', type: 'business', side: 'debit' }] } }
    expect(bookedAsProposed(pattern, reverseCharge('4531'))).toBe(true)
    expect(bookedAsProposed(pattern, reverseCharge('4535'))).toBe(false)
  })

  it('goes by the receipt where the lines or the suggestion say nothing about a box', () => {
    expect(bookedAsProposed(pair(), [line('5420', 100), line('1930', 0, 100), line('2645', 25), line('2614', 0, 25)])).toBe(true)
    for (const lines of [null, undefined, 'x', [null]]) expect(bookedAsProposed(pair(), lines)).toBe(true)
    expect(bookedAsProposed({ matches_final: true }, reverseCharge('4531'))).toBe(true)
    expect(bookedAsProposed({ ...pair(), proposal: { booking: null } }, reverseCharge('4531'))).toBe(true)
    expect(bookedAsProposed({ ...pair(), matches_final: false }, reverseCharge('4535'))).toBe(false)
  })
})

describe('trackRecordFrom', () => {
  it('counts the decided lines the rule proposed first, and those booked as it proposed', () => {
    const rows = [top(RULE, true), top(RULE, true), top(RULE, false), top(OTHER, true), { top: null }, { top: 'x' }]
    expect(trackRecordFrom(rows, RULE, null)).toEqual({ decided: 3, as_proposed: 2, version: null, current: null, capped: false })
  })

  it('counts the current version from the version each suggestion recorded', () => {
    const rows = [top(RULE, true, 3), top(RULE, false, 3), top(RULE, true, 2), top(RULE, true)]
    expect(trackRecordFrom(rows, RULE, 3)).toEqual({
      decided: 4,
      as_proposed: 3,
      version: 3,
      current: { decided: 2, as_proposed: 1 },
      capped: false,
    })
  })

  it('counts a reverse charge booked in another box as not as proposed', () => {
    const rows = [{ top: pair(), lines: reverseCharge('4535') }, { top: pair(), lines: reverseCharge('4531') }]
    expect(trackRecordFrom(rows, RULE, 1)).toMatchObject({ decided: 2, as_proposed: 1, current: { decided: 2, as_proposed: 1 } })
  })

  it('a rule never proposed first has no decisions', () => {
    expect(trackRecordFrom([top(OTHER, true)], RULE, 1)).toEqual({
      decided: 0,
      as_proposed: 0,
      version: 1,
      current: { decided: 0, as_proposed: 0 },
      capped: false,
    })
  })
})

describe('readRuleTrackRecord', () => {
  const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()

  beforeEach(() => {
    reset()
  })

  it("reads the company's decided bank lines whose first suggestion is the rule, newest first", async () => {
    enqueue({ data: { version: 2 } })
    enqueue({ data: [top(RULE, true, 2), top(RULE, false, 1)] })

    const record = await readRuleTrackRecord(supabase as never, 'company-1', RULE)

    expect(record).toEqual({ decided: 2, as_proposed: 1, version: 2, current: { decided: 1, as_proposed: 1 }, capped: false })
    expect(findCalls('suggestion_log', 'select')).toEqual([['top:suggestions->0, lines:final->lines']])
    expect(findCalls('suggestion_log', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['kind', 'bank_line'],
      ['suggestions->0->>source_id', `counterparty:${RULE}`],
    ])
    expect(findCalls('suggestion_log', 'neq')).toEqual([['outcome', 'dismissed']])
    expect(findCalls('suggestion_log', 'limit')).toEqual([[TRACK_RECORD_WINDOW]])
  })

  it('answers the counts without a version before the column exists', async () => {
    enqueue({ error: { code: '42703', message: 'column categorization_templates.version does not exist' } })
    enqueue({ data: [top(RULE, true)] })

    expect(await readRuleTrackRecord(supabase as never, 'company-1', RULE)).toEqual({
      decided: 1,
      as_proposed: 1,
      version: null,
      current: null,
      capped: false,
    })
  })

  it('throws when the decisions cannot be read', async () => {
    enqueue({ data: { version: 1 } })
    enqueue({ error: { code: '57014', message: 'canceling statement due to statement timeout' } })
    await expect(readRuleTrackRecord(supabase as never, 'company-1', RULE)).rejects.toMatchObject({ code: '57014' })
  })
})

describe('lineCounterparty', () => {
  it('reads the bank text, not the working title, and drops a reference that changes with every charge', () => {
    expect(lineCounterparty({ original_description: 'Microsoft-G187', description: 'Molnet' })).toBe(lineCounterparty({ original_description: 'Microsoft-G194' }))
    expect(lineCounterparty({ merchant_name: 'Telia', original_description: 'Microsoft-G187' })).not.toBe('microsoft')
  })

  it('names no one for a line that only says how the money moved', () => {
    expect(lineCounterparty({ description: 'INTERNET BET 4' })).toBeNull()
    expect(lineCounterparty({})).toBeNull()
  })
})

describe('ruleDecisionsFrom', () => {
  it("reads the rule's decisions newest first, with the line's amount and the version", () => {
    const rows = [
      { ...top(RULE, true, 3), transaction: { amount: -499, merchant_name: null, original_description: 'Microsoft-G194', description: 'Molnet' } },
      { ...top(OTHER, true, 1), transaction: { amount: -12 } },
      { ...top(RULE, false), transaction: { amount: '-450.50' } },
      { ...top(RULE, true, 2), transaction: null },
      { top: null },
    ]
    expect(ruleDecisionsFrom(rows, RULE)).toEqual([
      { asProposed: true, boxUnconfirmed: false, amount: -499, counterparty: 'microsoft', version: 3 },
      { asProposed: false, boxUnconfirmed: false, amount: -450.5, counterparty: null, version: null },
      { asProposed: true, boxUnconfirmed: false, amount: null, counterparty: null, version: 2 },
    ])
  })

  it('says when the box was unconfirmed, and when another was booked', () => {
    const rows = [
      { top: pair({ reverse_charge_box_unconfirmed: true }), lines: reverseCharge('4535') },
      { top: pair(), lines: reverseCharge('4531') },
    ]
    expect(ruleDecisionsFrom(rows, RULE)).toMatchObject([
      { asProposed: true, boxUnconfirmed: true },
      { asProposed: false, boxUnconfirmed: false },
    ])
  })
})

describe('readRuleRecentDecisions', () => {
  const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()

  beforeEach(() => {
    reset()
  })

  it("reads the newest decided lines with the rule first, leaving out dismissals and the rule's own bookings", async () => {
    enqueue({ data: [{ ...top(RULE, true, 1), transaction: { amount: -100 } }] })
    expect(await readRuleRecentDecisions(supabase as never, 'company-1', RULE)).toEqual([
      { asProposed: true, boxUnconfirmed: false, amount: -100, counterparty: null, version: 1 },
    ])
    expect(findCalls('suggestion_log', 'select')).toEqual([
      ['top:suggestions->0, lines:final->lines, transaction:transactions(amount, merchant_name, original_description, description)'],
    ])
    expect(findCalls('suggestion_log', 'eq')).toEqual([
      ['company_id', 'company-1'],
      ['kind', 'bank_line'],
      ['suggestions->0->>source_id', `counterparty:${RULE}`],
    ])
    expect(findCalls('suggestion_log', 'neq')).toEqual([
      ['outcome', 'dismissed'],
      ['actor_type', 'system'],
    ])
    expect(findCalls('suggestion_log', 'order')).toEqual([['created_at', { ascending: false }]])
    expect(findCalls('suggestion_log', 'limit')).toEqual([[AUTOPILOT_WINDOW]])
  })

  it('throws when the decisions cannot be read', async () => {
    enqueue({ error: { code: '57014', message: 'timeout' } })
    await expect(readRuleRecentDecisions(supabase as never, 'company-1', RULE)).rejects.toMatchObject({ code: '57014' })
  })
})

describe('readRuleVersion', () => {
  const { supabase, enqueue, reset } = createQueuedMockSupabase()

  beforeEach(() => {
    reset()
  })

  it("reads the rule's version, null before the column exists, and throws on any other failure", async () => {
    enqueue({ data: { version: 4 } })
    expect(await readRuleVersion(supabase as never, 'company-1', RULE)).toBe(4)
    enqueue({ error: { code: '42703', message: 'column does not exist' } })
    expect(await readRuleVersion(supabase as never, 'company-1', RULE)).toBeNull()
    enqueue({ error: { code: '57014', message: 'timeout' } })
    await expect(readRuleVersion(supabase as never, 'company-1', RULE)).rejects.toMatchObject({ code: '57014' })
  })
})

describe('autopilotVerdicts: which rules have earned booking on their own, from one read', () => {
  const head = (ruleId: string, asProposed = true, version: number | null = 1) => ({
    source_id: `counterparty:${ruleId}`,
    matches_final: asProposed,
    evidence: { template_version: version },
  })
  const times = <T,>(n: number, make: () => T): T[] => Array.from({ length: n }, make)
  const rules = [{ id: RULE, version: 1 }, { id: OTHER, version: 1 }]
  const earnedIds = (...args: Parameters<typeof autopilotVerdicts>) => [...autopilotVerdicts(...args)].flatMap(([id, verdict]) => (verdict.earned ? [id] : []))

  it('names a rule once its newest decisions reach the gate, all as proposed', () => {
    expect(earnedIds(times(AUTOPILOT_MIN_DECISIONS, () => head(RULE)), rules)).toEqual([RULE])
    expect(earnedIds(times(AUTOPILOT_MIN_DECISIONS - 1, () => head(RULE)), rules)).toEqual([])
  })

  it('holds each rule to its own decisions', () => {
    const heads = [...times(6, () => head(RULE)), head(OTHER, false), ...times(6, () => head(OTHER))]
    expect(earnedIds(heads, rules)).toEqual([RULE])
  })

  it('looks no further back than the gate does', () => {
    const heads = [...times(AUTOPILOT_WINDOW, () => head(RULE)), head(RULE, false)]
    expect(earnedIds(heads, rules)).toEqual([RULE])
  })

  it('leaves out a rule whose decisions are of an earlier version, or whose version is unread', () => {
    const heads = times(6, () => head(RULE))
    expect(earnedIds(heads, [{ id: RULE, version: 2 }])).toEqual([])
    expect(earnedIds(heads, [{ id: RULE }])).toEqual([])
    expect(earnedIds(heads, [{ id: RULE, version: null }])).toEqual([])
  })

  it('leaves out a rule whose decisions may go on below a capped read', () => {
    expect(earnedIds(times(6, () => head(RULE)), rules, true)).toEqual([])
    expect(earnedIds(times(AUTOPILOT_WINDOW, () => head(RULE)), rules, true)).toEqual([RULE])
  })

  it('skips decisions that had no suggestion', () => {
    const none = { source_id: null, matches_final: null }
    expect(earnedIds([none, ...times(5, () => head(RULE))], rules)).toEqual([RULE])
  })

  it('names the rule that waits for its reverse-charge box, also below a capped read', () => {
    const heads = [{ ...pair({ reverse_charge_box_unconfirmed: true }), lines: reverseCharge('4535') }, ...times(6, () => head(RULE))]
    expect(autopilotVerdicts(heads, rules)).toEqual(new Map([[RULE, { earned: false, reason: 'box_unconfirmed' }]]))
    expect(autopilotVerdicts(heads, rules, true).get(RULE)).toEqual({ earned: false, reason: 'box_unconfirmed' })
  })

  it('does not count a line booked in another box towards it', () => {
    const heads = [{ ...pair(), lines: reverseCharge('4531') }, ...times(6, () => head(RULE))]
    expect(autopilotVerdicts(heads, rules).get(RULE)).toMatchObject({ earned: false, reason: 'not_clean', clean: 0 })
    expect(earnedIds([{ ...pair(), lines: reverseCharge('4535') }, ...times(6, () => head(RULE))], rules)).toEqual([RULE])
  })
})

describe('readDecisionHeads', () => {
  const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
  beforeEach(() => reset())

  it('reads the decisions of people and agents on bank lines, newest first', async () => {
    enqueue({ data: [{ source_id: `counterparty:${RULE}`, matches_final: true, evidence: { template_version: 1 } }] })
    await expect(readDecisionHeads(supabase as never, 'company-1')).resolves.toHaveLength(1)
    expect(findCalls('suggestion_log', 'eq')).toEqual([['company_id', 'company-1'], ['kind', 'bank_line']])
    expect(findCalls('suggestion_log', 'neq')).toEqual([['outcome', 'dismissed'], ['actor_type', 'system']])
    expect(findCalls('suggestion_log', 'order')).toEqual([['created_at', { ascending: false }], ['id', { ascending: false }]])
  })

  it('stops at its window', async () => {
    const page = Array.from({ length: 1000 }, () => ({ source_id: null, matches_final: null }))
    for (let i = 0; i < 7; i++) enqueue({ data: page })
    await expect(readDecisionHeads(supabase as never, 'company-1')).resolves.toHaveLength(EARNED_RULES_WINDOW)
  })

  it('throws when the read fails, so the caller names none', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(readDecisionHeads(supabase as never, 'company-1')).rejects.toBeTruthy()
  })
})
