/**
 * The mail reader against a fake Connect (the real typed client, so every
 * request and answer is held to the contract), a fake download, and the
 * Inkorg's services as mocks. Google and Connect are never called.
 */
import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { Logger } from '@/lib/logger'

vi.mock('../mail-reader-state', () => ({
  listReadableMailboxes: vi.fn(),
  claimMailbox: vi.fn(),
  releaseMailbox: vi.fn(),
  saveReadPosition: vi.fn(),
  forgetReadPosition: vi.fn(),
  recordReadFailure: vi.fn(),
  companyOwnerId: vi.fn(),
}))
vi.mock('../connections', () => ({
  getAccessToken: vi.fn(),
  markNeedsReconsent: vi.fn(),
}))
vi.mock('../search-service', () => ({ canonicalOrigin: () => 'https://app.example' }))

import {
  claimMailbox,
  companyOwnerId,
  forgetReadPosition,
  listReadableMailboxes,
  recordReadFailure,
  releaseMailbox,
  saveReadPosition,
  type ReadableMailbox,
} from '../mail-reader-state'
import { markNeedsReconsent } from '../connections'
import {
  MAILBOX_READER_DOOR,
  MAX_LISTED_PER_MAILBOX,
  PAGE_LIMIT,
  READER_CODES,
  readSince,
  runMailReader,
  type MailReaderRun,
} from '../mail-reader'

const NOW = Date.parse('2026-12-16T12:00:00Z')
const COMPANY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const OWNER = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const MAILBOX_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const MAILBOX_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const ADDRESS = 'ekonomi@foretaget.example'
const CONFIG = { baseUrl: 'https://connect.example.se', key: 'gnubok_ck_secret' }
const LEASE = '2026-12-16T12:06:00.000Z'

function mailbox(id: string = MAILBOX_A, over: Partial<ReadableMailbox> = {}): ReadableMailbox {
  return {
    connection: {
      id,
      company_id: COMPANY,
      provider: 'gmail',
      email_address: ADDRESS,
      encrypted_refresh_token: 'enc-refresh',
      encrypted_access_token: null,
      access_token_expires_at: null,
      scope_label: null,
      status: 'active',
    },
    cursor: null,
    lastReadAt: null,
    nextReadAt: null,
    ...over,
  }
}

/** A message whose copy holds `content`, with the size and sha256 Connect would name. */
function message(id: string, subject: string | null, content = `eml of ${id}`, over: Record<string, unknown> = {}) {
  const bytes = new TextEncoder().encode(content)
  return {
    id,
    receivedAt: '2026-12-15T08:30:00Z',
    size: bytes.byteLength,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    downloadUrl: `https://store.example.se/copies/${id}?sig=s`,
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

/** Connect as the reader sees it: `messages` answers from the script, `acknowledge` records the ids. */
function fakeConnect(steps: Step[], ackStatus = 200) {
  const messages: Array<{ body: Record<string, unknown>; headers: Record<string, string> }> = []
  const acknowledged: string[][] = []
  const fetch = vi.fn(async (url: string, init: RequestInit) => {
    const body = JSON.parse(init.body as string) as Record<string, unknown>
    if (url.endsWith('/messages')) {
      messages.push({ body, headers: init.headers as Record<string, string> })
      return json(steps.shift() ?? page([], 'c-end'))
    }
    acknowledged.push(body.ids as string[])
    return json(ackStatus === 200 ? { status: 200, body: { deleted: (body.ids as string[]).length } } : refusal(ackStatus, 'CONNECTOR_UPSTREAM_ERROR'))
  })
  return { fetch, messages, acknowledged }
}

/** The copies behind each message's link; a message missing here downloads as its own content. */
function fakeDownload(overrides: Record<string, string> = {}) {
  return vi.fn(async (url: string) => {
    const id = /copies\/([^?]+)/.exec(url)![1]
    return new Response(overrides[id] ?? `eml of ${id}`, { status: 200 })
  })
}

const log: Logger = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), child: () => log }

const fileMail = vi.fn()
const readEml = vi.fn()
const accessToken = vi.fn()

function setup(boxes: ReadableMailbox[], steps: Step[], opts: { download?: ReturnType<typeof fakeDownload>; ackStatus?: number } = {}) {
  vi.mocked(listReadableMailboxes).mockResolvedValue(boxes)
  const connect = fakeConnect(steps, opts.ackStatus)
  const download = opts.download ?? fakeDownload()
  const go = (over: Partial<MailReaderRun> = {}) =>
    runMailReader(
      {
        service: {} as SupabaseClient,
        companyIds: [COMPANY],
        services: { fileReceivedMail: fileMail, receivedMailFromEml: readEml },
        deadlineAt: NOW + 270_000,
        log,
        ...over,
      },
      {
        now: () => NOW,
        connect: { config: CONFIG, fetch: connect.fetch as unknown as typeof fetch },
        fetch: download as unknown as typeof fetch,
        accessToken,
      },
    )
  return { connect, download, go }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.mocked(companyOwnerId).mockResolvedValue(OWNER)
  vi.mocked(claimMailbox).mockResolvedValue(LEASE)
  vi.mocked(releaseMailbox).mockResolvedValue()
  vi.mocked(saveReadPosition).mockResolvedValue()
  vi.mocked(forgetReadPosition).mockResolvedValue()
  vi.mocked(recordReadFailure).mockResolvedValue()
  vi.mocked(markNeedsReconsent).mockResolvedValue()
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

    expect(download).toHaveBeenCalledTimes(1)
    expect(download.mock.calls[0][0]).toBe(invoice.downloadUrl)
    expect(readEml).toHaveBeenCalledWith(expect.any(ArrayBuffer), 'm1.eml')

    expect(fileMail).toHaveBeenCalledTimes(1)
    const [, input] = fileMail.mock.calls[0]
    expect(input.door).toEqual(MAILBOX_READER_DOOR)
    expect(input.door.arrivalSource).toBe('mailbox')
    expect(input.dedupeKey).toBe('m1')
    expect(input.mail).toMatchObject({ provider: 'gmail', providerRef: 'm1', receivedAt: invoice.receivedAt, text: 'eml of m1' })
    expect(input.targets).toEqual([
      { companyId: COMPANY, userId: OWNER, inboxId: null, tags: [], unknownTagCount: 0, kindHint: null, tagConflict: false },
    ])
    expect(input.mayHandBack()).toBe(true)

    expect(connect.acknowledged).toEqual([['m1', 'm2', 'm3']])
    expect(saveReadPosition).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: MAILBOX_A }), 'c-2', NOW)
    expect(recordReadFailure).not.toHaveBeenCalled()
    expect(summary).toMatchObject({ mailboxes: 1, listed: 3, chosen: 1, filed: 1, acknowledged: 3, familyOff: null })
  })

  it('reads on from the stored cursor, and stores each next cursor only after its answer is filed', async () => {
    const { connect, go } = setup(
      [mailbox(MAILBOX_A, { cursor: 'c-1', lastReadAt: '2026-12-16T11:45:00Z' })],
      [page([message('m1', 'Kvitto')], 'c-2', true), page([message('m2', 'Invoice 7')], 'c-3', false)],
    )
    await go()
    expect(connect.messages.map((m) => m.body.cursor)).toEqual(['c-1', 'c-2'])
    expect(connect.messages[0].body).not.toHaveProperty('since')
    expect(vi.mocked(saveReadPosition).mock.calls.map((c) => c[2])).toEqual(['c-2', 'c-3'])
    expect(fileMail).toHaveBeenCalledTimes(2)
  })

  it('reads a message Connect lists twice only once', async () => {
    const m1 = message('m1', 'Faktura 1')
    const { go } = setup([mailbox()], [page([m1, m1])])
    const summary = await go()
    expect(fileMail).toHaveBeenCalledTimes(1)
    expect(summary.chosen).toBe(1)
  })
})

describe('download integrity', () => {
  it('refuses a copy whose sha256 is not the one Connect named: nothing filed, cursor held, still acknowledged', async () => {
    const m1 = message('m1', 'Faktura 1')
    const { connect, go } = setup([mailbox()], [page([m1])], { download: fakeDownload({ m1: 'eml of mX' }) })
    const summary = await go()
    expect(readEml).not.toHaveBeenCalled()
    expect(fileMail).not.toHaveBeenCalled()
    expect(saveReadPosition).not.toHaveBeenCalled()
    expect(connect.acknowledged).toEqual([['m1']])
    expect(recordReadFailure).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: MAILBOX_A }), {
      code: READER_CODES.downloadIntegrity,
      now: NOW,
      nextReadAt: null,
    })
    expect(summary).toMatchObject({ filed: 0, notFiled: 1 })
  })

  it('refuses a copy longer than its size before reading the rest', async () => {
    const m1 = message('m1', 'Faktura 1')
    const { go } = setup([mailbox()], [page([m1])], { download: fakeDownload({ m1: 'eml of m1 and then some more bytes' }) })
    await go()
    expect(fileMail).not.toHaveBeenCalled()
    expect(recordReadFailure).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ code: READER_CODES.downloadIntegrity }))
  })

  it('does not fetch a link past its time; the next read brings a fresh one', async () => {
    const m1 = message('m1', 'Faktura 1', undefined, { downloadExpiresAt: '2026-12-16T11:59:00Z' })
    const { download, go } = setup([mailbox()], [page([m1])])
    await go()
    expect(download).not.toHaveBeenCalled()
    expect(saveReadPosition).not.toHaveBeenCalled()
  })
})

describe('filing', () => {
  it('holds the cursor when one filing fails, and still files the rest of the answer', async () => {
    fileMail.mockRejectedValueOnce(new Error('db down'))
    const { connect, go } = setup([mailbox()], [page([message('m1', 'Faktura 1'), message('m2', 'Faktura 2')])])
    const summary = await go()
    expect(fileMail).toHaveBeenCalledTimes(2)
    expect(saveReadPosition).not.toHaveBeenCalled()
    expect(connect.acknowledged).toEqual([['m1', 'm2']])
    expect(recordReadFailure).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ code: READER_CODES.filingFailed }))
    expect(summary).toMatchObject({ filed: 1, notFiled: 1 })
  })

  it('waits out the Inkorg quota: the mail is handed back, the cursor held and the next read set after the wait', async () => {
    fileMail.mockResolvedValueOnce({ handedBack: true, retryAfterSec: 60 })
    const { go } = setup([mailbox()], [page([message('m1', 'Faktura 1'), message('m2', 'Faktura 2')])])
    await go()
    expect(fileMail).toHaveBeenCalledTimes(1)
    expect(saveReadPosition).not.toHaveBeenCalled()
    expect(recordReadFailure).toHaveBeenCalledWith(expect.anything(), expect.anything(), {
      code: READER_CODES.inkorgQuota,
      now: NOW,
      nextReadAt: NOW + 60_000,
    })
  })

  it('does not let the day quota drop a mail: it waits for the quota like the minute one', async () => {
    fileMail.mockResolvedValueOnce({ handedBack: false, filings: [{ companyId: COMPANY, processed: 0, reason: 'rate_limited', retryAfterSec: 3600, attachments: [] }] })
    const { go } = setup([mailbox()], [page([message('m1', 'Faktura 1')])])
    await go()
    expect(saveReadPosition).not.toHaveBeenCalled()
    expect(recordReadFailure).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ nextReadAt: NOW + 3_600_000 }))
  })

  it('moves past a message the Inkorg can never key or read', async () => {
    readEml.mockRejectedValueOnce(new Error('not a mail'))
    const { go } = setup([mailbox()], [page([message('m1', 'Faktura 1')], 'c-2')])
    const summary = await go()
    expect(fileMail).not.toHaveBeenCalled()
    expect(summary.unfileable).toBe(1)
    expect(saveReadPosition).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'c-2', NOW)
  })

  it('stores the cursor even when the acknowledgement fails: the copies expire by themselves', async () => {
    const { go } = setup([mailbox()], [page([message('m1', 'Faktura 1')], 'c-2')], { ackStatus: 502 })
    const summary = await go()
    expect(summary.acknowledged).toBe(0)
    expect(saveReadPosition).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'c-2', NOW)
  })
})

describe('Connect refusals', () => {
  it('RECONNECT_REQUIRED: refreshes the token once and asks again', async () => {
    accessToken.mockResolvedValueOnce('ya29.first').mockResolvedValueOnce('ya29.fresh')
    const { connect, go } = setup([mailbox()], [refusal(401, 'CONNECTOR_MAIL_RECONNECT_REQUIRED'), page([message('m1', 'Faktura 1')])])
    await go()
    expect(accessToken).toHaveBeenLastCalledWith(expect.anything(), expect.objectContaining({ id: MAILBOX_A }), { refresh: true })
    expect(connect.messages[1].headers['X-Connector-Upstream-Authorization']).toBe('Bearer ya29.fresh')
    expect(markNeedsReconsent).not.toHaveBeenCalled()
    expect(fileMail).toHaveBeenCalledTimes(1)
  })

  it('RECONNECT_REQUIRED again with a fresh token: the mailbox is parked for a person to connect again', async () => {
    accessToken.mockResolvedValueOnce('ya29.first').mockResolvedValueOnce('ya29.fresh')
    const { go } = setup(
      [mailbox()],
      [refusal(401, 'CONNECTOR_MAIL_RECONNECT_REQUIRED'), refusal(401, 'CONNECTOR_MAIL_RECONNECT_REQUIRED')],
    )
    const summary = await go()
    expect(markNeedsReconsent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: MAILBOX_A, company_id: COMPANY }), 'invalid_grant')
    expect(recordReadFailure).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ code: 'CONNECTOR_MAIL_RECONNECT_REQUIRED' }))
    expect(summary.parked).toBe(1)
  })

  it('CURSOR_INVALID: forgets the cursor and starts again a margin before the last good read', async () => {
    const { connect, go } = setup(
      [mailbox(MAILBOX_A, { cursor: 'c-old', lastReadAt: '2026-12-10T08:00:00Z' })],
      [refusal(409, 'CONNECTOR_MAIL_CURSOR_INVALID'), page([message('m1', 'Faktura 1')], 'c-new')],
    )
    await go()
    expect(forgetReadPosition).toHaveBeenCalledTimes(1)
    expect(connect.messages[1].body).toEqual({ mailbox: MAILBOX_A, provider: 'gmail', since: '2026-12-08', limit: PAGE_LIMIT })
    expect(saveReadPosition).toHaveBeenCalledWith(expect.anything(), expect.anything(), 'c-new', NOW)
  })

  it('PROVIDER_RATE_LIMITED: waits out the Retry-After and moves on to the next mailbox', async () => {
    const { connect, go } = setup(
      [mailbox(MAILBOX_A), mailbox(MAILBOX_B)],
      [refusal(429, 'CONNECTOR_MAIL_PROVIDER_RATE_LIMITED', { 'Retry-After': '600' }), page([message('m1', 'Faktura 1')])],
    )
    await go()
    expect(recordReadFailure).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: MAILBOX_A }), {
      code: 'CONNECTOR_MAIL_PROVIDER_RATE_LIMITED',
      now: NOW,
      nextReadAt: NOW + 600_000,
    })
    expect(connect.messages.map((m) => m.body.mailbox)).toEqual([MAILBOX_A, MAILBOX_B])
    expect(connect.acknowledged).toEqual([['m1']])
  })

  it('503 UPSTREAM_DISABLED: the family is off, so the run stops, records nothing and says so once', async () => {
    const { connect, go } = setup(
      [mailbox(MAILBOX_A), mailbox(MAILBOX_B)],
      [refusal(503, 'CONNECTOR_UPSTREAM_DISABLED'), page([message('m1', 'Faktura 1')])],
    )
    const summary = await go()
    expect(summary.familyOff).toBe('CONNECTOR_UPSTREAM_DISABLED')
    expect(connect.messages).toHaveLength(1)
    expect(connect.acknowledged).toEqual([])
    expect(claimMailbox).toHaveBeenCalledTimes(1)
    expect(releaseMailbox).toHaveBeenCalledTimes(1)
    expect(recordReadFailure).not.toHaveBeenCalled()
    expect(markNeedsReconsent).not.toHaveBeenCalled()
    expect(vi.mocked(log.info).mock.calls.filter((c) => String(c[0]).includes('mail family'))).toHaveLength(1)
  })

  it('MAILBOX_NOT_FOUND: parks the mailbox, retrying cannot help', async () => {
    const { go } = setup([mailbox()], [refusal(404, 'CONNECTOR_MAIL_MAILBOX_NOT_FOUND')])
    await go()
    expect(markNeedsReconsent).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ id: MAILBOX_A }), 'mailbox_not_found')
  })

  it('PROVIDER_ERROR: records the failure and leaves the cursor for the next run', async () => {
    const { go } = setup([mailbox(MAILBOX_A, { cursor: 'c-1' })], [refusal(502, 'CONNECTOR_MAIL_PROVIDER_ERROR')])
    await go()
    expect(recordReadFailure).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ code: 'CONNECTOR_MAIL_PROVIDER_ERROR' }))
    expect(saveReadPosition).not.toHaveBeenCalled()
    expect(forgetReadPosition).not.toHaveBeenCalled()
  })

  it('without a token (a dead grant, or Google down) reads nothing from Connect', async () => {
    accessToken.mockResolvedValue(null)
    const { connect, go } = setup([mailbox()], [page([message('m1', 'Faktura 1')])])
    await go()
    expect(connect.fetch).not.toHaveBeenCalled()
    expect(recordReadFailure).toHaveBeenCalledWith(expect.anything(), expect.anything(), expect.objectContaining({ code: READER_CODES.tokenUnavailable }))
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

  it('starts no read that could outlive the run', async () => {
    const { connect, go } = setup([mailbox()], [page([message('m1', 'Faktura 1')])])
    await go({ deadlineAt: NOW + 30_000 })
    expect(claimMailbox).not.toHaveBeenCalled()
    expect(connect.fetch).not.toHaveBeenCalled()
  })

  it('leaves a mailbox inside its Retry-After for later', async () => {
    const { connect, go } = setup([mailbox(MAILBOX_A, { nextReadAt: '2026-12-16T12:10:00Z' })], [page([message('m1', 'Faktura 1')])])
    const summary = await go()
    expect(summary.waiting).toBe(1)
    expect(claimMailbox).not.toHaveBeenCalled()
    expect(connect.fetch).not.toHaveBeenCalled()
  })

  it('reads the mailbox read longest ago first', async () => {
    const { connect, go } = setup(
      [mailbox(MAILBOX_A, { cursor: 'c-a', lastReadAt: '2026-12-16T11:45:00Z' }), mailbox(MAILBOX_B, { cursor: 'c-b', lastReadAt: '2026-12-16T09:00:00Z' })],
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

describe('readSince', () => {
  it('starts a first read FIRST_READ_LOOKBACK_DAYS back, and a restart two days before the last good read (Stockholm days)', () => {
    expect(readSince(null, NOW)).toBe('2026-11-16')
    expect(readSince('2026-12-09T23:30:00Z', NOW)).toBe('2026-12-08')
  })
})
