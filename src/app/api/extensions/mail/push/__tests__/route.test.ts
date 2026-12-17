import { beforeEach, describe, expect, it, vi } from 'vitest'

const afterTasks = vi.hoisted(() => [] as Array<() => Promise<void>>)
const logMock = vi.hoisted(() => {
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => log }
  return log
})
vi.mock('@/lib/logger', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/logger')>()),
  createLogger: () => logMock,
}))
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (task: () => Promise<void>) => afterTasks.push(task),
}))
vi.mock('@/lib/extensions/registry', () => ({ extensionRegistry: { get: vi.fn() } }))
vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: vi.fn().mockReturnValue({ service: true }) }))
vi.mock('@/extensions/general/mail/lib/google-push-auth', () => ({ verifyPushToken: vi.fn() }))
vi.mock('@/extensions/general/mail/lib/mail-reader-state', () => ({ pushTargets: vi.fn(), markPushed: vi.fn() }))
vi.mock('@/extensions/general/mail/lib/connect-mail', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/extensions/general/mail/lib/connect-mail')>()),
  isMailConnectConfigured: vi.fn().mockReturnValue(true),
}))
vi.mock('@/extensions/general/mail/lib/google-oauth', () => ({ isGoogleMailConfigured: vi.fn().mockReturnValue(true) }))
vi.mock('@/extensions/general/mail/lib/mail-push', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/extensions/general/mail/lib/mail-push')>()),
  readPushedMailboxes: vi.fn(),
}))

import { POST } from '../route'
import { extensionRegistry } from '@/lib/extensions/registry'
import { resetCompanyFeatureSnapshot, setCompanyFeatureRows } from '@/lib/company-features/rollout'
import { verifyPushToken } from '@/extensions/general/mail/lib/google-push-auth'
import { markPushed, pushTargets } from '@/extensions/general/mail/lib/mail-reader-state'
import { readPushedMailboxes } from '@/extensions/general/mail/lib/mail-push'

const COMPANY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const OTHER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const MAILBOX_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const MAILBOX_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ADDRESS = 'ekonomi@foretaget.example'
const AUDIENCE = 'https://app.example/api/extensions/mail/push'
const SERVICE_ACCOUNT = 'gmail-push@project.iam.gserviceaccount.com'
const fileReceivedMail = vi.fn()
const receivedMailFromEml = vi.fn()

function announcement(data: unknown = { emailAddress: 'Ekonomi@Foretaget.Example', historyId: '4242' }) {
  return {
    message: { data: Buffer.from(JSON.stringify(data)).toString('base64'), messageId: '17', publishTime: '2026-12-17T12:00:00Z' },
    subscription: 'projects/p/subscriptions/gmail-push-accounted',
  }
}

function push(body: unknown = announcement(), authorization: string | null = 'Bearer header.payload.signature') {
  return POST(
    new Request('https://app.example/api/extensions/mail/push', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(authorization ? { Authorization: authorization } : {}) },
      body: typeof body === 'string' ? body : JSON.stringify(body),
    }),
  )
}

function pushOn() {
  vi.stubEnv('GMAIL_PUSH_ENABLED', '1')
  vi.stubEnv('GMAIL_PUSH_AUDIENCE', AUDIENCE)
  vi.stubEnv('GMAIL_PUSH_SERVICE_ACCOUNT', SERVICE_ACCOUNT)
  vi.stubEnv('MAIL_READER_COMPANY_IDS', COMPANY)
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.unstubAllEnvs()
  resetCompanyFeatureSnapshot()
  afterTasks.length = 0
  vi.mocked(extensionRegistry.get).mockImplementation(async (id: string) =>
    id === 'invoice-inbox' ? ({ id, services: { fileReceivedMail, receivedMailFromEml } } as never) : ({ id } as never),
  )
  vi.mocked(verifyPushToken).mockResolvedValue({ ok: true })
  vi.mocked(pushTargets).mockResolvedValue([{ id: MAILBOX_A, companyId: COMPANY }])
  vi.mocked(markPushed).mockImplementation(async (_service, targets) => new Set(targets.map((t) => t.id)))
  vi.mocked(readPushedMailboxes).mockResolvedValue([])
})

describe('POST /api/extensions/mail/push', () => {
  it('answers 204 and does nothing at all while push is off, whoever calls', async () => {
    vi.stubEnv('MAIL_READER_COMPANY_IDS', COMPANY)
    const res = await push(announcement(), null)
    expect(res.status).toBe(204)
    expect(verifyPushToken).not.toHaveBeenCalled()
    expect(pushTargets).not.toHaveBeenCalled()
    expect(afterTasks).toHaveLength(0)
  })

  it('answers 503 when push is on without the subscription identity, believing nothing', async () => {
    vi.stubEnv('GMAIL_PUSH_ENABLED', '1')
    vi.stubEnv('MAIL_READER_COMPANY_IDS', COMPANY)
    const res = await push()
    expect(res.status).toBe(503)
    expect(verifyPushToken).not.toHaveBeenCalled()
    expect(pushTargets).not.toHaveBeenCalled()
  })

  it('answers 401 to a token the verifier refuses, and reads nothing', async () => {
    pushOn()
    vi.mocked(verifyPushToken).mockResolvedValue({ ok: false, reason: 'audience' })
    const res = await push()
    expect(res.status).toBe(401)
    expect(verifyPushToken).toHaveBeenCalledWith('Bearer header.payload.signature', { audience: AUDIENCE, serviceAccount: SERVICE_ACCOUNT })
    expect(pushTargets).not.toHaveBeenCalled()
    expect(afterTasks).toHaveLength(0)
  })

  it('answers 204 and reads nothing while the mail extension is off', async () => {
    pushOn()
    vi.mocked(extensionRegistry.get).mockResolvedValue(undefined)
    const res = await push()
    expect(res.status).toBe(204)
    expect(verifyPushToken).not.toHaveBeenCalled()
    expect(afterTasks).toHaveLength(0)
  })

  it('acknowledges a body that is no announcement without reading anything', async () => {
    pushOn()
    for (const body of ['not json', { message: {} }, announcement({ historyId: '1' })]) {
      const res = await push(body)
      expect(res.status).toBe(204)
    }
    expect(pushTargets).not.toHaveBeenCalled()
    expect(afterTasks).toHaveLength(0)
  })

  it('answers 204 and reads nothing while no company is switched on', async () => {
    pushOn()
    vi.stubEnv('MAIL_READER_COMPANY_IDS', '')
    expect((await push()).status).toBe(204)
    expect(pushTargets).not.toHaveBeenCalled()
    expect(afterTasks).toHaveLength(0)
  })

  it('with `*`, looks the address up in every company and reads what it marked', async () => {
    pushOn()
    vi.stubEnv('MAIL_READER_COMPANY_IDS', '*')
    vi.mocked(pushTargets).mockResolvedValue([{ id: MAILBOX_A, companyId: OTHER }])
    expect((await push()).status).toBe(204)
    expect(pushTargets).toHaveBeenCalledWith({ service: true }, ADDRESS, 'all')
    expect(afterTasks).toHaveLength(1)
    await afterTasks[0]()
    expect(vi.mocked(readPushedMailboxes).mock.calls[0][0].targets).toEqual([{ id: MAILBOX_A, companyId: OTHER }])
  })

  it('answers 204 and reads nothing for an address with no consented mailbox, logging no address', async () => {
    pushOn()
    vi.mocked(pushTargets).mockResolvedValue([])
    const res = await push()
    expect(res.status).toBe(204)
    expect(afterTasks).toHaveLength(0)
    expect(logMock.info).toHaveBeenCalledWith('mail push for no consented mailbox', { addressTag: expect.stringMatching(/^[0-9a-f]{16}$/) })
    expect(markPushed).not.toHaveBeenCalled()
    expect(JSON.stringify(logMock.info.mock.calls).toLowerCase()).not.toContain('foretaget')
  })

  it('looks the address up in the switched-on companies only, lower case', async () => {
    pushOn()
    setCompanyFeatureRows([{ company_id: OTHER, feature_key: 'mail_reader' }])
    await push()
    expect(pushTargets).toHaveBeenCalledWith({ service: true }, ADDRESS, [COMPANY, OTHER])
  })

  it('records and marks the announced mailboxes, answers 204 at once and reads the ones it marked after the answer', async () => {
    pushOn()
    const targets = [
      { id: MAILBOX_A, companyId: COMPANY },
      { id: MAILBOX_B, companyId: COMPANY },
    ]
    vi.mocked(pushTargets).mockResolvedValue(targets)
    // MAILBOX_A carries an earlier announcement's mark: that one's read covers it.
    vi.mocked(markPushed).mockResolvedValue(new Set([MAILBOX_B]))
    const before = Date.now()
    const res = await push()
    expect(res.status).toBe(204)
    const [, marked, at] = vi.mocked(markPushed).mock.calls[0]
    expect(marked).toEqual(targets)
    expect(at).toBeGreaterThanOrEqual(before)
    expect(readPushedMailboxes).not.toHaveBeenCalled()
    expect(afterTasks).toHaveLength(1)
    await afterTasks[0]()
    const [run] = vi.mocked(readPushedMailboxes).mock.calls[0]
    expect(run.targets).toEqual([{ id: MAILBOX_B, companyId: COMPANY }])
    expect(run.services).toEqual({ fileReceivedMail, receivedMailFromEml })
    expect(run.deadlineAt).toBeGreaterThan(before)
    const logged = JSON.stringify([logMock.info.mock.calls, logMock.warn.mock.calls, logMock.error.mock.calls]).toLowerCase()
    expect(logged).toContain('mail push read complete')
    expect(logged).not.toContain('foretaget')
  })

  it('starts no read of its own when every mailbox carries an earlier announcement\'s mark (coalesced)', async () => {
    pushOn()
    vi.mocked(markPushed).mockResolvedValue(new Set())
    const res = await push()
    expect(res.status).toBe(204)
    expect(afterTasks).toHaveLength(0)
    expect(logMock.info).toHaveBeenCalledWith('mail push coalesced', expect.objectContaining({ mailboxes: 1 }))
  })

  it('answers 503 when the mailboxes cannot be marked, so Pub/Sub delivers again', async () => {
    pushOn()
    vi.mocked(markPushed).mockRejectedValue(new Error('db down'))
    expect((await push()).status).toBe(503)
    expect(afterTasks).toHaveLength(0)
  })

  it('answers 503 when the mailboxes cannot be looked up, so Pub/Sub delivers again', async () => {
    pushOn()
    vi.mocked(pushTargets).mockRejectedValue(new Error('db down'))
    expect((await push()).status).toBe(503)
    expect(afterTasks).toHaveLength(0)
  })

  it('never lets a failed read escape the answer it already gave', async () => {
    pushOn()
    vi.mocked(readPushedMailboxes).mockRejectedValue(new Error('boom'))
    expect((await push()).status).toBe(204)
    await expect(afterTasks[0]()).resolves.toBeUndefined()
  })
})
