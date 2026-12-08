import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { byraForNewCompany } from '../byra-client-question'

const mock = createTableMockSupabase()
const session = mock.supabase as never

beforeEach(() => {
  vi.clearAllMocks()
  mock.reset()
})

describe('byraForNewCompany', () => {
  it("names the one byrå its owner or admin runs, from the caller's own byrå memberships", async () => {
    for (const role of ['owner', 'admin']) {
      mock.setTable('team_members', { data: [{ team_id: 'byra-1', role, teams: { name: ' Byrån AB ', kind: 'byra' } }], error: null })
      expect(await byraForNewCompany(session, 'user-1')).toEqual({ teamId: 'byra-1', teamName: 'Byrån AB' })
    }
    expect(mock.findCalls('team_members', 'eq')).toContainEqual(['user_id', 'user-1'])
    expect(mock.findCalls('team_members', 'eq')).toContainEqual(['teams.kind', 'byra'])
    expect(mock.findCall('team_members', 'select')?.[0]).toContain('teams:team_id!inner(name, kind)')
  })

  it("asks nothing of a plain member: only the byrå's owners and admins take companies in", async () => {
    mock.setTable('team_members', { data: [{ team_id: 'byra-1', role: 'member', teams: { name: 'Byrån AB', kind: 'byra' } }], error: null })
    expect(await byraForNewCompany(session, 'user-1')).toBeNull()
  })

  it('asks nothing of someone in several byrå teams, since the take-in route serves one byrå per person', async () => {
    mock.setTable('team_members', {
      data: [
        { team_id: 'byra-1', role: 'owner', teams: { name: 'Byrån AB', kind: 'byra' } },
        { team_id: 'byra-2', role: 'admin', teams: { name: 'Andra byrån AB', kind: 'byra' } },
      ],
      error: null,
    })
    expect(await byraForNewCompany(session, 'user-1')).toBeNull()
  })

  it('asks nothing outside every byrå, or when the byrå has no name to put in the question', async () => {
    mock.setTable('team_members', { data: [], error: null })
    expect(await byraForNewCompany(session, 'user-1')).toBeNull()
    mock.setTable('team_members', { data: [{ team_id: 'byra-1', role: 'owner', teams: [{ name: ' ', kind: 'byra' }] }], error: null })
    expect(await byraForNewCompany(session, 'user-1')).toBeNull()
  })

  it('throws when the memberships cannot be read, so the caller can leave the question out', async () => {
    mock.setTable('team_members', { data: null, error: { message: 'timeout' } })
    await expect(byraForNewCompany(session, 'user-1')).rejects.toThrow('byrå membership read failed: timeout')
  })
})
