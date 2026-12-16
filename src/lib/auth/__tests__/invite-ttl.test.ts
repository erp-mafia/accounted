import { describe, expect, it } from 'vitest'
import { canInviteeAskForNewLink, INVITE_TTL_HOURS, INVITEE_NEW_LINK_WINDOW_DAYS } from '@/lib/auth/invite-ttl'

const HOUR = 60 * 60 * 1000
const DAY = 24 * HOUR
const now = new Date('2026-12-16T12:00:00Z')
const ago = (ms: number) => new Date(now.getTime() - ms).toISOString()
const expiredAgo = (ms: number, status = 'pending', inviterLinkExpiredAt: string | null = null) => ({
  status,
  expires_at: ago(ms),
  inviter_link_expired_at: inviterLinkExpiredAt,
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
    expect(canInviteeAskForNewLink({ ...expiredAgo(DAY), expires_at: 'not-a-date' }, now)).toBe(false)
    expect(canInviteeAskForNewLink(expiredAgo(DAY, 'pending', 'not-a-date'), now)).toBe(false)
  })

  it("counts from the inviter's last link once the invited person has renewed it", () => {
    expect(canInviteeAskForNewLink(expiredAgo(HOUR, 'pending', ago(29 * DAY)), now)).toBe(true)
    expect(canInviteeAskForNewLink(expiredAgo(HOUR, 'pending', ago(30 * DAY)), now)).toBe(true)
    expect(canInviteeAskForNewLink(expiredAgo(HOUR, 'pending', ago(30 * DAY + 1)), now)).toBe(false)
    // A renewed link that still works is not renewed, however early in the window.
    expect(canInviteeAskForNewLink(expiredAgo(-HOUR, 'pending', ago(2 * DAY)), now)).toBe(false)
  })
})
