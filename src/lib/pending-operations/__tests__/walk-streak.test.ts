import { describe, expect, it } from 'vitest'
import type { PendingOperation } from '@/types'
import { AUTO_THRESHOLD } from '@/lib/rules/model'
import {
  WALK_DECISIONS_KEPT,
  WALK_STREAK_RULE_AT,
  WALK_STREAK_SHOWN_FROM,
  appendWalkDecision,
  approvalStreak,
  matchedRuleId,
  streakRuleFrom,
  walkDecisionOf,
  walkPartyOf,
  walkStreak,
  type WalkDecision,
} from '../walk-streak'

type Op = Pick<PendingOperation, 'id' | 'operation_type' | 'title' | 'preview_data'>

const COST = { debit_account: '4010', credit_account: '1930' }

function categorize(id: string, title: string, preview: Record<string, unknown> = COST): Op {
  return { id, operation_type: 'categorize_transaction', title, preview_data: preview }
}

const approved = (id: string, party = 'byggvaruhuset kungens kurva', account: string | null = '4010'): WalkDecision => ({
  id,
  party,
  account,
  approved: true,
})
const rejected = (id: string, party = 'byggvaruhuset kungens kurva', account: string | null = '4010'): WalkDecision => ({
  id,
  party,
  account,
  approved: false,
})

describe('walkPartyOf', () => {
  it('reads the bank text out of the title both staging doors write', () => {
    expect(walkPartyOf(categorize('a', 'Kategorisera: Byggvaruhuset Kungens Kurva -1248 SEK'))).toEqual({
      key: 'byggvaruhuset kungens kurva',
      name: 'Byggvaruhuset Kungens Kurva',
      account: '4010',
    })
  })

  it('takes a decimal amount, a positive one and another currency', () => {
    expect(walkPartyOf(categorize('a', 'Kategorisera: Molntjänst Inc -12.5 EUR'))?.name).toBe('Molntjänst Inc')
    expect(walkPartyOf(categorize('a', 'Kategorisera: Kund Ett AB 5000 SEK'))?.name).toBe('Kund Ett AB')
    // A row stored without a currency.
    expect(walkPartyOf(categorize('a', 'Kategorisera: Kiosken -45 null'))?.name).toBe('Kiosken')
  })

  it('keeps digits that belong to the bank text', () => {
    expect(walkPartyOf(categorize('a', 'Kategorisera: Butik 1234 Centrum -59 SEK'))?.name).toBe('Butik 1234 Centrum')
  })

  it('folds case and spacing in the key, never in the name', () => {
    const party = walkPartyOf(categorize('a', 'Kategorisera: BYGGVARUHUSET   Kungens Kurva -10 SEK'))
    expect(party?.key).toBe('byggvaruhuset kungens kurva')
    expect(party?.name).toBe('BYGGVARUHUSET   Kungens Kurva')
  })

  it('books on the account that is not the bank side', () => {
    // Money in: the bank is debited, the account the rule books is the credit side.
    expect(walkPartyOf(categorize('a', 'Kategorisera: Kund Ett AB 5000 SEK', { debit_account: '1930', credit_account: '3010' }))?.account).toBe('3010')
    expect(walkPartyOf(categorize('a', 'Kategorisera: Kund Ett AB 5000 SEK', {}))?.account).toBeNull()
  })

  it('names no one for a row without a text', () => {
    expect(walkPartyOf(categorize('a', 'Kategorisera: Transaktion -100 SEK'))).toBeNull()
    expect(walkPartyOf(categorize('a', 'Kategorisera: Okänd transaktion -100 SEK'))).toBeNull()
  })

  it('reads only a categorisation in the staged form', () => {
    expect(walkPartyOf({ ...categorize('a', 'Kategorisera: Kiosken -45 SEK'), operation_type: 'create_voucher' })).toBeNull()
    expect(walkPartyOf(categorize('a', 'Kiosken -45 SEK'))).toBeNull()
    // No amount and currency at the end: not the staged form.
    expect(walkPartyOf(categorize('a', 'Kategorisera: Kiosken'))).toBeNull()
  })
})

describe('approvalStreak', () => {
  const party = { key: 'byggvaruhuset kungens kurva', account: '4010' }

  it('counts the newest approvals of the counterparty on its account', () => {
    expect(approvalStreak([approved('1'), approved('2'), approved('3')], party)).toBe(3)
    expect(approvalStreak([], party)).toBe(0)
  })

  it('is not broken by decisions about other counterparties', () => {
    expect(approvalStreak([approved('1'), rejected('2', 'kiosken'), approved('3'), approved('4', 'kiosken')], party)).toBe(2)
  })

  it('starts over after a rejection of the counterparty', () => {
    expect(approvalStreak([approved('1'), approved('2'), rejected('3'), approved('4')], party)).toBe(1)
    expect(approvalStreak([approved('1'), rejected('2')], party)).toBe(0)
  })

  it('starts over after an approval on another account', () => {
    expect(approvalStreak([approved('1'), approved('2', undefined, '5410'), approved('3')], party)).toBe(1)
    expect(approvalStreak([approved('1'), approved('2')], { ...party, account: '5410' })).toBe(0)
  })
})

describe('walkStreak', () => {
  const op = categorize('next', 'Kategorisera: Byggvaruhuset Kungens Kurva -952 SEK')
  const run = (n: number) => Array.from({ length: n }, (_, i) => approved(String(i)))

  it('is said from a run of WALK_STREAK_SHOWN_FROM', () => {
    expect(walkStreak(run(WALK_STREAK_SHOWN_FROM - 1), op)).toBeNull()
    expect(walkStreak(run(WALK_STREAK_SHOWN_FROM), op)).toEqual({
      key: 'byggvaruhuset kungens kurva',
      name: 'Byggvaruhuset Kungens Kurva',
      count: WALK_STREAK_SHOWN_FROM,
      namesRule: false,
    })
  })

  it('names the rule from the hits a rule needs to book on its own', () => {
    expect(WALK_STREAK_RULE_AT).toBe(AUTO_THRESHOLD)
    expect(walkStreak(run(WALK_STREAK_RULE_AT - 1), op)?.namesRule).toBe(false)
    expect(walkStreak(run(WALK_STREAK_RULE_AT), op)?.namesRule).toBe(true)
  })

  it('says nothing for a proposal on another account than the run', () => {
    const other = categorize('next', 'Kategorisera: Byggvaruhuset Kungens Kurva -952 SEK', { debit_account: '5410', credit_account: '1930' })
    expect(walkStreak(run(WALK_STREAK_RULE_AT), other)).toBeNull()
  })

  it('says nothing for a proposal no streak counts', () => {
    expect(walkStreak(run(WALK_STREAK_RULE_AT), { ...op, operation_type: 'create_customer' })).toBeNull()
  })
})

describe('walkDecisionOf', () => {
  it('records the counterparty, the account and the verdict', () => {
    expect(walkDecisionOf(categorize('op-1', 'Kategorisera: Kiosken -45 SEK'), true)).toEqual({
      id: 'op-1',
      party: 'kiosken',
      account: '4010',
      approved: true,
    })
    expect(walkDecisionOf(categorize('op-1', 'Kategorisera: Kiosken -45 SEK'), false)?.approved).toBe(false)
  })

  it('records nothing for a proposal no streak counts', () => {
    expect(walkDecisionOf({ ...categorize('op-1', 'Skapa kund: Kund Ett AB'), operation_type: 'create_customer' }, true)).toBeNull()
  })
})

describe('appendWalkDecision', () => {
  it('adds the newest last', () => {
    expect(appendWalkDecision([approved('1')], approved('2')).map((d) => d.id)).toEqual(['1', '2'])
  })

  it('keeps one entry per proposal, the latest', () => {
    const next = appendWalkDecision([approved('1'), approved('2')], rejected('1'))
    expect(next.map((d) => [d.id, d.approved])).toEqual([
      ['2', true],
      ['1', false],
    ])
  })

  it('keeps the newest WALK_DECISIONS_KEPT', () => {
    const full = Array.from({ length: WALK_DECISIONS_KEPT }, (_, i) => approved(String(i)))
    const next = appendWalkDecision(full, approved('new'))
    expect(next).toHaveLength(WALK_DECISIONS_KEPT)
    expect(next[0].id).toBe('1')
    expect(next[next.length - 1].id).toBe('new')
  })

  it('leaves the list it was given as it was', () => {
    const list = [approved('1')]
    appendWalkDecision(list, approved('2'))
    expect(list).toHaveLength(1)
  })
})

describe('matchedRuleId', () => {
  const id = '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b'

  it('reads the matched rule from the matcher answer', () => {
    expect(matchedRuleId({ data: { template: { id, debit_account: '4010' }, match_method: 'exact_normalized', confidence: 0.9 } })).toBe(id)
  })

  it('is null when nothing matched or the answer is not one', () => {
    expect(matchedRuleId({ data: null })).toBeNull()
    expect(matchedRuleId({ error: 'x' })).toBeNull()
    expect(matchedRuleId(null)).toBeNull()
    expect(matchedRuleId({ data: { template: { id: 'counterparty:abc' } } })).toBeNull()
    expect(matchedRuleId({ data: { template: null } })).toBeNull()
  })
})

describe('streakRuleFrom: what the walk says about the rule of a run', () => {
  const id = '3f2a1b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b'
  const rule = {
    id,
    counterparty_name: 'kiosken',
    debit_account: '4010',
    credit_account: '1930',
    mode: 'propose',
    source: 'user_approved',
    occurrence_count: 8,
    always_review: false,
    vat_treatment: null,
  }
  const answer = (over: Record<string, unknown> = {}, ruleOver: Record<string, unknown> = {}) => ({
    data: { rule: { ...rule, ...ruleOver }, direct_booking: { enabled: true }, autopilot: { earned: true, decided: 8, window: 10 }, can_manage: true, ...over },
  })

  it('offers an earned rule to an owner or admin', () => {
    expect(streakRuleFrom(id, answer())).toMatchObject({ id, state: 'offered', row: { counterparty_name: 'kiosken' } })
  })

  it('only links the rule for a member, before it is earned, and when the gate is unread', () => {
    expect(streakRuleFrom(id, answer({ can_manage: false })).state).toBe('other')
    expect(streakRuleFrom(id, answer({ can_manage: undefined })).state).toBe('other')
    expect(streakRuleFrom(id, answer({ autopilot: { earned: false } })).state).toBe('other')
    expect(streakRuleFrom(id, answer({ autopilot: null })).state).toBe('other')
  })

  it('offers nothing where every hit is reviewed', () => {
    expect(streakRuleFrom(id, answer({ direct_booking: { enabled: false } })).state).toBe('other')
    expect(streakRuleFrom(id, answer({}, { always_review: true })).state).toBe('other')
  })

  it('says a rule books on its own only while it does', () => {
    expect(streakRuleFrom(id, answer({ can_manage: false }, { mode: 'auto' })).state).toBe('auto')
    expect(streakRuleFrom(id, answer({ direct_booking: { enabled: false } }, { mode: 'auto' })).state).toBe('other')
  })

  it('keeps the way to a rule that could not be read', () => {
    expect(streakRuleFrom(id, null)).toEqual({ id, state: 'other', row: null })
    expect(streakRuleFrom(id, { error: 'x' })).toEqual({ id, state: 'other', row: null })
  })
})
