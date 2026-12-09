/**
 * The automatic reminder (../auto-reminders.ts): who is due on which day, and
 * the run that mails them. The reminder itself (a new link, the old one kept)
 * is requests.ts sendSignerReminder, stubbed here: its own tests are in
 * requests.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { COMPANY, DAY, HOUR, MINUTE, REQ, SIGNER, requestRow, signerRow, testLogger, type TestLogger } from './fixtures'

const reminder = vi.hoisted(() => ({ sendSignerReminder: vi.fn() }))
vi.mock('../requests', () => reminder)
const switchedOn = vi.hoisted(() => vi.fn())
vi.mock('../switched-on', () => ({ signingSwitchedOn: switchedOn }))

import { autoReminderDue, sendDueSigningReminders, type AutoReminderInput } from '../auto-reminders'

const NOW = Date.parse('2026-12-09T07:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()

/** A two-week request sent two weeks before `expiresIn` from now, mailed at sending. */
function due(overrides: Partial<AutoReminderInput> & { expiresIn?: number } = {}): boolean {
  const { expiresIn = 3 * DAY, ...rest } = overrides
  const createdAt = iso(NOW + expiresIn - 14 * DAY)
  return autoReminderDue(
    {
      requestStatus: 'open',
      expiresAt: iso(NOW + expiresIn),
      createdAt,
      signerStatus: 'pending',
      email: 'anna@example.se',
      linkSentAt: createdAt,
      lastRemindedAt: null,
      sessionStartedAt: null,
      ...rest,
    },
    NOW,
  )
}

describe('autoReminderDue', () => {
  it('reminds a pending signer with an address once three days or less are left', () => {
    expect(due({ expiresIn: 3 * DAY })).toBe(true)
    expect(due({ expiresIn: 2 * DAY })).toBe(true)
    expect(due({ expiresIn: 3 * DAY + HOUR })).toBe(false)
    expect(due({ expiresIn: 10 * DAY })).toBe(false)
  })

  it('reminds again on the last day, two days after the first reminder, and never twice within two days', () => {
    expect(due({ expiresIn: 20 * HOUR, lastRemindedAt: iso(NOW - 2 * DAY) })).toBe(true)
    expect(due({ expiresIn: 20 * HOUR, lastRemindedAt: iso(NOW - 47 * HOUR) })).toBe(false)
    // Påminn the sender pressed yesterday counts as the reminder.
    expect(due({ expiresIn: 3 * DAY, lastRemindedAt: iso(NOW - DAY) })).toBe(false)
  })

  it('leaves a short request alone: the first mail is still fresh', () => {
    expect(due({ expiresIn: DAY, createdAt: iso(NOW - DAY), linkSentAt: iso(NOW - DAY) })).toBe(false)
    expect(due({ expiresIn: DAY, createdAt: iso(NOW - 2 * DAY), linkSentAt: iso(NOW - 2 * DAY) })).toBe(true)
  })

  it('counts from the request when the first mail never went out', () => {
    expect(due({ expiresIn: 2 * DAY, createdAt: iso(NOW - HOUR), linkSentAt: null })).toBe(false)
  })

  it('never reminds a signer without an address, one who is done, a closed or run-out request', () => {
    expect(due({ email: null })).toBe(false)
    expect(due({ signerStatus: 'signed' })).toBe(false)
    expect(due({ signerStatus: 'declined' })).toBe(false)
    expect(due({ requestStatus: 'cancelled' })).toBe(false)
    expect(due({ expiresIn: -MINUTE })).toBe(false)
  })

  it('waits while the signer may be in a BankID signing right now (a new link would end it)', () => {
    expect(due({ sessionStartedAt: iso(NOW - 2 * MINUTE) })).toBe(false)
    expect(due({ sessionStartedAt: iso(NOW - 10 * MINUTE) })).toBe(true)
  })
})

describe('sendDueSigningReminders', () => {
  let db: ReturnType<typeof createTableMockSupabase>
  let log: TestLogger
  const OTHER_COMPANY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
  const request = requestRow({ expires_at: iso(NOW + 2 * DAY), created_at: iso(NOW - 12 * DAY) })
  const mailedAt = iso(NOW - 12 * DAY)

  beforeEach(() => {
    vi.clearAllMocks()
    switchedOn.mockReturnValue(true)
    reminder.sendSignerReminder.mockResolvedValue({ ok: true, data: { signing_request_id: REQ, signer_id: SIGNER, email_sent: true, url: null } })
    log = testLogger()
    db = createTableMockSupabase({
      signing_requests: { data: [request] },
      companies: { data: [{ id: COMPANY, archived_at: null }] },
      signing_request_signers: {
        data: [
          signerRow({ link_sent_at: mailedAt }),
          signerRow({ id: 'signer-2', position: 2, email: null, link_sent_at: null }),
          signerRow({ id: 'signer-3', position: 3, link_sent_at: mailedAt, last_reminded_at: iso(NOW - HOUR) }),
        ],
      },
    })
  })

  const run = () => sendDueSigningReminders(db.supabase as never, log, NOW)

  it('mails each due signer once and skips the rest: no address, reminded within two days', async () => {
    expect(await run()).toEqual({ requests: 1, reminded: 1, notMailed: 0, failed: 0 })
    expect(reminder.sendSignerReminder).toHaveBeenCalledTimes(1)
    expect(reminder.sendSignerReminder.mock.calls[0]![1]).toMatchObject({ request, signer: { id: SIGNER }, now: NOW, mode: 'automatic' })
  })

  it('reads only open requests whose links run out within three days, not the board\'s årsredovisning', async () => {
    await run()
    expect(db.findCalls('signing_requests', 'eq')).toContainEqual(['status', 'open'])
    expect(db.findCall('signing_requests', 'is')).toEqual(['annual_report_version_id', null])
    expect(db.findCall('signing_requests', 'gt')).toEqual(['expires_at', iso(NOW)])
    expect(db.findCall('signing_requests', 'lte')).toEqual(['expires_at', iso(NOW + 3 * DAY)])
    expect(db.findCalls('signing_request_signers', 'eq')).toContainEqual(['status', 'pending'])
    // Only signers who can be mailed, and every page of both reads (PostgREST caps a read at 1 000 rows).
    expect(db.findCall('signing_request_signers', 'not')).toEqual(['email', 'is', null])
    expect(db.findCall('signing_requests', 'range')).toEqual([0, 999])
    expect(db.findCall('signing_request_signers', 'range')).toEqual([0, 999])
  })

  it('leaves companies where signing is switched off, and archived ones', async () => {
    switchedOn.mockReturnValue(false)
    expect(await run()).toEqual({ requests: 0, reminded: 0, notMailed: 0, failed: 0 })
    switchedOn.mockReturnValue(true)
    db.setTable('companies', { data: [{ id: COMPANY, archived_at: iso(NOW - DAY) }, { id: OTHER_COMPANY, archived_at: null }] })
    expect(await run()).toMatchObject({ reminded: 0 })
    expect(reminder.sendSignerReminder).not.toHaveBeenCalled()
  })

  it('counts a reminder whose mail did not go out, and carries on past one that fails', async () => {
    db.setTable('signing_request_signers', {
      data: [signerRow({ link_sent_at: mailedAt }), signerRow({ id: 'signer-4', position: 2, email: 'bo@example.se', link_sent_at: mailedAt })],
    })
    reminder.sendSignerReminder
      .mockRejectedValueOnce(new Error('mail down'))
      .mockResolvedValueOnce({ ok: true, data: { signing_request_id: REQ, signer_id: 'signer-4', email_sent: false, url: 'https://x/signera/t' } })
    expect(await run()).toEqual({ requests: 1, reminded: 0, notMailed: 1, failed: 1 })
    expect(log.error).toHaveBeenCalledWith('automatic signing reminder failed', expect.any(Error))
  })

  it('reads nothing more when no request is due', async () => {
    db.setTable('signing_requests', { data: [] })
    expect(await run()).toEqual({ requests: 0, reminded: 0, notMailed: 0, failed: 0 })
    expect(db.tables()).toEqual(['signing_requests'])
  })
})
