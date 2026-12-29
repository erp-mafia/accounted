import { beforeEach, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import {
  ChosenCompanyIdsSchema,
  filterReachedCompanyIds,
  filterTeamClientCompanyIds,
  runsByra,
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
