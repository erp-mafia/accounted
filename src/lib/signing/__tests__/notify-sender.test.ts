/**
 * The sender hears how a signing goes (../notify-sender.ts): who gets the
 * mail, what it carries, and when nothing is sent. The mail itself is
 * stubbed; its templates have their own tests.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { COMPANY, HOUR, MEMBER, REQ, SENDER, SIGNER, requestRow, signerRow, testLogger, type TestLogger } from './fixtures'

vi.mock('@/lib/email/brand-sender', () => ({ getBaseUrlForCompany: vi.fn().mockResolvedValue('https://app.accounted.se/') }))
const progress = vi.hoisted(() => ({ sendSigningProgressMail: vi.fn() }))
vi.mock('@/lib/email/send-signing-progress', () => progress)

import { notifySenderOfProgress } from '../notify-sender'

const NOW = Date.parse('2026-12-09T10:00:00.000Z')
const iso = (ms: number) => new Date(ms).toISOString()

let db: ReturnType<typeof createTableMockSupabase>
let log: TestLogger
const request = requestRow({ title: 'Hyresavtal', expires_at: iso(NOW + 5 * 24 * HOUR) })
const signer = signerRow({ name: 'Anna Andersson' })

beforeEach(() => {
  vi.clearAllMocks()
  progress.sendSigningProgressMail.mockResolvedValue({ emailSent: true })
  log = testLogger()
  db = createTableMockSupabase({
    companies: { data: { name: 'Bolaget AB', team_id: null } },
    company_members: { data: { user_id: SENDER } },
    profiles: { data: { full_name: 'Karin Byråsson', email: 'karin@byra.se' } },
    signing_request_signers: {
      data: [
        { id: SIGNER, name: 'Anna Andersson', role_label: 'VD', status: 'pending', signed_at: null },
        { id: 'signer-2', name: 'Bo Berg', role_label: null, status: 'pending', signed_at: null },
      ],
    },
  })
})

const notify = (overrides: Partial<Parameters<typeof notifySenderOfProgress>[0]> = {}) =>
  notifySenderOfProgress({ service: db.supabase as never, kind: 'signed', request, signer, log, ...overrides })

describe('notifySenderOfProgress', () => {
  it("mails the sender's own address that one signer signed, with where everyone stands and the way back to the app", async () => {
    await notify()
    expect(db.findCalls('company_members', 'eq')).toEqual([['company_id', COMPANY], ['user_id', SENDER]])
    expect(progress.sendSigningProgressMail).toHaveBeenCalledWith({
      kind: 'signed',
      companyId: COMPANY,
      to: 'karin@byra.se',
      data: {
        companyName: 'Bolaget AB',
        title: 'Hyresavtal',
        signerName: 'Anna Andersson',
        // The row just signed may still read pending: the event says what happened.
        signers: [
          { name: 'Anna Andersson', role: 'VD', status: 'signed', signedAt: null },
          { name: 'Bo Berg', role: null, status: 'pending', signedAt: null },
        ],
        expiresAt: request.expires_at,
        reason: null,
        requestsUrl: 'https://app.accounted.se/arkiv/signeringar',
      },
      log,
    })
    expect(db.findCall('signing_request_signers', 'eq')).toEqual(['signing_request_id', REQ])
  })

  it('carries the reason of a decline', async () => {
    await notify({ kind: 'declined', reason: 'Fel belopp' })
    expect(progress.sendSigningProgressMail.mock.calls[0]![0]).toMatchObject({ kind: 'declined', data: { reason: 'Fel belopp', signers: [{ status: 'declined' }, { status: 'pending' }] } })
  })

  it('mails nothing when the signer is the sender themselves, or for the board\'s årsredovisning', async () => {
    await notify({ signer: signerRow({ user_id: SENDER }) })
    await notify({ request: requestRow({ annual_report_version_id: 'version-1' }) })
    expect(progress.sendSigningProgressMail).not.toHaveBeenCalled()
    // Another member who signs is news to the sender.
    await notify({ signer: signerRow({ user_id: MEMBER }) })
    expect(progress.sendSigningProgressMail).toHaveBeenCalledTimes(1)
  })

  it('mails nothing when the sender typed their own address instead of picking themselves', async () => {
    await notify({ kind: 'declined', signer: signerRow({ user_id: null, email: ' Karin@Byra.se ' }) })
    expect(progress.sendSigningProgressMail).not.toHaveBeenCalled()
  })

  it("mails nothing when the sender is no longer among the members that get the company's mail", async () => {
    db.setTable('company_members', { data: null })
    await notify()
    expect(progress.sendSigningProgressMail).not.toHaveBeenCalled()
  })

  it("mails nothing when the sender's address cannot be read", async () => {
    db.setTable('profiles', { data: { full_name: 'Karin Byråsson', email: null } })
    await notify()
    expect(progress.sendSigningProgressMail).not.toHaveBeenCalled()
  })

  it('never throws to the signer: a failed read or mail is logged', async () => {
    db.setTable('signing_request_signers', { data: null, error: { message: 'down' } })
    await expect(notify()).resolves.toBeUndefined()
    progress.sendSigningProgressMail.mockRejectedValue(new Error('smtp down'))
    db.setTable('signing_request_signers', { data: [] })
    await expect(notify({ kind: 'declined' })).resolves.toBeUndefined()
    expect(log.error).toHaveBeenCalledTimes(2)
    expect(log.error).toHaveBeenCalledWith('signing progress mail to the sender failed', expect.anything(), { signingRequestId: REQ, kind: 'declined' })
  })
})
