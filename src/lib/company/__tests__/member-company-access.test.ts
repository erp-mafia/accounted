import { beforeEach, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import {
  ChosenCompanyIdsSchema,
  companyInvitationExceedsLimit,
  filterReachedCompanyIds,
  filterTeamClientCompanyIds,
  runsByra,
  teamInvitationExceedsLimit,
} from '../member-company-access'

const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
const client = supabase as unknown as SupabaseClient

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

beforeEach(() => {
  reset()
})

describe('runsByra', () => {
  it('is an owner, or an admin who reaches every client company', () => {
    expect(runsByra({ role: 'owner', all_companies: true })).toBe(true)
    expect(runsByra({ role: 'admin', all_companies: true })).toBe(true)
    expect(runsByra({ role: 'admin', all_companies: false })).toBe(false)
    expect(runsByra({ role: 'member', all_companies: true })).toBe(false)
  })

  it('takes an unknown reach as limited', () => {
    expect(runsByra({ role: 'admin', all_companies: null })).toBe(false)
  })
})

describe('ChosenCompanyIdsSchema', () => {
  it('drops duplicates and keeps the order', () => {
    expect(ChosenCompanyIdsSchema.parse([uuid(2), uuid(1), uuid(2)])).toEqual([uuid(2), uuid(1)])
  })

  it('refuses an empty choice and non-uuid ids', () => {
    expect(ChosenCompanyIdsSchema.safeParse([]).success).toBe(false)
    expect(ChosenCompanyIdsSchema.safeParse(['co-1']).success).toBe(false)
  })
})

describe('filterTeamClientCompanyIds', () => {
  it('keeps only the team clients, in input order', async () => {
    enqueue({ data: [{ id: uuid(3) }, { id: uuid(1) }] })
    await expect(
      filterTeamClientCompanyIds(client, 'team-1', [uuid(1), uuid(2), uuid(3)]),
    ).resolves.toEqual([uuid(1), uuid(3)])
    expect(findCalls('companies', 'eq')).toContainEqual(['team_id', 'team-1'])
    expect(findCalls('companies', 'is')).toContainEqual(['archived_at', null])
  })

  it('splits a long choice into several IN filters', async () => {
    const ids = Array.from({ length: 160 }, (_, i) => uuid(i))
    enqueue({ data: ids.slice(0, 150).map((id) => ({ id })) })
    enqueue({ data: ids.slice(150).map((id) => ({ id })) })
    await expect(filterTeamClientCompanyIds(client, 'team-1', ids)).resolves.toEqual(ids)
    expect(findCalls('companies', 'in')).toHaveLength(2)
  })

  it('throws on a read error instead of reporting the ids as foreign', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(filterTeamClientCompanyIds(client, 'team-1', [uuid(1)])).rejects.toBeTruthy()
  })
})

describe('filterReachedCompanyIds', () => {
  it('keeps only the companies the person is a member of, in input order', async () => {
    enqueue({ data: [{ company_id: uuid(3), role: 'admin' }, { company_id: uuid(1), role: 'member' }] })
    await expect(filterReachedCompanyIds(client, 'user-1', [uuid(1), uuid(2), uuid(3)])).resolves.toEqual([uuid(1), uuid(3)])
    expect(findCalls('company_members', 'eq')).toContainEqual(['user_id', 'user-1'])
  })

  it('leaves out a company the person only reads or invoices in: an invitation gives the role member', async () => {
    enqueue({
      data: [
        { company_id: uuid(1), role: 'viewer' },
        { company_id: uuid(2), role: 'invoicer' },
        { company_id: uuid(3), role: 'owner' },
      ],
    })
    await expect(filterReachedCompanyIds(client, 'user-1', [uuid(1), uuid(2), uuid(3)])).resolves.toEqual([uuid(3)])
  })

  it('throws on a read error instead of reporting no company', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(filterReachedCompanyIds(client, 'user-1', [uuid(1)])).rejects.toBeTruthy()
  })
})

const limited = (userId: string) => ({ user_id: userId, role: 'admin', all_companies: false })
const member = (userId: string, role: string) => ({ user_id: userId, role, all_companies: true })

describe('companyInvitationExceedsLimit', () => {
  const byraClient = { data: { team_id: 'team-1', teams: { kind: 'byra' } } }
  const ask = (invitee: { id: string } | { email: string } = { id: 'invitee-1' }) =>
    companyInvitationExceedsLimit(client, { companyId: 'co-1', senderId: 'sender-1', invitee })

  it('a company without a byrå has no such limit, and nobody is looked up', async () => {
    for (const company of [{ team_id: null, teams: null }, { team_id: 'team-1', teams: { kind: 'personal' } }]) {
      enqueue({ data: company })
      await expect(ask({ email: 'x@y.se' })).resolves.toBe(false)
    }
    expect(findCalls('team_members', 'select')).toEqual([])
    expect(findCalls('profiles', 'select')).toEqual([])
  })

  it('a limited admin gets one more company from an owner or the customer, not from a colleague', async () => {
    enqueue(byraClient)
    enqueue({ data: [member('sender-1', 'admin'), limited('invitee-1')] })
    await expect(ask()).resolves.toBe(true)

    enqueue(byraClient)
    enqueue({ data: [member('sender-1', 'owner'), limited('invitee-1')] })
    await expect(ask()).resolves.toBe(false)

    enqueue(byraClient)
    enqueue({ data: [limited('invitee-1')] }) // the customer is not on the team
    await expect(ask()).resolves.toBe(false)
  })

  it('nobody else is held back: a member, a full admin, and somebody outside the byrå', async () => {
    for (const invited of [[{ ...limited('invitee-1'), role: 'member' }], [member('invitee-1', 'admin')], []]) {
      enqueue(byraClient)
      enqueue({ data: [member('sender-1', 'admin'), ...invited] })
      await expect(ask()).resolves.toBe(false)
    }
  })

  it('a limited admin invites to the companies they reach, and no other', async () => {
    enqueue(byraClient)
    enqueue({ data: [limited('sender-1')] })
    enqueue({ data: [{ company_id: 'co-1', role: 'admin' }] })
    await expect(ask()).resolves.toBe(false)

    enqueue(byraClient)
    enqueue({ data: [limited('sender-1')] })
    enqueue({ data: [] })
    await expect(ask()).resolves.toBe(true)
  })

  it('finds the invited person by address when the invitation is sent', async () => {
    enqueue(byraClient)
    enqueue({ data: { id: 'invitee-1' } })
    enqueue({ data: [member('sender-1', 'admin'), limited('invitee-1')] })
    await expect(ask({ email: 'x@y.se' })).resolves.toBe(true)
    expect(findCalls('profiles', 'eq')).toEqual([['email', 'x@y.se']])
  })

  it('throws on a read error instead of letting the invitation through', async () => {
    enqueue({ error: { message: 'boom' } })
    await expect(ask()).rejects.toBeTruthy()

    enqueue(byraClient)
    enqueue({ error: { message: 'boom' } })
    await expect(ask()).rejects.toBeTruthy()
  })
})

describe('teamInvitationExceedsLimit', () => {
  const ask = (companyIds: string[] | null) =>
    teamInvitationExceedsLimit(client, { teamId: 'team-1', senderId: 'sender-1', companyIds })

  it('is never the case for somebody without a limit, or who has left', async () => {
    for (const sender of [[member('sender-1', 'owner')], [member('sender-1', 'admin')], []]) {
      enqueue({ data: sender })
      await expect(ask(null)).resolves.toBe(false)
    }
    expect(findCalls('company_members', 'select')).toEqual([])
  })

  it('a limited admin gives chosen companies they reach, never every company', async () => {
    enqueue({ data: [limited('sender-1')] })
    await expect(ask(null)).resolves.toBe(true)

    enqueue({ data: [limited('sender-1')] })
    enqueue({ data: [{ company_id: 'co-1', role: 'admin' }] })
    await expect(ask(['co-1'])).resolves.toBe(false)

    enqueue({ data: [limited('sender-1')] })
    enqueue({ data: [{ company_id: 'co-1', role: 'admin' }] })
    await expect(ask(['co-1', 'co-2'])).resolves.toBe(true)
  })
})
