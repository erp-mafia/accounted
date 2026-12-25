/* eslint-disable @typescript-eslint/no-explicit-any */
import { NextResponse } from 'next/server'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'

// The route is exercised through the extension registration; the connector
// seam, the paywall gate and the flow store are mocked so the test pins ONLY
// the /authorize wiring: what is recorded, and where the browser is sent.
const { mockConnectorMode, mockStartAuth } = vi.hoisted(() => ({
  mockConnectorMode: vi.fn(),
  mockStartAuth: vi.fn(),
}))
vi.mock('../lib/connector-mode', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../lib/connector-mode')>()
  return {
    ...actual,
    skatteverketConnectorMode: mockConnectorMode,
    startConnectorAuthorization: mockStartAuth,
  }
})

// The company's organisationsnummer as stored: the login through the broker
// names it (as the ten-digit key), so a key that is held to a company list
// gets a login for that company only.
const { mockOrgNumber } = vi.hoisted(() => ({ mockOrgNumber: vi.fn() }))
vi.mock('@/lib/company/org-number', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/company/org-number')>()
  return { ...actual, readCompanyOrgNumber: mockOrgNumber }
})

vi.mock('../lib/oauth', () => ({
  buildAuthorizeUrl: vi.fn().mockReturnValue('https://skv.test/authorize?direct=1'),
  generatePkcePair: vi.fn().mockReturnValue({ verifier: 'pkce-v', challenge: 'pkce-c' }),
  exchangeCodeForTokens: vi.fn(),
}))

vi.mock('@/lib/entitlements/has-capability', () => ({
  requireCapability: vi.fn(async () => null),
}))

const { mockMembershipActive } = vi.hoisted(() => ({ mockMembershipActive: vi.fn() }))
vi.mock('@/lib/entitlements/multi-user', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/entitlements/multi-user')>()
  return { ...actual, isMembershipActive: mockMembershipActive }
})

const { mockCreateFlow, mockPurge, mockResolveOrigin, mockNewId } = vi.hoisted(() => ({
  mockCreateFlow: vi.fn(),
  mockPurge: vi.fn(),
  mockResolveOrigin: vi.fn(),
  mockNewId: vi.fn(),
}))
vi.mock('@/lib/auth/oauth-flows', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/oauth-flows')>()
  return {
    ...actual,
    createOAuthFlow: mockCreateFlow,
    purgeExpiredOAuthFlows: mockPurge,
    resolveOAuthOrigin: mockResolveOrigin,
    newOAuthFlowId: mockNewId,
  }
})

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: vi.fn(() => ({ tag: 'service' })),
}))

import { skatteverketExtension } from '../index'
import { ConnectorAuthorizationRefusedError } from '../lib/connector-mode'
import { buildAuthorizeUrl } from '../lib/oauth'
import { storeTokens } from '../lib/token-store'
import { requireCapability } from '@/lib/entitlements/has-capability'
import { SANDBOX_BLOCKED_MESSAGE_SV } from '@/lib/sandbox/guard'
import { createTableMockSupabase } from '@/tests/helpers'

vi.mock('../lib/token-store', () => ({
  storeTokens: vi.fn(), getTokens: vi.fn(), deleteTokens: vi.fn(), getTokenHealth: vi.fn(),
}))

afterEach(() => vi.unstubAllEnvs())

function authorizeRoute() {
  const route = skatteverketExtension.apiRoutes?.find(
    (r) => r.method === 'GET' && r.path === '/authorize',
  )
  expect(route, 'GET /authorize must be registered').toBeDefined()
  return route!
}

const ctx = {
  userId: 'user-1',
  companyId: 'company-1',
  supabase: createTableMockSupabase().supabase as any,
  settings: { set: vi.fn(), clear: vi.fn(), get: vi.fn(async () => null) },
} as any

beforeEach(() => {
  vi.clearAllMocks()
  process.env.NEXT_PUBLIC_APP_URL = 'https://instans.example.se'
  delete process.env.SKATTEVERKET_OAUTH_STATE_NAMESPACE
  delete process.env.NEXT_PUBLIC_SKV_OAUTH_BASE_URL
  mockNewId.mockReturnValue('state-fixed')
  mockResolveOrigin.mockResolvedValue('https://instans.example.se')
  mockPurge.mockResolvedValue(undefined)
  mockCreateFlow.mockResolvedValue(undefined)
  mockOrgNumber.mockResolvedValue('556000-0167')
})

describe('skatteverket /authorize: connector mode', () => {
  beforeEach(() => {
    mockConnectorMode.mockReturnValue({
      baseUrl: 'https://app.hosted.example/api/connect/skv',
      key: 'gnubok_ck_test',
    })
    mockStartAuth.mockResolvedValue({
      authorizeUrl: 'https://peroauth2.test.skatteverket.se/oauth2/v1/per/authorize?broker=1',
      redirectUri: 'https://app.hosted.example/api/extensions/ext/skatteverket/callback',
      connectorState: 'signed-cs',
    })
  })

  it('starts the consent through the broker and records its redirect_uri + connector_state on the flow', async () => {
    const res = await authorizeRoute().handler(
      new Request('https://instans.example.se/api/extensions/ext/skatteverket/authorize'),
      ctx,
    )

    expect(res.status).toBe(307)
    expect(res.headers.get('location')).toBe(
      'https://peroauth2.test.skatteverket.se/oauth2/v1/per/authorize?broker=1',
    )

    expect(mockStartAuth).toHaveBeenCalledWith(
      { baseUrl: 'https://app.hosted.example/api/connect/skv', key: 'gnubok_ck_test' },
      {
        companyRef: 'company-1',
        // The company the login is for, as the ten-digit key.
        orgNumber: '5560000167',
        // The instance's own callback: where the hosted SKV callback bounces
        // the browser back to.
        returnUrl: 'https://instans.example.se/api/extensions/ext/skatteverket/callback',
        state: 'state-fixed',
        codeChallenge: 'pkce-c',
      },
    )
    // The BROKER's redirect_uri (what SKV saw) is what the token exchange
    // must repeat, so it replaces the locally computed one.
    expect(mockCreateFlow).toHaveBeenCalledWith(
      { tag: 'service' },
      {
        id: 'state-fixed',
        kind: 'skatteverket',
        companyId: 'company-1',
        userId: 'user-1',
        origin: 'https://instans.example.se',
        redirectUri: 'https://app.hosted.example/api/extensions/ext/skatteverket/callback',
        codeVerifier: 'pkce-v',
        connectorState: 'signed-cs',
        returnTo: null,
      },
    )
    expect(buildAuthorizeUrl).not.toHaveBeenCalled()
    // Nothing goes through extension settings any more.
    expect(ctx.settings.set).not.toHaveBeenCalled()
  })

  it('names the company\'s number whatever way it is stored, and sends none for a company that has none', async () => {
    const start = () => authorizeRoute().handler(new Request('https://instans.example.se/api/extensions/ext/skatteverket/authorize'), ctx)
    await start()
    expect(mockOrgNumber).toHaveBeenCalledWith(ctx.supabase, 'company-1')
    // A sole trader's personnummer with its century, and Skatteverket's twelve digits: the same ten-digit key.
    mockOrgNumber.mockResolvedValueOnce('19700101-1234')
    await start()
    expect(mockStartAuth.mock.calls[1][1]).toMatchObject({ orgNumber: '7001011234' })
    mockOrgNumber.mockResolvedValueOnce('165560000167')
    await start()
    expect(mockStartAuth.mock.calls[2][1]).toMatchObject({ orgNumber: '5560000167' })
    // A company without an organisationsnummer, or with something that is
    // not one: the broker is asked without one and answers for it
    // (CONNECTOR_ORG_NUMBER_REQUIRED for a key that is held to a company list).
    for (const stored of [null, '', 'saknas']) {
      mockStartAuth.mockClear()
      mockOrgNumber.mockResolvedValueOnce(stored)
      await start()
      expect(mockStartAuth.mock.calls[0][1], String(stored)).toMatchObject({ companyRef: 'company-1', orgNumber: null })
    }
  })

  it('does not start a login, and does not blame the connector, when the company\'s number cannot be read', async () => {
    mockOrgNumber.mockRejectedValueOnce(new Error('connection reset'))
    await expect(
      authorizeRoute().handler(new Request('https://instans.example.se/api/extensions/ext/skatteverket/authorize'), ctx),
    ).rejects.toThrow(/connection reset/)
    expect(mockStartAuth).not.toHaveBeenCalled()
    expect(mockCreateFlow).not.toHaveBeenCalled()
  })

  it.each([
    ['CONNECTOR_COMPANY_NOT_LISTED', 403, 'Bolaget finns inte på connector-nyckelns bolagslista.'],
    ['CONNECTOR_ORG_NUMBER_REQUIRED', 400, 'Bolaget saknar organisationsnummer.'],
    ['CONNECTOR_COMPANY_DAILY_LIMIT', 429, 'Bolaget har använt dagens anrop för den här tjänsten.'],
    ['CONNECTOR_PERIOD_ENDED', 403, 'Connector-nyckelns betalda period har gått ut.'],
  ])('says why when the broker refuses with %s, as the reason it is and not as a wiring fault, recording no flow', async (code, status, text) => {
    mockStartAuth.mockRejectedValueOnce(new ConnectorAuthorizationRefusedError(status, JSON.stringify({ error: 'refused', code, retryable: false })))
    const res = await authorizeRoute().handler(
      new Request('https://instans.example.se/api/extensions/ext/skatteverket/authorize'),
      ctx,
    )
    expect(res.status).toBe(status)
    const body = JSON.stringify(await (res as Response).json())
    expect(body).toContain(`"${code}"`)
    expect(body).toContain(text)
    expect(body).not.toContain('GNUBOK_CONNECTOR_KEY')
    expect(mockCreateFlow).not.toHaveBeenCalled()

    // A page that navigated here gets the same sentence where it came from.
    mockStartAuth.mockRejectedValueOnce(new ConnectorAuthorizationRefusedError(status, JSON.stringify({ error: 'refused', code })))
    const page = await authorizeRoute().handler(
      new Request('https://instans.example.se/api/extensions/ext/skatteverket/authorize?return_to=%2Fsettings%2Fskatteverket'),
      ctx,
    )
    expect(page.status).toBe(200)
    expect(await (page as Response).text()).toContain(text)
  })

  it('answers 502 with operator guidance when the broker refuses, recording no flow', async () => {
    mockStartAuth.mockRejectedValueOnce(new Error('Connector authorize-url failed (403): quota'))
    const res = await authorizeRoute().handler(
      new Request('https://instans.example.se/api/extensions/ext/skatteverket/authorize'),
      ctx,
    )

    expect(res.status).toBe(502)
    const body = await (res as Response).json()
    expect(body.error).toMatch(/GNUBOK_CONNECTOR_KEY/)
    expect(mockCreateFlow).not.toHaveBeenCalled()
  })

  const companyLimit = () =>
    new ConnectorAuthorizationRefusedError(
      403,
      '{"error":"This connector key covers 21 companies; Accounted adds more on request","code":"CONNECTOR_COMPANY_LIMIT","retryable":false,"limit":21}',
    )

  it('says the key covers no more companies when the broker refuses a company past its limit, recording no flow', async () => {
    mockStartAuth.mockRejectedValueOnce(companyLimit())
    const res = await authorizeRoute().handler(
      new Request('https://instans.example.se/api/extensions/ext/skatteverket/authorize'),
      ctx,
    )

    expect(res.status).toBe(403)
    const body = await (res as Response).json()
    expect(JSON.stringify(body)).toContain('"CONNECTOR_COMPANY_LIMIT"')
    expect(JSON.stringify(body)).toContain('Connector-nyckeln räcker inte till fler bolag.')
    expect(JSON.stringify(body)).not.toContain('GNUBOK_CONNECTOR_KEY')
    expect(mockCreateFlow).not.toHaveBeenCalled()
  })

  it('tells the tab opener the reason when the key covers no more companies, else sends the page back with it', async () => {
    mockStartAuth.mockRejectedValueOnce(companyLimit())
    const res = await authorizeRoute().handler(
      new Request('https://instans.example.se/api/extensions/ext/skatteverket/authorize?return_to=%2Fsettings%2Fskatteverket'),
      ctx,
    )

    expect(res.status).toBe(200)
    expect(res.headers.get('content-security-policy')).toMatch(/script-src 'nonce-/)
    const html = await (res as Response).text()
    // The connect panels wait for this message (or the tab closing) to show
    // the reason and enable Connect again.
    expect(html).toContain(
      `postMessage({ type: 'skatteverket-oauth-error', reason: "Connector-nyckeln räcker inte till fler bolag.`,
    )
    expect(html).toContain(`}, "https://instans.example.se");`)
    // The message reaches its own origin for certain: the tab keeps the reason on screen.
    expect(html).not.toContain('window.close()')
    // Without an opener: back to the page it came from, which shows skv_error.
    const fallback = /window\.location\.replace\("([^"]+)"\)/.exec(html)?.[1] as string
    const location = new URL(fallback)
    expect(location.origin).toBe('https://instans.example.se')
    expect(location.pathname).toBe('/settings/skatteverket')
    expect(location.searchParams.get('skv_error')).toMatch(/^Connector-nyckeln räcker inte till fler bolag\./)
    expect(mockCreateFlow).not.toHaveBeenCalled()
  })
})

describe('skatteverket /authorize: direct mode', () => {
  beforeEach(() => {
    mockConnectorMode.mockReturnValue(null)
  })

  it('requires provider consent even when the removed development bypass flag is set', async () => {
    vi.stubEnv('NODE_ENV', 'development')
    vi.stubEnv('SKATTEVERKET_DEV_AUTOAPPROVE', 'true')
    const res = await authorizeRoute().handler(
      new Request('https://instans.example.se/api/extensions/ext/skatteverket/authorize'),
      ctx,
    )
    expect(res.status).toBe(307)
    expect(res.headers.get('location')).toBe('https://skv.test/authorize?direct=1')
    expect(mockCreateFlow).toHaveBeenCalledTimes(1)
    expect(storeTokens).not.toHaveBeenCalled()
  })

  it('builds the authorize URL locally and records the validated origin, return path and PKCE verifier', async () => {
    process.env.NEXT_PUBLIC_SKV_OAUTH_BASE_URL = 'https://oauth.example'
    mockResolveOrigin.mockResolvedValue('https://brand.example')

    const res = await authorizeRoute().handler(
      new Request('https://brand.example/api/extensions/ext/skatteverket/authorize?return_to=%2Fsettings%2Ftax'),
      ctx,
    )

    expect(res.status).toBe(307)
    expect(res.headers.get('location')).toBe('https://skv.test/authorize?direct=1')
    expect(mockStartAuth).not.toHaveBeenCalled()
    expect(buildAuthorizeUrl).toHaveBeenCalledWith(
      'https://oauth.example/api/extensions/ext/skatteverket/callback',
      'state-fixed',
      { codeChallenge: 'pkce-c' },
    )
    expect(mockCreateFlow).toHaveBeenCalledWith(
      { tag: 'service' },
      expect.objectContaining({
        id: 'state-fixed',
        origin: 'https://brand.example',
        redirectUri: 'https://oauth.example/api/extensions/ext/skatteverket/callback',
        codeVerifier: 'pkce-v',
        connectorState: null,
        returnTo: '/settings/tax',
      }),
    )
    // Expired rows are swept on the way in, best-effort.
    expect(mockPurge).toHaveBeenCalledTimes(1)
  })

  it('routes a shared callback by namespace while retaining the local origin and PKCE', async () => {
    vi.stubEnv('SKATTEVERKET_OAUTH_STATE_NAMESPACE', 'accounted-dev')
    process.env.NEXT_PUBLIC_SKV_OAUTH_BASE_URL = 'https://registered.example'
    mockResolveOrigin.mockResolvedValue('https://dev.example')

    const res = await authorizeRoute().handler(
      new Request('https://dev.example/api/extensions/ext/skatteverket/authorize'),
      ctx,
    )

    expect(res.status).toBe(307)
    expect(buildAuthorizeUrl).toHaveBeenCalledWith(
      'https://registered.example/api/extensions/ext/skatteverket/callback',
      'instance.accounted-dev.state-fixed',
      { codeChallenge: 'pkce-c' },
    )
    expect(mockCreateFlow).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        id: 'instance.accounted-dev.state-fixed',
        origin: 'https://dev.example',
        redirectUri: 'https://registered.example/api/extensions/ext/skatteverket/callback',
        codeVerifier: 'pkce-v',
      }),
    )
    expect(storeTokens).not.toHaveBeenCalled()
  })

  it('drops a return_to that is not an in-app path', async () => {
    await authorizeRoute().handler(
      new Request('https://instans.example.se/api/extensions/ext/skatteverket/authorize?return_to=//evil.example'),
      ctx,
    )
    expect(mockCreateFlow).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ returnTo: null }),
    )
  })

  it('still starts the flow when the purge fails', async () => {
    mockPurge.mockRejectedValueOnce(new Error('purge boom'))
    const res = await authorizeRoute().handler(
      new Request('https://instans.example.se/api/extensions/ext/skatteverket/authorize'),
      ctx,
    )
    expect(res.status).toBe(307)
    expect(mockCreateFlow).toHaveBeenCalledTimes(1)
  })
})

// The connect panels open /authorize in a tab of its own with return_to: a
// refusal answered as JSON would leave the person on a page of raw text.
describe('skatteverket /authorize: a refusal is said where the person came from', () => {
  beforeEach(() => {
    mockConnectorMode.mockReturnValue(null)
  })

  async function refusedWith(supabase: unknown) {
    const res = await authorizeRoute().handler(
      new Request('https://instans.example.se/api/extensions/ext/skatteverket/authorize?return_to=%2Fsettings%2Fskatteverket'),
      { ...ctx, supabase } as any,
    )
    expect(res.status).toBe(200)
    expect(mockCreateFlow).not.toHaveBeenCalled()
    expect(buildAuthorizeUrl).not.toHaveBeenCalled()
    const html = await (res as Response).text()
    // The tab's opener hears it; without an opener the page it came from shows skv_error.
    expect(html).toContain("postMessage({ type: 'skatteverket-oauth-error'")
    const location = new URL(/window\.location\.replace\("([^"]+)"\)/.exec(html)?.[1] as string)
    expect(location.origin).toBe('https://instans.example.se')
    expect(location.pathname).toBe('/settings/skatteverket')
    return location.searchParams.get('skv_error')
  }

  it('starts no login for a sandbox company', async () => {
    const { supabase } = createTableMockSupabase({ company_settings: { data: { is_sandbox: true } } })
    expect(await refusedWith(supabase)).toBe(SANDBOX_BLOCKED_MESSAGE_SV)
  })

  it('starts no login for a company without the feature', async () => {
    vi.mocked(requireCapability).mockResolvedValueOnce(
      NextResponse.json({ error: 'Kräver en betald prenumeration.', capability_blocked: true }, { status: 403 }),
    )
    expect(await refusedWith(ctx.supabase)).toBe('Kräver en betald prenumeration.')
  })
})

// crm#1622: an agent's connect link names the company it was asked about.
// The browser's active company (ctx.companyId) may be another one; the flow
// must be bound to the named company, and only for a member the same gates
// as the active company let through.
describe('skatteverket /authorize: a link that names the company', () => {
  const OTHER = '6f1c2a5e-0b7d-4c1e-9a3f-2d8e5b4c7a10'

  function memberSupabase(membership: { role: string } | null, error: unknown = null) {
    const maybeSingle = vi.fn(async () => ({ data: membership, error }))
    const chain: any = { select: vi.fn(() => chain), eq: vi.fn(() => chain), maybeSingle }
    return { from: vi.fn(() => chain), chain }
  }

  beforeEach(() => {
    mockConnectorMode.mockReturnValue(null)
    mockMembershipActive.mockResolvedValue(true)
  })

  it('binds the flow to the named company, not the active one, and tags the landing page', async () => {
    const sb = memberSupabase({ role: 'owner' })
    const res = await authorizeRoute().handler(
      new Request(
        `https://instans.example.se/api/extensions/ext/skatteverket/authorize?return_to=%2Fsettings%2Fskatteverket&company_id=${OTHER}`,
      ),
      { ...ctx, supabase: sb },
    )

    expect(res.status).toBe(307)
    expect(res.headers.get('location')).toBe('https://skv.test/authorize?direct=1')
    expect(sb.from).toHaveBeenCalledWith('company_members')
    expect(sb.chain.eq).toHaveBeenCalledWith('company_id', OTHER)
    expect(sb.chain.eq).toHaveBeenCalledWith('user_id', 'user-1')
    expect(requireCapability).toHaveBeenCalledWith(sb, OTHER, 'skatteverket')
    expect(mockCreateFlow).toHaveBeenCalledWith(
      { tag: 'service' },
      expect.objectContaining({
        companyId: OTHER,
        userId: 'user-1',
        returnTo: `/settings/skatteverket?skv_company=${OTHER}`,
      }),
    )
  })

  it('lands on the Skatteverket settings page when the link names no return path', async () => {
    const sb = memberSupabase({ role: 'member' })
    await authorizeRoute().handler(
      new Request(`https://instans.example.se/api/extensions/ext/skatteverket/authorize?company_id=${OTHER}`),
      { ...ctx, supabase: sb },
    )
    expect(mockCreateFlow).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ companyId: OTHER, returnTo: `/settings/skatteverket?skv_company=${OTHER}` }),
    )
  })

  it('needs no membership read when the named company is the active one', async () => {
    const sb = memberSupabase(null)
    await authorizeRoute().handler(
      new Request('https://instans.example.se/api/extensions/ext/skatteverket/authorize?company_id=company-1'),
      { ...ctx, supabase: sb },
    )
    expect(sb.from).not.toHaveBeenCalledWith('company_members')
    expect(mockCreateFlow).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ companyId: 'company-1', returnTo: '/settings/skatteverket?skv_company=company-1' }),
    )
  })

  it('keeps the active company when the link names none', async () => {
    const sb = memberSupabase(null)
    await authorizeRoute().handler(
      new Request('https://instans.example.se/api/extensions/ext/skatteverket/authorize?return_to=%2F'),
      { ...ctx, supabase: sb },
    )
    expect(sb.from).not.toHaveBeenCalledWith('company_members')
    expect(mockCreateFlow).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ companyId: 'company-1', returnTo: '/' }),
    )
  })

  it.each([
    ['not a member', null],
    ['the invoicing-only role', { role: 'invoicer' }],
  ])('refuses %s, records no flow and sends the user back with the reason', async (_label, membership) => {
    const sb = memberSupabase(membership as { role: string } | null)
    const res = await authorizeRoute().handler(
      new Request(
        `https://instans.example.se/api/extensions/ext/skatteverket/authorize?return_to=%2Fsettings%2Fskatteverket&company_id=${OTHER}`,
      ),
      { ...ctx, supabase: sb },
    )
    expect(res.status).toBe(307)
    const location = new URL(res.headers.get('location') as string)
    expect(location.origin).toBe('https://instans.example.se')
    expect(location.pathname).toBe('/settings/skatteverket')
    expect(location.searchParams.get('skv_error')).toMatch(/inloggad med/)
    expect(mockCreateFlow).not.toHaveBeenCalled()
    expect(buildAuthorizeUrl).not.toHaveBeenCalled()
  })

  it('refuses a membership the seat gate has frozen', async () => {
    mockMembershipActive.mockResolvedValueOnce(false)
    const sb = memberSupabase({ role: 'member' })
    const res = await authorizeRoute().handler(
      new Request(`https://instans.example.se/api/extensions/ext/skatteverket/authorize?company_id=${OTHER}`),
      { ...ctx, supabase: sb },
    )
    expect(res.status).toBe(403)
    expect(mockMembershipActive).toHaveBeenCalledWith(sb, OTHER, 'member')
    expect(mockCreateFlow).not.toHaveBeenCalled()
  })

  it('answers 400 for a company id that is not a uuid, without reading memberships', async () => {
    const sb = memberSupabase({ role: 'owner' })
    const res = await authorizeRoute().handler(
      new Request("https://instans.example.se/api/extensions/ext/skatteverket/authorize?company_id=x'or'1"),
      { ...ctx, supabase: sb },
    )
    expect(res.status).toBe(400)
    expect(sb.from).not.toHaveBeenCalledWith('company_members')
    expect(mockCreateFlow).not.toHaveBeenCalled()
  })

  it('answers 500 when the membership cannot be read', async () => {
    const sb = memberSupabase(null, { message: 'boom' })
    const res = await authorizeRoute().handler(
      new Request(`https://instans.example.se/api/extensions/ext/skatteverket/authorize?company_id=${OTHER}`),
      { ...ctx, supabase: sb },
    )
    expect(res.status).toBe(500)
    expect(mockCreateFlow).not.toHaveBeenCalled()
  })
})
