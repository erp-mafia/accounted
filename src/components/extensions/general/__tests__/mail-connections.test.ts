import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import {
  disconnectMailbox,
  isGoogleConsentUrl,
  MAIL_SETTINGS_HREF,
  mailReaderLine,
  mailboxStateLine,
  mailboxOwnerInitials,
  offersGmailConnect,
  parseMailCallback,
  parseMailConnections,
  readsAutomatically,
  reconnectReason,
  requestMailConnect,
  setMailReader,
  summarizeMailboxes,
  type MailConnection,
  type MailConnectionsView,
} from '@/components/extensions/general/mail-connections'

function mailbox(overrides: Partial<MailConnection> = {}): MailConnection {
  return {
    id: 'c1',
    provider: 'gmail',
    emailAddress: 'kvitton@example.se',
    scopeLabel: 'gmail.readonly',
    status: 'active',
    lastSearchedAt: null,
    lastErrorCode: null,
    lastErrorAt: null,
    ownedByYou: false,
    ownerName: null,
    reader: null,
    ...overrides,
  }
}

function view(overrides: Partial<MailConnectionsView> = {}): MailConnectionsView {
  return { connections: [], configured: true, connectEnabled: true, readerAvailable: false, ...overrides }
}

beforeEach(() => {
  vi.clearAllMocks()
  vi.unstubAllGlobals()
})

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('parseMailConnections', () => {
  it('reads the contract shape', () => {
    const parsed = parseMailConnections({
      data: {
        connections: [mailbox({ lastSearchedAt: '2026-09-20T10:00:00Z' })],
        configured: true,
        connectEnabled: true,
      },
    })
    expect(parsed).toEqual(view({ connections: [mailbox({ lastSearchedAt: '2026-09-20T10:00:00Z' })] }))
  })

  it('drops rows that are not mailboxes instead of rendering them half', () => {
    const parsed = parseMailConnections({
      data: {
        connections: [mailbox(), { id: 'c2', status: 'active' }, mailbox({ id: 'c3', status: 'unknown' as never })],
        configured: true,
        connectEnabled: false,
      },
    })
    expect(parsed?.connections.map((c) => c.id)).toEqual(['c1'])
  })

  it('offers no connect unless the answer says so', () => {
    const parsed = parseMailConnections({ data: { connections: [] } })
    expect(parsed).toEqual(view({ configured: false, connectEnabled: false }))
  })

  it('returns null for anything but the contract', () => {
    expect(parseMailConnections(null)).toBeNull()
    expect(parseMailConnections({ data: { connections: 'none' } })).toBeNull()
    expect(parseMailConnections({ error: 'Missing context' })).toBeNull()
  })
})

describe('the scheduled reader', () => {
  it('reads nothing of a reader the company does not have, whatever a row carries', () => {
    const parsed = parseMailConnections({
      data: { connections: [{ ...mailbox(), reader: { consentedAt: '2026-12-16T10:00:00Z' } }], configured: true, connectEnabled: true },
    })
    expect(parsed?.readerAvailable).toBe(false)
    expect(parsed?.connections[0]!.reader).toBeNull()
  })

  it('reads each mailbox\'s consent and state while the company has the reader', () => {
    const parsed = parseMailConnections({
      data: {
        readerAvailable: true,
        configured: true,
        connectEnabled: true,
        connections: [
          { ...mailbox(), reader: { consentedAt: '2026-12-16T10:00:00Z', lastReadAt: '2026-12-16T11:45:00Z', lastErrorCode: null, nextReadAt: null } },
          { ...mailbox({ id: 'c2' }) },
        ],
      },
    })
    expect(parsed?.connections.map((c) => c.reader)).toEqual([
      { consented: true, lastReadAt: '2026-12-16T11:45:00Z', lastErrorCode: null, nextReadAt: null, catchUpFrom: null },
      { consented: false, lastReadAt: null, lastErrorCode: null, nextReadAt: null, catchUpFrom: null },
    ])
    expect(readsAutomatically(parsed)).toBe(true)
  })

  it('says when it last read, or why it stands still, in one calm word', () => {
    const on = { consented: true, lastReadAt: null, lastErrorCode: null, nextReadAt: null, catchUpFrom: null }
    expect(mailReaderLine(null)).toEqual({ kind: 'off' })
    expect(mailReaderLine({ ...on, consented: false, lastReadAt: '2026-12-16T11:45:00Z' })).toEqual({ kind: 'off' })
    expect(mailReaderLine(on)).toEqual({ kind: 'not_yet' })
    expect(mailReaderLine({ ...on, lastReadAt: '2026-12-16T11:45:00Z' })).toEqual({ kind: 'read', at: '2026-12-16T11:45:00Z' })
    expect(mailReaderLine({ ...on, lastErrorCode: 'CONNECTOR_MAIL_RECONNECT_REQUIRED' })).toEqual({ kind: 'reconnect' })
    expect(mailReaderLine({ ...on, lastErrorCode: 'CONNECTOR_MAIL_MAILBOX_NOT_FOUND' })).toEqual({ kind: 'no_mailbox' })
    expect(mailReaderLine({ ...on, lastErrorCode: 'CONNECTOR_MAIL_PROVIDER_ERROR', lastReadAt: '2026-12-16T11:45:00Z' })).toEqual({ kind: 'retrying' })
  })

  it('says a catch-up is under way while it reads the year back, its pacing pauses included, but never over a stop', () => {
    const on = { consented: true, lastReadAt: '2026-12-21T21:20:00Z', lastErrorCode: null, nextReadAt: null, catchUpFrom: '2025-07-17' }
    expect(mailReaderLine(on)).toEqual({ kind: 'catching_up', since: '2025-07-17' })
    expect(mailReaderLine({ ...on, lastErrorCode: 'CONNECTOR_RATE_LIMITED' })).toEqual({ kind: 'catching_up', since: '2025-07-17' })
    expect(mailReaderLine({ ...on, lastErrorCode: 'CONNECTOR_MAIL_RECONNECT_REQUIRED' })).toEqual({ kind: 'reconnect' })
    expect(mailReaderLine({ ...on, catchUpFrom: null })).toEqual({ kind: 'read', at: '2026-12-21T21:20:00Z' })
  })

  it('says one state per mailbox: the reader\'s while it is on, the search\'s otherwise', () => {
    const on = { consented: true, lastReadAt: '2026-12-20T18:30:00Z', lastErrorCode: null, nextReadAt: null, catchUpFrom: null }
    // The reader on: the last read, whatever the search did (the old row said "Inte genomsökt än" beside it).
    expect(mailboxStateLine(mailbox({ reader: on }))).toEqual({ kind: 'reader', line: { kind: 'read', at: '2026-12-20T18:30:00Z' } })
    expect(mailboxStateLine(mailbox({ reader: { ...on, lastReadAt: null } }))).toEqual({ kind: 'reader', line: { kind: 'not_yet' } })
    // The reader off, or not on this company: the search is the way in.
    expect(mailboxStateLine(mailbox({ reader: { ...on, consented: false } }))).toEqual({ kind: 'never_searched' })
    expect(mailboxStateLine(mailbox({ lastSearchedAt: '2026-12-01T09:00:00Z' }))).toEqual({ kind: 'searched', at: '2026-12-01T09:00:00Z' })
    // A mailbox that stopped says so first, also while its reader is on.
    expect(mailboxStateLine(mailbox({ status: 'needs_reconsent', lastErrorCode: 'invalid_grant', lastErrorAt: '2026-12-02T10:00:00Z', reader: on }))).toEqual({
      kind: 'stopped',
      reason: 'access_ended',
      since: '2026-12-02T10:00:00Z',
    })
  })

  it('says the access is automatic wherever the company has the reader: connecting turns it on', () => {
    const off = { consented: false, lastReadAt: null, lastErrorCode: null, nextReadAt: null, catchUpFrom: null }
    expect(readsAutomatically(null)).toBe(false)
    expect(readsAutomatically(view({ readerAvailable: false, connections: [] }))).toBe(false)
    // No mailbox yet: the line beside Koppla Gmail says what connecting starts.
    expect(readsAutomatically(view({ readerAvailable: true, connections: [] }))).toBe(true)
    expect(readsAutomatically(view({ readerAvailable: true, connections: [mailbox({ reader: off })] }))).toBe(true)
  })

  it('puts the consent to the reader route, and never throws', async () => {
    const fetchMock = vi.fn().mockResolvedValue(new Response(JSON.stringify({ data: { consented: true } }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)
    await expect(setMailReader('c1', true)).resolves.toEqual({ ok: true })
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/extensions/ext/mail/connections/reader')
    expect(init).toMatchObject({ method: 'PUT', body: JSON.stringify({ id: 'c1', on: true }) })
    vi.stubGlobal('fetch', vi.fn().mockRejectedValue(new Error('offline')))
    await expect(setMailReader('c1', false)).resolves.toEqual({ ok: false })
  })
})

describe('reconnectReason', () => {
  it('is null while the mailbox can be read', () => {
    expect(reconnectReason(mailbox())).toBeNull()
  })

  it('names the unticked Gmail box and the ended grant, and nothing else', () => {
    expect(reconnectReason(mailbox({ status: 'needs_reconsent', lastErrorCode: 'scope_missing' }))).toBe('scope_missing')
    expect(reconnectReason(mailbox({ status: 'needs_reconsent', lastErrorCode: 'invalid_grant' }))).toBe('access_ended')
    expect(reconnectReason(mailbox({ status: 'needs_reconsent', lastErrorCode: null }))).toBe('other')
    expect(reconnectReason(mailbox({ status: 'revoked', lastErrorCode: null }))).toBe('other')
  })
})

describe('summarizeMailboxes', () => {
  it('counts only the mailboxes the hunt reads as active', () => {
    const summary = summarizeMailboxes(
      view({
        connections: [
          mailbox({ id: 'a' }),
          mailbox({ id: 'b', status: 'needs_reconsent', lastErrorCode: 'scope_missing' }),
          mailbox({ id: 'c', status: 'revoked' }),
        ],
      }),
    )
    expect(summary.active.map((c) => c.id)).toEqual(['a'])
    expect(summary.needsReconnect.map((c) => c.id)).toEqual(['b', 'c'])
  })

  it('needs both credentials and the review allowlist to connect', () => {
    expect(summarizeMailboxes(view()).canConnect).toBe(true)
    expect(summarizeMailboxes(view({ connectEnabled: false })).canConnect).toBe(false)
    expect(summarizeMailboxes(view({ configured: false })).canConnect).toBe(false)
  })

  it('is not offered while connecting is closed and nothing is connected', () => {
    // A row or door leading to a page with no connect button is a dead end.
    expect(summarizeMailboxes(view({ connectEnabled: false })).available).toBe(false)
    expect(summarizeMailboxes(null).available).toBe(false)
  })

  it('stays offered for an existing mailbox even while connecting is closed', () => {
    const summary = summarizeMailboxes(view({ connectEnabled: false, connections: [mailbox()] }))
    expect(summary.available).toBe(true)
    expect(summary.canConnect).toBe(false)
  })
})

describe('the owner and the stop of a mailbox', () => {
  it('reads who connected it and when it stopped, and fails closed on anything else', () => {
    const parsed = parseMailConnections({
      data: {
        connections: [
          { ...mailbox(), ownedByYou: true, ownerName: ' Anna Berg ', lastErrorAt: '2026-12-03T06:12:00Z' },
          { ...mailbox({ id: 'c2' }), ownedByYou: 'yes', ownerName: '   ', lastErrorAt: 42 },
        ],
        configured: true,
        connectEnabled: true,
      },
    })
    expect(parsed?.connections.map((c) => [c.ownedByYou, c.ownerName, c.lastErrorAt])).toEqual([
      [true, 'Anna Berg', '2026-12-03T06:12:00Z'],
      [false, null, null],
    ])
  })

  it('puts the owner\'s initials on the avatar, else the address\'s first letter', () => {
    expect(mailboxOwnerInitials({ ownerName: 'Anna Berg', emailAddress: 'x@y.se' })).toBe('AB')
    expect(mailboxOwnerInitials({ ownerName: 'åsa', emailAddress: 'x@y.se' })).toBe('Å')
    expect(mailboxOwnerInitials({ ownerName: null, emailAddress: 'kvitton@example.se' })).toBe('K')
    expect(mailboxOwnerInitials({ ownerName: ' ', emailAddress: '' })).toBe('?')
  })
})

describe('offersGmailConnect', () => {
  it('offers Gmail to a company that may connect and has no mailbox yet', () => {
    expect(offersGmailConnect(view())).toBe(true)
  })

  it('never to a company with a mailbox, working or stopped: those have their own lines', () => {
    expect(offersGmailConnect(view({ connections: [mailbox()] }))).toBe(false)
    expect(offersGmailConnect(view({ connections: [mailbox({ status: 'needs_reconsent' })] }))).toBe(false)
  })

  it('never where connecting is closed or not configured, or before the mailboxes are read', () => {
    expect(offersGmailConnect(view({ connectEnabled: false }))).toBe(false)
    expect(offersGmailConnect(view({ configured: false }))).toBe(false)
    expect(offersGmailConnect(null)).toBe(false)
  })
})

describe('where a mailbox is managed', () => {
  it('is Vägar in, which the OAuth callback lands on', () => {
    expect(MAIL_SETTINGS_HREF).toBe('/settings/ways-in')
  })
})

describe('parseMailCallback', () => {
  it('knows the answer for a mailbox that was already connected', () => {
    expect(parseMailCallback('already_connected')).toBe('already_connected')
  })

  it('accepts every code the OAuth callback sends, scope_missing included', () => {
    for (const code of ['connected', 'denied', 'invalid', 'expired', 'mismatch', 'no_refresh_token', 'no_address', 'no_gmail', 'failed', 'scope_missing']) {
      expect(parseMailCallback(code)).toBe(code)
    }
  })

  it('ignores anything else', () => {
    expect(parseMailCallback(null)).toBeNull()
    expect(parseMailCallback('')).toBeNull()
    expect(parseMailCallback('<script>')).toBeNull()
  })
})

describe('isGoogleConsentUrl', () => {
  it('accepts only Google accounts over https', () => {
    expect(isGoogleConsentUrl('https://accounts.google.com/o/oauth2/v2/auth?scope=x')).toBe(true)
    expect(isGoogleConsentUrl('http://accounts.google.com/o/oauth2/v2/auth')).toBe(false)
    expect(isGoogleConsentUrl('https://accounts.google.com.evil.example/o/oauth2')).toBe(false)
    expect(isGoogleConsentUrl('https://evil.example/?next=https://accounts.google.com')).toBe(false)
    expect(isGoogleConsentUrl('/settings/mail')).toBe(false)
  })
})

describe('requestMailConnect', () => {
  function stubFetch(response: Response | Error) {
    const fetchMock = vi.fn(async () => {
      if (response instanceof Error) throw response
      return response
    })
    vi.stubGlobal('fetch', fetchMock)
    return fetchMock
  }

  it('hands back the consent URL from a POST to the start route', async () => {
    const url = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=x'
    const fetchMock = stubFetch(new Response(JSON.stringify({ url }), { status: 200 }))

    await expect(requestMailConnect()).resolves.toEqual({ ok: true, url })
    expect(fetchMock).toHaveBeenCalledWith('/api/extensions/ext/mail/oauth/start', { method: 'POST' })
  })

  it('refuses to follow a URL that is not Google consent', async () => {
    stubFetch(new Response(JSON.stringify({ url: 'https://evil.example/login' }), { status: 200 }))
    await expect(requestMailConnect()).resolves.toEqual({ ok: false, reason: 'failed' })
  })

  it('names the closed review gate and the missing credentials', async () => {
    stubFetch(new Response(JSON.stringify({ error: 'connect_disabled' }), { status: 403 }))
    await expect(requestMailConnect()).resolves.toEqual({ ok: false, reason: 'connect_disabled' })

    stubFetch(new Response(JSON.stringify({ error: 'provider_not_configured' }), { status: 400 }))
    await expect(requestMailConnect()).resolves.toEqual({ ok: false, reason: 'not_configured' })
  })

  it('never throws', async () => {
    stubFetch(new TypeError('Failed to fetch'))
    await expect(requestMailConnect()).resolves.toEqual({ ok: false, reason: 'failed' })

    stubFetch(new Response('<html>500</html>', { status: 500 }))
    await expect(requestMailConnect()).resolves.toEqual({ ok: false, reason: 'failed' })
  })
})

describe('disconnectMailbox', () => {
  it('deletes by encoded id and reports the outcome', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: { disconnected: true } }), { status: 200 }))
    vi.stubGlobal('fetch', fetchMock)

    await expect(disconnectMailbox('a b&c')).resolves.toEqual({ ok: true })
    expect(fetchMock).toHaveBeenCalledWith('/api/extensions/ext/mail/connections?id=a%20b%26c', { method: 'DELETE' })
  })

  it('tells a refusal by role apart from a failure', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(JSON.stringify({ error: 'disconnect_not_allowed' }), { status: 403 })),
    )
    await expect(disconnectMailbox('c1')).resolves.toEqual({ ok: false, reason: 'not_allowed' })
  })

  it('is a failure on any other refusal or a network error', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 500 })))
    await expect(disconnectMailbox('c1')).resolves.toEqual({ ok: false, reason: 'failed' })

    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    }))
    await expect(disconnectMailbox('c1')).resolves.toEqual({ ok: false, reason: 'failed' })
  })
})

describe('gmailAccessMailto', () => {
  it('writes the request to us, subject and body encoded for a mail program', async () => {
    const { gmailAccessMailto } = await import('@/components/extensions/general/mail-connections')
    const href = gmailAccessMailto('support@accounted.se', 'Gmail i Inkorgen: Åkeri & Söner AB', 'Hej!\n\nGmail-adress: \nFöretag: Åkeri & Söner AB (556677-8899)\n')
    expect(href.startsWith('mailto:support@accounted.se?subject=')).toBe(true)
    const url = new URL(href)
    expect(url.searchParams.get('subject')).toBe('Gmail i Inkorgen: Åkeri & Söner AB')
    expect(url.searchParams.get('body')).toBe('Hej!\n\nGmail-adress: \nFöretag: Åkeri & Söner AB (556677-8899)\n')
  })
})
