/**
 * Mail push against a fake Connect (the real typed client, so every watch
 * and stop is held to the contract), with the reader and its state as
 * mocks. Google and Connect are never called.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'

const afterTasks = vi.hoisted(() => [] as Array<() => Promise<void>>)
vi.mock('next/server', async (importOriginal) => ({
  ...(await importOriginal<typeof import('next/server')>()),
  after: (task: () => Promise<void>) => afterTasks.push(task),
}))
vi.mock('../mail-reader-state', () => ({
  readerWatchOf: vi.fn(),
  saveReaderWatch: vi.fn(),
  clearReaderWatch: vi.fn(),
  liveWatchElsewhere: vi.fn(),
  listReadableMailboxes: vi.fn(),
}))
vi.mock('../connections', () => ({ getAccessToken: vi.fn() }))
vi.mock('../mail-reader', () => ({ runMailReader: vi.fn() }))
vi.mock('../search-service', () => ({ canonicalOrigin: () => 'https://app.example' }))

import { getAccessToken, type MailConnectionRow } from '../connections'
import { runMailReader, type MailReaderSummary } from '../mail-reader'
import { clearReaderWatch, listReadableMailboxes, liveWatchElsewhere, readerWatchOf, saveReaderWatch, type ReadableMailbox } from '../mail-reader-state'
import {
  afterConsentChange,
  gmailPushEnabled,
  MAX_WATCHES_PER_RUN,
  parsePushNotification,
  PUSH_HELD_RETRY_MS,
  PUSH_TOKEN_UNAVAILABLE,
  pushAddressTag,
  pushAuthConfig,
  readPushedMailboxes,
  renewWatches,
  startWatch,
  stopWatch,
  WATCH_RENEW_WITHIN_MS,
} from '../mail-push'

const NOW = Date.parse('2026-12-17T12:00:00Z')
const COMPANY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const OTHER = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const MAILBOX_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const MAILBOX_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const CONFIG = { baseUrl: 'https://connect.example.se', key: 'gnubok_ck_secret' }
const EXPIRES = '2026-12-24T12:00:00.000Z'
const service = {} as SupabaseClient
const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => log }

function connection(id = MAILBOX_A, companyId = COMPANY): MailConnectionRow {
  return {
    id,
    company_id: companyId,
    provider: 'gmail',
    email_address: 'ekonomi@foretaget.example',
    encrypted_refresh_token: `enc-${id.slice(0, 4)}`,
    encrypted_access_token: null,
    access_token_expires_at: null,
    scope_label: null,
    status: 'active',
  }
}

function readable(id: string, over: Partial<ReadableMailbox> = {}): ReadableMailbox {
  return {
    connection: connection(id),
    cursor: null,
    lastReadAt: null,
    lastAttemptAt: null,
    nextReadAt: null,
    failures: {},
    newestFiledAt: null,
    pageFiled: [],
    watchExpiresAt: null,
    ...over,
  }
}

interface Step {
  status: number
  body: unknown
}

/** Connect answering watch and stop from a script, recording each call. */
function fakeConnect(steps: Step[] = []) {
  const calls: Array<{ op: string; body: Record<string, unknown>; headers: Record<string, string> }> = []
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const op = url.split('/').pop() as string
    calls.push({ op, body: JSON.parse(init.body as string), headers: init.headers as Record<string, string> })
    const step = steps.shift() ?? (op === 'watch' ? { status: 200, body: { historyId: '900', expiration: EXPIRES } } : { status: 200, body: { stopped: true } })
    return new Response(JSON.stringify(step.body), { status: step.status, headers: { 'Content-Type': 'application/json' } })
  })
  return { fetch, calls, deps: { connect: { config: CONFIG, fetch: fetch as unknown as typeof globalThis.fetch }, now: () => NOW } }
}

const refusal = (status: number, code: string): Step => ({ status, body: { error: code, code, retryable: false } })

function summary(over: Partial<MailReaderSummary> = {}): MailReaderSummary {
  return {
    companies: 1,
    mailboxes: 1,
    held: 0,
    waiting: 0,
    covered: 0,
    watched: 0,
    listed: 0,
    chosen: 0,
    alreadyHandled: 0,
    filed: 0,
    notFiled: 0,
    givenUp: 0,
    acknowledged: 0,
    paused: 0,
    errors: 0,
    stopped: null,
    ...over,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.unstubAllEnvs()
  afterTasks.length = 0
  vi.mocked(getAccessToken).mockResolvedValue('ya29.first')
  vi.mocked(saveReaderWatch).mockResolvedValue()
  vi.mocked(clearReaderWatch).mockResolvedValue()
  vi.mocked(liveWatchElsewhere).mockResolvedValue(false)
})

describe('the switch and the subscription identity', () => {
  it('is off unless GMAIL_PUSH_ENABLED says 1 or true', () => {
    expect(gmailPushEnabled({})).toBe(false)
    expect(gmailPushEnabled({ GMAIL_PUSH_ENABLED: '' })).toBe(false)
    expect(gmailPushEnabled({ GMAIL_PUSH_ENABLED: 'no' })).toBe(false)
    expect(gmailPushEnabled({ GMAIL_PUSH_ENABLED: '1' })).toBe(true)
    expect(gmailPushEnabled({ GMAIL_PUSH_ENABLED: ' TRUE ' })).toBe(true)
  })

  it('believes no announcement without an https audience and a service account', () => {
    const good = { GMAIL_PUSH_AUDIENCE: 'https://app.example/api/extensions/mail/push', GMAIL_PUSH_SERVICE_ACCOUNT: 'push@p.iam.gserviceaccount.com' }
    expect(pushAuthConfig(good)).toEqual({ audience: good.GMAIL_PUSH_AUDIENCE, serviceAccount: good.GMAIL_PUSH_SERVICE_ACCOUNT })
    expect(pushAuthConfig({ ...good, GMAIL_PUSH_AUDIENCE: 'http://app.example/push' })).toBeNull()
    expect(pushAuthConfig({ ...good, GMAIL_PUSH_AUDIENCE: '' })).toBeNull()
    expect(pushAuthConfig({ ...good, GMAIL_PUSH_SERVICE_ACCOUNT: 'push' })).toBeNull()
  })
})

describe('parsePushNotification', () => {
  const envelope = (data: unknown) => ({ message: { data, messageId: '1', publishTime: '2026-12-17T12:00:00Z' }, subscription: 'projects/p/subscriptions/s' })
  const encode = (value: unknown, encoding: BufferEncoding = 'base64') => Buffer.from(JSON.stringify(value)).toString(encoding)

  it("reads Gmail's address and history position from the message data, in either base64 alphabet", () => {
    expect(parsePushNotification(envelope(encode({ emailAddress: 'Ekonomi@Foretaget.Example', historyId: 9876543 })))).toEqual({
      emailAddress: 'ekonomi@foretaget.example',
      historyId: '9876543',
    })
    expect(parsePushNotification(envelope(encode({ emailAddress: 'a@b.example', historyId: '12' }, 'base64url')))).toEqual({ emailAddress: 'a@b.example', historyId: '12' })
  })

  it('answers null for a body that is no announcement', () => {
    for (const body of [null, {}, { message: {} }, envelope(''), envelope(123), envelope('not base64 json'), envelope(encode({ historyId: '1' })), envelope(encode({ emailAddress: 'no-at-sign' }))]) {
      expect(parsePushNotification(body)).toBeNull()
    }
  })

  it('logs an address only as a short hash', () => {
    expect(pushAddressTag('Ekonomi@Foretaget.Example')).toMatch(/^[0-9a-f]{12}$/)
    expect(pushAddressTag('Ekonomi@Foretaget.Example')).toBe(pushAddressTag('ekonomi@foretaget.example'))
  })
})

describe('startWatch', () => {
  it("asks Connect to watch the mailbox with its token and keeps the watch's end", async () => {
    const connect = fakeConnect()
    await expect(startWatch(service, connection(), connect.deps)).resolves.toEqual({ outcome: 'watching', expiresAt: EXPIRES })
    expect(connect.calls).toEqual([
      {
        op: 'watch',
        body: { mailbox: MAILBOX_A, provider: 'gmail' },
        headers: expect.objectContaining({ 'X-Connector-Upstream-Authorization': 'Bearer ya29.first', 'X-Connector-Company': COMPANY }),
      },
    ])
    expect(saveReaderWatch).toHaveBeenCalledWith(service, connection(), EXPIRES)
  })

  it('refreshes the token once when Connect says the provider refused it', async () => {
    vi.mocked(getAccessToken).mockResolvedValueOnce('ya29.stale').mockResolvedValueOnce('ya29.fresh')
    const connect = fakeConnect([refusal(409, 'CONNECTOR_MAIL_RECONNECT_REQUIRED')])
    await expect(startWatch(service, connection(), connect.deps)).resolves.toMatchObject({ outcome: 'watching' })
    expect(getAccessToken).toHaveBeenLastCalledWith(service, connection(), 'https://app.example', { refresh: true })
    expect(connect.calls.map((c) => c.headers['X-Connector-Upstream-Authorization'])).toEqual(['Bearer ya29.stale', 'Bearer ya29.fresh'])
  })

  it('says no watch can be made here when Connect has no push topic, and keeps nothing', async () => {
    const connect = fakeConnect([refusal(503, 'CONNECTOR_UPSTREAM_UNCONFIGURED')])
    await expect(startWatch(service, connection(), connect.deps)).resolves.toEqual({ outcome: 'unavailable', code: 'CONNECTOR_UPSTREAM_UNCONFIGURED' })
    expect(saveReaderWatch).not.toHaveBeenCalled()
  })

  it('fails only this mailbox for its own refusals, and without a token asks nothing', async () => {
    const connect = fakeConnect([refusal(422, 'CONNECTOR_MAIL_MAILBOX_NOT_FOUND')])
    await expect(startWatch(service, connection(), connect.deps)).resolves.toEqual({ outcome: 'failed', code: 'CONNECTOR_MAIL_MAILBOX_NOT_FOUND' })
    vi.mocked(getAccessToken).mockResolvedValueOnce(null)
    const quiet = fakeConnect()
    await expect(startWatch(service, connection(), quiet.deps)).resolves.toEqual({ outcome: 'failed', code: PUSH_TOKEN_UNAVAILABLE })
    expect(quiet.calls).toEqual([])
  })
})

describe('stopWatch', () => {
  const held = (watchExpiresAt: string | null) => ({ connection: connection(), consented: true, watchExpiresAt })

  it('stops a live watch at Connect with the grant still there, then forgets it', async () => {
    vi.mocked(readerWatchOf).mockResolvedValue(held(EXPIRES))
    const connect = fakeConnect()
    await expect(stopWatch(service, { companyId: COMPANY, connectionId: MAILBOX_A }, connect.deps)).resolves.toBe('stopped')
    expect(connect.calls.map((c) => [c.op, c.body])).toEqual([['stop', { mailbox: MAILBOX_A, provider: 'gmail' }]])
    expect(clearReaderWatch).toHaveBeenCalledWith(service, connection())
  })

  it('asks Connect nothing when the reader holds no live watch', async () => {
    const connect = fakeConnect()
    vi.mocked(readerWatchOf).mockResolvedValueOnce(null).mockResolvedValueOnce(held(null)).mockResolvedValueOnce(held('2026-12-17T11:00:00Z'))
    for (let i = 0; i < 3; i++) await expect(stopWatch(service, { companyId: COMPANY, connectionId: MAILBOX_A }, connect.deps)).resolves.toBe('none')
    expect(connect.calls).toEqual([])
    expect(getAccessToken).not.toHaveBeenCalled()
  })

  it("leaves Gmail's watch alone while another consented mailbox of the account holds it: Gmail keeps one per account", async () => {
    vi.mocked(readerWatchOf).mockResolvedValue(held(EXPIRES))
    vi.mocked(liveWatchElsewhere).mockResolvedValue(true)
    const connect = fakeConnect()
    await expect(stopWatch(service, { companyId: COMPANY, connectionId: MAILBOX_A }, connect.deps)).resolves.toBe('shared')
    expect(liveWatchElsewhere).toHaveBeenCalledWith(service, connection(), NOW)
    expect(connect.calls).toEqual([])
    expect(clearReaderWatch).toHaveBeenCalledTimes(1)
  })

  it('forgets the watch even when Connect refuses the stop: it ends by itself', async () => {
    vi.mocked(readerWatchOf).mockResolvedValue(held(EXPIRES))
    const connect = fakeConnect([refusal(409, 'CONNECTOR_MAIL_RECONNECT_REQUIRED')])
    await expect(stopWatch(service, { companyId: COMPANY, connectionId: MAILBOX_A }, connect.deps)).resolves.toBe('failed')
    expect(clearReaderWatch).toHaveBeenCalledTimes(1)
  })
})

describe('afterConsentChange', () => {
  it('does nothing while push is off', () => {
    afterConsentChange(service, { companyId: COMPANY, connectionId: MAILBOX_A, on: true })
    expect(afterTasks).toHaveLength(0)
  })

  it('starts the watch after the answer when the consent is given, for an active consented Gmail mailbox', async () => {
    vi.stubEnv('GMAIL_PUSH_ENABLED', '1')
    vi.mocked(readerWatchOf).mockResolvedValue({ connection: connection(), consented: true, watchExpiresAt: null })
    const connect = fakeConnect()
    afterConsentChange(service, { companyId: COMPANY, connectionId: MAILBOX_A, on: true }, connect.deps)
    expect(afterTasks).toHaveLength(1)
    expect(readerWatchOf).not.toHaveBeenCalled()
    await afterTasks[0]()
    expect(readerWatchOf).toHaveBeenCalledWith(service, COMPANY, MAILBOX_A)
    expect(connect.calls.map((c) => c.op)).toEqual(['watch'])
    expect(saveReaderWatch).toHaveBeenCalledWith(service, connection(), EXPIRES)
  })

  it('never fails the person for a watch that could not be made: the cron tries again', async () => {
    vi.stubEnv('GMAIL_PUSH_ENABLED', '1')
    vi.mocked(readerWatchOf).mockRejectedValue(new Error('db down'))
    afterConsentChange(service, { companyId: COMPANY, connectionId: MAILBOX_A, on: true })
    await expect(afterTasks[0]()).resolves.toBeUndefined()
  })

  it('starts nothing for a mailbox whose consent is already gone again', async () => {
    vi.stubEnv('GMAIL_PUSH_ENABLED', '1')
    vi.mocked(readerWatchOf).mockResolvedValue({ connection: connection(), consented: false, watchExpiresAt: null })
    afterConsentChange(service, { companyId: COMPANY, connectionId: MAILBOX_A, on: true })
    await afterTasks[0]()
    expect(getAccessToken).not.toHaveBeenCalled()
  })

  it('stops the watch after the answer when the consent is taken back', async () => {
    vi.stubEnv('GMAIL_PUSH_ENABLED', '1')
    vi.mocked(readerWatchOf).mockResolvedValue({ connection: connection(), consented: false, watchExpiresAt: EXPIRES })
    const connect = fakeConnect()
    afterConsentChange(service, { companyId: COMPANY, connectionId: MAILBOX_A, on: false }, connect.deps)
    await afterTasks[0]()
    expect(connect.calls.map((c) => c.op)).toEqual(['stop'])
    expect(clearReaderWatch).toHaveBeenCalledTimes(1)
  })
})

describe('renewWatches', () => {
  const run = (over: Partial<{ companyIds: string[]; deadlineAt: number }> = {}) => ({ companyIds: [COMPANY], deadlineAt: NOW + 60_000, log, ...over })

  it('watches a mailbox without a watch and renews one ending within two days, leaving the rest', async () => {
    vi.mocked(listReadableMailboxes).mockResolvedValue([
      readable(MAILBOX_A, { watchExpiresAt: null }),
      readable(MAILBOX_B, { watchExpiresAt: new Date(NOW + WATCH_RENEW_WITHIN_MS - 60_000).toISOString() }),
      readable(OTHER, { watchExpiresAt: new Date(NOW + 5 * 24 * 3600_000).toISOString() }),
    ])
    const connect = fakeConnect()
    await expect(renewWatches(service, run(), connect.deps)).resolves.toEqual({ watched: 2, failed: 0, stopped: null })
    expect(listReadableMailboxes).toHaveBeenCalledWith(service, COMPANY, { withWatch: true })
    expect(connect.calls.map((c) => c.body.mailbox)).toEqual([MAILBOX_A, MAILBOX_B])
  })

  it('leaves a mailbox inside a wait until the reader may read it again', async () => {
    vi.mocked(listReadableMailboxes).mockResolvedValue([readable(MAILBOX_A, { nextReadAt: new Date(NOW + 60_000).toISOString() })])
    const connect = fakeConnect()
    await expect(renewWatches(service, run(), connect.deps)).resolves.toEqual({ watched: 0, failed: 0, stopped: null })
    expect(connect.calls).toEqual([])
  })

  it('stops at the first answer that says no watch can be made here, and counts a mailbox of its own refusal', async () => {
    vi.mocked(listReadableMailboxes).mockResolvedValue([readable(MAILBOX_A), readable(MAILBOX_B), readable(OTHER)])
    const connect = fakeConnect([refusal(422, 'CONNECTOR_MAIL_MAILBOX_NOT_FOUND'), refusal(503, 'CONNECTOR_UPSTREAM_UNCONFIGURED')])
    await expect(renewWatches(service, run(), connect.deps)).resolves.toEqual({ watched: 0, failed: 1, stopped: 'CONNECTOR_UPSTREAM_UNCONFIGURED' })
    expect(connect.calls).toHaveLength(2)
  })

  it('makes at most MAX_WATCHES_PER_RUN, and none without the time for one', async () => {
    const many = Array.from({ length: MAX_WATCHES_PER_RUN + 5 }, (_, i) => readable(`${String(i).padStart(8, '0')}-aaaa-4aaa-8aaa-aaaaaaaaaaaa`))
    vi.mocked(listReadableMailboxes).mockResolvedValue(many)
    const connect = fakeConnect()
    await expect(renewWatches(service, run(), connect.deps)).resolves.toMatchObject({ watched: MAX_WATCHES_PER_RUN })
    const late = fakeConnect()
    await expect(renewWatches(service, run({ deadlineAt: NOW + 5_000 }), late.deps)).resolves.toMatchObject({ watched: 0 })
    expect(late.calls).toEqual([])
  })
})

describe('readPushedMailboxes', () => {
  const targets = [
    { id: MAILBOX_A, companyId: COMPANY },
    { id: MAILBOX_B, companyId: OTHER },
  ]
  const go = (sleep: (ms: number) => Promise<void> = vi.fn(async () => {}), now = () => NOW) =>
    readPushedMailboxes({ service, targets, receivedAt: NOW, services: null, deadlineAt: NOW + 270_000, log }, { now, sleep })

  it("reads exactly the announced mailboxes, in their companies, past the announcement's time", async () => {
    vi.mocked(runMailReader).mockResolvedValue(summary({ filed: 1 }))
    const passes = await go()
    expect(passes).toHaveLength(1)
    const [read] = vi.mocked(runMailReader).mock.calls[0]
    expect(read.companyIds).toEqual([COMPANY, OTHER])
    expect([...(read.mailboxIds ?? [])]).toEqual([MAILBOX_A, MAILBOX_B])
    expect(read.changedAt).toBe(NOW)
    expect(read.watchedFallbackMs).toBeUndefined()
  })

  it('looks again at a mailbox another run holds until a read after the announcement has covered it', async () => {
    vi.mocked(runMailReader).mockResolvedValueOnce(summary({ held: 1 })).mockResolvedValueOnce(summary({ covered: 1 }))
    const sleep = vi.fn(async () => {})
    const passes = await go(sleep)
    expect(passes.map((p) => [p.held, p.covered])).toEqual([[1, 0], [0, 1]])
    expect(sleep).toHaveBeenCalledWith(PUSH_HELD_RETRY_MS)
  })

  it('gives up waiting after a while, and at once when the run was stopped', async () => {
    vi.mocked(runMailReader).mockResolvedValue(summary({ held: 1 }))
    let clock = NOW
    const sleep = vi.fn(async (ms: number) => {
      clock += ms
    })
    const passes = await go(sleep, () => clock)
    expect(passes.length).toBeGreaterThan(1)
    expect(passes.length).toBeLessThanOrEqual(16)
    vi.mocked(runMailReader).mockReset()
    vi.mocked(runMailReader).mockResolvedValue(summary({ held: 1, stopped: 'CONNECTOR_UPSTREAM_DISABLED' }))
    expect(await go()).toHaveLength(1)
  })
})
