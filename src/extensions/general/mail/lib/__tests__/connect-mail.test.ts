/**
 * The typed client for Connect's mail family: the access token rides in its
 * own header on `messages` and `fetch` only, every request and answer is
 * held to the contract, and a refusal keeps Connect's code and Retry-After.
 */
import { describe, it, expect, vi } from 'vitest'
import { CONTRACT_VERSION } from '@accounted/connect-contract'
import {
  MAIL_CONNECT_PROTOCOL_ERROR,
  MAIL_CONNECT_UNCONFIGURED,
  MailConnectError,
  acknowledgeMailMessages,
  fetchMailCopies,
  isMailConnectConfigured,
  listMailMessages,
} from '../connect-mail'

const CONFIG = { baseUrl: 'https://connect.example.se/', key: 'gnubok_ck_secret' }
const COMPANY = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const MAILBOX = '11111111-1111-4111-8111-111111111111'
const SHA = 'a'.repeat(64)

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json', ...headers } })
}

const PAGE = {
  messages: [
    {
      id: '18c0ffee00000001',
      receivedAt: '2026-12-01T09:00:00Z',
      envelope: { from: 'a@b.example', to: [], cc: [], subject: 'Faktura', hasAttachments: true, attachmentNames: ['f.pdf'] },
    },
  ],
  nextCursor: 'c-2',
  more: false,
}

const COPY = {
  id: '18c0ffee00000001',
  size: 1200,
  sha256: SHA,
  downloadUrl: 'https://store.example.se/copies/1?sig=x',
  downloadExpiresAt: '2026-12-01T09:15:00Z',
}

async function failure(promise: Promise<unknown>): Promise<MailConnectError> {
  try {
    await promise
  } catch (error) {
    expect(error).toBeInstanceOf(MailConnectError)
    return error as MailConnectError
  }
  throw new Error('expected a MailConnectError')
}

describe('listMailMessages', () => {
  it('posts to the family path with the connector key, the company and the access token in its own header', async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(200, PAGE))
    const page = await listMailMessages(
      COMPANY,
      'ya29.token',
      { mailbox: MAILBOX, provider: 'gmail', since: '2026-11-01', limit: 25 },
      { config: CONFIG, fetch: fetchMock },
    )
    expect(page.nextCursor).toBe('c-2')
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://connect.example.se/api/connect/mail/messages')
    expect(init).toMatchObject({ method: 'POST', redirect: 'error' })
    expect(init.headers).toMatchObject({
      Authorization: 'Bearer gnubok_ck_secret',
      'X-Connect-Contract-Version': CONTRACT_VERSION,
      'X-Connector-Company': COMPANY,
      'X-Connector-Upstream-Authorization': 'Bearer ya29.token',
    })
    expect(JSON.parse(init.body)).toEqual({ mailbox: MAILBOX, provider: 'gmail', since: '2026-11-01', limit: 25 })
  })

  it('refuses a request that names both a cursor and a day before sending it', async () => {
    const fetchMock = vi.fn()
    const err = await failure(
      listMailMessages(COMPANY, 't', { mailbox: MAILBOX, provider: 'gmail', cursor: 'c-1', since: '2026-11-01' }, { config: CONFIG, fetch: fetchMock }),
    )
    expect(err.code).toBe(MAIL_CONNECT_PROTOCOL_ERROR)
    expect(fetchMock).not.toHaveBeenCalled()
  })

  it('keeps the family code and the Retry-After of a rate limit', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      json(429, { error: 'slow down', code: 'CONNECTOR_MAIL_PROVIDER_RATE_LIMITED', retryable: true }, { 'Retry-After': '120' }),
    )
    const err = await failure(
      listMailMessages(COMPANY, 't', { mailbox: MAILBOX, provider: 'gmail', cursor: 'c-1' }, { config: CONFIG, fetch: fetchMock }),
    )
    expect(err).toMatchObject({ code: 'CONNECTOR_MAIL_PROVIDER_RATE_LIMITED', status: 429, retryable: true, retryAfterSeconds: 120 })
  })

  it('names the switched-off family by Connect code', async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(503, { error: 'off', code: 'CONNECTOR_UPSTREAM_DISABLED' }))
    const err = await failure(
      listMailMessages(COMPANY, 't', { mailbox: MAILBOX, provider: 'gmail', cursor: 'c-1' }, { config: CONFIG, fetch: fetchMock }),
    )
    expect(err).toMatchObject({ code: 'CONNECTOR_UPSTREAM_DISABLED', status: 503 })
  })

  it('treats an answer outside the contract as a protocol error', async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(200, { messages: [], more: false }))
    const err = await failure(
      listMailMessages(COMPANY, 't', { mailbox: MAILBOX, provider: 'gmail', cursor: 'c-1' }, { config: CONFIG, fetch: fetchMock }),
    )
    expect(err.code).toBe(MAIL_CONNECT_PROTOCOL_ERROR)
  })
})

describe('fetchMailCopies', () => {
  it('posts the chosen ids to the family path with the access token in its own header, and reads copies and failures', async () => {
    const answer = { copies: [COPY], failures: [{ id: '18c0ffee00000002', code: 'CONNECTOR_MAIL_MESSAGE_NOT_FOUND', retryable: false }] }
    const fetchMock = vi.fn().mockResolvedValue(json(200, answer))
    const result = await fetchMailCopies(COMPANY, 'ya29.token', { mailbox: MAILBOX, provider: 'gmail', ids: ['18c0ffee00000001', '18c0ffee00000002'] }, { config: CONFIG, fetch: fetchMock })
    expect(result).toEqual(answer)
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://connect.example.se/api/connect/mail/fetch')
    expect(init.headers).toMatchObject({ 'X-Connector-Company': COMPANY, 'X-Connector-Upstream-Authorization': 'Bearer ya29.token' })
    expect(JSON.parse(init.body)).toEqual({ mailbox: MAILBOX, provider: 'gmail', ids: ['18c0ffee00000001', '18c0ffee00000002'] })
  })

  it('refuses a request past the contract (an id twice) before sending it, and a copy link that is not https after', async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(200, { copies: [{ ...COPY, downloadUrl: 'http://store.example.se/copies/1' }], failures: [] }))
    const twice = await failure(fetchMailCopies(COMPANY, 't', { mailbox: MAILBOX, provider: 'gmail', ids: ['x1', 'x1'] }, { config: CONFIG, fetch: fetchMock }))
    expect(twice.code).toBe(MAIL_CONNECT_PROTOCOL_ERROR)
    expect(fetchMock).not.toHaveBeenCalled()
    const insecure = await failure(fetchMailCopies(COMPANY, 't', { mailbox: MAILBOX, provider: 'gmail', ids: ['x1'] }, { config: CONFIG, fetch: fetchMock }))
    expect(insecure.code).toBe(MAIL_CONNECT_PROTOCOL_ERROR)
  })
})

describe('acknowledgeMailMessages', () => {
  it('sends the ids and no access token', async () => {
    const fetchMock = vi.fn().mockResolvedValue(json(200, { deleted: 1 }))
    const answer = await acknowledgeMailMessages(COMPANY, MAILBOX, ['18c0ffee00000001'], { config: CONFIG, fetch: fetchMock })
    expect(answer).toEqual({ deleted: 1 })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('https://connect.example.se/api/connect/mail/acknowledge')
    expect(init.headers).not.toHaveProperty('X-Connector-Upstream-Authorization')
    expect(JSON.parse(init.body)).toEqual({ mailbox: MAILBOX, ids: ['18c0ffee00000001'] })
  })
})

describe('without a connector key', () => {
  it('is unavailable, and says so without calling anything', async () => {
    expect(isMailConnectConfigured({ config: null })).toBe(false)
    const fetchMock = vi.fn()
    const err = await failure(acknowledgeMailMessages(COMPANY, MAILBOX, ['x1'], { config: null, fetch: fetchMock }))
    expect(err.code).toBe(MAIL_CONNECT_UNCONFIGURED)
    expect(fetchMock).not.toHaveBeenCalled()
  })
})
