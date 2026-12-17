import { describe, expect, it } from 'vitest'
import {
  CONNECTOR_ERROR_CODES,
  CONNECTOR_HEADERS,
  MAIL_ACK_MAX,
  MAIL_BASE_PATH,
  MAIL_ENVELOPE_LIST_MAX,
  MAIL_ERROR_CODES,
  MAIL_FETCH_FAILURE_CODES,
  MAIL_FETCH_MAX,
  MAIL_MESSAGES_PAGE_MAX,
  MAIL_OPERATIONS,
  MAIL_PROVIDERS,
  MAIL_SCOPE,
  MAIL_UPSTREAM_AUTHORIZATION_HEADER,
  mailAcknowledgeRequestSchema,
  mailAcknowledgeResponseSchema,
  mailCopySchema,
  mailEnvelopeSchema,
  mailFetchRequestSchema,
  mailFetchResponseSchema,
  mailMessageSchema,
  mailMessagesRequestSchema,
  mailMessagesResponseSchema,
  mailStopRequestSchema,
  mailStopResponseSchema,
  mailWatchRequestSchema,
  mailWatchResponseSchema,
  type MailCopy,
  type MailMessage,
} from '../index'

const mailbox = '7f3c2a10-5b2d-4d7e-9f10-2b6c8d4e1a90'

const message: MailMessage = {
  id: '18c2f0a9b7e4d311',
  receivedAt: '2026-12-01T08:14:02.000Z',
  envelope: {
    from: 'Exempel AB <faktura@exempel.example>',
    to: ['ekonomi@foretaget.example'],
    cc: [],
    subject: 'Faktura 1042 från Exempel AB',
    hasAttachments: true,
    attachmentNames: ['faktura-1042.pdf'],
  },
}

const copy: MailCopy = {
  id: message.id,
  size: 48_213,
  sha256: 'c'.repeat(64),
  downloadUrl: 'https://connect.example.com/mail/files/m_1?sig=abc',
  downloadExpiresAt: '2026-12-01T08:29:02Z',
}

describe('mail family', () => {
  it('names its path, scope and the header the access token travels in', () => {
    expect(MAIL_BASE_PATH).toBe('/api/connect/mail')
    expect(MAIL_SCOPE).toBe('mail')
    expect(MAIL_UPSTREAM_AUTHORIZATION_HEADER).toBe(CONNECTOR_HEADERS.upstreamAuthorization)
    expect(MAIL_UPSTREAM_AUTHORIZATION_HEADER).toBe('X-Connector-Upstream-Authorization')
    expect(MAIL_PROVIDERS).toEqual(['gmail'])
  })

  it('lists its operations as company POSTs, and only the calls that reach the provider carry the access token', () => {
    expect(Object.keys(MAIL_OPERATIONS).sort()).toEqual(['acknowledge', 'fetch', 'messages', 'stop', 'watch'])
    for (const [name, op] of Object.entries(MAIL_OPERATIONS)) {
      expect(op.method, name).toBe('POST')
      expect(op.company, name).toBe(true)
      expect(op.connection, name).toBe(false)
      expect(op.path.startsWith('/'), name).toBe(true)
      expect(typeof op.request.safeParse).toBe('function')
      expect(typeof op.response.safeParse).toBe('function')
    }
    expect(MAIL_OPERATIONS.messages.upstreamAuthorization).toBe(true)
    expect(MAIL_OPERATIONS.fetch.upstreamAuthorization).toBe(true)
    expect(MAIL_OPERATIONS.acknowledge.upstreamAuthorization).toBe(false)
    expect(MAIL_OPERATIONS.watch.upstreamAuthorization).toBe(true)
    expect(MAIL_OPERATIONS.stop.upstreamAuthorization).toBe(true)
    expect(new Set(Object.values(MAIL_OPERATIONS).map((op) => op.path)).size).toBe(Object.keys(MAIL_OPERATIONS).length)
  })

  it('keeps its error codes unique, apart from the shared list, and names the refusals an installation acts on', () => {
    expect(new Set(MAIL_ERROR_CODES).size).toBe(MAIL_ERROR_CODES.length)
    const shared = new Set<string>(CONNECTOR_ERROR_CODES)
    for (const code of MAIL_ERROR_CODES) {
      if (code === 'CONNECTOR_CONNECTION_NOT_OWNED') continue
      expect(shared.has(code), code).toBe(false)
    }
    for (const code of [
      'CONNECTOR_MAIL_RECONNECT_REQUIRED',
      'CONNECTOR_MAIL_PROVIDER_RATE_LIMITED',
      'CONNECTOR_MAIL_MAILBOX_NOT_FOUND',
      'CONNECTOR_MAIL_CURSOR_INVALID',
    ]) {
      expect(MAIL_ERROR_CODES as readonly string[], code).toContain(code)
    }
  })

  it('starts with since and no cursor, and continues with a cursor and no since', () => {
    expect(mailMessagesRequestSchema.safeParse({ mailbox, provider: 'gmail', since: '2026-11-01' }).success).toBe(true)
    expect(mailMessagesRequestSchema.safeParse({ mailbox, provider: 'gmail', cursor: null, since: '2026-11-01', limit: 50 }).success).toBe(true)
    expect(mailMessagesRequestSchema.safeParse({ mailbox, provider: 'gmail', cursor: 'MTIzNDU2.Nzg5' }).success).toBe(true)
    expect(mailMessagesRequestSchema.safeParse({ mailbox, provider: 'gmail', cursor: 'MTIzNDU2.Nzg5', since: null }).success).toBe(true)
    // Neither: the service would not know where to start. Both: since is for the first call only.
    expect(mailMessagesRequestSchema.safeParse({ mailbox, provider: 'gmail' }).success).toBe(false)
    expect(mailMessagesRequestSchema.safeParse({ mailbox, provider: 'gmail', cursor: null, since: null }).success).toBe(false)
    expect(mailMessagesRequestSchema.safeParse({ mailbox, provider: 'gmail', cursor: 'MTIzNDU2', since: '2026-11-01' }).success).toBe(false)
  })

  it('takes since as a real calendar day, a mailbox reference of handle length and a known provider', () => {
    const first = { mailbox, provider: 'gmail', since: '2026-11-01' }
    expect(mailMessagesRequestSchema.safeParse({ ...first, since: '2026-02-30' }).success).toBe(false)
    expect(mailMessagesRequestSchema.safeParse({ ...first, since: '2026-11-01T00:00:00Z' }).success).toBe(false)
    expect(mailMessagesRequestSchema.safeParse({ ...first, mailbox: 'short' }).success).toBe(false)
    expect(mailMessagesRequestSchema.safeParse({ ...first, mailbox: 'm'.repeat(257) }).success).toBe(false)
    expect(mailMessagesRequestSchema.safeParse({ ...first, provider: 'outlook' }).success).toBe(false)
    expect(mailMessagesRequestSchema.safeParse({ since: '2026-11-01', provider: 'gmail' }).success).toBe(false)
  })

  it('bounds limit to a whole number of messages within a page', () => {
    const first = { mailbox, provider: 'gmail', since: '2026-11-01' }
    expect(mailMessagesRequestSchema.safeParse({ ...first, limit: 1 }).success).toBe(true)
    expect(mailMessagesRequestSchema.safeParse({ ...first, limit: MAIL_MESSAGES_PAGE_MAX }).success).toBe(true)
    expect(mailMessagesRequestSchema.safeParse({ ...first, limit: 0 }).success).toBe(false)
    expect(mailMessagesRequestSchema.safeParse({ ...first, limit: MAIL_MESSAGES_PAGE_MAX + 1 }).success).toBe(false)
    expect(mailMessagesRequestSchema.safeParse({ ...first, limit: 2.5 }).success).toBe(false)
  })

  it("treats the cursor as the service's own opaque token: never empty, nothing to escape, never long", () => {
    const next = { mailbox, provider: 'gmail' }
    expect(mailMessagesRequestSchema.safeParse({ ...next, cursor: 'eyJoIjoiMTIzNDUifQ.c2ln-_~' }).success).toBe(true)
    expect(mailMessagesRequestSchema.safeParse({ ...next, cursor: '' }).success).toBe(false)
    expect(mailMessagesRequestSchema.safeParse({ ...next, cursor: 'a b' }).success).toBe(false)
    expect(mailMessagesRequestSchema.safeParse({ ...next, cursor: 'a/b' }).success).toBe(false)
    expect(mailMessagesRequestSchema.safeParse({ ...next, cursor: 'c'.repeat(513) }).success).toBe(false)
  })

  it('never keeps an access token sent in the body: it travels in the header only', () => {
    const parsed = mailMessagesRequestSchema.parse({ mailbox, provider: 'gmail', since: '2026-11-01', accessToken: 'ya29.secret' })
    expect('accessToken' in parsed).toBe(false)
  })

  it('lists a message as its envelope only: no link, size or hash of its content', () => {
    expect(mailMessageSchema.safeParse(message).success).toBe(true)
    const listed = mailMessageSchema.parse({ ...message, ...copy, raw: 'RnJvbTogeA' })
    expect(Object.keys(listed).sort()).toEqual(['envelope', 'id', 'receivedAt'])
    const bare = { ...message.envelope, from: null, subject: null, hasAttachments: false, attachmentNames: [] }
    expect(mailEnvelopeSchema.safeParse(bare).success).toBe(true)
    // A forwarded message is an attachment without a file name.
    expect(mailEnvelopeSchema.safeParse({ ...message.envelope, attachmentNames: [] }).success).toBe(true)
  })

  it('refuses a message id with spaces, a timestamp without an offset and an envelope past its lists', () => {
    expect(mailMessageSchema.safeParse({ ...message, id: '' }).success).toBe(false)
    expect(mailMessageSchema.safeParse({ ...message, id: 'a b' }).success).toBe(false)
    expect(mailMessageSchema.safeParse({ ...message, receivedAt: '2026-12-01T08:14:02' }).success).toBe(false)
    const many = Array.from({ length: MAIL_ENVELOPE_LIST_MAX + 1 }, (_, i) => `person${i}@example.com`)
    expect(mailEnvelopeSchema.safeParse({ ...message.envelope, to: many }).success).toBe(false)
    expect(mailEnvelopeSchema.safeParse({ ...message.envelope, cc: many }).success).toBe(false)
    expect(mailEnvelopeSchema.safeParse({ ...message.envelope, attachmentNames: [''] }).success).toBe(false)
  })

  it('pages messages, bounds a page and always answers with the next cursor', () => {
    expect(mailMessagesResponseSchema.safeParse({ messages: [message], nextCursor: 'h_123', more: false }).success).toBe(true)
    // An empty answer still moves the mailbox position forward.
    expect(mailMessagesResponseSchema.safeParse({ messages: [], nextCursor: 'h_124', more: false }).success).toBe(true)
    expect(mailMessagesResponseSchema.safeParse({ messages: [], nextCursor: null, more: false }).success).toBe(false)
    expect(mailMessagesResponseSchema.safeParse({ messages: [], more: false }).success).toBe(false)
    const tooMany = Array.from({ length: MAIL_MESSAGES_PAGE_MAX + 1 }, (_, i) => ({ ...message, id: `m_${i}` }))
    expect(mailMessagesResponseSchema.safeParse({ messages: tooMany, nextCursor: 'h_125', more: true }).success).toBe(false)
  })

  it('acknowledges by message id within a bound, and answers with the copies deleted', () => {
    expect(mailAcknowledgeRequestSchema.safeParse({ mailbox, ids: [message.id] }).success).toBe(true)
    expect(mailAcknowledgeRequestSchema.safeParse({ mailbox, ids: [] }).success).toBe(false)
    const full = Array.from({ length: MAIL_ACK_MAX + 1 }, (_, i) => `m_${i}`)
    expect(mailAcknowledgeRequestSchema.safeParse({ mailbox, ids: full }).success).toBe(false)
    expect(mailAcknowledgeRequestSchema.safeParse({ ids: [message.id] }).success).toBe(false)
    expect(mailAcknowledgeResponseSchema.safeParse({ deleted: 0 }).success).toBe(true)
    expect(mailAcknowledgeResponseSchema.safeParse({ deleted: -1 }).success).toBe(false)
  })
})

describe('mail family: fetch', () => {
  it('takes the ids to copy within a bound, each once, for a mailbox and provider', () => {
    expect(mailFetchRequestSchema.safeParse({ mailbox, provider: 'gmail', ids: [message.id] }).success).toBe(true)
    const full = Array.from({ length: MAIL_FETCH_MAX }, (_, i) => `m_${i}`)
    expect(mailFetchRequestSchema.safeParse({ mailbox, provider: 'gmail', ids: full }).success).toBe(true)
    expect(mailFetchRequestSchema.safeParse({ mailbox, provider: 'gmail', ids: [...full, 'one-more'] }).success).toBe(false)
    expect(mailFetchRequestSchema.safeParse({ mailbox, provider: 'gmail', ids: [] }).success).toBe(false)
    expect(mailFetchRequestSchema.safeParse({ mailbox, provider: 'gmail', ids: ['m_1', 'm_1'] }).success).toBe(false)
    expect(mailFetchRequestSchema.safeParse({ mailbox, provider: 'gmail', ids: ['has space'] }).success).toBe(false)
    expect(mailFetchRequestSchema.safeParse({ mailbox, provider: 'outlook', ids: ['m_1'] }).success).toBe(false)
    expect(mailFetchRequestSchema.safeParse({ provider: 'gmail', ids: ['m_1'] }).success).toBe(false)
  })

  it('never keeps an access token sent in the body', () => {
    const parsed = mailFetchRequestSchema.parse({ mailbox, provider: 'gmail', ids: ['m_1'], accessToken: 'ya29.secret' })
    expect('accessToken' in parsed).toBe(false)
  })

  it('answers each id as a copy behind a link or as a failure, never both and never twice', () => {
    const failure = { id: 'm_2', code: 'CONNECTOR_MAIL_MESSAGE_TOO_LARGE', retryable: false }
    expect(mailFetchResponseSchema.safeParse({ copies: [copy], failures: [failure] }).success).toBe(true)
    expect(mailFetchResponseSchema.safeParse({ copies: [], failures: [] }).success).toBe(true)
    expect(mailFetchResponseSchema.safeParse({ copies: [copy], failures: [{ ...failure, id: copy.id }] }).success).toBe(false)
    expect(mailFetchResponseSchema.safeParse({ copies: [copy, copy], failures: [] }).success).toBe(false)
    expect(mailFetchResponseSchema.safeParse({ copies: [copy] }).success).toBe(false)
    // A code a newer service adds is still a failure the installation reads.
    expect(mailFetchResponseSchema.safeParse({ copies: [], failures: [{ id: 'm_3', code: 'CONNECTOR_MAIL_SOMETHING_NEW', retryable: true }] }).success).toBe(true)
    expect(mailFetchResponseSchema.safeParse({ copies: [], failures: [{ id: 'm_3', code: '', retryable: true }] }).success).toBe(false)
    expect(mailFetchResponseSchema.safeParse({ copies: [], failures: [{ id: 'm_3', code: 'X' }] }).success).toBe(false)
    const many = Array.from({ length: MAIL_FETCH_MAX + 1 }, (_, i) => ({ ...copy, id: `m_${i}` }))
    expect(mailFetchResponseSchema.safeParse({ copies: many, failures: [] }).success).toBe(false)
  })

  it('names its failure codes once each, apart from the family and shared codes, with one retryable code', () => {
    expect(new Set(MAIL_FETCH_FAILURE_CODES).size).toBe(MAIL_FETCH_FAILURE_CODES.length)
    const elsewhere = new Set<string>([...CONNECTOR_ERROR_CODES, ...MAIL_ERROR_CODES])
    for (const code of MAIL_FETCH_FAILURE_CODES) expect(elsewhere.has(code), code).toBe(false)
    expect(MAIL_FETCH_FAILURE_CODES).toContain('CONNECTOR_MAIL_NOT_FETCHED')
  })

  it('refuses a download link that is not https to a domain', () => {
    expect(mailCopySchema.safeParse(copy).success).toBe(true)
    for (const downloadUrl of [
      'http://connect.example.com/mail/files/m_1',
      'https://203.0.113.10/mail/files/m_1',
      'javascript:alert(1)',
      'connect.example.com/mail/files/m_1',
    ]) {
      expect(mailCopySchema.safeParse({ ...copy, downloadUrl }).success, downloadUrl).toBe(false)
    }
  })

  it('describes the .eml by a lower-case hex sha256, a whole positive size and when its link ends', () => {
    expect(mailCopySchema.safeParse({ ...copy, sha256: 'C'.repeat(64) }).success).toBe(false)
    expect(mailCopySchema.safeParse({ ...copy, sha256: 'c'.repeat(63) }).success).toBe(false)
    expect(mailCopySchema.safeParse({ ...copy, sha256: 'g'.repeat(64) }).success).toBe(false)
    expect(mailCopySchema.safeParse({ ...copy, size: 0 }).success).toBe(false)
    expect(mailCopySchema.safeParse({ ...copy, size: 10.5 }).success).toBe(false)
    expect(mailCopySchema.safeParse({ ...copy, downloadExpiresAt: 'soon' }).success).toBe(false)
    expect(mailCopySchema.safeParse({ ...copy, id: 'a b' }).success).toBe(false)
  })
})

describe('mail family: watch and stop', () => {
  it('names the mailbox and its provider, and never keeps an access token sent in the body', () => {
    for (const schema of [mailWatchRequestSchema, mailStopRequestSchema]) {
      expect(schema.safeParse({ mailbox, provider: 'gmail' }).success).toBe(true)
      expect(schema.safeParse({ mailbox, provider: 'outlook' }).success).toBe(false)
      expect(schema.safeParse({ mailbox: 'short', provider: 'gmail' }).success).toBe(false)
      expect(schema.safeParse({ provider: 'gmail' }).success).toBe(false)
      const parsed = schema.parse({ mailbox, provider: 'gmail', accessToken: 'ya29.secret', topicName: 'projects/x/topics/y' })
      expect(Object.keys(parsed).sort()).toEqual(['mailbox', 'provider'])
    }
  })

  it('answers a watch with the history position it started at and when it ends', () => {
    expect(mailWatchResponseSchema.safeParse({ historyId: '1234567', expiration: '2026-12-24T08:00:00.000Z' }).success).toBe(true)
    // The provider's epoch milliseconds are no timestamp: the service converts them.
    expect(mailWatchResponseSchema.safeParse({ historyId: '1234567', expiration: '1766563200000' }).success).toBe(false)
    expect(mailWatchResponseSchema.safeParse({ historyId: '12a', expiration: '2026-12-24T08:00:00Z' }).success).toBe(false)
    expect(mailWatchResponseSchema.safeParse({ historyId: '', expiration: '2026-12-24T08:00:00Z' }).success).toBe(false)
    expect(mailWatchResponseSchema.safeParse({ historyId: 1234567, expiration: '2026-12-24T08:00:00Z' }).success).toBe(false)
    expect(mailWatchResponseSchema.safeParse({ historyId: '1234567' }).success).toBe(false)
  })

  it('answers a stop with whether the provider was asked', () => {
    expect(mailStopResponseSchema.safeParse({ stopped: true }).success).toBe(true)
    expect(mailStopResponseSchema.safeParse({ stopped: false }).success).toBe(true)
    expect(mailStopResponseSchema.safeParse({}).success).toBe(false)
  })

  it('answers a missing push topic with a shared code an installation already reads as not set up', () => {
    expect(CONNECTOR_ERROR_CODES as readonly string[]).toContain('CONNECTOR_UPSTREAM_UNCONFIGURED')
    expect(MAIL_OPERATIONS.watch.path).toBe('/watch')
    expect(MAIL_OPERATIONS.stop.path).toBe('/stop')
  })
})
