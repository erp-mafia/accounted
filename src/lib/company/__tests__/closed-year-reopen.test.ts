import { describe, expect, it } from 'vitest'
import { hasBokslutToReopen, mayReopenClosedYear } from '../closed-year-reopen'

describe('mayReopenClosedYear', () => {
  it('lets the owner, whatever team manages the company', () => {
    expect(mayReopenClosedYear({ role: 'owner', companyTeamId: null, byraTeam: null })).toBe(true)
    expect(mayReopenClosedYear({ role: 'owner', companyTeamId: 'team-1', byraTeam: { id: 'team-2', teamRole: 'member' } })).toBe(true)
  })

  it('lets an owner or admin of the byrå that manages the company', () => {
    for (const role of ['owner', 'admin'] as const) {
      expect(mayReopenClosedYear({ role: 'admin', companyTeamId: 'byra-1', byraTeam: { id: 'byra-1', teamRole: role } })).toBe(true)
    }
  })

  it('refuses a member of the byrå who is admin in the one company', () => {
    expect(
      mayReopenClosedYear({ role: 'admin', companyTeamId: 'byra-1', byraTeam: { id: 'byra-1', teamRole: 'member' } }),
    ).toBe(false)
  })

  it('refuses an admin outside that byrå', () => {
    expect(mayReopenClosedYear({ role: 'admin', companyTeamId: 'byra-1', byraTeam: { id: 'byra-2', teamRole: 'admin' } })).toBe(false)
    expect(mayReopenClosedYear({ role: 'admin', companyTeamId: 'team-1', byraTeam: null })).toBe(false)
    expect(mayReopenClosedYear({ role: 'admin', companyTeamId: null, byraTeam: null })).toBe(false)
  })

  it('refuses every other role, also in the byrå', () => {
    for (const role of ['member', 'viewer', 'invoicer', null, undefined] as const) {
      expect(mayReopenClosedYear({ role, companyTeamId: 'byra-1', byraTeam: { id: 'byra-1', teamRole: 'admin' } })).toBe(false)
    }
  })
})

describe('hasBokslutToReopen', () => {
  it('is a year with a closing entry made here', () => {
    expect(hasBokslutToReopen({ closing_entry_id: 'ce-1', closed_externally: false })).toBe(true)
    expect(hasBokslutToReopen({ closing_entry_id: null, closed_externally: false })).toBe(false)
    expect(hasBokslutToReopen({ closing_entry_id: null, closed_externally: true })).toBe(false)
  })
})
