import { describe, expect, it } from 'vitest'
import {
  parseCompanyMembersPayload,
  parseTeamMembersPayload,
} from '@/components/settings/members-payload'

// Read-side guards for the member rosters. A 200 whose body does not carry
// the expected lists is a failed read, not an empty roster: the original bug
// was `setMembers(data.data.members)` straight off `res.json()`, so a
// wrong-shape 200 rendered an apparently member-less company, and a
// consultant looking at that list re-invites people who are already members.
describe('parseCompanyMembersPayload', () => {
  const valid = {
    data: {
      members: [{ id: 'm1', email: 'anna@example.se' }],
      invitations: [{ id: 'i1', email: 'bo@example.se' }],
      canInvite: true,
    },
  }

  it('passes a well-formed payload through', () => {
    expect(parseCompanyMembersPayload(valid)).toEqual({
      members: [{ id: 'm1', email: 'anna@example.se' }],
      invitations: [{ id: 'i1', email: 'bo@example.se' }],
      canInvite: true,
      inviteRequiresUpgrade: false,
      profileChoice: null,
      byraReach: null,
    })
  })

  it('accepts a confirmed-empty roster (that is data, not a failure)', () => {
    expect(
      parseCompanyMembersPayload({ data: { members: [], invitations: [], canInvite: false } }),
    ).toEqual({ members: [], invitations: [], canInvite: false, inviteRequiresUpgrade: false, profileChoice: null, byraReach: null })
  })

  it('rejects a 200 with no data envelope instead of fabricating an empty roster', () => {
    expect(parseCompanyMembersPayload({})).toBeNull()
    expect(parseCompanyMembersPayload(null)).toBeNull()
    expect(parseCompanyMembersPayload('ok')).toBeNull()
  })

  it('rejects a 200 whose data lacks the lists', () => {
    expect(parseCompanyMembersPayload({ data: {} })).toBeNull()
    expect(parseCompanyMembersPayload({ data: { members: [] } })).toBeNull()
    expect(
      parseCompanyMembersPayload({ data: { members: 'oops', invitations: [] } }),
    ).toBeNull()
  })

  it('only grants canInvite on an explicit boolean true', () => {
    // A truthy non-boolean must not unlock the invite form.
    expect(
      parseCompanyMembersPayload({ data: { members: [], invitations: [], canInvite: 'yes' } }),
    ).toEqual({ members: [], invitations: [], canInvite: false, inviteRequiresUpgrade: false, profileChoice: null, byraReach: null })
  })

  it('only swaps the invite form for the upsell on an explicit boolean true', () => {
    // Multi-user seat gate: an older server without the field (or junk) keeps
    // the form; the invite POST's own 403 is the real enforcement.
    expect(
      parseCompanyMembersPayload({
        data: { members: [], invitations: [], canInvite: true, inviteRequiresUpgrade: 'yes' },
      }),
    ).toEqual({ members: [], invitations: [], canInvite: true, inviteRequiresUpgrade: false, profileChoice: null, byraReach: null })
    expect(
      parseCompanyMembersPayload({
        data: { members: [], invitations: [], canInvite: true, inviteRequiresUpgrade: true },
      }),
    ).toEqual({ members: [], invitations: [], canInvite: true, inviteRequiresUpgrade: true, profileChoice: null, byraReach: null })
  })

  it('passes the byrå profile choice through only when it names known profiles', () => {
    const base = { members: [], invitations: [], canInvite: true }
    expect(
      parseCompanyMembersPayload({ data: { ...base, profileChoice: { current: null, preselected: 'sole-trader' } } })
        ?.profileChoice,
    ).toEqual({ current: null, preselected: 'sole-trader' })
    expect(
      parseCompanyMembersPayload({ data: { ...base, profileChoice: { current: 'retail', preselected: 'retail' } } })
        ?.profileChoice,
    ).toEqual({ current: 'retail', preselected: 'retail' })
    // An unknown id keeps the form as it was; the server still requires the pick.
    expect(
      parseCompanyMembersPayload({ data: { ...base, profileChoice: { current: null, preselected: 'freelancer' } } })
        ?.profileChoice,
    ).toBeNull()
    expect(parseCompanyMembersPayload({ data: { ...base, profileChoice: 'yes' } })?.profileChoice).toBeNull()
  })

  it('passes who of the byrå reaches the company through only when it is well formed', () => {
    const base = { members: [], invitations: [], canInvite: false }
    const reach = (byraReach: unknown) => parseCompanyMembersPayload({ data: { ...base, byraReach } })?.byraReach
    expect(reach({ byraName: 'Byrån AB', count: 3, accessHref: '/byra/access?client=c1' })).toEqual({
      byraName: 'Byrån AB',
      count: 3,
      accessHref: '/byra/access?client=c1',
    })
    expect(reach({ byraName: 'Byrån AB', count: 1, accessHref: null })).toEqual({ byraName: 'Byrån AB', count: 1, accessHref: null })
    // A link that leaves Åtkomst is dropped, the line stays.
    expect(reach({ byraName: 'Byrån AB', count: 1, accessHref: 'https://elsewhere.test' })?.accessHref).toBeNull()
    // No line without a count of at least one, or from an older server.
    expect(reach({ byraName: 'Byrån AB', count: 0, accessHref: null })).toBeNull()
    expect(reach({ byraName: 'Byrån AB', count: 1.5, accessHref: null })).toBeNull()
    expect(reach({ count: 2 })).toBeNull()
    expect(reach(undefined)).toBeNull()
  })
})

describe('parseTeamMembersPayload', () => {
  it('passes a well-formed payload through', () => {
    expect(
      parseTeamMembersPayload({
        data: {
          members: [{ id: 'm1' }],
          invitations: [{ id: 'i1' }],
          teamName: 'Byrån AB',
          teamId: 'team-1',
          teamKind: 'byra',
          isOwner: true,
          canInvite: true,
          canManageMembers: true,
          companies: [{ id: 'co-1', name: 'Klient AB' }],
        },
      }),
    ).toEqual({
      members: [{ id: 'm1' }],
      invitations: [{ id: 'i1' }],
      teamName: 'Byrån AB',
      teamId: 'team-1',
      teamKind: 'byra',
      isOwner: true,
      canInvite: true,
      canManageMembers: true,
      companies: [{ id: 'co-1', name: 'Klient AB' }],
    })
  })

  it('accepts a confirmed-empty roster and missing management fields', () => {
    expect(parseTeamMembersPayload({ data: { members: [] } })).toEqual({
      members: [],
      invitations: [],
      teamName: null,
      teamId: null,
      teamKind: null,
      isOwner: false,
      canInvite: false,
      canManageMembers: false,
      companies: [],
    })
  })

  it('keeps only well-formed companies for the access choice', () => {
    expect(
      parseTeamMembersPayload({
        data: { members: [], companies: [{ id: 'co-1', name: 'Klient AB' }, { id: 7 }, null] },
      }),
    ).toMatchObject({ companies: [{ id: 'co-1', name: 'Klient AB' }] })
    expect(parseTeamMembersPayload({ data: { members: [], companies: 'oops' } })).toMatchObject({
      companies: [],
    })
  })

  it('rejects wrong-shape 200s instead of fabricating an empty roster', () => {
    expect(parseTeamMembersPayload({})).toBeNull()
    expect(parseTeamMembersPayload(null)).toBeNull()
    expect(parseTeamMembersPayload({ data: {} })).toBeNull()
    expect(parseTeamMembersPayload({ data: { members: 'oops' } })).toBeNull()
  })

  it('drops a non-string team name instead of rendering it', () => {
    expect(
      parseTeamMembersPayload({ data: { members: [], teamName: 42 } }),
    ).toMatchObject({ members: [], teamName: null })
  })

  it('only grants management affordances on explicit boolean true', () => {
    expect(
      parseTeamMembersPayload({
        data: { members: [], invitations: 'oops', isOwner: 'yes', canInvite: 1 },
      }),
    ).toMatchObject({ invitations: [], isOwner: false, canInvite: false })
  })
})
