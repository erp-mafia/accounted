import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'

/**
 * The Gmail OAuth callback must be completed by the user who started it.
 *
 * The signed state carries userId + companyId and proves the flow was started
 * by us for that user. It does not prove that the browser now finishing it is
 * that user: Google's authorize URL is shareable, so a victim lured into
 * approving a consent someone else started would have THEIR mailbox saved
 * (with the service client, no RLS) under the initiator's company. The
 * callback now binds the completion to the initiator's own cookie session
 * before the code is exchanged. The binding helper is the real one; only the
 * session behind it is faked.
 */

vi.mock('@/lib/mail-search/service', () => ({ registerMailSearchService: vi.fn() }))
vi.mock('../lib/search-service', () => ({ GmailSearchService: class GmailSearchService {} }))
vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: vi.fn(() => ({})) }))

// The scope check (lacksGmailScope) is the real one; only the network calls
// are faked.
vi.mock('../lib/google-oauth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/google-oauth')>()),
  buildAuthorizationUrl: vi.fn(),
  exchangeCodeForTokens: vi.fn(),
  getGoogleOAuthEnv: vi.fn(() => ({})),
  isGoogleMailConfigured: vi.fn(() => true),
  revokeGoogleToken: vi.fn(),
}))

vi.mock('../lib/connections', () => ({
  SCOPE_MISSING: 'scope_missing',
  disconnect: vi.fn(),
  listConnections: vi.fn(),
  saveConnection: vi.fn(),
}))

// The mailbox address comes from Gmail's profile endpoint (gmail.readonly),
// not from an id_token: the consent request carries that one scope only.
vi.mock('../lib/gmail-client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/gmail-client')>()),
  getMailboxAddress: vi.fn(),
}))

// Connecting a new mailbox is the consent to automatic reading: the consent
// write and the watch after it are the reader's own, faked here.
vi.mock('../lib/mail-reader-state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/mail-reader-state')>()),
  setReaderConsent: vi.fn(),
}))
vi.mock('../lib/mail-push', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/mail-push')>()),
  afterConsentChange: vi.fn(),
}))

// Only this host resolves in the brands table: a registered white-label domain.
const BRAND_ORIGIN = 'https://books.partner.example'
vi.mock('@/lib/branding/resolve', () => ({
  resolveBrandResultByHost: vi.fn(async (host: string) => ({
    brand: host === 'books.partner.example' ? { domain: host } : null,
    lookupFailed: false,
  })),
}))

const { mockCreateClient } = vi.hoisted(() => ({ mockCreateClient: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({
  createClient: mockCreateClient,
  createServiceClient: vi.fn(),
}))

import { mailExtension } from '../index'
import { createOAuthFlow, createOAuthState } from '../lib/crypto'
import {
  GMAIL_READONLY_SCOPE,
  exchangeCodeForTokens,
  getGoogleOAuthEnv,
  revokeGoogleToken,
} from '../lib/google-oauth'
import { getMailboxAddress, NoGmailMailboxError } from '../lib/gmail-client'
import { saveConnection } from '../lib/connections'
import { setReaderConsent } from '../lib/mail-reader-state'
import { afterConsentChange } from '../lib/mail-push'
import { testRoutes } from '@/tests/helpers'

const APP_URL = 'https://app.example'
const CALLBACK_PATH = '/api/extensions/ext/mail/oauth/callback'

const callbackRoute = () =>
  testRoutes(mailExtension).find((r) => r.method === 'GET' && r.path === '/oauth/callback')!

/** The browser completing the callback is signed in as `userId` (or nobody). */
/**
 * The browser completing the callback is signed in as `userId` (or nobody),
 * with `role` in the state's company, which RLS shows unless it is archived.
 */
function useSession(
  userId: string | null,
  { role = 'owner', companyVisible = true }: { role?: string; companyVisible?: boolean } = {},
) {
  mockCreateClient.mockResolvedValue({
    auth: {
      getUser: vi.fn().mockResolvedValue({
        data: { user: userId ? { id: userId } : null },
        error: null,
      }),
    },
    from: (table: string) => {
      const chain: Record<string, unknown> = {}
      chain.select = () => chain
      chain.eq = () => chain
      chain.maybeSingle = () =>
        Promise.resolve(
          table === 'companies'
            ? { data: companyVisible ? { id: 'company-1' } : null, error: null }
            : { data: { role }, error: null },
        )
      return chain
    },
  })
}

function callbackRequest(state: string, origin = APP_URL) {
  const url = new URL(`${origin}${CALLBACK_PATH}`)
  url.searchParams.set('code', 'google-code')
  url.searchParams.set('state', state)
  return new Request(url.toString())
}

describe('mail GET /oauth/callback: the completing session must be the initiator', () => {
  let state: string

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('NEXT_PUBLIC_APP_URL', APP_URL)
    // 32 bytes of hex so createOAuthState/verifyOAuthState use a real key.
    vi.stubEnv('MAIL_TOKEN_ENCRYPTION_KEY', '00'.repeat(32))
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'false')
    vi.stubEnv('GOOGLE_MAIL_CONNECT_COMPANY_IDS', 'company-1')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    state = createOAuthState('user-1', 'company-1')
    ;(exchangeCodeForTokens as Mock).mockResolvedValue({
      refreshToken: 'refresh-1',
      accessToken: 'access-1',
      expiresAt: '2030-01-01T00:00:00Z',
      scopes: ['https://www.googleapis.com/auth/gmail.readonly'],
    })
    ;(getMailboxAddress as Mock).mockResolvedValue('ekonomi@example.se')
    ;(saveConnection as Mock).mockResolvedValue({ id: 'conn-1', alreadyActive: false, created: true })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('saves the grant for the state user when the session is that user', async () => {
    useSession('user-1')

    const res = await callbackRoute().handler(callbackRequest(state))

    expect(res.status).toBe(307)
    expect(res.headers.get('location')).toBe(`${APP_URL}/settings/ways-in?mail=connected`)
    expect(exchangeCodeForTokens).toHaveBeenCalledTimes(1)
    expect(saveConnection).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        companyId: 'company-1',
        userId: 'user-1',
        provider: 'gmail',
        emailAddress: 'ekonomi@example.se',
      }),
    )
    // The address is read with the freshly granted token, under the one scope.
    expect(getMailboxAddress).toHaveBeenCalledWith('access-1')
  })

  it('says the mailbox is already connected when Google answers with one this company reads', async () => {
    // One Google account signed in, "Koppla en brevlåda till" pressed, and the
    // same account picked again: nothing new was connected, and the page names
    // the mailbox by its id rather than carrying the address in the URL.
    useSession('user-1')
    ;(saveConnection as Mock).mockResolvedValue({ id: 'conn-7', alreadyActive: true, created: false })

    const res = await callbackRoute().handler(callbackRequest(state))

    expect(res.headers.get('location')).toBe(`${APP_URL}/settings/ways-in?mail=already_connected&connection=conn-7`)
    expect(res.headers.get('location')).not.toContain('ekonomi')
    // The grant itself is still refreshed, as any re-grant is.
    expect(saveConnection).toHaveBeenCalledTimes(1)
  })

  it('saves nothing when Gmail returns no address for the grant', async () => {
    useSession('user-1')
    ;(getMailboxAddress as Mock).mockResolvedValue(null)

    const res = await callbackRoute().handler(callbackRequest(state))

    expect(res.headers.get('location')).toBe(`${APP_URL}/settings/ways-in?mail=no_address`)
    expect(saveConnection).not.toHaveBeenCalled()
  })

  it('says so when the Google account has no Gmail, and revokes the grant nothing can be read with', async () => {
    useSession('user-1')
    ;(getMailboxAddress as Mock).mockRejectedValue(new NoGmailMailboxError(new Error('Gmail 400')))
    ;(revokeGoogleToken as Mock).mockResolvedValue({ outcome: 'revoked', status: 200, error: null })

    const res = await callbackRoute().handler(callbackRequest(state))

    expect(res.headers.get('location')).toBe(`${APP_URL}/settings/ways-in?mail=no_gmail`)
    expect(revokeGoogleToken).toHaveBeenCalledTimes(1)
    expect(saveConnection).not.toHaveBeenCalled()
  })

  it('refuses a completion by a different signed-in user: no exchange, no save', async () => {
    // The victim (user-2) was lured into approving user-1's consent.
    useSession('user-2')

    const res = await callbackRoute().handler(callbackRequest(state))

    expect(res.status).toBe(307)
    expect(res.headers.get('location')).toBe(`${APP_URL}/settings/ways-in?mail=mismatch`)
    expect(exchangeCodeForTokens).not.toHaveBeenCalled()
    expect(saveConnection).not.toHaveBeenCalled()
  })

  it('sends a session-less completion to login with the callback as next, saving nothing', async () => {
    useSession(null)

    const res = await callbackRoute().handler(callbackRequest(state))

    expect(res.status).toBe(307)
    const location = new URL(res.headers.get('location') as string)
    expect(location.origin).toBe(APP_URL)
    expect(location.pathname).toBe('/login')
    // Same-origin relative path + query: the only form the login page's
    // safeReturnTo accepts. Signing in re-runs the callback with the same
    // code and (still unexpired) state.
    const next = location.searchParams.get('next') as string
    expect(next.startsWith(`${CALLBACK_PATH}?`)).toBe(true)
    expect(new URL(next, APP_URL).searchParams.get('state')).toBe(state)
    expect(exchangeCodeForTokens).not.toHaveBeenCalled()
    expect(saveConnection).not.toHaveBeenCalled()
  })

  it('still rejects a forged or expired state before ever reading the session', async () => {
    useSession('user-1')

    const res = await callbackRoute().handler(callbackRequest('not-a-real-state'))

    expect(res.headers.get('location')).toBe(`${APP_URL}/settings/ways-in?mail=expired`)
    expect(mockCreateClient).not.toHaveBeenCalled()
    expect(saveConnection).not.toHaveBeenCalled()
  })
})

describe('mail GET /oauth/callback: what Google returned decides what is saved', () => {
  let state: string

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('NEXT_PUBLIC_APP_URL', APP_URL)
    vi.stubEnv('MAIL_TOKEN_ENCRYPTION_KEY', '00'.repeat(32))
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'false')
    vi.stubEnv('GOOGLE_MAIL_CONNECT_COMPANY_IDS', 'company-1')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.spyOn(console, 'info').mockImplementation(() => {})
    state = createOAuthState('user-1', 'company-1')
    useSession('user-1')
    ;(getMailboxAddress as Mock).mockResolvedValue('ekonomi@example.se')
    ;(saveConnection as Mock).mockResolvedValue({ id: 'conn-1', alreadyActive: false, created: true })
    ;(revokeGoogleToken as Mock).mockResolvedValue({ outcome: 'revoked', status: 200, error: null })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  function grant(scopes: string[], refreshToken: string | null = 'refresh-1') {
    ;(exchangeCodeForTokens as Mock).mockResolvedValue({
      refreshToken,
      accessToken: 'access-1',
      expiresAt: new Date('2030-01-01T00:00:00Z'),
      scopes,
    })
  }

  it('refuses a grant whose Gmail box was unticked: saves nothing and revokes it', async () => {
    // Google's consent screen lets a person untick a scope and still approve.
    // Such a grant used to be saved as an active mailbox that failed every
    // search.
    grant(['openid', 'https://www.googleapis.com/auth/userinfo.email'])

    const res = await callbackRoute().handler(callbackRequest(state))

    expect(res.headers.get('location')).toBe(`${APP_URL}/settings/ways-in?mail=scope_missing`)
    expect(saveConnection).not.toHaveBeenCalled()
    // Not even asked for the address: the profile call needs the scope too.
    expect(getMailboxAddress).not.toHaveBeenCalled()
    // The unused grant does not linger in the person's Google account.
    expect(revokeGoogleToken).toHaveBeenCalledWith('refresh-1')
  })

  it('revokes with the access token when the scope-less grant carried no refresh token', async () => {
    grant(['openid'], null)

    const res = await callbackRoute().handler(callbackRequest(state))

    expect(res.headers.get('location')).toBe(`${APP_URL}/settings/ways-in?mail=scope_missing`)
    expect(revokeGoogleToken).toHaveBeenCalledWith('access-1')
  })

  it('still answers scope_missing when Google does not confirm the revocation', async () => {
    grant(['openid'])
    ;(revokeGoogleToken as Mock).mockResolvedValue({ outcome: 'failed', status: null, error: 'TimeoutError' })

    const res = await callbackRoute().handler(callbackRequest(state))

    expect(res.headers.get('location')).toBe(`${APP_URL}/settings/ways-in?mail=scope_missing`)
    expect(saveConnection).not.toHaveBeenCalled()
  })

  it('keeps a grant that carries gmail.readonly next to other scopes', async () => {
    grant(['openid', GMAIL_READONLY_SCOPE, 'https://www.googleapis.com/auth/userinfo.email'])

    const res = await callbackRoute().handler(callbackRequest(state))

    expect(res.headers.get('location')).toBe(`${APP_URL}/settings/ways-in?mail=connected`)
    expect(revokeGoogleToken).not.toHaveBeenCalled()
  })

  it('reads an unstated scope list as the scope requested (RFC 6749 5.1)', async () => {
    grant([])

    const res = await callbackRoute().handler(callbackRequest(state))

    expect(res.headers.get('location')).toBe(`${APP_URL}/settings/ways-in?mail=connected`)
    expect(revokeGoogleToken).not.toHaveBeenCalled()
  })

  it('answers no_refresh_token, and leaves the existing grant alone', async () => {
    // Google withholds a refresh token when the account already holds a
    // grant for this client, which another company may be using: revoking
    // it here would disconnect that one.
    grant([GMAIL_READONLY_SCOPE], null)

    const res = await callbackRoute().handler(callbackRequest(state))

    expect(res.headers.get('location')).toBe(`${APP_URL}/settings/ways-in?mail=no_refresh_token`)
    expect(saveConnection).not.toHaveBeenCalled()
    expect(revokeGoogleToken).not.toHaveBeenCalled()
  })

  it('answers denied when the person declined on Google, before anything else runs', async () => {
    const url = new URL(`${APP_URL}${CALLBACK_PATH}`)
    url.searchParams.set('error', 'access_denied')
    url.searchParams.set('state', state)

    const res = await callbackRoute().handler(new Request(url.toString()))

    expect(res.headers.get('location')).toBe(`${APP_URL}/settings/ways-in?mail=denied`)
    expect(mockCreateClient).not.toHaveBeenCalled()
    expect(exchangeCodeForTokens).not.toHaveBeenCalled()
  })

  it('answers invalid for a callback missing its code or state', async () => {
    const noCode = new URL(`${APP_URL}${CALLBACK_PATH}`)
    noCode.searchParams.set('state', state)
    const noState = new URL(`${APP_URL}${CALLBACK_PATH}`)
    noState.searchParams.set('code', 'google-code')

    for (const url of [noCode, noState]) {
      const res = await callbackRoute().handler(new Request(url.toString()))
      expect(res.headers.get('location')).toBe(`${APP_URL}/settings/ways-in?mail=invalid`)
    }
    expect(exchangeCodeForTokens).not.toHaveBeenCalled()
    expect(saveConnection).not.toHaveBeenCalled()
  })

  it('re-checks the connect gate at completion: a company taken off it gets nothing saved', async () => {
    vi.stubEnv('GOOGLE_MAIL_CONNECT_COMPANY_IDS', 'another-company')
    grant([GMAIL_READONLY_SCOPE])

    const res = await callbackRoute().handler(callbackRequest(state))

    expect(res.headers.get('location')).toBe(`${APP_URL}/settings/ways-in?mail=failed`)
    // Refused before the exchange, so no grant is even issued a token.
    expect(exchangeCodeForTokens).not.toHaveBeenCalled()
    expect(saveConnection).not.toHaveBeenCalled()
  })

  it('saves nothing for a company archived since the consent started', async () => {
    useSession('user-1', { companyVisible: false })
    grant([GMAIL_READONLY_SCOPE])

    const res = await callbackRoute().handler(callbackRequest(state))

    expect(res.headers.get('location')).toBe(`${APP_URL}/settings/ways-in?mail=failed`)
    expect(exchangeCodeForTokens).not.toHaveBeenCalled()
    expect(saveConnection).not.toHaveBeenCalled()
  })

  it('saves nothing for someone who has become a viewer since the consent started', async () => {
    useSession('user-1', { role: 'viewer' })
    grant([GMAIL_READONLY_SCOPE])

    const res = await callbackRoute().handler(callbackRequest(state))

    expect(res.headers.get('location')).toBe(`${APP_URL}/settings/ways-in?mail=failed`)
    expect(exchangeCodeForTokens).not.toHaveBeenCalled()
    expect(saveConnection).not.toHaveBeenCalled()
  })

  it('redeems the code with the PKCE verifier sealed in the state', async () => {
    const withVerifier = createOAuthState('user-1', 'company-1', 'verifier-from-start')
    grant([GMAIL_READONLY_SCOPE])

    await callbackRoute().handler(callbackRequest(withVerifier))

    expect(exchangeCodeForTokens).toHaveBeenCalledWith(expect.anything(), 'google-code', 'verifier-from-start')
  })

  it('still completes a flow started before PKCE, without a verifier', async () => {
    grant([GMAIL_READONLY_SCOPE])

    const res = await callbackRoute().handler(callbackRequest(state))

    expect(res.headers.get('location')).toBe(`${APP_URL}/settings/ways-in?mail=connected`)
    expect(exchangeCodeForTokens).toHaveBeenCalledWith(expect.anything(), 'google-code', null)
  })

  it('answers failed when the code exchange itself fails, saving nothing', async () => {
    ;(exchangeCodeForTokens as Mock).mockRejectedValue(new Error('invalid_grant'))

    const res = await callbackRoute().handler(callbackRequest(state))

    expect(res.headers.get('location')).toBe(`${APP_URL}/settings/ways-in?mail=failed`)
    expect(saveConnection).not.toHaveBeenCalled()
  })
})

// Google redirects every consent to the one registered callback on the
// canonical host, while the session cookie is host-only: someone who started
// on a white-label domain arrives signed out. The signed state carries the
// origin the consent started on, and every exit of the callback goes there.
describe('mail GET /oauth/callback: a consent started on a white-label domain', () => {
  let brandState: string

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('NEXT_PUBLIC_APP_URL', APP_URL)
    vi.stubEnv('MAIL_TOKEN_ENCRYPTION_KEY', '00'.repeat(32))
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'false')
    vi.stubEnv('GOOGLE_MAIL_CONNECT_COMPANY_IDS', 'company-1')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    brandState = createOAuthFlow('user-1', 'company-1', BRAND_ORIGIN).state
    ;(exchangeCodeForTokens as Mock).mockResolvedValue({
      refreshToken: 'refresh-1',
      accessToken: 'access-1',
      expiresAt: '2030-01-01T00:00:00Z',
      scopes: [GMAIL_READONLY_SCOPE],
    })
    ;(getMailboxAddress as Mock).mockResolvedValue('ekonomi@example.se')
    ;(saveConnection as Mock).mockResolvedValue({ id: 'conn-1', alreadyActive: false })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('sends the signed-out callback to the login on the brand host, saving nothing', async () => {
    useSession(null)

    const res = await callbackRoute().handler(callbackRequest(brandState))

    const location = new URL(res.headers.get('location') as string)
    expect(location.origin).toBe(BRAND_ORIGIN)
    expect(location.pathname).toBe('/login')
    const next = location.searchParams.get('next') as string
    expect(next.startsWith(`${CALLBACK_PATH}?`)).toBe(true)
    expect(new URL(next, BRAND_ORIGIN).searchParams.get('state')).toBe(brandState)
    expect(exchangeCodeForTokens).not.toHaveBeenCalled()
    expect(saveConnection).not.toHaveBeenCalled()
  })

  it('completes on the brand host with the canonical redirect URI and lands there', async () => {
    useSession('user-1')

    // The brand login forwards straight back into the callback on its own host.
    const res = await callbackRoute().handler(callbackRequest(brandState, BRAND_ORIGIN))

    expect(res.headers.get('location')).toBe(`${BRAND_ORIGIN}/settings/ways-in?mail=connected`)
    // Both OAuth legs must send the redirect URI registered with Google.
    expect(getGoogleOAuthEnv).toHaveBeenCalledWith(APP_URL)
    expect(saveConnection).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }),
    )
  })

  it('returns a denied consent to the brand host', async () => {
    const url = new URL(`${APP_URL}${CALLBACK_PATH}`)
    url.searchParams.set('error', 'access_denied')
    url.searchParams.set('state', brandState)

    const res = await callbackRoute().handler(new Request(url.toString()))

    expect(res.headers.get('location')).toBe(`${BRAND_ORIGIN}/settings/ways-in?mail=denied`)
  })

  it('returns a completion by a different user to the brand host, saving nothing', async () => {
    useSession('user-2')

    const res = await callbackRoute().handler(callbackRequest(brandState))

    expect(res.headers.get('location')).toBe(`${BRAND_ORIGIN}/settings/ways-in?mail=mismatch`)
    expect(exchangeCodeForTokens).not.toHaveBeenCalled()
  })

  it('keeps a state minted before the origin was sealed on the canonical host', async () => {
    useSession(null)

    const res = await callbackRoute().handler(callbackRequest(createOAuthState('user-1', 'company-1')))

    expect(new URL(res.headers.get('location') as string).origin).toBe(APP_URL)
  })
})

describe('mail GET /oauth/callback: connecting a new mailbox turns on its automatic reading', () => {
  let state: string

  beforeEach(() => {
    vi.clearAllMocks()
    vi.stubEnv('NEXT_PUBLIC_APP_URL', APP_URL)
    vi.stubEnv('MAIL_TOKEN_ENCRYPTION_KEY', '00'.repeat(32))
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'false')
    vi.stubEnv('GOOGLE_MAIL_CONNECT_COMPANY_IDS', 'company-1')
    vi.stubEnv('MAIL_READER_COMPANY_IDS', '*')
    vi.spyOn(console, 'warn').mockImplementation(() => {})
    vi.spyOn(console, 'error').mockImplementation(() => {})
    state = createOAuthState('user-1', 'company-1')
    useSession('user-1')
    ;(exchangeCodeForTokens as Mock).mockResolvedValue({
      refreshToken: 'refresh-1',
      accessToken: 'access-1',
      expiresAt: new Date('2030-01-01T00:00:00Z'),
      scopes: [GMAIL_READONLY_SCOPE],
    })
    ;(getMailboxAddress as Mock).mockResolvedValue('ekonomi@example.se')
    ;(saveConnection as Mock).mockResolvedValue({ id: 'conn-1', alreadyActive: false, created: true })
    ;(setReaderConsent as Mock).mockResolvedValue('ok')
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('gives the connecting person\'s consent, as the switch does, and starts the watch after it', async () => {
    const res = await callbackRoute().handler(callbackRequest(state))

    expect(res.headers.get('location')).toBe(`${APP_URL}/settings/ways-in?mail=connected`)
    expect(setReaderConsent).toHaveBeenCalledTimes(1)
    expect(setReaderConsent).toHaveBeenCalledWith(expect.anything(), {
      companyId: 'company-1',
      connectionId: 'conn-1',
      userId: 'user-1',
      on: true,
      now: expect.any(Number),
    })
    expect(afterConsentChange).toHaveBeenCalledWith(expect.anything(), { companyId: 'company-1', connectionId: 'conn-1', on: true })
  })

  it('gives none while the company has no reader', async () => {
    vi.stubEnv('MAIL_READER_COMPANY_IDS', '')

    const res = await callbackRoute().handler(callbackRequest(state))

    expect(res.headers.get('location')).toBe(`${APP_URL}/settings/ways-in?mail=connected`)
    expect(setReaderConsent).not.toHaveBeenCalled()
    expect(afterConsentChange).not.toHaveBeenCalled()
  })

  it('leaves a mailbox the company already reads as it was', async () => {
    ;(saveConnection as Mock).mockResolvedValue({ id: 'conn-7', alreadyActive: true, created: false })

    const res = await callbackRoute().handler(callbackRequest(state))

    expect(res.headers.get('location')).toBe(`${APP_URL}/settings/ways-in?mail=already_connected&connection=conn-7`)
    expect(setReaderConsent).not.toHaveBeenCalled()
    expect(afterConsentChange).not.toHaveBeenCalled()
  })

  it('leaves a mailbox connected again after it stopped with the choice it had', async () => {
    // Its row was there: connected under the search alone, it stays off until its owner turns it on.
    ;(saveConnection as Mock).mockResolvedValue({ id: 'conn-3', alreadyActive: false, created: false })

    const res = await callbackRoute().handler(callbackRequest(state))

    expect(res.headers.get('location')).toBe(`${APP_URL}/settings/ways-in?mail=connected`)
    expect(setReaderConsent).not.toHaveBeenCalled()
    expect(afterConsentChange).not.toHaveBeenCalled()
  })

  it('still connects when the consent cannot be written: the switch is there to turn it on', async () => {
    ;(setReaderConsent as Mock).mockRejectedValue(new Error('db down'))

    const res = await callbackRoute().handler(callbackRequest(state))

    expect(res.headers.get('location')).toBe(`${APP_URL}/settings/ways-in?mail=connected`)
    expect(afterConsentChange).not.toHaveBeenCalled()
  })
})
