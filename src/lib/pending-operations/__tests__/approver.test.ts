import { describe, expect, it } from 'vitest'
import { SV_ATTRIBUTION_WORDS, type AttributionWords } from '@/lib/attribution/format-actor'
import {
  approvalLine,
  approvalOf,
  approvalUserId,
  approverAttribution,
  approverRecord,
  readApprover,
  withoutApprover,
} from '../approver'

const ANNA = '11111111-1111-4111-8111-111111111111'
const names = (id: string) => (id === ANNA ? 'Anna Andersson' : null)

const EN_WORDS: AttributionWords = {
  ...SV_ATTRIBUTION_WORDS,
  actedFor: (agent, person) => `${agent} for ${person}`,
  aiConnection: 'AI connection',
  unknownPerson: 'a user',
}

describe('approverRecord: what the commit writes', () => {
  it('an AI over MCP: the connection, its label and door, and the person it acts for', () => {
    expect(approverRecord({ type: 'mcp_oauth', label: 'Claude (Anthropic)' }, ANNA, 'mcp_chat')).toEqual({
      actor_type: 'mcp_oauth',
      actor_label: 'Claude (Anthropic)',
      user_id: ANNA,
      door: 'mcp_chat',
    })
  })

  it('a person in the app: the person alone, never their e-mail label or a door', () => {
    expect(approverRecord({ type: 'user', label: 'anna@example.se' }, ANNA, 'mcp_chat')).toEqual({
      actor_type: 'user',
      actor_label: null,
      user_id: ANNA,
    })
  })

  it('no actor reads as the person', () => {
    expect(approverRecord(undefined, ANNA)).toEqual({ actor_type: 'user', actor_label: null, user_id: ANNA })
  })

  it('a key without a door (the v1 REST approval) records none', () => {
    expect(approverRecord({ type: 'api_key', label: '  Lagerskript ' }, ANNA)).toEqual({
      actor_type: 'api_key',
      actor_label: 'Lagerskript',
      user_id: ANNA,
    })
  })
})

describe('readApprover and approvalOf: reading it back', () => {
  it('reads what approverRecord wrote', () => {
    const record = approverRecord({ type: 'service_account', label: 'Lager' }, ANNA)
    expect(readApprover({ journal_entry_id: 'x', approver: record })).toEqual(record)
  })

  it('an operation approved before the record existed names no one', () => {
    expect(readApprover({ journal_entry_id: 'x' })).toBeNull()
    expect(approvalOf({ journal_entry_id: 'x' })).toBeNull()
    expect(approvalOf(null)).toBeNull()
  })

  it('ignores a record it cannot read', () => {
    expect(readApprover({ approver: { actor_type: 'cron', user_id: ANNA } })).toBeNull()
    expect(readApprover({ approver: { actor_type: 'user' } })).toBeNull()
    expect(readApprover({ approver: { actor_type: 'api_key', user_id: ANNA, door: 'elsewhere' } })).toEqual({
      actor_type: 'api_key',
      actor_label: null,
      user_id: ANNA,
    })
  })

  it('an AI approving in chat is the agent, for the person', () => {
    const resultData = { approver: approverRecord({ type: 'mcp_oauth', label: 'Claude (Anthropic)' }, ANNA, 'mcp_chat') }
    expect(approvalOf(resultData)).toEqual({ kind: 'agent', actorType: 'mcp_oauth', actorLabel: 'Claude (Anthropic)', userId: ANNA })
  })

  it("a click in the AI client's approval view is the person's, through the client", () => {
    const resultData = { approver: approverRecord({ type: 'mcp_oauth', label: 'Claude (Anthropic)' }, ANNA, 'mcp_view') }
    expect(approvalOf(resultData)).toEqual({
      kind: 'person_in_client',
      userId: ANNA,
      client: { actorType: 'mcp_oauth', actorLabel: 'Claude (Anthropic)' },
    })
  })

  it('a person in the app is the person', () => {
    expect(approvalOf({ approver: approverRecord({ type: 'user' }, ANNA) })).toEqual({ kind: 'person', userId: ANNA })
  })

  it('a commit under a company grant reads as the rule, whoever carried it', () => {
    const resultData = {
      grant: { grant_id: 'g', grant_version: 2, use_id: 'u' },
      approver: approverRecord({ type: 'api_key', label: 'Claude' }, ANNA),
    }
    expect(approvalOf(resultData)).toEqual({ kind: 'rule' })
    expect(approvalUserId(approvalOf(resultData))).toBeNull()
  })
})

describe('approverAttribution: who, in words', () => {
  it('an AI approval names the AI and the person it acted for, the way a proposal does', () => {
    expect(approverAttribution({ kind: 'agent', actorType: 'mcp_oauth', actorLabel: 'Claude (Anthropic)', userId: ANNA }, 'Anna Andersson')).toBe(
      'Claude åt Anna Andersson',
    )
    expect(approverAttribution({ kind: 'agent', actorType: 'mcp_oauth', actorLabel: 'MCP-klient (OAuth)', userId: ANNA }, 'Anna Andersson')).toBe(
      'AI-anslutning åt Anna Andersson',
    )
    expect(approverAttribution({ kind: 'agent', actorType: 'service_account', actorLabel: 'Lager', userId: ANNA }, 'Anna Andersson')).toBe(
      'Tjänstekontot Lager åt Anna Andersson',
    )
  })

  it('a person is the person alone', () => {
    expect(approverAttribution({ kind: 'person', userId: ANNA }, 'Anna Andersson')).toBe('Anna Andersson')
    expect(approverAttribution({ kind: 'person_in_client', userId: ANNA, client: { actorType: 'mcp_oauth', actorLabel: 'Claude' } }, 'Anna Andersson')).toBe(
      'Anna Andersson',
    )
  })

  it('without a resolvable name the agent stands alone, never a guessed person', () => {
    expect(approverAttribution({ kind: 'agent', actorType: 'mcp_oauth', actorLabel: 'Claude (Anthropic)', userId: ANNA }, null)).toBe('Claude')
  })

  it('a rule names no approver', () => {
    expect(approverAttribution({ kind: 'rule' }, 'Anna Andersson')).toBeNull()
  })
})

describe('approvalLine: the resolved state', () => {
  it('an AI approval: "Godkänd av AI-anslutning åt Anna Andersson"', () => {
    const approval = approvalOf({ approver: approverRecord({ type: 'mcp_oauth', label: 'MCP-klient (OAuth)' }, ANNA, 'mcp_chat') })
    expect(approvalLine(approval, names)).toEqual({ key: 'approved_by', who: 'AI-anslutning åt Anna Andersson' })
    expect(approvalLine(approval, names, EN_WORDS)).toEqual({ key: 'approved_by', who: 'AI connection for Anna Andersson' })
  })

  it('a person in the app: the person alone', () => {
    expect(approvalLine({ kind: 'person', userId: ANNA }, names)).toEqual({ key: 'approved_by', who: 'Anna Andersson' })
  })

  it('a person no longer resolvable reads as a user, lower case inside the sentence', () => {
    expect(approvalLine({ kind: 'person', userId: 'gone' }, names)).toEqual({ key: 'approved_by', who: 'en användare' })
  })

  it('a click in the approval view names the person and the client', () => {
    expect(
      approvalLine({ kind: 'person_in_client', userId: ANNA, client: { actorType: 'mcp_oauth', actorLabel: 'Claude (Anthropic)' } }, names),
    ).toEqual({ key: 'approved_in_view', who: 'Anna Andersson', client: 'Claude' })
  })

  it('a rule, and an operation approved before the record existed', () => {
    expect(approvalLine({ kind: 'rule' }, names)).toEqual({ key: 'approved_by_rule' })
    expect(approvalLine(null, names)).toEqual({ key: 'approved' })
  })
})

describe('withoutApprover', () => {
  it('takes the approver out and keeps the rest', () => {
    const resultData = { journal_entry_id: 'x', approver: approverRecord({ type: 'user' }, ANNA) }
    expect(withoutApprover(resultData)).toEqual({ journal_entry_id: 'x' })
    expect(resultData).toHaveProperty('approver')
  })

  it('leaves a result without one, and null, as they are', () => {
    const resultData = { journal_entry_id: 'x' }
    expect(withoutApprover(resultData)).toBe(resultData)
    expect(withoutApprover(null)).toBeNull()
  })
})
