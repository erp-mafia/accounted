import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'
import { liveCompanyIdsOfUser } from '../active-company'

describe('liveCompanyIdsOfUser', () => {
  it('names the person\'s live companies in a fixed order', async () => {
    const mock = createTableMockSupabase()
    mock.setTable('company_members', { data: [{ company_id: 'a' }, { company_id: 'b' }] })
    expect(await liveCompanyIdsOfUser(mock.supabase as unknown as SupabaseClient, 'user-1')).toEqual(['a', 'b'])
    expect(mock.calls).toContainEqual(expect.objectContaining({ method: 'eq', args: ['user_id', 'user-1'] }))
    expect(mock.calls).toContainEqual(expect.objectContaining({ method: 'is', args: ['companies.archived_at', null] }))
  })

  it('throws when the read fails, so no caller takes it for every company', async () => {
    const mock = createTableMockSupabase()
    mock.setTable('company_members', { data: null, error: { message: 'boom' } })
    await expect(liveCompanyIdsOfUser(mock.supabase as unknown as SupabaseClient, 'user-1')).rejects.toBeTruthy()
  })
})
