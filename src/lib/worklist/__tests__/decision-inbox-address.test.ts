import { describe, expect, it } from 'vitest'
import { INKORG_FOCUS_FIRST, INKORG_FOCUS_QUERY, INKORG_VIEW_QUERY } from '@/lib/inkorg/flag'
import { INTAKE_SOURCE_IDS } from '@/lib/intake/sources'
import { NEXT_STEP_GROUPS } from '../next-step-list'
import {
  DECISION_INBOX_FOLD_PARAM,
  DECISION_INBOX_ITEM_PARAM,
  DECISION_INBOX_PATH,
  DECISION_INBOX_PLACE_PARAM,
  DECISION_INBOX_SOURCE_PARAM,
  decisionInboxHref,
  decisionInboxHrefFromInkorg,
  parseFoldKey,
  parseItemId,
  parsePlace,
  parseSource,
  parseRowKey,
  portalFoldId,
  proposalInInboxHref,
  proposalReviewHref,
  proposalRowKey,
  questionRowKey,
  wantsProposalReview,
} from '../decision-inbox-address'

describe('the inbox address', () => {
  it('names the way in as ?kalla= and an inbox item to open as ?dokument=', () => {
    expect(DECISION_INBOX_SOURCE_PARAM).toBe('kalla')
    expect(DECISION_INBOX_ITEM_PARAM).toBe('dokument')
    for (const source of INTAKE_SOURCE_IDS) expect(parseSource(source)).toBe(source)
    for (const raw of [null, undefined, '', 'Gmail', 'door:mailbox', 'mailbox;']) expect(parseSource(raw)).toBeNull()
    // One connected mailbox, by its address; anything else that starts the same is no source.
    expect(parseSource('mailbox:Jakob@Gmail.example')).toBe('mailbox:jakob@gmail.example')
    for (const raw of ['mailbox:', 'mailbox:nope', 'mailbox:a b@c.se', 'mailbox:a@b']) expect(parseSource(raw)).toBeNull()
    expect(parseItemId('6f1c0a52-9b44-4c40-9a4e-2f6f1e0c9a11')).toBe('6f1c0a52-9b44-4c40-9a4e-2f6f1e0c9a11')
    for (const raw of [null, '', 'a/b', '<x>', 'a'.repeat(65)]) expect(parseItemId(raw)).toBeNull()
  })

  it("leads an Inkommande address to the row, tab or way in it named, and drops the rest", () => {
    // The Inkommande parameters it reads are the ones its own links write.
    expect([INKORG_FOCUS_QUERY, INKORG_FOCUS_FIRST, INKORG_VIEW_QUERY]).toEqual(['fokus', 'forsta', 'view'])
    expect(decisionInboxHrefFromInkorg({})).toBe('/att-gora')
    expect(decisionInboxHrefFromInkorg({ fokus: 'item-1' })).toBe('/att-gora?dokument=item-1')
    expect(decisionInboxHrefFromInkorg({ fokus: ['item-1', 'item-2'] })).toBe('/att-gora?dokument=item-1')
    expect(decisionInboxHrefFromInkorg({ fokus: 'forsta' })).toBe('/att-gora')
    expect(decisionInboxHrefFromInkorg({ fokus: '../x' })).toBe('/att-gora')
    expect(decisionInboxHrefFromInkorg({ view: 'missing' })).toBe('/att-gora?grupp=hitta')
    // One portal's view: Hitta, with that portal's purchases unfolded.
    expect(decisionInboxHrefFromInkorg({ view: 'portal:Telia' })).toBe('/att-gora?grupp=hitta&samlat=portal%3Atelia')
    expect(decisionInboxHrefFromInkorg({ view: 'portal:Google Workspace' })).toBe('/att-gora?grupp=hitta&samlat=portal%3Agoogle-workspace')
    expect(decisionInboxHrefFromInkorg({ view: 'door:kivra', fokus: 'item-1' })).toBe('/att-gora?dokument=item-1&kalla=kivra')
    expect(decisionInboxHrefFromInkorg({ view: 'door:nope', tillbaka: '/att-bokfora', utm_source: 'mail' })).toBe('/att-gora')
  })

  it('names an unfolded fold as ?samlat=, a feed or a portal and nothing else', () => {
    expect(DECISION_INBOX_FOLD_PARAM).toBe('samlat')
    expect(parseFoldKey('feed:6f1c0a52-9b44-4c40-9a4e-2f6f1e0c9a11')).toBe('feed:6f1c0a52-9b44-4c40-9a4e-2f6f1e0c9a11')
    expect(parseFoldKey(['portal:vercel', 'portal:telia'])).toBe('portal:vercel')
    for (const raw of [null, '', 'tx:abc', 'portal:', 'portal:a b', 'feed:<x>']) expect(parseFoldKey(raw)).toBeNull()
    expect(portalFoldId('Åhléns & Co. AB')).toBe('ahlens-co-ab')
    expect(portalFoldId('***')).toBe('portal')
  })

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
    // The search the row was found by comes back with it, and the sort it was listed in.
    expect(decisionInboxHref('tx:a1', 'q:b2', ' kontor ')).toBe('/att-gora?rad=tx%3Aa1&nasta=q%3Ab2&q=kontor')
    expect(decisionInboxHref('tx:a1', null, '', { column: 'amount', direction: 'desc' })).toBe('/att-gora?rad=tx%3Aa1&sort=amount&dir=desc')
    expect(decisionInboxHref('tx:a1', null, '', null)).toBe('/att-gora?rad=tx%3Aa1')
    expect(decisionInboxHref(null, 'q:b2')).toBe('/att-gora')
  })

  it('takes only the row keys the list makes', () => {
    for (const key of ['tx:a1', 'doc:a1', 'skv:a1', 'q:a1', 'op:a1', 'attest:a1', 'si:a1', 'task:a1', 'reading:a1']) expect(parseRowKey(key)).toBe(key)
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
