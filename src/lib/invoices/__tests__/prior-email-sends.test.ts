import { describe, expect, it } from 'vitest'
import { priorEmailSends } from '../prior-email-sends'

describe('priorEmailSends', () => {
  it('counts the emails that went out and names the day of the latest', () => {
    expect(
      priorEmailSends([
        { channel: 'email', status: 'sent', sent_at: '2026-11-20T09:00:00Z' },
        // Late evening UTC is the next day in Stockholm.
        { channel: 'email', status: 'sent', sent_at: '2026-11-28T23:30:00Z' },
        { channel: 'email', status: 'sent', sent_at: '2026-11-24T12:00:00Z' },
      ]),
    ).toEqual({ count: 3, lastSentOn: '2026-11-29', unconfirmed: 0 })
  })

  it('leaves out failed sends, manual marks and imported copies, and counts one that may have arrived on its own', () => {
    expect(
      priorEmailSends([
        { channel: 'email', status: 'failed', sent_at: null },
        { channel: 'email', status: 'pending', sent_at: null },
        { channel: 'manual', status: 'marked_sent', sent_at: '2026-11-20T09:00:00Z' },
        { channel: 'import', status: 'sent', sent_at: '2026-11-21T09:00:00Z' },
      ]),
    ).toEqual({ count: 0, lastSentOn: null, unconfirmed: 1 })
  })

  it('counts a sent email whose time is unreadable without naming a day for it', () => {
    expect(priorEmailSends([{ channel: 'email', status: 'sent', sent_at: null }])).toEqual({
      count: 1,
      lastSentOn: null,
      unconfirmed: 0,
    })
  })
})
