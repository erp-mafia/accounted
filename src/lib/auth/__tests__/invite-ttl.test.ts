import { describe, expect, it } from 'vitest'
import { canInviteeAskForNewLink, INVITE_TTL_HOURS, INVITEE_NEW_LINK_WINDOW_DAYS } from '@/lib/auth/invite-ttl'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const now = new Date('2026-12-16T12:00:00Z')
const expiredAgo = (ms: number, status = 'pending') => ({
  status,
  expires_at: new Date(now.getTime() - ms).toISOString(),
})

describe('canInviteeAskForNewLink', () => {
  it('keeps the link lifetime at 24 hours and the window at 30 days', () => {
    expect(INVITE_TTL_HOURS).toBe(24)
    expect(INVITEE_NEW_LINK_WINDOW_DAYS).toBe(30)
  })

  it('is yes from the moment the link ran out until 30 days later', () => {
    expect(canInviteeAskForNewLink(expiredAgo(1), now)).toBe(true)
    expect(canInviteeAskForNewLink(expiredAgo(30 * DAY), now)).toBe(true)
    expect(canInviteeAskForNewLink(expiredAgo(30 * DAY + 1), now)).toBe(false)
  })

  it('is no while the link still works', () => {
    expect(canInviteeAskForNewLink(expiredAgo(-HOUR), now)).toBe(false)
    expect(canInviteeAskForNewLink(expiredAgo(0), now)).toBe(false)
  })

  it('is no for an invitation that is not pending', () => {
    for (const status of ['accepted', 'revoked', 'expired']) {
      expect(canInviteeAskForNewLink(expiredAgo(DAY, status), now)).toBe(false)
    }
  })

  it('is no for an expiry that cannot be read', () => {
    expect(canInviteeAskForNewLink({ status: 'pending', expires_at: 'not-a-date' }, now)).toBe(false)
  })
})
