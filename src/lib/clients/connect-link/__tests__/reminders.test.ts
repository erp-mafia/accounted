import { describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/email/brand-sender', () => ({ getBaseUrlForCompany: vi.fn() }))
vi.mock('../links', () => ({ describeClientLink: vi.fn(), listOpenLinks: vi.fn(), senderReachesClient: vi.fn() }))
vi.mock('../mail', () => ({ sendClientLinkReminderMail: vi.fn() }))
vi.mock('../view', () => ({ finishClientLink: vi.fn(), readLinkSteps: vi.fn() }))

import { reminderDue } from '../reminders'

const DAY = 24 * 60 * 60 * 1000
const SENT = Date.parse('2026-12-01T09:00:00Z')

function link(overrides: Partial<Parameters<typeof reminderDue>[0]> = {}) {
  return {
    mail_sent_at: new Date(SENT).toISOString(),
    recipient_email: 'anna@example.se',
    revoked_at: null,
    finished_at: null,
    expires_at: new Date(SENT + 30 * DAY).toISOString(),
    reminders_sent: 0,
    last_reminded_at: null,
    ...overrides,
  }
}

describe('reminderDue', () => {
  it('reminds 3 days after sending, then 7, then never again', () => {
    expect(reminderDue(link(), SENT + 2 * DAY)).toBe(false)
    expect(reminderDue(link(), SENT + 3 * DAY)).toBe(true)
    expect(reminderDue(link({ reminders_sent: 1, last_reminded_at: new Date(SENT + 3 * DAY).toISOString() }), SENT + 6 * DAY)).toBe(false)
    expect(reminderDue(link({ reminders_sent: 1, last_reminded_at: new Date(SENT + 3 * DAY).toISOString() }), SENT + 7 * DAY)).toBe(true)
    expect(reminderDue(link({ reminders_sent: 2, last_reminded_at: new Date(SENT + 7 * DAY).toISOString() }), SENT + 20 * DAY)).toBe(false)
  })

  it('never reminds a link that was not mailed, was replaced, finished or expired', () => {
    const late = SENT + 4 * DAY
    expect(reminderDue(link({ mail_sent_at: null }), late)).toBe(false)
    expect(reminderDue(link({ recipient_email: null }), late)).toBe(false)
    expect(reminderDue(link({ revoked_at: new Date(SENT + DAY).toISOString() }), late)).toBe(false)
    expect(reminderDue(link({ finished_at: new Date(SENT + DAY).toISOString() }), late)).toBe(false)
    expect(reminderDue(link({ expires_at: new Date(SENT + 2 * DAY).toISOString() }), late)).toBe(false)
  })

  it('waits for the Swedish daytime', () => {
    // 3 days after a send at 02:00 UTC (03:00 in Stockholm): not at night, the next run in the morning.
    const night = Date.parse('2026-12-01T02:00:00Z')
    const sentAtNight = link({ mail_sent_at: new Date(night).toISOString() })
    expect(reminderDue(sentAtNight, night + 3 * DAY)).toBe(false)
    expect(reminderDue(sentAtNight, Date.parse('2026-12-04T07:15:00Z'))).toBe(true)
  })

  it('never sends two in one day', () => {
    expect(reminderDue(link({ reminders_sent: 1, last_reminded_at: new Date(SENT + 6.5 * DAY).toISOString() }), SENT + 7 * DAY)).toBe(false)
  })
})
