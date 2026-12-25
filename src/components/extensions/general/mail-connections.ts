import { notifySessionExpired } from '@/lib/auth/session-timeout-shared'
import { WAYS_IN_HREF } from '@/lib/navigation/settings-sections'

/**
 * The Gmail connections, as the browser sees them.
 *
 * Several surfaces show a mailbox: Vägar in (connect, list, disconnect), the
 * Kopplingar hub row (its state), the Gmail door in Underlag (what is
 * searched, and whether a mailbox has stopped working) and the Inkorg's
 * Saknar underlag (the offer to connect one). What counts as connected, as
 * needing reconnection, or as worth offering at all is decided here once, so
 * they can never disagree about the same mailbox.
 *
 * The routes answer a safe projection and never a token: see
 * extensions/general/mail/lib/connections.ts.
 */

export const MAIL_ROUTE_BASE = '/api/extensions/ext/mail'

/** Vägar in: where a mailbox is connected, reconnected and disconnected. */
export const MAIL_SETTINGS_HREF = WAYS_IN_HREF

/**
 * Where a request to open Gmail goes: Accounted's own inbox, never a
 * white-label brand's support address. Opening Gmail for a company is our
 * operation (Google's test users and the connect allowlist), which a byrå
 * cannot do for its clients.
 */
export const GMAIL_ACCESS_EMAIL = 'support@accounted.se'

/**
 * "Mejla oss": while Gmail is closed for a company (connect-gate.ts), the
 * person asks us to open it by mail instead of meeting a dead end. The mail
 * is written for them, the company named so we know which one to open, with
 * a line for the Gmail address to add.
 */
export function gmailAccessMailto(to: string, subject: string, body: string): string {
  return `mailto:${to}?subject=${encodeURIComponent(subject)}&body=${encodeURIComponent(body)}`
}

/** Google's consent screen. The only place a connect may navigate to. */
const GOOGLE_CONSENT_ORIGIN = 'https://accounts.google.com'

export type MailConnectionStatus = 'active' | 'needs_reconsent' | 'revoked'

const STATUSES: ReadonlySet<string> = new Set(['active', 'needs_reconsent', 'revoked'])

export interface MailConnection {
  id: string
  provider: 'gmail' | 'microsoft'
  emailAddress: string
  scopeLabel: string | null
  status: MailConnectionStatus
  lastSearchedAt: string | null
  lastErrorCode: string | null
  /** When the mailbox last refused to answer; null when it never did, or never could. */
  lastErrorAt: string | null
  /** The person looking connected it. */
  ownedByYou: boolean
  /** Who connected it, when known. */
  ownerName: string | null
  /** The scheduled reader's state of this mailbox; null while the company has no reader (its switch is off). */
  reader: MailReaderState | null
}

/**
 * What the scheduled mail reader (extensions/general/mail/lib/mail-reader.ts)
 * keeps for one mailbox, as the panel reads it.
 */
export interface MailReaderState {
  /** The person who connected the mailbox agreed to new receipts and invoices being read automatically. */
  consented: boolean
  lastReadAt: string | null
  /** What last stopped a read; null after a read that ended well. */
  lastErrorCode: string | null
  /** No read before this; null when free to read. */
  nextReadAt: string | null
  /** The first day a catch-up still under way reads from; null when none runs. */
  catchUpFrom: string | null
}

export interface MailConnectionsView {
  connections: MailConnection[]
  /** The installation has Google OAuth credentials at all. */
  configured: boolean
  /**
   * This company may start a NEW consent. False on hosted while Google's
   * restricted-scope review is open, except for allowlisted companies.
   * Listing and disconnecting existing mailboxes never depend on it.
   */
  connectEnabled: boolean
  /** The company has the scheduled reader (its mail_reader switch is on): each mailbox carries `reader`. */
  readerAvailable: boolean
}

function isMailConnection(value: unknown): value is MailConnection {
  if (!value || typeof value !== 'object') return false
  const row = value as Record<string, unknown>
  return (
    typeof row.id === 'string' &&
    typeof row.emailAddress === 'string' &&
    typeof row.status === 'string' &&
    STATUSES.has(row.status)
  )
}

function readerStateOf(value: unknown): MailReaderState | null {
  if (!value || typeof value !== 'object') return null
  const raw = value as Record<string, unknown>
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v : null)
  return {
    consented: text(raw.consentedAt) !== null,
    lastReadAt: text(raw.lastReadAt),
    lastErrorCode: text(raw.lastErrorCode),
    nextReadAt: text(raw.nextReadAt),
    catchUpFrom: text(raw.catchUpFrom),
  }
}

/**
 * Read the connections route's body. Null when it is not the shape the
 * contract promises: a surface then says it could not read the mailboxes
 * rather than listing a half-parsed one.
 */
export function parseMailConnections(body: unknown): MailConnectionsView | null {
  const data = (body as { data?: unknown } | null)?.data
  if (!data || typeof data !== 'object') return null
  const raw = data as { connections?: unknown; configured?: unknown; connectEnabled?: unknown; readerAvailable?: unknown }
  const readerAvailable = raw.readerAvailable === true
  if (!Array.isArray(raw.connections)) return null
  return {
    connections: raw.connections.filter(isMailConnection).map((row) => ({
      id: row.id,
      provider: row.provider === 'microsoft' ? 'microsoft' : 'gmail',
      emailAddress: row.emailAddress,
      scopeLabel: typeof row.scopeLabel === 'string' ? row.scopeLabel : null,
      status: row.status,
      lastSearchedAt: typeof row.lastSearchedAt === 'string' ? row.lastSearchedAt : null,
      lastErrorCode: typeof row.lastErrorCode === 'string' ? row.lastErrorCode : null,
      lastErrorAt: typeof row.lastErrorAt === 'string' ? row.lastErrorAt : null,
      ownedByYou: row.ownedByYou === true,
      ownerName: typeof row.ownerName === 'string' && row.ownerName.trim() ? row.ownerName.trim() : null,
      reader: readerAvailable ? (readerStateOf((row as unknown as { reader?: unknown }).reader) ?? NO_READING) : null,
    })),
    // Fail closed: an answer that does not say it may connect offers no
    // connect button.
    configured: raw.configured === true,
    connectEnabled: raw.connectEnabled === true,
    readerAvailable,
  }
}

/** A mailbox the reader has no state for: not consented, never read. */
const NO_READING: MailReaderState = { consented: false, lastReadAt: null, lastErrorCode: null, nextReadAt: null, catchUpFrom: null }

/**
 * What the reader line of a mailbox says, from its state: nothing while the
 * consent is off; when on, when it last read, or, while it stands still, why
 * in one calm word. The codes are the reader's own and Connect's mail family
 * codes (reader_last_error_code); a reconnect is asked for the way the
 * mailbox row asks for one.
 */
export type MailReaderLine =
  | { kind: 'off' }
  | { kind: 'read'; at: string }
  | { kind: 'not_yet' }
  | { kind: 'reconnect' }
  | { kind: 'no_mailbox' }
  | { kind: 'retrying' }
  | { kind: 'catching_up'; since: string }

export function mailReaderLine(reader: MailReaderState | null): MailReaderLine {
  if (!reader?.consented) return { kind: 'off' }
  if (reader.lastErrorCode === 'CONNECTOR_MAIL_RECONNECT_REQUIRED') return { kind: 'reconnect' }
  if (reader.lastErrorCode === 'CONNECTOR_MAIL_MAILBOX_NOT_FOUND') return { kind: 'no_mailbox' }
  // A first read of the year's mail goes a page at a time, paced by the mailbox's own limit: the pause between
  // pages is the plan, not a fault, so the line says what is happening rather than that it waits to try again.
  if (reader.catchUpFrom) return { kind: 'catching_up', since: reader.catchUpFrom }
  if (reader.lastErrorCode) return { kind: 'retrying' }
  return reader.lastReadAt ? { kind: 'read', at: reader.lastReadAt } : { kind: 'not_yet' }
}

/**
 * Whether the company's mailboxes are read automatically once their owner
 * agrees: the company has the reader (its mail_reader switch), connecting a
 * new mailbox turns the reading on, and every owner has the switch. The
 * access text, the line beside Koppla Gmail and the dialog Koppla Gmail
 * opens before Google's screen (GmailConnectDialog) then say so.
 */
export function readsAutomatically(view: MailConnectionsView | null): boolean {
  return !!view?.readerAvailable
}

/** Give or take back the consent to read one's own mailbox on a schedule. Never throws. */
export async function setMailReader(id: string, on: boolean): Promise<{ ok: boolean }> {
  try {
    const response = await fetch(`${MAIL_ROUTE_BASE}/connections/reader`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id, on }),
    })
    if (response.ok) return { ok: true }
    notifySessionExpired(response)
    return { ok: false }
  } catch {
    return { ok: false }
  }
}

/** GET the company's mailboxes. Throws on anything but a well-formed answer. */
export async function fetchMailConnections(): Promise<MailConnectionsView> {
  const response = await fetch(`${MAIL_ROUTE_BASE}/connections`, { cache: 'no-store' })
  if (!response.ok) {
    notifySessionExpired(response)
    throw new Error(`mail connections answered ${response.status}`)
  }
  const view = parseMailConnections(await response.json())
  if (!view) throw new Error('mail connections answered an unexpected body')
  return view
}

/**
 * Why a mailbox cannot be read until its owner connects it again, or null
 * while it can be. `scope_missing`: the Gmail box was left unticked on
 * Google's consent screen. `access_ended`: Google refused the refresh token
 * (revoked, expired or a changed password). Anything else is not a state the
 * person can act on differently, so it gets the plain "reconnect" line.
 */
export type ReconnectReason = 'scope_missing' | 'access_ended' | 'other'

export function reconnectReason(
  connection: Pick<MailConnection, 'status' | 'lastErrorCode'>,
): ReconnectReason | null {
  if (connection.status === 'active') return null
  if (connection.lastErrorCode === 'scope_missing') return 'scope_missing'
  if (connection.lastErrorCode === 'invalid_grant') return 'access_ended'
  return 'other'
}

/**
 * A mailbox's state in one line, the same wherever the mailbox shows (its
 * tile on Källor, its manage dialog). A mailbox that stopped says why; while
 * its owner has the reader on, what the reader did, since reading is how its
 * mail comes in; otherwise the receipt search's, the search being the way in
 * then. One state, never both: "Inte genomsökt än" beside "Läste senast"
 * said two things about one mailbox.
 */
export type MailboxStateLine =
  | { kind: 'stopped'; reason: ReconnectReason; since: string | null }
  | { kind: 'reader'; line: Exclude<MailReaderLine, { kind: 'off' }> }
  | { kind: 'searched'; at: string }
  | { kind: 'never_searched' }

export function mailboxStateLine(
  connection: Pick<MailConnection, 'status' | 'lastErrorCode' | 'lastErrorAt' | 'lastSearchedAt' | 'reader'>,
): MailboxStateLine {
  const reason = reconnectReason(connection)
  if (reason) return { kind: 'stopped', reason, since: connection.lastErrorAt }
  const reader = mailReaderLine(connection.reader)
  if (reader.kind !== 'off') return { kind: 'reader', line: reader }
  return connection.lastSearchedAt ? { kind: 'searched', at: connection.lastSearchedAt } : { kind: 'never_searched' }
}

export interface MailboxSummary {
  /** Mailboxes the hunt reads. A row that needs a new consent is not one. */
  active: MailConnection[]
  needsReconnect: MailConnection[]
  /** A consent (connect or reconnect) can be started for this company. */
  canConnect: boolean
  /**
   * Worth offering at all: a mailbox exists, or this company can connect one.
   * While Google's review keeps connecting closed, a row or a door that only
   * leads to a page without a connect button is a dead end.
   */
  available: boolean
}

/**
 * Whether to offer connecting Gmail where a purchase lacks its underlag: the
 * company may start a consent and has no mailbox yet. A company with a
 * mailbox, a working one or one that stopped, has its own lines for it
 * (Vägar in, and the Hem line for one that stopped).
 */
export function offersGmailConnect(view: MailConnectionsView | null): boolean {
  return summarizeMailboxes(view).canConnect && (view?.connections.length ?? 0) === 0
}

/**
 * The letters on a mailbox owner's avatar: the first letters of the first two
 * words of their name, else the first letter of the address.
 */
export function mailboxOwnerInitials(connection: Pick<MailConnection, 'ownerName' | 'emailAddress'>): string {
  const words = (connection.ownerName ?? '').trim().split(/\s+/).filter(Boolean)
  const letters = words.length > 1 ? `${words[0]![0]}${words[1]![0]}` : (words[0]?.[0] ?? connection.emailAddress.trim()[0] ?? '')
  return letters.toUpperCase() || '?'
}

export function summarizeMailboxes(view: MailConnectionsView | null): MailboxSummary {
  const connections = view?.connections ?? []
  const canConnect = !!view && view.configured && view.connectEnabled
  return {
    active: connections.filter((c) => c.status === 'active'),
    needsReconnect: connections.filter((c) => c.status !== 'active'),
    canConnect,
    available: connections.length > 0 || canConnect,
  }
}

/**
 * Where the OAuth callback sends the browser back: Vägar in, ?mail=<code>.
 * `already_connected` comes with ?connection=<id>: Google answered with a
 * mailbox the company already reads.
 */
export const MAIL_CALLBACK_CODES = [
  'connected',
  'already_connected',
  'denied',
  'invalid',
  'expired',
  'mismatch',
  'no_refresh_token',
  'no_address',
  'no_gmail',
  'failed',
  'scope_missing',
] as const

export type MailCallbackCode = (typeof MAIL_CALLBACK_CODES)[number]

export function parseMailCallback(raw: string | null): MailCallbackCode | null {
  return raw && (MAIL_CALLBACK_CODES as readonly string[]).includes(raw) ? (raw as MailCallbackCode) : null
}

/**
 * Only Google's own consent screen. The route builds the URL, but the browser
 * following whatever an answer contains would turn a compromised or proxied
 * response into an open redirect on the page that hands out mailbox access.
 */
export function isGoogleConsentUrl(url: string): boolean {
  try {
    return new URL(url).origin === GOOGLE_CONSENT_ORIGIN
  } catch {
    // not a URL: not Google's consent screen, so it is refused
    return false
  }
}

/** Why Google's consent screen could not be opened. */
export type MailConnectRefusal = 'connect_disabled' | 'not_configured' | 'failed'

export type MailConnectStart = { ok: true; url: string } | { ok: false; reason: MailConnectRefusal }

/** Ask the route for Google's consent URL. Never throws. */
export async function requestMailConnect(): Promise<MailConnectStart> {
  try {
    const response = await fetch(`${MAIL_ROUTE_BASE}/oauth/start`, { method: 'POST' })
    const body = (await response.json().catch(() => null)) as { url?: unknown; error?: unknown } | null
    if (response.ok && typeof body?.url === 'string' && isGoogleConsentUrl(body.url)) {
      return { ok: true, url: body.url }
    }
    if (response.status === 403 && body?.error === 'connect_disabled') {
      return { ok: false, reason: 'connect_disabled' }
    }
    if (response.status === 400 && body?.error === 'provider_not_configured') {
      return { ok: false, reason: 'not_configured' }
    }
    notifySessionExpired(response)
    return { ok: false, reason: 'failed' }
  } catch {
    return { ok: false, reason: 'failed' }
  }
}

export type MailDisconnectResult = { ok: true } | { ok: false; reason: 'not_allowed' | 'failed' }

/**
 * DELETE one mailbox. The route also revokes the grant at Google. Never throws.
 *
 * `not_allowed` is the route saying this person neither connected the
 * mailbox nor is an owner or admin: trying again cannot help, so the panel
 * says who can instead.
 */
export async function disconnectMailbox(id: string): Promise<MailDisconnectResult> {
  try {
    const response = await fetch(`${MAIL_ROUTE_BASE}/connections?id=${encodeURIComponent(id)}`, {
      method: 'DELETE',
    })
    if (response.ok) return { ok: true }
    const body = (await response.json().catch(() => null)) as { error?: unknown } | null
    if (response.status === 403 && body?.error === 'disconnect_not_allowed') {
      return { ok: false, reason: 'not_allowed' }
    }
    notifySessionExpired(response)
    return { ok: false, reason: 'failed' }
  } catch {
    return { ok: false, reason: 'failed' }
  }
}
