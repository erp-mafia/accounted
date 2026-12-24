/**
 * The mail reader against a fake Connect (the real typed client, so every
 * request and answer is held to the contract: a listed message reaches the
 * reader as its envelope only), a fake download, and the Inkorg's services,
 * its quota and the arrivals as mocks. Google and Connect are never called.
 */
import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'

vi.mock('../mail-reader-state', () => ({
  listReadableMailboxes: vi.fn(),
  listAllReadableMailboxes: vi.fn(),
  companyOwnerIds: vi.fn(),
  claimMailbox: vi.fn(),
  releaseMailbox: vi.fn(),
  saveNewMailRead: vi.fn(),
  saveReadPosition: vi.fn(),
  restartBackfill: vi.fn(),
  recordReadFailure: vi.fn(),
  recordReadWait: vi.fn(),
  handledMessageIds: vi.fn(),
  companyOwnerId: vi.fn(),
  oldestOpenFiscalYearStart: vi.fn(),
  startBackfill: vi.fn(),
  completeBackfill: vi.fn(),
}))
vi.mock('../connections', () => ({
  getAccessToken: vi.fn(),
  markNeedsReconsent: vi.fn(),
}))
vi.mock('../search-service', () => ({ canonicalOrigin: () => 'https://app.example' }))
vi.mock('@/lib/rate-limits/inbox', () => ({ inboxQuotaLeft: vi.fn() }))
vi.mock('@/lib/intake/arrivals', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/intake/arrivals')>()),
  recordArrival: vi.fn(),
}))

import {
  claimMailbox,
  companyOwnerId,
  companyOwnerIds,
  completeBackfill,
  restartBackfill,
  handledMessageIds,
  listAllReadableMailboxes,
  listReadableMailboxes,
  recordReadFailure,
  recordReadWait,
  releaseMailbox,
  saveNewMailRead,
  saveReadPosition,
  oldestOpenFiscalYearStart,
  startBackfill,
  type ReadableMailbox,
} from '../mail-reader-state'
import { markNeedsReconsent } from '../connections'
import { inboxQuotaLeft } from '@/lib/rate-limits/inbox'
import { recordArrival } from '@/lib/intake/arrivals'
import { MAIL_FETCH_MAX } from '@accounted/connect-contract'
import {
  DEFAULT_RATE_LIMIT_WAIT_SECONDS,
  KEY_LIMITED_AFTER,
  MAILBOX_READER_DOOR,
  MAILBOX_ROOM_MS,
  MAX_ATTEMPTS,
  MAX_LISTED_PER_MAILBOX,
  PAGE_LIMIT,
  READER_CODES,
  DAY_QUOTA_RESERVE,
  MINUTE_QUOTA_RESERVE,
  NEW_MAIL_DAY_RESERVE,
  READER_PAUSE_MS,
  BACKFILL_MAX_DAYS,
  CATCH_UP_LISTED_PER_RUN,
  MAX_CATCH_UPS,
  NEW_MAIL_DAYS,
  NEW_MAIL_LISTED,
  backfillSince,
  readSince,
  runMailReader,
  type MailReaderRun,
  isMailCopyLink,
  leftToPush,
  mailCopiesOrigin,
  GMAIL_WATCH_LIFETIME_MS,
} from '../mail-reader'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'

const NOW = Date.parse('2026-12-16T12:00:00Z')
const COMPANY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const OWNER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const MAILBOX_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const MAILBOX_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ADDRESS = 'ekonomi@foretaget.example'
const CONFIG = { baseUrl: 'https://connect.example.se', key: 'gnubok_ck_secret' }
const COPIES_ORIGIN = 'https://copies.example.supabase.co'
const LEASE = '2026-12-16T12:06:00.000Z'

function mailbox(id: string = MAILBOX_A, over: Partial<ReadableMailbox> = {}): ReadableMailbox {
  return {
    connection: {
      id,
      company_id: COMPANY,
      provider: 'gmail',
      email_address: ADDRESS,
      encrypted_refresh_token: `enc-refresh-${id.slice(0, 4)}`,
      encrypted_access_token: null,
      access_token_expires_at: null,
      scope_label: null,
      status: 'active',
    },
    cursor: null,
    lastReadAt: null,
    lastAttemptAt: null,
    nextReadAt: null,
    failures: {},
    newestFiledAt: null,
    pageFiled: [],
    // Caught up: the cases below read as they did before the catch-up existed; it has cases of its own.
    backfillFrom: '2026-01-01',
    backfillCompletedAt: '2026-12-01T00:00:00Z',
    ...over,
  }
}

/**
 * A listed message, and what Connect's copy of it would be: `content`, with
 * the size and sha256 Connect would name, linked on the copies' origin. The
 * copy fields travel in the fake listing only to be dropped by the contract;
 * the reader meets them in a `fetch` answer.
 */
function message(id: string, subject: string | null, content = `eml of ${id}`, over: Record<string, unknown> = {}) {
  const bytes = new TextEncoder().encode(content)
  return {
    id,
    receivedAt: '2026-12-15T08:30:00Z',
    size: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    downloadUrl: `${COPIES_ORIGIN}/storage/v1/object/sign/mail-copies/${id}.eml?token=s`,
    downloadExpiresAt: '2026-12-16T12:15:00Z',
    envelope: {
      from: 'Leverantören AB <faktura@leverantoren.example>',
      to: [ADDRESS],
      cc: [],
      subject,
      hasAttachments: false,
      attachmentNames: [],
    },
    ...over,
  }
}

type Message = ReturnType<typeof message>
interface Step {
  status: number
  body: unknown
  headers?: Record<string, string>
}

const page = (messages: Message[], nextCursor = 'c-2', more = false): Step => ({ status: 200, body: { messages, nextCursor, more } })
const refusal = (status: number, code: string, headers: Record<string, string> = {}): Step => ({
  status,
  body: { error: code, code, retryable: status === 429 || status >= 500 },
  headers,
})

function json(step: Step): Response {
  return new Response(JSON.stringify(step.body), { status: step.status, headers: { 'Content-Type': 'application/json', ...step.headers } })
}

interface FetchScript {
  /** Whole answers to the next `fetch` calls, in order; after them, copies of the listed messages. */
  fetchSteps?: Step[]
  /** Per id, the failure Connect answers instead of a copy. */
  fetchFailures?: Record<string, { code: string; retryable: boolean }>
}

/**
 * Connect as the reader sees it: `messages` answers from the script (a list, or a function of the request), `fetch`
 * answers a copy of each listed message it names (or the scripted failure),
 * `acknowledge` records the ids.
 */
function fakeConnect(steps: Step[] | ((body: Record<string, unknown>) => Step), ackStatus = 200, script: FetchScript = {}) {
  const messages: Array<{ body: Record<string, unknown>; headers: Record<string, string> }> = []
  const fetches: Array<{ body: Record<string, unknown>; headers: Record<string, string> }> = []
  const acknowledged: string[][] = []
  const listed = new Map<string, Message>()
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as Record<string, unknown>
    if (url.endsWith('/messages')) {
      messages.push({ body, headers: init.headers as Record<string, string> })
      const step = typeof steps === 'function' ? steps(body) : (steps.shift() ?? page([], 'c-end'))
      for (const m of (step.body as { messages?: Message[] }).messages ?? []) listed.set(m.id, m)
      return json(step)
    }
    if (url.endsWith('/fetch')) {
      fetches.push({ body, headers: init.headers as Record<string, string> })
      const scripted = script.fetchSteps?.shift()
      if (scripted) return json(scripted)
      const ids = body.ids as string[]
      const failures = ids.filter((id) => script.fetchFailures?.[id]).map((id) => ({ id, ...script.fetchFailures![id] }))
      const copies = ids
        .filter((id) => !script.fetchFailures?.[id])
        .map((id) => {
          const { size, sha256, downloadUrl, downloadExpiresAt } = listed.get(id)!
          return { id, size, sha256, downloadUrl, downloadExpiresAt }
        })
      return json({ status: 200, body: { copies, failures } })
    }
    acknowledged.push(body.ids as string[])
    return json(ackStatus === 200 ? { status: 200, body: { deleted: (body.ids as string[]).length } } : refusal(ackStatus, 'CONNECTOR_UPSTREAM_ERROR'))
  })
  return { fetch, messages, fetches, acknowledged }
}

/** The copies behind each message's link; a message missing here downloads as its own content. */
function fakeDownload(overrides: Record<string, string> = {}) {
  return vi.fn(async (url: string) => {
    const id = /mail-copies\/([^?.]+)/.exec(url)![1]
    return new Response(overrides[id] ?? `eml of ${id}`, { status: 200 })
  })
}

const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => log }

const fileMail = vi.fn()
const readEml = vi.fn()
const accessToken = vi.fn()

function setup(
  boxes: ReadableMailbox[],
  steps: Parameters<typeof fakeConnect>[0],
  opts: { download?: ReturnType<typeof fakeDownload>; ackStatus?: number; now?: () => number } & FetchScript = {},
) {
  const now = opts.now ?? (() => NOW)
  vi.mocked(listReadableMailboxes).mockResolvedValue(boxes)
  const connect = fakeConnect(steps, opts.ackStatus, opts)
  const download = opts.download ?? fakeDownload()
  const go = (over: Partial<MailReaderRun> = {}) =>
    runMailReader(
      {
        service: {} as SupabaseClient,
        companyIds: [COMPANY],
        services: { fileReceivedMail: fileMail, receivedMailFromEml: readEml },
        deadlineAt: now() + 270_000,
        log,
        ...over,
      },
      {
        now,
        connect: { config: CONFIG, fetch: connect.fetch as unknown as typeof fetch },
        mailCopiesOrigin: COPIES_ORIGIN,
        fetch: download as unknown as typeof fetch,
        accessToken,
      },
    )
  return { connect, download, go }
}

/** What each record wrote: [mailbox id, the record]. */
const failuresRecorded = () => vi.mocked(recordReadFailure).mock.calls.map((c) => [c[1].id, c[2]] as const)
const waitsRecorded = () => vi.mocked(recordReadWait).mock.calls.map((c) => [c[1].id, c[2]] as const)

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(companyOwnerId).mockResolvedValue(OWNER)
  vi.mocked(claimMailbox).mockResolvedValue(LEASE)
  vi.mocked(releaseMailbox).mockResolvedValue()
  vi.mocked(saveReadPosition).mockResolvedValue()
  vi.mocked(saveNewMailRead).mockResolvedValue()
  vi.mocked(restartBackfill).mockResolvedValue()
  vi.mocked(recordReadFailure).mockResolvedValue()
  vi.mocked(recordReadWait).mockResolvedValue()
  vi.mocked(handledMessageIds).mockResolvedValue(new Set())
  vi.mocked(inboxQuotaLeft).mockResolvedValue({ minute: 30, day: 500 })
  vi.mocked(recordArrival).mockResolvedValue({ arrival: {} as never, created: true })
  vi.mocked(markNeedsReconsent).mockResolvedValue()
  vi.mocked(oldestOpenFiscalYearStart).mockResolvedValue('2026-01-01')
  vi.mocked(startBackfill).mockResolvedValue(true)
  vi.mocked(completeBackfill).mockResolvedValue()
  accessToken.mockResolvedValue('ya29.first')
  readEml.mockImplementation(async (bytes: ArrayBuffer) => ({
    mail: {
      provider: 'eml',
      providerRef: 'sha',
      from: 'faktura@leverantoren.example',
      to: [ADDRESS],
      subject: 'parsed',
      messageId: '<m@leverantoren.example>',
      receivedAt: '2026-12-15T08:29:00Z',
      cc: [],
      replyTo: [],
      headers: null,
      text: new TextDecoder().decode(bytes),
      html: null,
      attachments: [],
      original: null,
    },
    dedupeKey: 'sha',
  }))
  fileMail.mockResolvedValue({ handedBack: false, filings: [{ companyId: COMPANY, processed: 1, attachments: [] }] })
})

describe('the switch', () => {
  it('reads nothing and calls nothing while no company is switched on', async () => {
    const { connect, go } = setup([mailbox()], [page([message('m1', 'Faktura 1')])])
    const summary = await go({ companyIds: [] })
    expect(summary.skipped).toBe('no_company')
    expect(companyOwnerId).not.toHaveBeenCalled()
    expect(listReadableMailboxes).not.toHaveBeenCalled()
    expect(accessToken).not.toHaveBeenCalled()
    expect(connect.fetch).not.toHaveBeenCalled()
  })

  it('reads nothing without the Inkorg to file into', async () => {
    const { connect, go } = setup([mailbox()], [page([message('m1', 'Faktura 1')])])
    const summary = await go({ services: null })
    expect(summary.skipped).toBe('no_inkorg')
    expect(listReadableMailboxes).not.toHaveBeenCalled()
    expect(connect.fetch).not.toHaveBeenCalled()
  })

  it('reads no mailbox the company switch names without its owner\'s consent (listReadableMailboxes leaves it out)', async () => {
    const { connect, go } = setup([], [page([message('m1', 'Faktura 1')])])
    const summary = await go()
    expect(listReadableMailboxes).toHaveBeenCalledWith(expect.anything(), COMPANY)
    expect(summary.mailboxes).toBe(0)
    expect(accessToken).not.toHaveBeenCalled()
    expect(connect.fetch).not.toHaveBeenCalled()
  })
})

describe('every company (`*`)', () => {
  const OTHER_COMPANY = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
  const OTHER_OWNER = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
  const MAILBOX_C = '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c'
  const inCompany = (box: ReadableMailbox, companyId: string): ReadableMailbox => ({
    ...box,
    connection: { ...box.connection, company_id: companyId },
  })

  it('reads the consented mailboxes of every company in one read, the one tried longest ago first, never a read per company', async () => {
    const { connect, go } = setup([], [page([]), page([]), page([])])
    vi.mocked(listAllReadableMailboxes).mockResolvedValue([
      mailbox(MAILBOX_A, { lastAttemptAt: '2026-12-16T11:45:00Z' }),
      inCompany(mailbox(MAILBOX_B, { lastAttemptAt: '2026-12-16T09:00:00Z' }), OTHER_COMPANY),
      inCompany(mailbox(MAILBOX_C), OTHER_COMPANY),
    ])
    vi.mocked(companyOwnerIds).mockResolvedValue(
      new Map([
        [COMPANY, OWNER],
        [OTHER_COMPANY, OTHER_OWNER],
      ]),
    )
    const summary = await go({ companyIds: 'all' })
    expect(listAllReadableMailboxes).toHaveBeenCalledTimes(1)
    expect(listReadableMailboxes).not.toHaveBeenCalled()
    expect(companyOwnerId).not.toHaveBeenCalled()
    expect(companyOwnerIds).toHaveBeenCalledWith(expect.anything(), [COMPANY, OTHER_COMPANY, OTHER_COMPANY])
    // Never tried, then the oldest attempt: whoever this run does not reach goes first next run.
    expect(connect.messages.map((m) => m.body.mailbox)).toEqual([MAILBOX_C, MAILBOX_B, MAILBOX_A])
    expect(connect.messages.map((m) => m.headers['X-Connector-Company'])).toEqual([OTHER_COMPANY, OTHER_COMPANY, COMPANY])
    expect(summary).toMatchObject({ companies: 2, mailboxes: 3 })
  })

  it('files each mail as its own company\'s owner', async () => {
    const { go } = setup([], [page([message('m1', 'Faktura 1')])])
    vi.mocked(listAllReadableMailboxes).mockResolvedValue([inCompany(mailbox(MAILBOX_B), OTHER_COMPANY)])
    vi.mocked(companyOwnerIds).mockResolvedValue(new Map([[OTHER_COMPANY, OTHER_OWNER]]))
    await go({ companyIds: 'all' })
    const [, input] = fileMail.mock.calls[0]
    expect(input.targets).toEqual([expect.objectContaining({ companyId: OTHER_COMPANY, userId: OTHER_OWNER })])
  })

  it('leaves out the mailboxes of a company without an owner, or archived', async () => {
    const { connect, go } = setup([], [page([])])
    vi.mocked(listAllReadableMailboxes).mockResolvedValue([mailbox(MAILBOX_A), inCompany(mailbox(MAILBOX_B), OTHER_COMPANY)])
    vi.mocked(companyOwnerIds).mockResolvedValue(new Map([[COMPANY, OWNER]]))
    const summary = await go({ companyIds: 'all' })
    expect(connect.messages.map((m) => m.body.mailbox)).toEqual([MAILBOX_A])
    expect(summary).toMatchObject({ companies: 1, mailboxes: 1 })
  })

  it('reads the push columns with the cron\'s fallback only', async () => {
    const { go } = setup([], [])
    vi.mocked(listAllReadableMailboxes).mockResolvedValue([])
    vi.mocked(companyOwnerIds).mockResolvedValue(new Map())
    await go({ companyIds: 'all' })
    expect(listAllReadableMailboxes).toHaveBeenLastCalledWith(expect.anything())
    await go({ companyIds: 'all', pushFallback: { intervalMs: 3_600_000, pushSeenWithinMs: 21_600_000 } })
    expect(listAllReadableMailboxes).toHaveBeenLastCalledWith(expect.anything(), { withWatch: true })
  })

  it('a failed read of the mailboxes reads nothing and says so', async () => {
    const { connect, go } = setup([], [])
    vi.mocked(listAllReadableMailboxes).mockRejectedValue(new Error('db down'))
    const summary = await go({ companyIds: 'all' })
    expect(summary).toMatchObject({ errors: 1, mailboxes: 0 })
    expect(connect.fetch).not.toHaveBeenCalled()
  })
})

describe('a read', () => {
  it('opens only the business mail, files it through the mailbox door, acknowledges every message and then stores the cursor', async () => {
    const invoice = message('m1', 'Faktura 10023 från Leverantören AB')
    const lunch = message('m2', 'Lunch på fredag?')
    const newsletter = message('m3', 'Nyhetsbrev: nya fakturamallar')
    const { connect, download, go } = setup([mailbox()], [page([invoice, lunch, newsletter], 'c-2')])

    const summary = await go()

    // First read: no cursor, FIRST_READ_LOOKBACK_DAYS back, with the token in its header.
    expect(connect.messages[0].body).toEqual({ mailbox: MAILBOX_A, provider: 'gmail', since: '2026-11-16', limit: PAGE_LIMIT })
    expect(connect.messages[0].headers['X-Connector-Upstream-Authorization']).toBe('Bearer ya29.first')
    expect(connect.messages[0].headers['X-Connector-Company']).toBe(COMPANY)

    // Only the chosen mail is looked up, fetched, downloaded and filed: Connect never copies the others.
    expect(handledMessageIds).toHaveBeenCalledWith(expect.anything(), COMPANY, ['m1'])
    expect(connect.fetches.map((f) => f.body)).toEqual([{ mailbox: MAILBOX_A, provider: 'gmail', ids: ['m1'] }])
    expect(connect.fetches[0].headers['X-Connector-Upstream-Authorization']).toBe('Bearer ya29.first')
    expect(connect.fetches[0].headers['X-Connector-Company']).toBe(COMPANY)
    expect(download).toHaveBeenCalledTimes(1)
    expect(download.mock.calls[0][0]).toBe(invoice.downloadUrl)
    expect(readEml).toHaveBeenCalledWith(expect.any(ArrayBuffer), 'm1.eml')

    expect(fileMail).toHaveBeenCalledTimes(1)
    const [, input] = fileMail.mock.calls[0]
    // The mailbox door, naming the mailbox it read the mail out of: a company with several sees which one.
    expect(input.door).toEqual({ ...MAILBOX_READER_DOOR, mailbox: ADDRESS })
    expect(input.door.arrivalSource).toBe('mailbox')
    expect(input.dedupeKey).toBe('m1')
    expect(input.mail).toMatchObject({ provider: 'gmail', providerRef: 'm1', receivedAt: invoice.receivedAt, text: 'eml of m1' })
    expect(input.targets).toEqual([
      { companyId: COMPANY, userId: OWNER, inboxId: null, tags: [], unknownTagCount: 0, kindHint: null, tagConflict: false },
    ])
    expect(input.mayHandBack()).toBe(true)

    expect(connect.acknowledged).toEqual([['m1', 'm2', 'm3']])
    expect(saveReadPosition).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: MAILBOX_A }), {
      cursor: 'c-2',
      now: NOW,
      newestFiledAt: invoice.receivedAt,
      failures: {},
    })
    expect(recordReadFailure).not.toHaveBeenCalled()
    expect(summary).toMatchObject({ mailboxes: 1, listed: 3, chosen: 1, filed: 1, acknowledged: 3, stopped: null })
  })

  it('reads on from the stored cursor, and stores each next cursor only after its answer is handled', async () => {
    const { connect, go } = setup(
      [mailbox(MAILBOX_A, { cursor: 'c-1', lastReadAt: '2026-12-16T11:45:00Z' })],
      [page([message('m1', 'Kvitto')], 'c-2', true), page([message('m2', 'Invoice 7')], 'c-3', false)],
    )
    await go()
    expect(connect.messages.map((m) => m.body.cursor)).toEqual(['c-1', 'c-2'])
    expect(connect.messages[0].body).not.toHaveProperty('since')
    expect(vi.mocked(saveReadPosition).mock.calls.map((c) => c[2].cursor)).toEqual(['c-2', 'c-3'])
    expect(fileMail).toHaveBeenCalledTimes(2)
  })

  it('reads a message Connect lists twice only once', async () => {
    const m1 = message('m1', 'Faktura 1')
    const { go } = setup([mailbox()], [page([m1, m1])])
    const summary = await go()
    expect(fileMail).toHaveBeenCalledTimes(1)
    expect(summary.chosen).toBe(1)
  })

  it('leaves out a mail the mailbox door already handled: no download, no second filing, and the cursor moves', async () => {
    vi.mocked(handledMessageIds).mockResolvedValue(new Set(['m1']))
    const { download, connect, go } = setup([mailbox()], [page([message('m1', 'Faktura 1'), message('m2', 'Faktura 2')], 'c-2')])
    const summary = await go()
    expect(handledMessageIds).toHaveBeenCalledTimes(1)
    expect(connect.fetches.map((f) => f.body.ids)).toEqual([['m2']])
    expect(download).toHaveBeenCalledTimes(1)
    expect(download.mock.calls[0][0]).toContain('/mail-copies/m2.eml')
    expect(fileMail.mock.calls.map((c) => c[1].dedupeKey)).toEqual(['m2'])
    expect(connect.acknowledged).toEqual([['m1', 'm2']])
    expect(summary).toMatchObject({ alreadyHandled: 1, filed: 1 })
    expect(saveReadPosition).toHaveBeenCalled()
  })
})

describe('a mail the receipt hunt met first', () => {
  it('is filed by the reader: the hunt\'s arrival does not count as handled (handledMessageIds reads the reader\'s own)', async () => {
    // The hunt took one attachment and recorded the arrival; handledMessageIds
    // leaves a hunt arrival out, so the mail is not in the handled set.
    vi.mocked(handledMessageIds).mockResolvedValue(new Set())
    const { go } = setup([mailbox()], [page([message('m1', 'Faktura 1')], 'c-2')])
    const summary = await go()
    expect(fileMail.mock.calls.map((c) => c[1].dedupeKey)).toEqual(['m1'])
    expect(summary.filed).toBe(1)
  })

  it('is not filed twice when the held answer is read again', async () => {
    // First run: m1 filed, m2 fails, so the answer is held with m1 recorded as filed.
    fileMail.mockResolvedValueOnce({ handedBack: false, filings: [{ companyId: COMPANY, processed: 1, attachments: [] }] })
    fileMail.mockRejectedValueOnce(new Error('db down'))
    const first = setup([mailbox()], [page([message('m1', 'Faktura 1'), message('m2', 'Faktura 2')])])
    await first.go()
    expect(failuresRecorded()[0][1]).toMatchObject({ failures: { m2: 1 }, pageFiled: ['m1'] })

    // Second run reads the same answer: only m2 is tried, and the cursor moves.
    vi.mocked(recordReadFailure).mockClear()
    fileMail.mockClear()
    const second = setup(
      [mailbox(MAILBOX_A, { failures: { m2: 1 }, pageFiled: ['m1'] })],
      [page([message('m1', 'Faktura 1'), message('m2', 'Faktura 2')], 'c-2')],
    )
    const summary = await second.go()
    expect(fileMail.mock.calls.map((c) => c[1].dedupeKey)).toEqual(['m2'])
    expect(summary.alreadyHandled).toBe(1)
    expect(saveReadPosition).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ cursor: 'c-2' }))
  })
})

describe('download', () => {
  it('refuses a copy whose sha256 is not the one Connect named: nothing filed, cursor held, the attempt counted, still acknowledged', async () => {
    const m1 = message('m1', 'Faktura 1')
    const { connect, go } = setup([mailbox()], [page([m1])], { download: fakeDownload({ m1: 'eml of mX' }) })
    const summary = await go()
    expect(readEml).not.toHaveBeenCalled()
    expect(fileMail).not.toHaveBeenCalled()
    expect(saveReadPosition).not.toHaveBeenCalled()
    expect(connect.acknowledged).toEqual([['m1']])
    expect(failuresRecorded()).toEqual([
      [MAILBOX_A, { code: READER_CODES.downloadIntegrity, now: NOW, nextReadAt: null, failures: { m1: 1 }, pageFiled: [], onlyForGrant: undefined }],
    ])
    expect(summary).toMatchObject({ filed: 0, notFiled: 1 })
  })

  it('refuses a copy longer than its size before reading the rest', async () => {
    const m1 = message('m1', 'Faktura 1')
    const { go } = setup([mailbox()], [page([m1])], { download: fakeDownload({ m1: 'eml of m1 and then some more bytes' }) })
    await go()
    expect(fileMail).not.toHaveBeenCalled()
    expect(failuresRecorded()[0][1].code).toBe(READER_CODES.downloadIntegrity)
  })

  it('does not fetch a link past its time; the next read brings a fresh one', async () => {
    const m1 = message('m1', 'Faktura 1', undefined, { downloadExpiresAt: '2026-12-16T11:59:00Z' })
    const { download, go } = setup([mailbox()], [page([m1])])
    await go()
    expect(download).not.toHaveBeenCalled()
    expect(saveReadPosition).not.toHaveBeenCalled()
  })

  it('never fetches a link off the mail copies\' storage origin: the run stops there, the cursor holds and no attempt is counted', async () => {
    const m1 = message('m1', 'Faktura 1', undefined, { downloadUrl: 'https://elsewhere.example.net/copies/m1?sig=s' })
    const { download, connect, go } = setup(
      [mailbox(MAILBOX_A, { failures: { m1: 1 } }), mailbox(MAILBOX_B)],
      [page([m1]), page([message('m2', 'Faktura 2')])],
    )
    const summary = await go()
    expect(download).not.toHaveBeenCalled()
    expect(fileMail).not.toHaveBeenCalled()
    expect(saveReadPosition).not.toHaveBeenCalled()
    expect(failuresRecorded()).toEqual([
      [MAILBOX_A, { code: READER_CODES.downloadOrigin, now: NOW, nextReadAt: null, failures: { m1: 1 }, pageFiled: [], onlyForGrant: undefined }],
    ])
    expect(summary.stopped).toBe(READER_CODES.downloadOrigin)
    expect(connect.messages).toHaveLength(1)
  })

  it('accepts a copy link only on the configured storage origin and the mail-copies signed path', () => {
    const ok = `${COPIES_ORIGIN}/storage/v1/object/sign/mail-copies/m1.eml?token=s`
    expect(isMailCopyLink(ok, COPIES_ORIGIN)).toBe(true)
    expect(isMailCopyLink(ok, null)).toBe(false)
    expect(isMailCopyLink(`${COPIES_ORIGIN}/storage/v1/object/sign/other-bucket/m1.eml?token=s`, COPIES_ORIGIN)).toBe(false)
    expect(isMailCopyLink(`${COPIES_ORIGIN}/storage/v1/object/public/mail-copies/m1.eml`, COPIES_ORIGIN)).toBe(false)
    expect(isMailCopyLink('https://u:p@copies.example.supabase.co/storage/v1/object/sign/mail-copies/m1.eml', COPIES_ORIGIN)).toBe(false)
    expect(isMailCopyLink('https://evil.example.net/storage/v1/object/sign/mail-copies/m1.eml', COPIES_ORIGIN)).toBe(false)
    expect(mailCopiesOrigin('https://copies.example.supabase.co/some/path')).toBe(COPIES_ORIGIN)
    expect(mailCopiesOrigin('http://copies.example.supabase.co')).toBeNull()
    expect(mailCopiesOrigin('')).toBeNull()
    expect(mailCopiesOrigin(undefined)).toBeNull()
  })
})

describe('fetch', () => {
  it('fetches the chosen mails only, at most MAIL_FETCH_MAX at a time, and files them in order', async () => {
    // Room in the Inkorg's minute for the whole page above its reserve.
    vi.mocked(inboxQuotaLeft).mockResolvedValue({ minute: 60, day: 500 })
    const invoices = Array.from({ length: PAGE_LIMIT }, (_, i) => message(`i${i}`, `Faktura ${i}`))
    const chatter = [message('x1', 'Hej'), message('x2', 'Möte imorgon')]
    const { connect, go } = setup([mailbox()], [page([...invoices.slice(0, 3), ...chatter, ...invoices.slice(3)], 'c-2')])
    const summary = await go()
    const asked = connect.fetches.map((f) => f.body.ids as string[])
    expect(asked.map((ids) => ids.length)).toEqual([MAIL_FETCH_MAX, PAGE_LIMIT - MAIL_FETCH_MAX])
    expect(asked.flat()).toEqual(invoices.map((m) => m.id))
    expect(asked.flat()).not.toContain('x1')
    expect(asked.flat()).not.toContain('x2')
    expect(fileMail.mock.calls.map((c) => c[1].dedupeKey)).toEqual(invoices.map((m) => m.id))
    expect(summary).toMatchObject({ chosen: PAGE_LIMIT, filed: PAGE_LIMIT })
    expect(saveReadPosition).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ cursor: 'c-2' }))
  })

  it('calls no fetch for an answer with nothing chosen', async () => {
    const { connect, go } = setup([mailbox()], [page([message('m1', 'Lunch?'), message('m2', 'Nyhetsbrev: fakturamallar')], 'c-2')])
    await go()
    expect(connect.fetches).toEqual([])
    expect(connect.acknowledged).toEqual([['m1', 'm2']])
    expect(saveReadPosition).toHaveBeenCalled()
  })

  it('gives up at once on a mail Connect says it cannot copy, and moves the cursor', async () => {
    const { go } = setup([mailbox()], [page([message('m1', 'Faktura 1'), message('m2', 'Faktura 2')], 'c-2')], {
      fetchFailures: { m1: { code: 'CONNECTOR_MAIL_MESSAGE_TOO_LARGE', retryable: false } },
    })
    const summary = await go()
    expect(vi.mocked(recordArrival).mock.calls.map((c) => [c[1].sourceRef, c[1].sourceMeta?.not_filed])).toEqual([['m1', 'CONNECTOR_MAIL_MESSAGE_TOO_LARGE']])
    expect(fileMail.mock.calls.map((c) => c[1].dedupeKey)).toEqual(['m2'])
    expect(summary).toMatchObject({ givenUp: 1, filed: 1 })
    expect(saveReadPosition).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ cursor: 'c-2' }))
  })

  it('leaves the mails Connect did not reach for the next run, without an attempt', async () => {
    const notFetched = { code: 'CONNECTOR_MAIL_NOT_FETCHED', retryable: true }
    const { connect, go } = setup([mailbox(MAILBOX_A, { failures: { m2: 1 } })], [page([message('m1', 'Faktura 1'), message('m2', 'Faktura 2'), message('m3', 'Faktura 3')])], {
      fetchFailures: { m2: notFetched, m3: notFetched },
    })
    const summary = await go()
    expect(fileMail.mock.calls.map((c) => c[1].dedupeKey)).toEqual(['m1'])
    expect(connect.fetches).toHaveLength(1)
    expect(saveReadPosition).not.toHaveBeenCalled()
    expect(recordReadFailure).not.toHaveBeenCalled()
    expect(waitsRecorded()).toEqual([[MAILBOX_A, { nextReadAt: null, failures: { m2: 1 }, pageFiled: ['m1'] }]])
    expect(connect.acknowledged).toEqual([['m1', 'm2', 'm3']])
    expect(summary).toMatchObject({ filed: 1, notFiled: 2 })
  })

  it('counts a failed fetch as an attempt for each mail it asked for, as a failed download', async () => {
    const { connect, download, go } = setup([mailbox(MAILBOX_A, { failures: { m1: 1 } })], [page([message('m1', 'Faktura 1'), message('m2', 'Faktura 2')])], {
      fetchSteps: [refusal(502, 'CONNECTOR_MAIL_PROVIDER_ERROR')],
    })
    const summary = await go()
    expect(download).not.toHaveBeenCalled()
    expect(fileMail).not.toHaveBeenCalled()
    expect(connect.fetches).toHaveLength(1)
    expect(failuresRecorded()).toEqual([
      [MAILBOX_A, { code: 'CONNECTOR_MAIL_PROVIDER_ERROR', now: NOW, nextReadAt: null, failures: { m1: 2, m2: 1 }, pageFiled: [], onlyForGrant: undefined }],
    ])
    expect(connect.acknowledged).toEqual([['m1', 'm2']])
    expect(saveReadPosition).not.toHaveBeenCalled()
    expect(summary).toMatchObject({ filed: 0, notFiled: 2 })
  })

  it('counts an id Connect answered neither way as an attempt', async () => {
    const { go } = setup([mailbox()], [page([message('m1', 'Faktura 1')])], { fetchSteps: [{ status: 200, body: { copies: [], failures: [] } }] })
    await go()
    expect(failuresRecorded()[0][1]).toMatchObject({ code: READER_CODES.fetchMissing, failures: { m1: 1 } })
  })

  it('waits out a rate-limited fetch without an attempt, and moves on to the next mailbox', async () => {
    const { connect, go } = setup([mailbox(MAILBOX_A), mailbox(MAILBOX_B)], [page([message('m1', 'Faktura 1')]), page([message('m2', 'Faktura 2')])], {
      fetchSteps: [refusal(429, 'CONNECTOR_MAIL_PROVIDER_RATE_LIMITED', { 'Retry-After': '120' })],
    })
    await go()
    expect(failuresRecorded()[0]).toEqual([
      MAILBOX_A,
      { code: 'CONNECTOR_MAIL_PROVIDER_RATE_LIMITED', now: NOW, nextReadAt: NOW + 120_000, failures: {}, pageFiled: [], onlyForGrant: undefined },
    ])
    expect(fileMail.mock.calls.map((c) => c[1].dedupeKey)).toEqual(['m2'])
    expect(connect.acknowledged).toEqual([['m1'], ['m2']])
  })

  it('refreshes the token once when Connect refuses it on a fetch, and asks again', async () => {
    accessToken.mockResolvedValueOnce('ya29.first').mockResolvedValueOnce('ya29.fresh')
    const { connect, go } = setup([mailbox()], [page([message('m1', 'Faktura 1')], 'c-2')], {
      fetchSteps: [refusal(409, 'CONNECTOR_MAIL_RECONNECT_REQUIRED')],
    })
    await go()
    expect(connect.fetches.map((f) => f.headers['X-Connector-Upstream-Authorization'])).toEqual(['Bearer ya29.first', 'Bearer ya29.fresh'])
    expect(fileMail).toHaveBeenCalledTimes(1)
    expect(saveReadPosition).toHaveBeenCalled()
  })

  it('pauses the mailbox when Connect refuses the fresh token on a fetch too, keeping what was filed', async () => {
    accessToken.mockResolvedValueOnce('ya29.first').mockResolvedValueOnce('ya29.fresh')
    const { go } = setup([mailbox()], [page([message('m1', 'Faktura 1')])], {
      fetchSteps: [refusal(409, 'CONNECTOR_MAIL_RECONNECT_REQUIRED'), refusal(409, 'CONNECTOR_MAIL_RECONNECT_REQUIRED')],
    })
    const summary = await go()
    expect(failuresRecorded()[0][1]).toMatchObject({ code: 'CONNECTOR_MAIL_RECONNECT_REQUIRED', nextReadAt: NOW + READER_PAUSE_MS, onlyForGrant: 'enc-refresh-aaaa' })
    expect(markNeedsReconsent).not.toHaveBeenCalled()
    expect(summary.paused).toBe(1)
  })

  it('stops the run when the family is switched off between the listing and the fetch, recording no error', async () => {
    const { connect, go } = setup([mailbox(MAILBOX_A), mailbox(MAILBOX_B)], [page([message('m1', 'Faktura 1')]), page([message('m2', 'Faktura 2')])], {
      fetchSteps: [refusal(503, 'CONNECTOR_UPSTREAM_DISABLED')],
    })
    const summary = await go()
    expect(summary.stopped).toBe('CONNECTOR_UPSTREAM_DISABLED')
    expect(connect.messages).toHaveLength(1)
    expect(recordReadFailure).not.toHaveBeenCalled()
    expect(saveReadPosition).not.toHaveBeenCalled()
    expect(fileMail).not.toHaveBeenCalled()
  })
})

describe('a mail that keeps failing', () => {
  it(`is given up after ${MAX_ATTEMPTS} runs: recorded once as not filed, and the cursor moves past it`, async () => {
    const m1 = message('m1', 'Faktura 1')
    const { go } = setup([mailbox(MAILBOX_A, { failures: { m1: MAX_ATTEMPTS - 1 } })], [page([m1], 'c-2')], {
      download: fakeDownload({ m1: 'eml of mX' }),
    })
    const summary = await go()
    expect(recordArrival).toHaveBeenCalledTimes(1)
    const [, record] = vi.mocked(recordArrival).mock.calls[0]
    expect(record).toMatchObject({
      companyId: COMPANY,
      source: 'mailbox',
      sourceRef: 'm1',
      receivedAt: m1.receivedAt,
      subject: 'Faktura 1',
      fetchedBy: MAILBOX_READER_DOOR.fetchedBy,
      sourceMeta: { not_filed: READER_CODES.downloadIntegrity, attempts: MAX_ATTEMPTS, connection_id: MAILBOX_A },
    })
    expect(summary.givenUp).toBe(1)
    expect(saveReadPosition).toHaveBeenCalledWith(expect.anything(), expect.anything(), { cursor: 'c-2', now: NOW, newestFiledAt: m1.receivedAt, failures: {} })
  })

  it('is tried again while it has attempts left, its count carried', async () => {
    fileMail.mockRejectedValueOnce(new Error('db down'))
    const { connect, go } = setup([mailbox(MAILBOX_A, { failures: { m1: 1 } })], [page([message('m1', 'Faktura 1'), message('m2', 'Faktura 2')])])
    const summary = await go()
    expect(fileMail).toHaveBeenCalledTimes(2)
    expect(recordArrival).not.toHaveBeenCalled()
    expect(saveReadPosition).not.toHaveBeenCalled()
    expect(connect.acknowledged).toEqual([['m1', 'm2']])
    expect(failuresRecorded()[0][1]).toMatchObject({ code: READER_CODES.filingFailed, failures: { m1: 2 } })
    expect(summary).toMatchObject({ filed: 1, notFiled: 1 })
  })

  it('is no nearer to being given up after a read that an announcement started: several of them come in the minutes of an outage', async () => {
    const fetchFailures: NonNullable<FetchScript['fetchFailures']> = {}
    for (const id of ['m1', 'm2', 'm3']) fetchFailures[id] = { code: 'CONNECTOR_MAIL_PROVIDER_ERROR', retryable: true }
    const catchingUp = mailbox(MAILBOX_B, { cursor: 'c-mid', backfillFrom: '2026-01-01', backfillCompletedAt: null, failures: { m3: 1 } })
    const { go } = setup(
      [mailbox(MAILBOX_A, { failures: { m1: MAX_ATTEMPTS - 1 } }), catchingUp],
      [page([message('m1', 'Faktura 1'), message('m2', 'Faktura 2')]), page([message('m3', 'Faktura 3')])],
      { fetchFailures },
    )
    await go({ push: true, mailboxIds: new Set([MAILBOX_A, MAILBOX_B]) })
    expect(recordArrival).not.toHaveBeenCalled()
    expect(failuresRecorded().map(([id, record]) => [id, record.failures])).toEqual([[MAILBOX_A, { m1: MAX_ATTEMPTS - 1 }], [MAILBOX_B, { m3: 1 }]])

    // The scheduled run counts, also while announcements are on.
    const { go: scheduledRun } = setup([mailbox(MAILBOX_A, { failures: { m1: MAX_ATTEMPTS - 1 } })], [page([message('m1', 'Faktura 1')])], { fetchFailures })
    await scheduledRun({ push: true })
    expect(vi.mocked(recordArrival).mock.calls.map((c) => c[1].sourceRef)).toEqual(['m1'])
  })

  it('waits a while before the next try when storage or the database was away: each try takes a unit of the quota, and a push would start one at once', async () => {
    const away = new Error('Failed to upload document: fetch failed', { cause: Object.assign(new Error('fetch failed'), { name: 'StorageUnknownError' }) })
    fileMail.mockRejectedValueOnce(away)
    const { go } = setup([mailbox()], [page([message('m1', 'Faktura 1')])])
    await go()
    expect(saveReadPosition).not.toHaveBeenCalled()
    const nextReadAt = NOW + DEFAULT_RATE_LIMIT_WAIT_SECONDS * 1000
    expect(failuresRecorded()[0][1]).toMatchObject({ code: READER_CODES.filingFailed, failures: { m1: 1 }, nextReadAt })

    // A read that an announcement started is no attempt, and waits as long.
    fileMail.mockRejectedValueOnce(away)
    const { go: announced } = setup([mailbox()], [page([message('m1', 'Faktura 1')])])
    await announced({ push: true, mailboxIds: new Set([MAILBOX_A]) })
    expect(failuresRecorded()[1][1]).toEqual(expect.objectContaining({ code: READER_CODES.filingFailed, failures: {}, nextReadAt }))
  })

  it('holds the cursor when the not-filed record cannot be written, rather than passing the mail silently', async () => {
    vi.mocked(recordArrival).mockResolvedValueOnce(null)
    const m1 = message('m1', 'Faktura 1')
    const { go } = setup([mailbox(MAILBOX_A, { failures: { m1: MAX_ATTEMPTS - 1 } })], [page([m1])], {
      download: fakeDownload({ m1: 'eml of mX' }),
    })
    await go()
    expect(saveReadPosition).not.toHaveBeenCalled()
    expect(failuresRecorded()[0][1].failures).toEqual({ m1: MAX_ATTEMPTS })

    // The next run tries it once more, and passes it when it is recorded.
    const next = setup([mailbox(MAILBOX_A, { failures: { m1: MAX_ATTEMPTS } })], [page([m1])], { download: fakeDownload({ m1: 'eml of mX' }) })
    expect(await next.go()).toMatchObject({ givenUp: 1 })
    expect(recordArrival).toHaveBeenCalledTimes(2)
    expect(saveReadPosition).toHaveBeenCalledTimes(1)
  })

  it('gives up at once on a mail that can never read', async () => {
    readEml.mockRejectedValueOnce(new Error('not a mail'))
    const m1 = message('m1', 'Faktura 1')
    const { go } = setup([mailbox()], [page([m1], 'c-2')])
    const summary = await go()
    expect(fileMail).not.toHaveBeenCalled()
    expect(vi.mocked(recordArrival).mock.calls[0][1].sourceMeta).toMatchObject({ not_filed: READER_CODES.unreadable })
    expect(summary.givenUp).toBe(1)
    expect(saveReadPosition).toHaveBeenCalledWith(expect.anything(), expect.anything(), { cursor: 'c-2', now: NOW, newestFiledAt: m1.receivedAt, failures: {} })
  })
})

describe('the Inkorg quota', () => {
  it('leaves the day reserve to the other doors: the company waits for tomorrow, as a wait and not an error', async () => {
    vi.mocked(inboxQuotaLeft).mockResolvedValue({ minute: 30, day: 140 })
    const { connect, download, go } = setup(
      [mailbox(MAILBOX_A), mailbox(MAILBOX_B)],
      [page([message('m1', 'Faktura 1')]), page([message('m2', 'Faktura 2')])],
    )
    const summary = await go()
    expect(connect.fetches).toEqual([])
    expect(download).not.toHaveBeenCalled()
    expect(fileMail).not.toHaveBeenCalled()
    expect(recordReadFailure).not.toHaveBeenCalled()
    // Midnight in Stockholm, 17 December.
    expect(waitsRecorded()).toEqual([[MAILBOX_A, { nextReadAt: Date.parse('2026-12-16T23:00:00Z'), failures: {}, pageFiled: [] }]])
    // The company's other mailbox waits with it.
    expect(summary).toMatchObject({ waiting: 1, notFiled: 1 })
  })

  it('leaves the minute reserve to the other doors, and fetches and files only what fits above it', async () => {
    vi.mocked(inboxQuotaLeft).mockResolvedValue({ minute: 12, day: 500 })
    const { connect, go } = setup([mailbox()], [page([message('m1', 'Faktura 1'), message('m2', 'Faktura 2'), message('m3', 'Faktura 3')])])
    const summary = await go()
    expect(connect.fetches.map((f) => f.body.ids)).toEqual([['m1', 'm2']])
    expect(fileMail.mock.calls.map((c) => c[1].dedupeKey)).toEqual(['m1', 'm2'])
    expect(saveReadPosition).not.toHaveBeenCalled()
    expect(waitsRecorded()[0][1]).toMatchObject({ nextReadAt: null })
    expect(summary).toMatchObject({ filed: 2, notFiled: 1 })
  })

  it('waits out the Inkorg\'s own minute quota: the mail is handed back and the next read set after the wait', async () => {
    fileMail.mockResolvedValueOnce({ handedBack: true, retryAfterSec: 60 })
    const { go } = setup([mailbox()], [page([message('m1', 'Faktura 1'), message('m2', 'Faktura 2')])])
    await go()
    expect(fileMail).toHaveBeenCalledTimes(1)
    expect(saveReadPosition).not.toHaveBeenCalled()
    expect(waitsRecorded()[0][1]).toMatchObject({ nextReadAt: NOW + 60_000 })
  })

  it('does not let the day quota drop a mail: it waits for the quota like the minute one', async () => {
    fileMail.mockResolvedValueOnce({ handedBack: false, filings: [{ companyId: COMPANY, processed: 0, reason: 'rate_limited', retryAfterSec: 3600, attachments: [] }] })
    const { go } = setup([mailbox()], [page([message('m1', 'Faktura 1')])])
    await go()
    expect(saveReadPosition).not.toHaveBeenCalled()
    expect(waitsRecorded()[0][1]).toMatchObject({ nextReadAt: NOW + 3_600_000 })
  })

  it('waits when the quota cannot be read', async () => {
    vi.mocked(inboxQuotaLeft).mockResolvedValue(null)
    const { go } = setup([mailbox()], [page([message('m1', 'Faktura 1')])])
    await go()
    expect(fileMail).not.toHaveBeenCalled()
    expect(waitsRecorded()).toHaveLength(1)
  })

  it('reads no quota for an answer with nothing to file', async () => {
    const { go } = setup([mailbox()], [page([message('m1', 'Lunch?')])])
    await go()
    expect(inboxQuotaLeft).not.toHaveBeenCalled()
  })

  it('stores the cursor even when the acknowledgement fails: the copies expire by themselves', async () => {
    const { go } = setup([mailbox()], [page([message('m1', 'Faktura 1')], 'c-2')], { ackStatus: 502 })
    const summary = await go()
    expect(summary.acknowledged).toBe(0)
    expect(saveReadPosition).toHaveBeenCalled()
  })
})

describe('Connect refusals', () => {
  it('RECONNECT_REQUIRED: refreshes the token once and asks again', async () => {
    accessToken.mockResolvedValueOnce('ya29.first').mockResolvedValueOnce('ya29.fresh')
    const { connect, go } = setup([mailbox()], [refusal(401, 'CONNECTOR_MAIL_RECONNECT_REQUIRED'), page([message('m1', 'Faktura 1')])])
    await go()
    expect(accessToken).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ id: MAILBOX_A }), { refresh: true })
    expect(connect.messages[1].headers['X-Connector-Upstream-Authorization']).toBe('Bearer ya29.fresh')
    expect(fileMail).toHaveBeenCalledTimes(1)
  })

  it('RECONNECT_REQUIRED again with a fresh token: the reader pauses the mailbox in its own state, never the shared status', async () => {
    accessToken.mockResolvedValueOnce('ya29.first').mockResolvedValueOnce('ya29.fresh')
    const { go } = setup([mailbox()], [refusal(401, 'CONNECTOR_MAIL_RECONNECT_REQUIRED'), refusal(401, 'CONNECTOR_MAIL_RECONNECT_REQUIRED')])
    const summary = await go()
    expect(markNeedsReconsent).not.toHaveBeenCalled()
    expect(failuresRecorded()).toEqual([
      [
        MAILBOX_A,
        {
          code: 'CONNECTOR_MAIL_RECONNECT_REQUIRED',
          now: NOW,
          nextReadAt: NOW + READER_PAUSE_MS,
          failures: {},
          pageFiled: [],
          // Only over the grant this run used: a mailbox connected again meanwhile is left alone.
          onlyForGrant: 'enc-refresh-aaaa',
        },
      ],
    ])
    expect(summary.paused).toBe(1)
  })

  it('RECONNECT_REQUIRED and a refresh Google refuses: nothing more is asked of Connect', async () => {
    accessToken.mockResolvedValueOnce('ya29.first').mockResolvedValueOnce(null)
    const { connect, go } = setup([mailbox()], [refusal(401, 'CONNECTOR_MAIL_RECONNECT_REQUIRED')])
    await go()
    expect(connect.messages).toHaveLength(1)
    expect(failuresRecorded()[0][1].code).toBe(READER_CODES.tokenUnavailable)
  })

  it('MAILBOX_NOT_FOUND: paused in the reader\'s own state, for an hour: the refusal may pass', async () => {
    const { go } = setup([mailbox()], [refusal(404, 'CONNECTOR_MAIL_MAILBOX_NOT_FOUND')])
    await go()
    expect(markNeedsReconsent).not.toHaveBeenCalled()
    expect(failuresRecorded()[0][1]).toMatchObject({ code: 'CONNECTOR_MAIL_MAILBOX_NOT_FOUND', nextReadAt: Date.parse('2026-12-16T13:00:00Z') })
  })

  it('CURSOR_INVALID: catches the mailbox up from a margin before the newest mail it had passed', async () => {
    const { connect, go } = setup(
      [mailbox(MAILBOX_A, { cursor: 'c-old', lastReadAt: '2026-12-10T08:00:00Z', newestFiledAt: '2026-12-05T10:00:00Z' })],
      [refusal(409, 'CONNECTOR_MAIL_CURSOR_INVALID'), page([message('m1', 'Faktura 1')], 'c-new')],
    )
    await go()
    expect(vi.mocked(restartBackfill).mock.calls.map((c) => c[2])).toEqual(['2026-12-03'])
    expect(connect.messages[1].body).toEqual({ mailbox: MAILBOX_A, provider: 'gmail', since: '2026-12-03', limit: PAGE_LIMIT })
    expect(vi.mocked(saveReadPosition).mock.calls[0][2].cursor).toBe('c-new')
    // No more mail waits: the mailbox is caught up again within the run.
    expect(completeBackfill).toHaveBeenCalledTimes(1)
  })

  it('CURSOR_INVALID with no mail passed yet: starts again a margin before the last good read', async () => {
    const { connect, go } = setup(
      [mailbox(MAILBOX_A, { cursor: 'c-old', lastReadAt: '2026-12-10T08:00:00Z' })],
      [refusal(409, 'CONNECTOR_MAIL_CURSOR_INVALID'), page([])],
    )
    await go()
    expect(connect.messages[1].body.since).toBe('2026-12-08')
  })

  it('PROVIDER_RATE_LIMITED: waits out the Retry-After and moves on to the next mailbox', async () => {
    const { connect, go } = setup(
      [mailbox(MAILBOX_A), mailbox(MAILBOX_B)],
      [refusal(429, 'CONNECTOR_MAIL_PROVIDER_RATE_LIMITED', { 'Retry-After': '600' }), page([message('m1', 'Faktura 1')])],
    )
    await go()
    expect(failuresRecorded()[0]).toEqual([
      MAILBOX_A,
      { code: 'CONNECTOR_MAIL_PROVIDER_RATE_LIMITED', now: NOW, nextReadAt: NOW + 600_000, failures: {}, pageFiled: [], onlyForGrant: undefined },
    ])
    expect(connect.messages.map((m) => m.body.mailbox)).toEqual([MAILBOX_A, MAILBOX_B])
    expect(connect.acknowledged).toEqual([['m1']])
  })

  it('RATE_LIMITED on one mailbox (its own budget at Connect): waits it out and reads the next mailbox', async () => {
    const { connect, go } = setup(
      [mailbox(MAILBOX_A), mailbox(MAILBOX_B)],
      [refusal(429, 'CONNECTOR_RATE_LIMITED', { 'Retry-After': '40' }), page([message('m1', 'Faktura 1')])],
    )
    const summary = await go()
    expect(summary.stopped).toBeNull()
    expect(failuresRecorded()[0]).toEqual([
      MAILBOX_A,
      { code: 'CONNECTOR_RATE_LIMITED', now: NOW, nextReadAt: NOW + 40_000, failures: {}, pageFiled: [], onlyForGrant: undefined },
    ])
    expect(connect.messages.map((m) => m.body.mailbox)).toEqual([MAILBOX_A, MAILBOX_B])
    expect(summary.filed).toBe(1)
  })

  it('RATE_LIMITED on a fetch, after its page was answered: that mailbox waits, the run goes on', async () => {
    const { connect, go } = setup([mailbox(MAILBOX_A), mailbox(MAILBOX_B)], [page([message('m1', 'Faktura 1')]), page([])], {
      fetchSteps: [refusal(429, 'CONNECTOR_RATE_LIMITED', { 'Retry-After': '30' })],
    })
    const summary = await go()
    expect(summary.stopped).toBeNull()
    expect(failuresRecorded()[0][1]).toMatchObject({ code: 'CONNECTOR_RATE_LIMITED', nextReadAt: NOW + 30_000 })
    expect(connect.messages.map((m) => m.body.mailbox)).toEqual([MAILBOX_A, MAILBOX_B])
  })

  it('RATE_LIMITED on mailbox after mailbox, with nothing answered between: the key\'s limit, so the run stops', async () => {
    const MAILBOX_C = '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c'
    const limited = refusal(429, 'CONNECTOR_RATE_LIMITED', { 'Retry-After': '20' })
    const { connect, go } = setup(
      [mailbox(MAILBOX_A), mailbox(MAILBOX_B), mailbox(MAILBOX_C)],
      Array.from({ length: KEY_LIMITED_AFTER }, () => limited).concat([page([])]),
    )
    const summary = await go()
    expect(summary.stopped).toBe('CONNECTOR_RATE_LIMITED')
    expect(connect.messages).toHaveLength(KEY_LIMITED_AFTER)
    expect(failuresRecorded().map(([id]) => id)).toEqual([MAILBOX_A, MAILBOX_B])
  })

  it('an answered call between two refusals starts the count again', async () => {
    const MAILBOX_C = '0c0c0c0c-0c0c-4c0c-8c0c-0c0c0c0c0c0c'
    const limited = refusal(429, 'CONNECTOR_RATE_LIMITED', { 'Retry-After': '20' })
    const { connect, go } = setup([mailbox(MAILBOX_A), mailbox(MAILBOX_B), mailbox(MAILBOX_C)], [limited, page([]), limited])
    const summary = await go()
    expect(summary.stopped).toBeNull()
    expect(connect.messages.map((m) => m.body.mailbox)).toEqual([MAILBOX_A, MAILBOX_B, MAILBOX_C])
  })

  it('503 UPSTREAM_DISABLED: the family is off, so the run stops, records nothing and says so once', async () => {
    const { connect, go } = setup(
      [mailbox(MAILBOX_A), mailbox(MAILBOX_B)],
      [refusal(503, 'CONNECTOR_UPSTREAM_DISABLED'), page([message('m1', 'Faktura 1')])],
    )
    const summary = await go()
    expect(summary.stopped).toBe('CONNECTOR_UPSTREAM_DISABLED')
    expect(connect.messages).toHaveLength(1)
    expect(connect.acknowledged).toEqual([])
    expect(claimMailbox).toHaveBeenCalledTimes(1)
    expect(releaseMailbox).toHaveBeenCalledTimes(1)
    expect(recordReadFailure).not.toHaveBeenCalled()
    expect(recordReadWait).not.toHaveBeenCalled()
    expect(vi.mocked(log.info).mock.calls.filter((c) => String(c[0]).includes('stopped for this run'))).toHaveLength(1)
  })

  it('PROVIDER_ERROR: records the failure and leaves the cursor for the next run', async () => {
    const { go } = setup([mailbox(MAILBOX_A, { cursor: 'c-1' })], [refusal(502, 'CONNECTOR_MAIL_PROVIDER_ERROR')])
    await go()
    expect(failuresRecorded()[0][1].code).toBe('CONNECTOR_MAIL_PROVIDER_ERROR')
    expect(saveReadPosition).not.toHaveBeenCalled()
    expect(restartBackfill).not.toHaveBeenCalled()
  })

  it('without a token (a grant Google refused, or Google down) reads nothing from Connect', async () => {
    accessToken.mockResolvedValue(null)
    const { connect, go } = setup([mailbox()], [page([message('m1', 'Faktura 1')])])
    await go()
    expect(connect.fetch).not.toHaveBeenCalled()
    expect(failuresRecorded()[0][1].code).toBe(READER_CODES.tokenUnavailable)
  })
})

describe('the lease', () => {
  it('leaves a mailbox another run holds alone', async () => {
    vi.mocked(claimMailbox).mockResolvedValueOnce(null)
    const { connect, go } = setup([mailbox()], [page([message('m1', 'Faktura 1')])])
    const summary = await go()
    expect(summary.held).toBe(1)
    expect(accessToken).not.toHaveBeenCalled()
    expect(connect.fetch).not.toHaveBeenCalled()
    expect(releaseMailbox).not.toHaveBeenCalled()
  })

  it('gives the mailbox back after the read, and a failed read costs the other mailboxes nothing', async () => {
    vi.mocked(saveReadPosition).mockRejectedValueOnce(new Error('db down'))
    const { connect, go } = setup([mailbox(MAILBOX_A), mailbox(MAILBOX_B)], [page([message('m1', 'Faktura 1')]), page([])])
    const summary = await go()
    expect(summary.errors).toBe(1)
    expect(releaseMailbox).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: MAILBOX_A }), LEASE)
    expect(connect.messages.map((m) => m.body.mailbox)).toEqual([MAILBOX_A, MAILBOX_B])
  })

  it('a claim that fails on the database costs the other mailboxes nothing', async () => {
    vi.mocked(claimMailbox).mockRejectedValueOnce(new Error('db down'))
    const { connect, go } = setup([mailbox(MAILBOX_A), mailbox(MAILBOX_B)], [page([])])
    const summary = await go()
    expect(summary.errors).toBe(1)
    expect(releaseMailbox).toHaveBeenCalledTimes(1)
    expect(connect.messages.map((m) => m.body.mailbox)).toEqual([MAILBOX_B])
  })
})

describe('push and its fallback', () => {
  const HOUR = 60 * 60 * 1000
  const FALLBACK = { intervalMs: HOUR, pushSeenWithinMs: 6 * HOUR }
  const iso = (ms: number) => new Date(ms).toISOString()
  /** A mailbox whose announcements demonstrably arrive and which was read 20 minutes ago. */
  const pushed = (id: string, over: Partial<ReadableMailbox> = {}) =>
    mailbox(id, {
      watchExpiresAt: iso(NOW + 5 * 24 * HOUR),
      lastPushAt: iso(NOW - 10 * 60_000),
      pushPendingAt: null,
      lastReadAt: iso(NOW - 20 * 60_000),
      lastAttemptAt: iso(NOW - 20 * 60_000),
      ...over,
    })

  it('reads only the mailboxes a push names, and its claims clear the push marks they cover', async () => {
    const { connect, go } = setup([mailbox(MAILBOX_A), mailbox(MAILBOX_B)], [page([])])
    const summary = await go({ mailboxIds: new Set([MAILBOX_B]), push: true })
    expect(summary.mailboxes).toBe(1)
    expect(connect.messages.map((m) => m.body.mailbox)).toEqual([MAILBOX_B])
    expect(claimMailbox).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: MAILBOX_B }), NOW, { clearPushMark: true, catchUpDue: false })
    // A push reads no push column itself: the columns read are the ones the cron always read.
    expect(listReadableMailboxes).toHaveBeenCalledWith(expect.anything(), COMPANY)
  })

  it('with push off, a claim writes no push column', async () => {
    const { go } = setup([mailbox(MAILBOX_A)], [page([])])
    await go()
    expect(claimMailbox).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: MAILBOX_A }), NOW, { clearPushMark: false, catchUpDue: false })
  })

  it('with push on, the cron leaves a mailbox to its announcements only while they arrive', async () => {
    const { connect, go } = setup([pushed(MAILBOX_A), mailbox(MAILBOX_B, { watchExpiresAt: null })], [page([])])
    const summary = await go({ push: true, pushFallback: FALLBACK })
    expect(listReadableMailboxes).toHaveBeenCalledWith(expect.anything(), COMPANY, { withWatch: true })
    expect(summary.watched).toBe(1)
    expect(connect.messages.map((m) => m.body.mailbox)).toEqual([MAILBOX_B])
  })

  it('reads a watched mailbox every run again when no announcement came for six hours (a wrong audience, a broken subscription)', async () => {
    const { connect, go } = setup([pushed(MAILBOX_A, { lastPushAt: iso(NOW - 6 * HOUR - 1) }), pushed(MAILBOX_B, { lastPushAt: null })], [page([]), page([])])
    const summary = await go({ push: true, pushFallback: FALLBACK })
    expect(summary.watched).toBe(0)
    expect(connect.messages).toHaveLength(2)
  })

  it('reads a watched mailbox when an announcement waits uncovered, its last read did not end well, its last good read is an hour old, or its watch has ended', async () => {
    const pending = pushed(MAILBOX_A, { pushPendingAt: iso(NOW - 5 * 60_000) })
    // The claim of the read an announcement started had cleared the mark: Connect refused it, or it failed or was cut short.
    const putOff = pushed('ffffffff-ffff-4fff-8fff-ffffffffffff', { nextReadAt: iso(NOW - 60_000) })
    const failed = pushed('ffffffff-ffff-4fff-8fff-fffffffffff1', { lastAttemptAt: iso(NOW - 5 * 60_000) })
    const stale = pushed(MAILBOX_B, { lastAttemptAt: iso(NOW - HOUR - 1), lastReadAt: iso(NOW - HOUR - 1) })
    const ended = pushed('dddddddd-dddd-4ddd-8ddd-dddddddddddd', { watchExpiresAt: iso(NOW - 1) })
    const neverRead = pushed('eeeeeeee-eeee-4eee-8eee-eeeeeeeeeee1', { lastReadAt: null })
    const { connect, go } = setup([pending, putOff, failed, stale, ended, neverRead], () => page([]))
    const summary = await go({ push: true, pushFallback: FALLBACK })
    expect(summary.watched).toBe(0)
    expect(connect.messages).toHaveLength(6)
  })

  it('leftToPush asks for every condition at once', () => {
    const base = {
      watchExpiresAt: iso(NOW + HOUR),
      lastPushAt: iso(NOW - HOUR),
      pushPendingAt: null,
      nextReadAt: null,
      lastAttemptAt: iso(NOW - 70_000),
      lastReadAt: iso(NOW - 60_000),
    }
    expect(leftToPush(base, FALLBACK, NOW)).toBe(true)
    expect(leftToPush({ ...base, watchExpiresAt: null }, FALLBACK, NOW)).toBe(false)
    expect(leftToPush({ ...base, lastPushAt: iso(NOW - 7 * HOUR) }, FALLBACK, NOW)).toBe(false)
    expect(leftToPush({ ...base, pushPendingAt: iso(NOW) }, FALLBACK, NOW)).toBe(false)
    expect(leftToPush({ ...base, nextReadAt: iso(NOW - 60_000) }, FALLBACK, NOW)).toBe(false)
    expect(leftToPush({ ...base, lastAttemptAt: iso(NOW - 50_000) }, FALLBACK, NOW)).toBe(false)
    expect(leftToPush({ ...base, lastAttemptAt: iso(NOW - 2 * HOUR), lastReadAt: iso(NOW - 2 * HOUR) }, FALLBACK, NOW)).toBe(false)
  })

  it('leftToPush does not take the watch announcing its own start as proof that pushes arrive', () => {
    // Gmail announces a new watch at once: a push a second after the watch began proves nothing.
    const startedAt = NOW - 30 * 60_000
    const watchExpiresAt = iso(startedAt + GMAIL_WATCH_LIFETIME_MS)
    const readAt = iso(NOW - 60_000)
    const onlyItsStart = { watchExpiresAt, lastPushAt: iso(startedAt + 1_000), pushPendingAt: null, nextReadAt: null, lastAttemptAt: readAt, lastReadAt: readAt }
    expect(leftToPush(onlyItsStart, FALLBACK, NOW)).toBe(false)
    const realMail = { ...onlyItsStart, lastPushAt: iso(startedAt + 2 * 60_000) }
    expect(leftToPush(realMail, FALLBACK, NOW)).toBe(true)
  })

  it('with push off reads every mailbox every run, watch or not', async () => {
    const { connect, go } = setup([pushed(MAILBOX_A)], [page([])])
    const summary = await go({ pushFallback: null })
    expect(summary.watched).toBe(0)
    expect(connect.messages).toHaveLength(1)
    expect(listReadableMailboxes).toHaveBeenCalledWith(expect.anything(), COMPANY)
  })
})

describe('bounds', () => {
  it('lists at most MAX_LISTED_PER_MAILBOX messages of one mailbox per run, in pages of PAGE_LIMIT', async () => {
    const pages = Array.from({ length: 10 }, (_, p) =>
      page(
        Array.from({ length: PAGE_LIMIT }, (_, i) => message(`p${p}m${i}`, 'Hej')),
        `c-${p + 2}`,
        true,
      ),
    )
    const { connect, go } = setup([mailbox()], pages)
    const summary = await go()
    expect(summary.listed).toBe(MAX_LISTED_PER_MAILBOX)
    expect(connect.messages).toHaveLength(MAX_LISTED_PER_MAILBOX / PAGE_LIMIT)
    expect(connect.messages.every((m) => m.body.limit === PAGE_LIMIT)).toBe(true)
  })

  it('stops asking a mailbox that keeps answering empty pages with more to come', async () => {
    const empty = Array.from({ length: 20 }, (_, p) => page([], `c-${p + 2}`, true))
    const { connect, go } = setup([mailbox()], empty)
    await go()
    expect(connect.messages.length).toBe(MAX_LISTED_PER_MAILBOX / PAGE_LIMIT + 2)
  })

  it('begins no mailbox without the time to file from it: not tried, it goes first in the next run', async () => {
    const { connect, go } = setup([mailbox()], [page([message('m1', 'Faktura 1')])])
    await go({ deadlineAt: NOW + MAILBOX_ROOM_MS - 1 })
    expect(claimMailbox).not.toHaveBeenCalled()
    expect(connect.fetch).not.toHaveBeenCalled()
    expect((await go({ deadlineAt: NOW + MAILBOX_ROOM_MS })).filed).toBe(1)
  })

  it('leaves a mailbox inside its wait for later', async () => {
    const { connect, go } = setup([mailbox(MAILBOX_A, { nextReadAt: '2026-12-16T12:10:00Z' })], [page([message('m1', 'Faktura 1')])])
    const summary = await go()
    expect(summary.waiting).toBe(1)
    expect(claimMailbox).not.toHaveBeenCalled()
    expect(connect.fetch).not.toHaveBeenCalled()
  })

  it('reads the mailbox tried longest ago first, so a stuck one never goes first every run', async () => {
    const { connect, go } = setup(
      [
        mailbox(MAILBOX_A, { cursor: 'c-a', lastReadAt: '2026-12-01T09:00:00Z', lastAttemptAt: '2026-12-16T11:45:00Z' }),
        mailbox(MAILBOX_B, { cursor: 'c-b', lastReadAt: '2026-12-16T09:00:00Z', lastAttemptAt: '2026-12-16T11:30:00Z' }),
      ],
      [page([]), page([])],
    )
    await go()
    expect(connect.messages.map((m) => m.body.mailbox)).toEqual([MAILBOX_B, MAILBOX_A])
  })

  it('skips a company without an owner to file as', async () => {
    vi.mocked(companyOwnerId).mockResolvedValueOnce(null)
    const { connect, go } = setup([mailbox()], [page([message('m1', 'Faktura 1')])])
    const summary = await go()
    expect(summary.companies).toBe(0)
    expect(connect.fetch).not.toHaveBeenCalled()
  })
})

describe('the catch-up from the oldest open fiscal year', () => {
  const NEW_MAIL_SINCE = addDaysIso(todayIsoStockholm(new Date(NOW)), -NEW_MAIL_DAYS)
  const fresh = (over: Partial<ReadableMailbox> = {}) => mailbox(MAILBOX_A, { backfillFrom: null, backfillCompletedAt: null, ...over })
  /** Mailboxes whose catch-up is under way. */
  const running = (count: number, over: Partial<ReadableMailbox> = {}) =>
    Array.from({ length: count }, (_, i) =>
      mailbox(`aaaaaaaa-aaaa-4aaa-8aaa-${String(i).padStart(12, '0')}`, { cursor: 'c-mid', backfillFrom: '2026-01-01', backfillCompletedAt: null, ...over }),
    )

  it('reads a new mailbox from the first day of the oldest open fiscal year, not a month back', async () => {
    const { connect, go } = setup([fresh()], [page([message('m1', 'Faktura 1')], 'c-2')])
    await go()
    expect(oldestOpenFiscalYearStart).toHaveBeenCalledWith(expect.anything(), COMPANY)
    expect(vi.mocked(startBackfill).mock.calls[0][2]).toBe('2026-01-01')
    expect(connect.messages[0].body).toEqual({ mailbox: MAILBOX_A, provider: 'gmail', since: '2026-01-01', limit: PAGE_LIMIT })
    // Connect said no more mail waits: the catch-up is done.
    expect(completeBackfill).toHaveBeenCalledTimes(1)
  })

  it('takes a mailbox read before the catch-up existed back to the fiscal year once, letting its cursor go', async () => {
    const { connect, go } = setup([fresh({ cursor: 'c-old', lastReadAt: '2026-12-10T08:00:00Z' })], [page([], 'c-2')])
    await go()
    expect(startBackfill).toHaveBeenCalledTimes(1)
    expect(connect.messages[0].body).toEqual({ mailbox: MAILBOX_A, provider: 'gmail', since: '2026-01-01', limit: PAGE_LIMIT })
  })

  it('keeps reading a catch-up in progress from its cursor, after the new mail, and is done only where no more mail waits', async () => {
    const { connect, go } = setup([fresh({ cursor: 'c-mid', backfillFrom: '2026-01-01' })], [page([], 'n-1', true), page([], 'c-last')])
    await go()
    expect(startBackfill).not.toHaveBeenCalled()
    expect(connect.messages.map((m) => m.body.cursor)).toEqual([undefined, 'c-mid'])
    expect(completeBackfill).toHaveBeenCalledTimes(1)
  })

  it('reads the newest mail first from a listing of its own, which never moves the catch-up', async () => {
    const { connect, go } = setup([fresh({ cursor: 'c-mid', backfillFrom: '2026-01-01' })], [page([], 'n-1', true), page([], 'c-next', true)])
    await go()
    expect(connect.messages[0].body).toEqual({ mailbox: MAILBOX_A, provider: 'gmail', since: NEW_MAIL_SINCE, limit: NEW_MAIL_LISTED })
    // One page of each: the new mail's own cursor is never followed, nor stored.
    expect(connect.messages).toHaveLength(2)
    expect(connect.messages[1].body).toEqual({ mailbox: MAILBOX_A, provider: 'gmail', cursor: 'c-mid', limit: CATCH_UP_LISTED_PER_RUN })
    expect(saveNewMailRead).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: MAILBOX_A }), { now: NOW, failures: {} })
    expect(vi.mocked(saveReadPosition).mock.calls.map((c) => c[2].cursor)).toEqual(['c-next'])
  })

  it('files the new mail before the catch-up, and leaves the catch-up to the next run when the new mail took the mailbox\'s calls', async () => {
    const { connect, go } = setup([fresh({ cursor: 'c-mid', backfillFrom: '2026-01-01' })], [page([message('m-new', 'Faktura 9')], 'n-1')])
    await go()
    expect(fileMail.mock.calls.map((c) => c[1].dedupeKey)).toEqual(['m-new'])
    expect(connect.messages).toHaveLength(1)
    expect(saveReadPosition).not.toHaveBeenCalled()
    expect(saveNewMailRead).toHaveBeenCalledTimes(1)
  })

  it('a failing new mail read keeps the catch-up\'s held answer and the catch-up waits', async () => {
    const held = { failures: { 'm-old': 1 }, pageFiled: ['m-older'] }
    const { connect, go } = setup([fresh({ cursor: 'c-mid', backfillFrom: '2026-01-01', ...held })], [refusal(502, 'CONNECTOR_UPSTREAM_ERROR')])
    await go()
    expect(connect.messages).toHaveLength(1)
    expect(failuresRecorded()[0][1]).toMatchObject(held)
  })

  it('reads the new mail of a mailbox on push before its catch-up too: its claim has cleared the mark of an announcement nobody else reads', async () => {
    const pushedFresh = fresh({
      cursor: 'c-mid',
      backfillFrom: '2026-01-01',
      watchExpiresAt: new Date(NOW + 3_600_000).toISOString(),
      lastPushAt: new Date(NOW - 3_600_000).toISOString(),
      pushPendingAt: null,
      lastAttemptAt: new Date(NOW - 70_000).toISOString(),
      lastReadAt: new Date(NOW - 60_000).toISOString(),
    })
    // Announced after the run had listed the mailbox.
    const { connect, go } = setup([pushedFresh], [page([message('m-new', 'Faktura 9')], 'n-1', true), page([], 'n-1', true), page([], 'c-next', true)])
    const cron = { push: true, pushFallback: { intervalMs: 3_600_000, pushSeenWithinMs: 21_600_000 } }
    await go(cron)
    expect(vi.mocked(claimMailbox).mock.calls[0][3]).toMatchObject({ clearPushMark: true })
    expect(fileMail.mock.calls.map((c) => c[1].dedupeKey)).toEqual(['m-new'])
    await go(cron)
    expect(connect.messages.map((m) => m.body.since ?? m.body.cursor)).toEqual([NEW_MAIL_SINCE, NEW_MAIL_SINCE, 'c-mid'])
  })

  it(`begins a catch-up only while fewer than ${MAX_CATCH_UPS} are under way, and never on a push`, async () => {
    const due = mailbox(MAILBOX_B, { backfillFrom: null, backfillCompletedAt: null, cursor: 'c-own' })
    const { connect, go } = setup([...running(MAX_CATCH_UPS), due], () => page([], 'c-next', true))
    await go()
    expect(startBackfill).not.toHaveBeenCalled()
    // The one not begun reads on meanwhile: its new mail, then a page from where it was.
    const waiting = [
      { mailbox: MAILBOX_B, provider: 'gmail', since: NEW_MAIL_SINCE, limit: NEW_MAIL_LISTED },
      { mailbox: MAILBOX_B, provider: 'gmail', cursor: 'c-own', limit: CATCH_UP_LISTED_PER_RUN },
    ]
    expect(connect.messages.slice(-2).map((m) => m.body)).toEqual(waiting)
    // It is claimed only while it still waits: another run may have begun its catch-up since it was listed.
    expect(vi.mocked(claimMailbox).mock.calls.map((c) => c[3]?.catchUpDue)).toEqual([...running(MAX_CATCH_UPS).map(() => false), true])

    vi.mocked(startBackfill).mockClear()
    const again = setup([mailbox(MAILBOX_B, { backfillFrom: null, backfillCompletedAt: null, cursor: 'c-own' })], [page([])])
    await again.go({ mailboxIds: new Set([MAILBOX_B]) })
    expect(startBackfill).not.toHaveBeenCalled()
    expect(again.connect.messages.map((m) => m.body)).toEqual(waiting)
  })

  it('begins no more catch-ups than there are places free, however many are due', async () => {
    const due = [fresh(), mailbox(MAILBOX_B, { backfillFrom: null, backfillCompletedAt: null })]
    await setup([...due, ...running(MAX_CATCH_UPS - 1)], () => page([], 'c-next', true)).go()
    expect(vi.mocked(startBackfill).mock.calls.map((c) => c[1].id)).toEqual([MAILBOX_A])
  })

  it(`moves at most ${MAX_CATCH_UPS} catch-ups in a run, and the page of a mailbox that waits its turn is none of them`, async () => {
    // One more under way than there are places: it came back from a pause.
    const { connect, go } = setup([fresh({ cursor: 'c-own' }), ...running(MAX_CATCH_UPS + 1)], () => page([], 'c-next', true))
    await go()
    expect(connect.messages.map((m) => m.body.cursor).filter(Boolean)).toEqual(['c-own', ...running(MAX_CATCH_UPS).map(() => 'c-mid')])
    // The one left over has its new mail read all the same.
    expect(connect.messages.filter((m) => m.body.since === NEW_MAIL_SINCE)).toHaveLength(MAX_CATCH_UPS + 2)
  })

  it('leaves a mailbox to the run that began its catch-up meanwhile', async () => {
    vi.mocked(startBackfill).mockResolvedValue(false)
    const { connect, go } = setup([fresh({ cursor: 'c-own' })], [])
    await go()
    expect(connect.messages).toEqual([])
    expect(saveReadPosition).not.toHaveBeenCalled()
  })

  it('waits for its turn as a mailbox that reads on: a page a run from a month back, leaving the new mail its share, and no catch-up when its cursor is gone', async () => {
    // Connected while ten others are caught up. The new mail pass has read it, and its own stream has not.
    const { connect, go, row } = follow(mailbox(MAILBOX_B, { backfillFrom: null, backfillCompletedAt: null, lastReadAt: '2026-12-16T11:45:00Z' }), (body) => {
      if (body.since === NEW_MAIL_SINCE) return page([], 'n-1', true)
      if (body.cursor === 'c-gone') return refusal(409, 'CONNECTOR_MAIL_CURSOR_INVALID')
      return page([message(body.cursor ? 'm-2' : 'm-1', 'Faktura 1')], body.cursor ? 'c-gone' : 'c-1', true)
    })
    const push = { mailboxIds: new Set([MAILBOX_B]) }
    await go(push)
    vi.mocked(inboxQuotaLeft).mockResolvedValueOnce({ minute: 30, day: DAY_QUOTA_RESERVE + NEW_MAIL_DAY_RESERVE })
    await go(push) // The day has room for new mail only.
    expect(waitsRecorded()).toEqual([[MAILBOX_B, { nextReadAt: null, failures: {}, pageFiled: [] }]])
    await go(push)
    await go(push)
    expect(connect.messages.map((m) => m.body.cursor ?? m.body.since).filter((at) => at !== NEW_MAIL_SINCE)).toEqual(['2026-11-16', 'c-1', 'c-1', 'c-gone', '2026-12-13'])
    expect(restartBackfill).not.toHaveBeenCalled()
    expect(row()).toMatchObject({ backfillFrom: null, backfillCompletedAt: null })
  })

  it('begins a catch-up beside paused ones: a mailbox that waits moves nothing, so it takes no other mailbox\'s turn', async () => {
    const beside = (waitMs: number) => {
      const waiting = running(MAX_CATCH_UPS, { nextReadAt: new Date(NOW + waitMs).toISOString() })
      return setup([...waiting, mailbox(MAILBOX_B, { backfillFrom: null, backfillCompletedAt: null })], [page([])])
    }
    // Ten that wait out a minute's rate limit are still under way.
    expect((await beside(60_000).go()).waiting).toBe(MAX_CATCH_UPS)
    expect(startBackfill).not.toHaveBeenCalled()
    expect((await beside(READER_PAUSE_MS).go()).waiting).toBe(MAX_CATCH_UPS)
    expect(vi.mocked(startBackfill).mock.calls.map((c) => c[1].id)).toEqual([MAILBOX_B])
  })

  it('is not done while the answer says more mail waits, and moves one page a run', async () => {
    const pages = Array.from({ length: 6 }, (_, i) => page([], `c-${i}`, true))
    const { connect, go } = setup([fresh({ cursor: 'c-mid', backfillFrom: '2026-01-01' })], pages)
    await go()
    expect(completeBackfill).not.toHaveBeenCalled()
    expect(connect.messages.map((m) => m.body.cursor)).toEqual([undefined, 'c-mid'])
  })

  it('starts a catch-up again from its own first day when Connect refuses the cursor', async () => {
    const { connect, go } = setup(
      [fresh({ cursor: 'c-mid', backfillFrom: '2026-01-01', newestFiledAt: '2026-12-05T10:00:00Z' })],
      [page([], 'n-1'), refusal(409, 'CONNECTOR_MAIL_CURSOR_INVALID'), page([], 'c-new')],
    )
    await go()
    expect(connect.messages[2].body.since).toBe('2026-01-01')
  })

  /**
   * One mailbox from run to run: what a run writes of its row (mail-reader-state.ts) is what the next one reads,
   * and a mail once filed is handled, so a case can follow it through a day.
   */
  function follow(start: ReadableMailbox, steps: (body: Record<string, unknown>) => Step, opts: { now?: () => number } & FetchScript = {}) {
    let row = start
    const set = (over: Partial<ReadableMailbox>) => {
      row = { ...row, ...over }
    }
    const at = (ms: number | null) => (ms === null ? null : new Date(ms).toISOString())
    const run = setup([], steps, opts)
    vi.mocked(listReadableMailboxes).mockImplementation(async () => [row])
    const filed = new Set<string>()
    fileMail.mockImplementation(async (_mail: unknown, { dedupeKey }: { dedupeKey: string }) => {
      filed.add(dedupeKey)
      return { handedBack: false, filings: [{ companyId: COMPANY, processed: 1, attachments: [] }] }
    })
    vi.mocked(handledMessageIds).mockImplementation(async (_service, _companyId, ids) => new Set(ids.filter((id) => filed.has(id))))
    vi.mocked(recordArrival).mockImplementation(async (_service, { sourceRef }) => {
      filed.add(sourceRef)
      return { arrival: {} as never, created: true }
    })
    vi.mocked(saveNewMailRead).mockImplementation(async (_service, _connection, { now: readAt, ...rest }) => set({ lastReadAt: at(readAt), nextReadAt: null, ...rest }))
    vi.mocked(saveReadPosition).mockImplementation(async (_service, _connection, { now: readAt, ...rest }) =>
      set({ lastReadAt: at(readAt), nextReadAt: null, pageFiled: [], ...rest }),
    )
    vi.mocked(recordReadWait).mockImplementation(async (_service, _connection, { nextReadAt, ...rest }) => set({ nextReadAt: at(nextReadAt), ...rest }))
    vi.mocked(recordReadFailure).mockImplementation(async (_service, _connection, { code: _code, now: _now, onlyForGrant: _grant, nextReadAt, ...rest }) =>
      set({ nextReadAt: at(nextReadAt), ...rest }),
    )
    vi.mocked(restartBackfill).mockImplementation(async (_service, _connection, from) => set({ cursor: null, backfillFrom: from, backfillCompletedAt: null }))
    vi.mocked(completeBackfill).mockImplementation(async (_service, _connection, doneAt) => set({ backfillCompletedAt: at(doneAt) }))
    return { ...run, filed, row: () => row }
  }

  it('files the mail that comes during a catch-up the same day, and leaves the catch-up the rest of the day in the evening', async () => {
    // A Stockholm day with a run every quarter, every page of the catch-up full of invoices, and one new invoice at five.
    const midnight = Date.parse('2026-12-15T23:00:00Z')
    const hours = (n: number) => midnight + n * 3_600_000
    const allDay = { downloadExpiresAt: new Date(hours(25)).toISOString() }
    let now = midnight
    const { go, filed } = follow(
      fresh({ cursor: 'c-0', backfillFrom: '2026-01-01' }),
      (body) => {
        if (body.since) return page(now < hours(17) ? [] : [message('m-new', 'Faktura 9', undefined, allDay)], 'n-1', true)
        const n = Number(String(body.cursor).slice(2))
        return page(Array.from({ length: 10 }, (_, i) => message(`old-${n}-${i}`, 'Faktura 1', undefined, allDay)), `c-${n + 1}`, true)
      },
      { now: () => now },
    )
    vi.mocked(inboxQuotaLeft).mockImplementation(async () => ({ minute: 30, day: 500 - filed.size }))
    for (; now < hours(18); now += 15 * 60_000) await go()
    expect(filed).toContain('m-new')
    // The catch-up filed its own share of the working day, and left the rest.
    expect(filed.size).toBe(500 - DAY_QUOTA_RESERVE - NEW_MAIL_DAY_RESERVE + 1)
    // From six, Stockholm time, it goes on.
    await go()
    expect(filed.size).toBeGreaterThan(500 - DAY_QUOTA_RESERVE - NEW_MAIL_DAY_RESERVE + 1)
    for (now += 15 * 60_000; now < hours(24); now += 15 * 60_000) await go()
    expect(filed.size).toBe(500 - DAY_QUOTA_RESERVE)
  })

  it("waits alone when its share of the day runs out: the company's other mailbox is read", async () => {
    // Two of the company's mailboxes catch up, and one mail is left of their share.
    const MAILBOX_C = 'cccccccc-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    const behind = { backfillFrom: '2026-01-01', backfillCompletedAt: null }
    vi.mocked(inboxQuotaLeft).mockImplementation(async () => ({
      minute: 30,
      day: DAY_QUOTA_RESERVE + NEW_MAIL_DAY_RESERVE + 1 - fileMail.mock.calls.length,
    }))
    const { go } = setup(
      [mailbox(MAILBOX_A, { cursor: 'c-a', ...behind }), mailbox(MAILBOX_C, { cursor: 'c-c', ...behind }), mailbox(MAILBOX_B, { cursor: 'c-b' })],
      (body) =>
        body.since
          ? page([], 'n-1', true)
          : page([message(`${body.cursor}-1`, 'Faktura 1'), ...(body.cursor === 'c-b' ? [] : [message(`${body.cursor}-2`, 'Faktura 2')])], 'next', body.cursor !== 'c-b'),
    )
    await go()
    expect(fileMail.mock.calls.map((c) => c[1].dedupeKey)).toEqual(['c-a-1', 'c-b-1'])
    // Free to be read at the next run, or the next announcement.
    expect(waitsRecorded()).toEqual([
      [MAILBOX_A, { nextReadAt: null, failures: {}, pageFiled: ['c-a-1'] }],
      [MAILBOX_C, { nextReadAt: null, failures: {}, pageFiled: [] }],
    ])
  })

  it('takes no turn and holds no place while its day has no room for it, or cannot be read: another company\'s begins', async () => {
    const [UNREAD, OTHER] = ['dddddddd-dddd-4ddd-8ddd-dddddddddddd', 'ffffffff-ffff-4fff-8fff-ffffffffffff']
    const held = running(MAX_CATCH_UPS)
    const { connect, go } = setup([], () => page([], 'n-1', true))
    vi.mocked(listReadableMailboxes).mockImplementation(async (_service, companyId) =>
      companyId === COMPANY ? held.slice(1) : companyId === UNREAD ? held.slice(0, 1) : [mailbox(MAILBOX_B, { backfillFrom: null, backfillCompletedAt: null })],
    )
    vi.mocked(inboxQuotaLeft).mockImplementation(async (_service, companyId) =>
      companyId === UNREAD ? null : { minute: 30, day: companyId === COMPANY ? DAY_QUOTA_RESERVE + NEW_MAIL_DAY_RESERVE : 500 },
    )
    await go({ companyIds: [COMPANY, UNREAD, OTHER] })
    // Of each mailbox without room, its new mail only.
    expect(connect.messages.filter((m) => m.body.cursor)).toEqual([])
    expect(connect.messages.map((m) => m.body.since)).toEqual([...held.map(() => NEW_MAIL_SINCE), '2026-01-01'])
    expect(startBackfill).toHaveBeenCalledTimes(1)
    // The day is read once a company.
    expect(inboxQuotaLeft).toHaveBeenCalledTimes(3)
  })

  it(`tries a new mail that failed ${MAX_ATTEMPTS} runs on every other run, itself moving in between, and only it gives one up`, async () => {
    // No copy can be made for a while of the two mails that came, and then of one of them.
    const fetchFailures: NonNullable<FetchScript['fetchFailures']> = {}
    for (const id of ['m-late', 'm-bad']) fetchFailures[id] = { code: 'CONNECTOR_MAIL_PROVIDER_ERROR', retryable: true }
    const came = [message('m-late', 'Faktura 8'), message('m-bad', 'Faktura 9')]
    const { connect, go, filed, row } = follow(
      fresh({ cursor: 'c-mid', backfillFrom: '2026-01-01', failures: { 'm-old': 1 }, pageFiled: ['m-older'] }),
      (body) => (body.since ? page(came, 'n-1') : body.cursor === 'c-mid' ? page([message('m-old', 'Faktura 1')], 'c-next', true) : page(came, 'h-1')),
      { fetchFailures },
    )
    for (let run = 0; run < MAX_ATTEMPTS; run += 1) await go()
    // The catch-up's held answer stands as it was, and nothing is given up.
    expect(row()).toMatchObject({ cursor: 'c-mid', failures: { 'm-old': 1, 'm-late': MAX_ATTEMPTS, 'm-bad': MAX_ATTEMPTS }, pageFiled: ['m-older'] })
    expect(connect.messages.filter((m) => m.body.cursor)).toEqual([])
    expect(recordArrival).not.toHaveBeenCalled()

    await go()
    expect(row()).toMatchObject({ cursor: 'c-next', failures: { 'm-late': MAX_ATTEMPTS - 1, 'm-bad': MAX_ATTEMPTS - 1 } })
    delete fetchFailures['m-late']
    await go()
    // Filed two runs after the outage, not when the catch-up is done.
    expect(filed).toContain('m-late')
    expect(row()).toMatchObject({ cursor: 'c-next', failures: { 'm-bad': MAX_ATTEMPTS } })
    expect(recordArrival).not.toHaveBeenCalled()
    await go()
    expect(connect.fetches.map((f) => f.body.ids)).toEqual([...Array.from({ length: MAX_ATTEMPTS }, () => ['m-late', 'm-bad']), ['m-old'], ['m-late', 'm-bad'], ['m-bad']])
    expect(vi.mocked(recordArrival).mock.calls.map((c) => c[1].sourceRef)).toEqual(['m-bad'])
    expect(row()).toMatchObject({ cursor: 'h-1', failures: {} })
  })

  it('tries it on in every run that has other new mail, and does not take that for giving it up', async () => {
    const fetchFailures = { 'm-late': { code: 'CONNECTOR_MAIL_PROVIDER_ERROR' as const, retryable: true } }
    let came = [message('m-next', 'Faktura 9'), message('m-late', 'Faktura 8')]
    const { connect, go, row } = follow(
      fresh({ cursor: 'c-mid', backfillFrom: '2026-01-01', failures: { 'm-late': MAX_ATTEMPTS } }),
      (body) => (body.since ? page(came, 'n-1') : page([], 'c-next', true)),
      { fetchFailures },
    )
    await go()
    expect(row().failures).toEqual({ 'm-late': MAX_ATTEMPTS })
    came = came.slice(1)
    await go()
    await go()
    expect(connect.fetches.map((f) => f.body.ids)).toEqual([['m-next', 'm-late'], ['m-late']])
    expect(connect.messages.filter((m) => m.body.cursor)).toHaveLength(1)
  })

  it('leaves it to the stream in every read until the next scheduled run, however many are announced', async () => {
    const bad = message('m-bad', 'Faktura 9')
    const { connect, go, row } = follow(
      fresh({ cursor: 'c-mid', backfillFrom: '2026-01-01', failures: { 'm-bad': MAX_ATTEMPTS } }),
      (body) => (body.since ? page([bad], 'n-1') : body.cursor === 'c-mid' ? page([], 'c-next', true) : page([bad], 'h-1')),
      { fetchFailures: { 'm-bad': { code: 'CONNECTOR_MAIL_PROVIDER_ERROR', retryable: true } } },
    )
    const announced = { push: true, mailboxIds: new Set([MAILBOX_A]) }
    await go(announced)
    expect(row()).toMatchObject({ cursor: 'c-next', failures: { 'm-bad': MAX_ATTEMPTS } })
    expect(connect.fetches).toHaveLength(0)
    // The stream comes to it, asks for it once more, and gives it up.
    await go(announced)
    expect(connect.fetches).toHaveLength(1)
    expect(vi.mocked(recordArrival).mock.calls.map((c) => c[1].sourceRef)).toEqual(['m-bad'])
    expect(row()).toMatchObject({ cursor: 'h-1', failures: {} })
  })

  it('gives up a new mail that can never be filed at once, and asks for it no more', async () => {
    const { connect, go } = follow(
      fresh({ cursor: 'c-mid', backfillFrom: '2026-01-01' }),
      (body) => (body.since ? page([message('m-huge', 'Faktura 9')], 'n-1') : page([], 'c-next', true)),
      { fetchFailures: { 'm-huge': { code: 'CONNECTOR_MAIL_MESSAGE_TOO_LARGE', retryable: false } } },
    )
    // The hunt met it first, so the mail reads as one the reader has not handled (handledMessageIds).
    vi.mocked(handledMessageIds).mockResolvedValue(new Set())
    await go()
    expect(recordArrival).toHaveBeenCalledTimes(1)
    await go()
    expect(connect.messages.at(-1)?.body.cursor).toBe('c-mid')
    await go()
    expect(connect.fetches).toHaveLength(1)
  })

  it('starts again from where the catch-up began when Gmail no longer has the history since then, and from later each time', async () => {
    // The newest mail the catch-up has passed is from the day it began, 5 December. What came since was read beside it.
    const { connect, go, row } = follow(fresh({ cursor: 'c-last', backfillFrom: '2026-01-01', newestFiledAt: '2026-12-05T10:00:00Z' }), (body) => {
      if (body.cursor === 'c-last') return page([], 'h-1')
      if (body.cursor === 'h-1') return refusal(409, 'CONNECTOR_MAIL_CURSOR_INVALID')
      return page([message('m-new', 'Faktura 9', undefined, { receivedAt: '2026-12-16T09:00:00Z' })], body.since === NEW_MAIL_SINCE ? 'n-1' : 'h-1')
    })
    await go() // The new mail, filed.
    await go() // The catch-up reaches its end.
    expect(row()).toMatchObject({ backfillCompletedAt: expect.any(String), newestFiledAt: '2026-12-05T10:00:00Z' })
    await go() // From the history since it began, which is gone.
    expect(connect.messages.at(-1)?.body.since).toBe('2026-12-03')
    // It has passed the newest mail, though the new mail pass filed it: gone once more, it starts from there.
    await go()
    expect(connect.messages.at(-1)?.body.since).toBe('2026-12-14')
  })

  it('leaves the new mail its share from the page a restart begins with', async () => {
    vi.mocked(inboxQuotaLeft).mockResolvedValue({ minute: 30, day: DAY_QUOTA_RESERVE + NEW_MAIL_DAY_RESERVE })
    const { go } = setup([mailbox(MAILBOX_A, { cursor: 'h-gone' })], [refusal(409, 'CONNECTOR_MAIL_CURSOR_INVALID'), page([message('m-1', 'Faktura 1')], 'c-1', true)])
    await go()
    expect(fileMail).not.toHaveBeenCalled()
    expect(waitsRecorded()).toEqual([[MAILBOX_A, { nextReadAt: null, failures: {}, pageFiled: [] }]])
  })

  it('never moves the mark past now: a restart from an imported mail dated ahead would find nothing', async () => {
    const dated = (id: string, receivedAt: string) => message(id, 'Hej', undefined, { receivedAt })
    const { go } = setup([mailbox(MAILBOX_A, { cursor: 'h-1' })], [page([dated('m-ahead', '2027-03-01T08:00:00Z'), dated('m-1', '2026-12-16T09:00:00Z')], 'h-2')])
    await go()
    expect(vi.mocked(saveReadPosition).mock.calls.map((c) => c[2].newestFiledAt)).toEqual(['2026-12-16T09:00:00Z'])
  })

  it('lets go of the cursor Connect refuses under a catch-up, and goes on from its first day', async () => {
    const { connect, go, row } = follow(fresh({ cursor: 'c-gone', backfillFrom: '2026-01-01', newestFiledAt: '2026-12-05T10:00:00Z' }), (body) =>
      body.cursor === 'c-gone' ? refusal(409, 'CONNECTOR_MAIL_CURSOR_INVALID') : page([message('m-1', 'Faktura 1')], 'c-1', true),
    )
    // The page after the refusal is held, so nothing else stores a position.
    vi.mocked(handledMessageIds).mockResolvedValueOnce(new Set(['m-1']))
    fileMail.mockRejectedValueOnce(new Error('db down'))
    await go()
    expect(connect.messages.map((m) => m.body.since ?? m.body.cursor)).toEqual([NEW_MAIL_SINCE, 'c-gone', '2026-01-01'])
    expect(row()).toMatchObject({ cursor: null, backfillFrom: '2026-01-01', backfillCompletedAt: null })
  })

  it('takes a stored mark ahead of now for none: it starts again from the last good read', async () => {
    const { connect, go } = setup(
      [mailbox(MAILBOX_A, { cursor: 'h-gone', lastReadAt: '2026-12-08T12:00:00Z', newestFiledAt: '2027-06-15T10:00:00Z' })],
      [refusal(409, 'CONNECTOR_MAIL_CURSOR_INVALID'), page([], 'h-1')],
    )
    await go()
    expect(connect.messages.at(-1)?.body.since).toBe('2026-12-06')
    expect(vi.mocked(saveReadPosition).mock.calls.map((c) => c[2].newestFiledAt)).toEqual([null])
  })

  it('begins no catch-up when the fiscal year could not be read, and begins it the next run', async () => {
    vi.mocked(oldestOpenFiscalYearStart).mockRejectedValueOnce(new Error('down'))
    const { connect, go } = setup([fresh()], () => page([], 'n-1', true))
    expect(await go()).toMatchObject({ errors: 1 })
    expect(startBackfill).not.toHaveBeenCalled()
    expect(connect.messages).toEqual([])
    await go()
    expect(startBackfill).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: MAILBOX_A }), '2026-01-01')
  })

  it('reads all that came while a mailbox was away too long for the history, its new mail beside it', async () => {
    // Not read since 5 December: the listing comes newest first, and the minute's quota has room for one mail of its first page.
    vi.mocked(inboxQuotaLeft).mockResolvedValueOnce({ minute: MINUTE_QUOTA_RESERVE + 1, day: 500 })
    const mail = (day: number) => message(`m-${day}`, 'Faktura 9', undefined, { receivedAt: `2026-12-${String(day).padStart(2, '0')}T09:00:00Z` })
    const { connect, go, filed, row } = follow(
      mailbox(MAILBOX_A, { cursor: 'h-gone', lastReadAt: '2026-12-05T12:00:00Z', newestFiledAt: '2026-12-05T10:00:00Z' }),
      (body) => {
        if (body.cursor === 'h-gone') return refusal(409, 'CONNECTOR_MAIL_CURSOR_INVALID')
        if (body.cursor === 'p-2') return page([mail(10), mail(7)], 'h-1')
        return page([mail(16), mail(15)], 'p-2', body.since !== NEW_MAIL_SINCE)
      },
    )
    await go()
    expect(waitsRecorded()[0][1]).toMatchObject({ nextReadAt: null, pageFiled: ['m-16'] })
    for (let run = 0; run < 3; run += 1) await go()
    expect(connect.messages.map((m) => m.body.since ?? m.body.cursor)).toEqual([
      'h-gone', '2026-12-03', // The history is gone, and the page after it held.
      NEW_MAIL_SINCE, // It files what is left of the newest mail, and the catch-up waits for the next run.
      NEW_MAIL_SINCE, '2026-12-03',
      NEW_MAIL_SINCE, 'p-2',
    ])
    expect([...filed]).toEqual(['m-16', 'm-15', 'm-10', 'm-7'])
    expect(row().backfillCompletedAt).not.toBeNull()
  })

  it('leaves a caught-up mailbox to its cursor, and a restart to the margin before the newest mail', async () => {
    const { connect, go } = setup([mailbox(MAILBOX_A)], [page([], 'c-2')])
    await go()
    expect(startBackfill).not.toHaveBeenCalled()
    expect(completeBackfill).not.toHaveBeenCalled()
    expect(connect.messages[0].body.since).toBe('2026-11-16')
  })
})

describe('backfillSince', () => {
  it('starts at the oldest open fiscal year, within eighteen months and at least a month back (Stockholm days)', () => {
    expect(backfillSince('2026-01-01', NOW)).toBe('2026-01-01')
    expect(backfillSince('2025-07-01', NOW)).toBe('2025-07-01')
    // A year left open by mistake does not send the reader years back.
    expect(backfillSince('2020-01-01', NOW)).toBe(readSinceDaysBack(BACKFILL_MAX_DAYS))
    // A year that began this week still reads a month back; no open year reads a month back.
    expect(backfillSince('2026-12-14', NOW)).toBe('2026-11-16')
    expect(backfillSince(null, NOW)).toBe('2026-11-16')
    expect(backfillSince('not a day', NOW)).toBe('2026-11-16')
  })
})

/** The Stockholm day `days` before NOW. */
function readSinceDaysBack(days: number): string {
  const d = new Date(NOW)
  d.setUTCDate(d.getUTCDate() - days)
  return d.toISOString().slice(0, 10)
}

describe('readSince', () => {
  it('starts a first read FIRST_READ_LOOKBACK_DAYS back, and a restart two days before its anchor (Stockholm days)', () => {
    expect(readSince(null, NOW)).toBe('2026-11-16')
    expect(readSince('2026-12-09T23:30:00Z', NOW)).toBe('2026-12-08')
  })
})
