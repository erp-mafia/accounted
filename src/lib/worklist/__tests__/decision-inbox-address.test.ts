import { describe, expect, it } from 'vitest'
import { NEXT_STEP_GROUPS } from '../next-step-list'
import {
  DECISION_INBOX_PATH,
  DECISION_INBOX_PLACE_PARAM,
  decisionInboxHref,
  parsePlace,
  parseRowKey,
  proposalInInboxHref,
  proposalReviewHref,
  proposalRowKey,
  questionRowKey,
  wantsProposalReview,
} from '../decision-inbox-address'

describe('the inbox address', () => {
  it('names the shown tab as ?grupp=, one of the list places and nothing else', () => {
    expect(DECISION_INBOX_PLACE_PARAM).toBe('grupp')
    for (const place of [...NEXT_STEP_GROUPS, 'pa_vag']) expect(parsePlace(place)).toBe(place)
    expect(parsePlace(['bokfor', 'svara'])).toBe('bokfor')
    for (const raw of [null, undefined, '', 'Bokfor', 'gjort', 'svara;', '<b>']) expect(parsePlace(raw)).toBeNull()
  })

  it('is /att-gora, with the open row as ?rad=', () => {
    expect(DECISION_INBOX_PATH).toBe('/att-gora')
    expect(decisionInboxHref()).toBe('/att-gora')
    expect(decisionInboxHref('tx:6f1c0a52-9b44-4c40-9a4e-2f6f1e0c9a11')).toBe('/att-gora?rad=tx%3A6f1c0a52-9b44-4c40-9a4e-2f6f1e0c9a11')
  })

  it('names the row to open once the named one has left, never the same one twice', () => {
    expect(decisionInboxHref('tx:a1', 'q:b2')).toBe('/att-gora?rad=tx%3Aa1&nasta=q%3Ab2')
    expect(decisionInboxHref('tx:a1', 'tx:a1')).toBe('/att-gora?rad=tx%3Aa1')
    expect(decisionInboxHref('tx:a1', 'nonsense')).toBe('/att-gora?rad=tx%3Aa1')
    expect(decisionInboxHref(null, 'q:b2')).toBe('/att-gora')
  })

  it('takes only the row keys the list makes', () => {
    for (const key of ['tx:a1', 'doc:a1', 'skv:a1', 'q:a1', 'op:a1', 'si:a1', 'task:a1', 'reading:a1']) expect(parseRowKey(key)).toBe(key)
    expect(parseRowKey(['op:a1', 'op:b2'])).toBe('op:a1')
    for (const raw of [null, undefined, '', 'op:', 'x:a1', 'op:a1/../b', 'op:<script>', `op:${'a'.repeat(65)}`]) expect(parseRowKey(raw)).toBeNull()
    expect(decisionInboxHref('javascript:alert(1)')).toBe('/att-gora')
  })

  it("names a question's and a proposal's row as the list does", () => {
    expect(questionRowKey('q-1')).toBe('q:q-1')
    expect(proposalRowKey('o-1')).toBe('op:o-1')
    expect(proposalInInboxHref('o-1')).toBe('/att-gora?rad=op%3Ao-1')
  })

  it("keeps a proposal's full review on Att godkänna's page when the address asks for it", () => {
    expect(proposalReviewHref('o-1')).toBe('/pending/o-1?granska=1')
    expect(wantsProposalReview({ granska: '1' })).toBe(true)
    expect(wantsProposalReview({ granska: '' })).toBe(true)
    expect(wantsProposalReview({})).toBe(false)
    expect(wantsProposalReview({ conversation: 'c-1' })).toBe(false)
  })
})
