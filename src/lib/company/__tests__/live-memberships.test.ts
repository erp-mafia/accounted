/**
 * liveMemberships: readLiveMembership for many pairs at once. A pair counts
 * only while its user is a member of a live company, and only the pairs
 * asked for count, whatever else the crossed read returns.
 */
import { beforeEach, describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { liveMemberships, membershipKey } from '../company-access'

const { supabase, enqueue, reset, findCalls } = createQueuedMockSupabase()
const client = supabase as unknown as SupabaseClient

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const COMPANY_A = uuid(901)
const COMPANY_B = uuid(902)

beforeEach(() => {
  reset()
})

describe('liveMemberships', () => {
  it('answers the asked pairs whose user is still a member of a live company', async () => {
    enqueue({
      data: [
        { company_id: COMPANY_A, user_id: uuid(1) },
        // A member of B too, but nobody asked about (B, 1).
        { company_id: COMPANY_B, user_id: uuid(1) },
        { company_id: COMPANY_B, user_id: uuid(2) },
      ],
    })
    const live = await liveMemberships(client, [
      { companyId: COMPANY_A, userId: uuid(1) },
      { companyId: COMPANY_B, userId: uuid(2) },
      // Removed from A: no row comes back.
      { companyId: COMPANY_A, userId: uuid(3) },
    ])
    expect(live).toEqual(new Set([membershipKey(COMPANY_A, uuid(1)), membershipKey(COMPANY_B, uuid(2))]))
    expect(findCalls('company_members', 'select')).toEqual([['company_id, user_id, companies!inner(archived_at)']])
    expect(findCalls('company_members', 'in')).toEqual([
      ['company_id', [COMPANY_A, COMPANY_B]],
      ['user_id', [uuid(1), uuid(2), uuid(3)]],
    ])
    // An archived company is no live membership.
    expect(findCalls('company_members', 'is')).toEqual([['companies.archived_at', null]])
  })

  it('reads in batches, and nothing for no pair', async () => {
    await expect(liveMemberships(client, [])).resolves.toEqual(new Set())
    expect(findCalls('company_members', 'select')).toEqual([])
    enqueue({ data: [] })
    enqueue({ data: [] })
    const pairs = Array.from({ length: 60 }, (_, i) => ({ companyId: COMPANY_A, userId: uuid(i) }))
    await liveMemberships(client, pairs)
    expect(findCalls('company_members', 'select')).toHaveLength(2)
  })

  it('throws when the read failed: could not check is not no', async () => {
    enqueue({ error: { message: 'db down' } })
    await expect(liveMemberships(client, [{ companyId: COMPANY_A, userId: uuid(1) }])).rejects.toMatchObject({ message: 'db down' })
  })
})
