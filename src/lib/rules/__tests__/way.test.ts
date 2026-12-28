import { describe, expect, it } from 'vitest'
import en from '@/messages/en.json'
import sv from '@/messages/sv.json'
import type { AutopilotEarned } from '../autopilot-gate'
import { canChooseOwn, reviewHeldBy, RULE_WAYS, ruleWay, ruleWayChange, ruleWays } from '../way'

const ON = { enabled: true }
const OFF = { enabled: false }
const rule = {
  mode: 'propose' as const,
  source: 'user_approved' as const,
  occurrence_count: 8,
  always_review: false,
  debit_account: '6212',
  credit_account: '1930',
}
const boxed = { ...rule, vat_treatment: 'reverse_charge' as const, reverse_charge_kind: 'non_eu_services' as const }
const EARNED: AutopilotEarned = { earned: true, decided: 8, window: 10 }
const SHORT: AutopilotEarned = { earned: false, reason: 'too_few', decided: 3, clean: 3, needed: 2 }

describe('ruleWay: how a rule books, as one choice', () => {
  it('reads the two columns as one of three', () => {
    expect(ruleWay({ ...rule, always_review: true }, ON)).toBe('review')
    expect(ruleWay(rule, ON)).toBe('one_click')
    expect(ruleWay({ ...rule, mode: 'auto' }, ON)).toBe('own')
  })

  it('is one click as chosen while it waits for its hits or for a review of the import', () => {
    expect(ruleWay({ ...rule, occurrence_count: 1 }, ON)).toBe('one_click')
    expect(ruleWay({ ...rule, source: 'sie_import' }, ON)).toBe('one_click')
  })

  it('never says on its own for a rule on auto that is reviewed all the same', () => {
    expect(ruleWay({ ...rule, mode: 'auto', always_review: true }, ON)).toBe('review')
    expect(ruleWay({ ...rule, mode: 'auto' }, OFF)).toBe('review')
    expect(ruleWay({ ...boxed, mode: 'auto' }, ON)).toBe('review')
    expect(ruleWay({ ...rule, mode: 'auto', source: 'sie_import' }, ON)).toBe('one_click')
  })
})

describe('reviewHeldBy: what has every hit reviewed whatever is chosen', () => {
  it('names each, and nothing for a review a person chose', () => {
    expect(reviewHeldBy(rule, OFF)).toBe('company_off')
    expect(reviewHeldBy({ ...rule, vat_treatment: 'unknown' }, ON)).toBe('vat_unknown')
    expect(reviewHeldBy(boxed, ON)).toBe('box')
    expect(reviewHeldBy({ ...rule, credit_account: '2440' }, ON)).toBe('invoice')
    expect(reviewHeldBy({ ...rule, always_review: true }, ON)).toBeNull()
  })
})

describe('ruleWayChange: what a choice writes', () => {
  it('writes only what changes', () => {
    expect(ruleWayChange(rule, 'review')).toEqual({ always_review: true })
    expect(ruleWayChange({ ...rule, always_review: true }, 'one_click')).toEqual({ always_review: false })
    expect(ruleWayChange(rule, 'own')).toEqual({ mode: 'auto' })
  })

  it('takes a rule off the auto step with either other choice, so that it never returns there unasked', () => {
    expect(ruleWayChange({ ...rule, mode: 'auto' }, 'one_click')).toEqual({ mode: 'propose' })
    expect(ruleWayChange({ ...rule, mode: 'auto' }, 'review')).toEqual({ mode: 'propose', always_review: true })
  })

  it('lifts the review when the rule may book on its own', () => {
    expect(ruleWayChange({ ...rule, always_review: true }, 'own')).toEqual({ mode: 'auto', always_review: false })
  })
})

describe('canChooseOwn', () => {
  it('is there for an earned rule, one set to always ask included', () => {
    expect(canChooseOwn(rule, ON, true)).toBe(true)
    expect(canChooseOwn({ ...rule, always_review: true }, ON, true)).toBe(true)
  })

  it('is not there unearned, held to a review, paused, unconfirmed or for one that does it already', () => {
    expect(canChooseOwn(rule, ON, false)).toBe(false)
    expect(canChooseOwn(rule, OFF, true)).toBe(false)
    expect(canChooseOwn(boxed, ON, true)).toBe(false)
    expect(canChooseOwn({ ...rule, mode: 'paused' }, ON, true)).toBe(false)
    expect(canChooseOwn({ ...rule, mode: 'proposed' }, ON, true)).toBe(false)
    expect(canChooseOwn({ ...rule, mode: 'auto' }, ON, true)).toBe(false)
  })
})

describe('ruleWays: the three with what each waits for', () => {
  const own = (over: Parameters<typeof ruleWays>[2], row: Parameters<typeof ruleWays>[0] = rule) => ruleWays(row, ON, over)[2]

  it('offers only the review, with why, to a rule that is held to it', () => {
    for (const [row, settings, key] of [
      [rule, OFF, 'way_review_company_off'],
      [{ ...rule, vat_treatment: 'unknown' as const }, ON, 'way_review_vat_unknown'],
      [boxed, ON, 'way_review_box'],
      [{ ...rule, credit_account: '2440' }, ON, 'way_review_invoice'],
    ] as const) {
      const ways = ruleWays(row, settings, { offered: true, canManage: true, evidence: EARNED })
      expect(ways.map((w) => w.enabled)).toEqual([true, false, false])
      expect(ways[0].note).toEqual({ key })
    }
  })

  it('says how far one click is', () => {
    expect(ruleWays({ ...rule, occurrence_count: 1 }, ON, { offered: false })[1].note).toEqual({ key: 'way_one_click_hits', count: 2 })
    expect(ruleWays({ ...rule, source: 'sie_import' }, ON, { offered: false })[1].note).toEqual({ key: 'way_one_click_import' })
    expect(ruleWays(rule, ON, { offered: false })[1].note).toEqual({ key: 'way_one_click_note' })
  })

  it('says how far booking on its own is, and who may choose it', () => {
    expect(own({ offered: false, canManage: true, evidence: SHORT })).toEqual({ way: 'own', enabled: false, note: { key: 'way_own_needs', count: 2 } })
    expect(own({ offered: true, canManage: true, evidence: EARNED })).toEqual({ way: 'own', enabled: true, note: { key: 'way_own_ready', count: 8 } })
    expect(own({ offered: false, canManage: false, evidence: EARNED })).toEqual({ way: 'own', enabled: false, note: { key: 'way_own_ready_member' } })
    // The list knows only whether it is offered.
    expect(own({ offered: true })).toEqual({ way: 'own', enabled: true, note: { key: 'way_own_note' } })
    expect(own({ offered: false })).toEqual({ way: 'own', enabled: false, note: { key: 'way_own_needs_more' } })
  })

  it('says when a rule let on its own waits for its evidence again', () => {
    const auto = { ...rule, mode: 'auto' as const }
    expect(own({ offered: false, canManage: true, evidence: SHORT }, auto)).toEqual({ way: 'own', enabled: true, note: { key: 'way_own_waiting', count: 2 } })
    expect(own({ offered: false, canManage: true, evidence: EARNED }, auto).note).toEqual({ key: 'way_own_note' })
  })

  it('says that a rule waits for its reverse-charge box, on its own already or not, in the list as on its page', () => {
    const BOX: AutopilotEarned = { earned: false, reason: 'box_unconfirmed' }
    const note = { key: 'way_own_box' }
    expect(own({ offered: false, canManage: true, evidence: BOX })).toEqual({ way: 'own', enabled: false, note })
    expect(own({ offered: false, canManage: false, evidence: BOX })).toEqual({ way: 'own', enabled: false, note })
    expect(own({ offered: false, evidence: BOX })).toEqual({ way: 'own', enabled: false, note })
    expect(own({ offered: false, canManage: true, evidence: BOX }, { ...rule, mode: 'auto' })).toEqual({ way: 'own', enabled: true, note })
  })

  it('has every text in both languages', () => {
    const keys = [
      ...RULE_WAYS.map((way) => `way_${way}`),
      ...['company_off', 'vat_unknown', 'box', 'invoice', 'note'].map((k) => `way_review_${k}`),
      ...['note', 'hits', 'import', 'proposed'].map((k) => `way_one_click_${k}`),
      ...['note', 'ready', 'ready_member', 'needs', 'needs_more', 'waiting', 'box'].map((k) => `way_own_${k}`),
    ]
    for (const messages of [sv, en]) for (const key of keys) expect(messages.rules, key).toHaveProperty(key)
  })

  it('promises neither one click nor booking on its own where every hit is reviewed', () => {
    for (const key of ['way_review_vat_unknown', 'way_review_box', 'way_review_invoice'] as const) {
      expect(sv.rules[key]).toMatch(/granskas/)
      expect(sv.rules[key]).not.toMatch(/klick|själv/i)
      expect(en.rules[key]).toMatch(/reviewed/)
      expect(en.rules[key]).not.toMatch(/click|on its own/i)
    }
  })
})
