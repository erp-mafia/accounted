import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import crypto from 'crypto'
import vm from 'node:vm'
import type { RedirectUriResolution } from '@/lib/auth/oauth-allowlist'
import { ALL_SCOPES, STAGING_SCOPES, findStageApproveConflict } from '@/lib/auth/scope-catalog'

type PickerCompany = { company_id: string; name: string; role: string }

const mocks = vi.hoisted(() => ({
  createClient: vi.fn(),
  resolveRedirectUri: vi.fn(),
  getActiveCompanyId: vi.fn(),
  getBranding: vi.fn(),
  createAuthCode: vi.fn<(...args: unknown[]) => string>(() => 'test-auth-code'),
  resolveBrandResultByHost: vi.fn(),
  // Default: no partner client holds a secret, so no request is refused for
  // its client_id; the confidential-client tests override it.
  refuseForeignPartnerClientId: vi.fn(async (..._args: unknown[]): Promise<Response | null> => null),
  // Default: a single-company user, so the consent page renders no picker and
  // every pre-existing test keeps its shape. Multi-company tests override
  // with mockResolvedValue; clearAllMocks keeps this implementation.
  listUserCompaniesForPicker: vi.fn(
    (_supabase: unknown, _userId: string, options?: { activeCompanyId?: string | null }) =>
      Promise.resolve(
        options?.activeCompanyId
          ? [{ company_id: options.activeCompanyId, name: 'Test AB', role: 'owner' }]
          : [],
      ),
  ),
}))

vi.mock('@/lib/company/company-picker', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/company/company-picker')>()
  return {
    ...actual,
    listUserCompaniesForPicker: (
      supabase: unknown,
      userId: string,
      options?: { activeCompanyId?: string | null },
    ) => mocks.listUserCompaniesForPicker(supabase, userId, options),
  }
})

vi.mock('@/lib/auth/oauth-codes', () => ({
  createAuthCode: (...args: unknown[]) => mocks.createAuthCode(...args),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: () => mocks.createClient(),
}))

// Only the redirect-URI resolution is replaced: the role cap helpers from the
// same module run for real so the tests exercise the actual ceiling logic.
vi.mock('@/lib/auth/oauth-allowlist', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/auth/oauth-allowlist')>()
  return {
    ...actual,
    resolveRedirectUri: (...args: unknown[]) => mocks.resolveRedirectUri(...args),
  }
})

vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: (...args: unknown[]) => mocks.getActiveCompanyId(...args),
}))

vi.mock('@/lib/auth/oauth-client-auth', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/oauth-client-auth')>()),
  refuseForeignPartnerClientId: (...args: unknown[]) => mocks.refuseForeignPartnerClientId(...args),
}))

vi.mock('@/lib/branding/service', () => ({
  getBranding: () => mocks.getBranding(),
}))

// The brands table, the registry of white-label hosts the issuer may name.
vi.mock('@/lib/branding/resolve', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/branding/resolve')>()),
  resolveBrandResultByHost: (...args: unknown[]) => mocks.resolveBrandResultByHost(...args),
}))

import { GET, POST } from '../route'
import { PROPOSALS_PLACE_SV } from '@/lib/pending-operations/proposals-place'

const CLAUDE: RedirectUriResolution = { allowed: true, kind: 'built_in', provider: 'claude' }
const CHATGPT: RedirectUriResolution = { allowed: true, kind: 'built_in', provider: 'chatgpt' }
const GROK: RedirectUriResolution = { allowed: true, kind: 'built_in', provider: 'grok' }
const SQUIDLER: RedirectUriResolution = { allowed: true, kind: 'built_in', provider: 'squidler' }
const CELEMINE: RedirectUriResolution = { allowed: true, kind: 'built_in', provider: 'celemine' }
const PARTNER: RedirectUriResolution = { allowed: true, kind: 'partner', partnerId: 'p-1', slug: 'acme', name: 'Acme <Gateway>' }
const FLYTT_EXTENSION: RedirectUriResolution = { allowed: true, kind: 'built_in', provider: 'flytt_extension' }
const CURSOR: RedirectUriResolution = { allowed: true, kind: 'built_in', provider: 'cursor' }
const CURSOR_DEEPLINK: RedirectUriResolution = { allowed: true, kind: 'built_in', provider: 'cursor_deeplink' }
const NATIVE_APP: RedirectUriResolution = { allowed: true, kind: 'built_in', provider: 'native_app' }
const LOCAL: RedirectUriResolution = { allowed: true, kind: 'built_in', provider: 'local' }
const GEMINI: RedirectUriResolution = { allowed: true, kind: 'built_in', provider: 'gemini' }
const COPILOT: RedirectUriResolution = { allowed: true, kind: 'built_in', provider: 'copilot' }
const REGISTERED: RedirectUriResolution = {
  allowed: true,
  kind: 'registered',
  registrationId: 'reg-1',
  clientName: 'Byråns bokföringsbot',
  registeredByConsentingUser: false,
}

function buildAuthorizeUrl(params: Record<string, string>): string {
  const url = new URL('http://localhost/api/mcp-oauth/authorize')
  Object.entries(params).forEach(([k, v]) => url.searchParams.set(k, v))
  return url.toString()
}

/**
 * Chainable query stub: every builder method returns the chain, and the chain
 * resolves to `result` whether awaited directly or via single()/maybeSingle().
 */
function tableChain(result: { data: unknown; error: unknown }) {
  const chain: Record<string, unknown> = {}
  for (const method of ['select', 'eq', 'is', 'in', 'order', 'range', 'limit']) {
    chain[method] = vi.fn(() => chain)
  }
  chain.single = vi.fn().mockResolvedValue(result)
  chain.maybeSingle = vi.fn().mockResolvedValue(result)
  chain.then = (resolve: (v: unknown) => void) => resolve(result)
  return chain
}

type Membership = { role: string | null } | { error: string }

function buildSupabase(
  user: { id: string; email?: string } | null,
  companyName = 'Test AB',
  aal: { currentLevel: string; nextLevel: string } = { currentLevel: 'aal2', nextLevel: 'aal2' },
  verifiedFactors: number = aal.nextLevel === 'aal2' ? 1 : 0,
  membership: Membership = { role: 'owner' },
) {
  const settingsResult = { data: { company_name: companyName }, error: null }
  const membershipResult =
    'error' in membership
      ? { data: null, error: { message: membership.error } }
      : { data: membership.role === null ? null : { role: membership.role }, error: null }
  return {
    auth: {
      getUser: vi.fn().mockResolvedValue({ data: { user }, error: null }),
      mfa: {
        getAuthenticatorAssuranceLevel: vi.fn().mockResolvedValue({ data: aal, error: null }),
        listFactors: vi.fn().mockResolvedValue({
          data: {
            totp: Array.from({ length: verifiedFactors }, (_, i) => ({
              id: `factor-${i}`,
              status: 'verified',
            })),
          },
          error: null,
        }),
      },
    },
    from: vi.fn((table: string) =>
      table === 'company_members' ? tableChain(membershipResult) : tableChain(settingsResult),
    ),
  }
}

// Mirrors getScopeSigningKey/signScopeBinding in the route so a POST can
// present a scope binding that verifies against the test service key.
function signScope(scopeParam: string): string {
  const key = crypto.createHash('sha256').update('oauth-scope:test-service-key').digest()
  return crypto.createHmac('sha256', key).update(scopeParam).digest('base64url')
}

function consentForm(scopeParam: string, scopes: string[] = []): FormData {
  const formData = new FormData()
  formData.set('consent', 'allow')
  formData.set('scope_binding', scopeParam)
  formData.set('scope_binding_sig', signScope(scopeParam))
  for (const s of scopes) formData.append('scopes', s)
  return formData
}

function checkboxFor(html: string, scope: string): string | undefined {
  return html.match(new RegExp(`<input[^>]*value="${scope}"[^>]*>`))?.[0]
}

function lastMintedPayload(): Record<string, unknown> {
  const calls = mocks.createAuthCode.mock.calls as unknown[][]
  return calls[calls.length - 1]![0] as Record<string, unknown>
}

/** The scope values the rendered page has ticked, as the browser would post them. */
function checkedScopes(html: string): string[] {
  return [...html.matchAll(/<input type="checkbox"[^>]*name="scopes"[^>]*>/g)]
    .map(([tag]) => tag)
    .filter((tag) => /\schecked(\s|>)/.test(tag))
    .map((tag) => tag.match(/value="([^"]*)"/)![1]!)
}

type FakeBox = {
  value: string
  checked: boolean
  dataset: Record<string, string>
  listeners: Array<() => void>
  addEventListener: (type: string, fn: () => void) => void
}

/**
 * Runs the consent page's inline script, as shipped, against a minimal DOM
 * built from the rendered checkboxes and the segregation-of-duties sentence.
 * The unit project has no browser DOM; the script only touches these few
 * properties, so a fake keeps the client-side toggle under test.
 */
function runConsentScript(html: string) {
  const script = html.match(/<script nonce="[^"]*">([\s\S]*?)<\/script>/)?.[1]
  expect(script).toBeDefined()
  const boxes: FakeBox[] = [...html.matchAll(/<input type="checkbox"[^>]*name="scopes"[^>]*>/g)].map(
    ([tag]) => {
      const listeners: Array<() => void> = []
      return {
        value: tag.match(/value="([^"]*)"/)![1]!,
        checked: /\schecked(\s|>)/.test(tag),
        dataset: {
          kind: tag.match(/data-kind="([^"]*)"/)?.[1] ?? '',
          ...(/data-staging="1"/.test(tag) ? { staging: '1' } : {}),
        },
        listeners,
        addEventListener: (type: string, fn: () => void) => {
          if (type === 'change') listeners.push(fn)
        },
      }
    },
  )
  const sodTag = html.match(/<p[^>]*id="sod-note"[^>]*>/)?.[0]
  const sodNote = sodTag ? { hidden: /\shidden(\s|>)/.test(sodTag) } : null
  const clickHandlers: Record<string, () => void> = {}
  const button = (id: string) => ({
    addEventListener: (_type: string, fn: () => void) => {
      clickHandlers[id] = fn
    },
  })
  const form = {
    querySelectorAll: (selector: string) => (selector === 'input[name="scopes"]' ? boxes : []),
  }
  const document = {
    getElementById: (id: string) => {
      if (id === 'consent-form') return form
      if (id === 'sod-note') return sodNote
      if (id === 'select-read' || id === 'select-all' || id === 'select-none') {
        return html.includes(`id="${id}"`) ? button(id) : null
      }
      return null
    },
  }
  vm.runInNewContext(script!, { document })
  return {
    sodNote,
    set(value: string, checked: boolean) {
      const box = boxes.find((b) => b.value === value)
      expect(box, value).toBeDefined()
      box!.checked = checked
      box!.listeners.forEach((fn) => fn())
    },
    click(id: 'select-read' | 'select-all' | 'select-none') {
      clickHandlers[id]!()
    },
  }
}

describe('GET /api/mcp-oauth/authorize: CSP', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key'
    mocks.createClient.mockResolvedValue(buildSupabase({ id: 'user-1' }))
    mocks.resolveRedirectUri.mockResolvedValue(CLAUDE)
    mocks.getActiveCompanyId.mockResolvedValue('company-1')
    mocks.getBranding.mockReturnValue({ appName: 'Accounted' })
  })

  it("form-action includes the redirect_uri origin so the post-consent redirect isn't blocked", async () => {
    // Regression: the consent form POSTs same-origin, but the server's 303
    // response redirects to the client callback. CSP form-action re-checks
    // every hop in the chain, so 'self' alone blocks the post-consent step.
    const request = new Request(
      buildAuthorizeUrl({
        response_type: 'code',
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: 'abc',
        code_challenge_method: 'S256',
        scope: 'mcp',
        state: 'xyz',
      })
    )
    const response = await GET(request)
    expect(response.status).toBe(200)

    const csp = response.headers.get('Content-Security-Policy')
    expect(csp).toBeTruthy()
    expect(csp).toMatch(/form-action 'self' https:\/\/claude\.ai(;|$)/)
    // 'self' is preserved so the same-origin POST still works.
    expect(csp).toContain("form-action 'self'")
  })

  it("binds the consent script to the proxy's nonce so it runs under either CSP header", async () => {
    // The proxy (src/proxy.ts) sets its own nonce policy on this response
    // too, and a self-hosted `next start` delivers only that one: the page's
    // script must carry the proxy's nonce, and so must the route's own policy.
    const proxyNonce = 'cHJveHktbm9uY2UtMTIzNDU2Nzg='
    const request = new Request(
      buildAuthorizeUrl({
        response_type: 'code',
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: 'abc',
        code_challenge_method: 'S256',
        scope: 'mcp',
      }),
      { headers: { 'x-nonce': proxyNonce } },
    )
    const response = await GET(request)
    expect(response.status).toBe(200)

    const csp = response.headers.get('Content-Security-Policy') ?? ''
    expect(csp).toContain(`script-src 'nonce-${proxyNonce}'`)
    const html = await response.text()
    expect(html).toContain(`<script nonce="${proxyNonce}">`)
    expect(html).not.toMatch(/<script(?![^>]*nonce=)/)
  })

  it("form-action names every origin Cursor's web callback forwards to", async () => {
    // www.cursor.com answers 308 to cursor.com, which answers 302 to the local
    // Cursor client's loopback (crm#1720); a browser that re-checks
    // form-action on every hop would stop at an unnamed one and Allow would
    // look dead.
    const response = await GET(
      new Request(
        buildAuthorizeUrl({
          response_type: 'code',
          redirect_uri: 'https://www.cursor.com/agents/mcp/oauth/callback',
          code_challenge: 'abc',
          code_challenge_method: 'S256',
          scope: 'mcp',
        }),
      ),
    )
    expect(response.status).toBe(200)
    const csp = response.headers.get('Content-Security-Policy') ?? ''
    expect(csp).toMatch(
      /form-action 'self' https:\/\/www\.cursor\.com https:\/\/cursor\.com http:\/\/localhost:8787(;|$)/,
    )
  })

  it('mints its own nonce when the request did not come through the proxy', async () => {
    const request = new Request(
      buildAuthorizeUrl({
        response_type: 'code',
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: 'abc',
        code_challenge_method: 'S256',
        scope: 'mcp',
      }),
      // Not something the proxy produces: ignored, never echoed.
      { headers: { 'x-nonce': 'x" onload="alert(1)' } },
    )
    const response = await GET(request)
    const csp = response.headers.get('Content-Security-Policy') ?? ''
    const nonce = csp.match(/script-src 'nonce-([^']+)'/)?.[1]
    expect(nonce).toMatch(/^[A-Za-z0-9+/]+={0,2}$/)
    const html = await response.text()
    expect(html).toContain(`<script nonce="${nonce}">`)
    expect(html).not.toContain('onload="alert(1)')
  })

  it('form-action uses the redirect origin only (no path/query leakage)', async () => {
    const request = new Request(
      buildAuthorizeUrl({
        response_type: 'code',
        redirect_uri: 'https://claude.com/api/oauth/callback?env=prod',
        code_challenge: 'abc',
        code_challenge_method: 'S256',
        scope: 'mcp',
      })
    )
    const response = await GET(request)
    expect(response.status).toBe(200)

    const csp = response.headers.get('Content-Security-Policy') ?? ''
    expect(csp).toContain('https://claude.com')
    // Origin only: no path, no query string in the source expression.
    expect(csp).not.toContain('/api/oauth/callback')
    expect(csp).not.toContain('env=prod')
  })

  it('HTML-escapes the reflected query string in the form action', async () => {
    // The consent form posts back to the same URL, so url.search is echoed into
    // an HTML attribute, and only redirect_uri/client_id/scope are validated:
    // any extra parameter reaches that attribute.
    //
    // Two layers, and it is worth being precise about which does what. WHATWG
    // URL parsing already percent-encodes " < > in the query component, so an
    // injected tag arrives inert and CodeQL's js/reflected-xss report is not a
    // live exploit. But `&` is NOT in that encode set, so without escaping the
    // attribute carries raw ampersands, which is invalid HTML and leaves the
    // page one refactor (a raw header, a non-WHATWG parser) away from a real
    // breakout. This asserts the escaping layer, independent of the parser.
    const request = new Request(
      buildAuthorizeUrl({
        response_type: 'code',
        redirect_uri: 'https://claude.com/api/oauth/callback',
        code_challenge: 'abc',
        code_challenge_method: 'S256',
        scope: 'mcp',
      }) + '&evil=%22%3E%3Cscript%3Ealert(1)%3C%2Fscript%3E'
    )
    const response = await GET(request)
    expect(response.status).toBe(200)

    const html = await response.text()
    const action = html.match(/<form method="POST" action="([^"]*)"/)?.[1]
    expect(action).toBeDefined()

    // Separators are entity-encoded: proof escapeHtml ran over the whole thing.
    expect(action).toContain('&amp;evil=')
    expect(action).not.toMatch(/&(?!amp;|quot;|lt;|gt;)/)
    // The attribute is never closed early, so no raw markup escapes into the page.
    expect(html).not.toContain('"><script>')
    expect(html).not.toContain('<script>alert(1)</script>')
  })

  it('renders both read and write rows when client passes only the legacy `mcp` scope marker', async () => {
    // Claude's connector sends scope=mcp today. The consent UI renders every
    // scope group with every row pre-checked except approve (one-click
    // consent, product decisions 2026-08-26 and 2026-10-03): the affirmative
    // act is the Allow click on a page that shows the full set, every write
    // is staged as a proposal the user approves, and each row stays
    // individually untickable.
    const request = new Request(
      buildAuthorizeUrl({
        response_type: 'code',
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: 'abc',
        code_challenge_method: 'S256',
        scope: 'mcp',
      })
    )
    const response = await GET(request)
    expect(response.status).toBe(200)
    const html = await response.text()

    // Every scope row is rendered so the user can opt into / out of each one.
    expect(html).toMatch(/value="transactions:write"/)
    expect(html).toMatch(/value="bookkeeping:write"/)
    expect(html).toMatch(/value="invoices:write"/)
    expect(html).toMatch(/value="pending_operations:approve"/)

    // Write rows start checked: the deliberate act is the visible Allow
    // click, and unticking stays available per row inside the details fold.
    // Approve is the exception: the user ticks it themselves (option B).
    expect(checkboxFor(html, 'transactions:write')).toContain('checked')
    expect(checkboxFor(html, 'pending_operations:approve')).not.toContain('checked')
    expect(checkboxFor(html, 'bookkeeping:write')).toContain('checked')

    // The :read counterpart is pre-checked too.
    expect(checkboxFor(html, 'transactions:read')).toContain('checked')
  })

  it('renders only the requested scopes when the client passes them explicitly', async () => {
    // RFC 6749 §3.3 strict least-privilege: an explicit `scope=` shrinks the
    // ceiling, so a client that asked for read-only cannot have a write box
    // surface at consent time.
    const request = new Request(
      buildAuthorizeUrl({
        response_type: 'code',
        redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
        code_challenge: 'abc',
        code_challenge_method: 'S256',
        scope: 'transactions:read invoices:read',
      })
    )
    const response = await GET(request)
    expect(response.status).toBe(200)
    const html = await response.text()

    expect(html).toContain('value="transactions:read"')
    expect(html).toContain('value="invoices:read"')
    expect(html).not.toContain('value="transactions:write"')
    expect(html).not.toContain('value="bookkeeping:write"')
  })

  it('rejects a redirect_uri the allowlist refuses for this user before any CSP would be emitted', async () => {
    mocks.resolveRedirectUri.mockResolvedValue({ allowed: false })
    const request = new Request(
      buildAuthorizeUrl({
        response_type: 'code',
        redirect_uri: 'https://evil.example/cb',
        code_challenge: 'abc',
        code_challenge_method: 'S256',
        scope: 'mcp',
      })
    )
    const response = await GET(request)
    expect(response.status).toBe(400)
    // Important: the form-action whitelist must never be populated from an
    // untrusted origin. A 400 here keeps the allowlist as the single source
    // of truth for which origins can land at this endpoint.
  })

  it('binds the redirect_uri check to the consenting user on GET and POST', async () => {
    // The allowlist can only tell a colleague's registration from a
    // stranger's when it knows who is consenting. Both handlers must pass it.
    const params = {
      response_type: 'code',
      redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
      code_challenge: 'abc',
      code_challenge_method: 'S256',
      scope: 'mcp',
    }
    await GET(new Request(buildAuthorizeUrl(params)))
    expect(mocks.resolveRedirectUri).toHaveBeenLastCalledWith(
      'https://claude.ai/api/mcp/auth_callback',
      undefined,
      { consentingUserId: 'user-1' },
    )

    await POST(new Request(buildAuthorizeUrl(params), { method: 'POST', body: consentForm('mcp') }))
    expect(mocks.resolveRedirectUri).toHaveBeenLastCalledWith(
      'https://claude.ai/api/mcp/auth_callback',
      undefined,
      { consentingUserId: 'user-1' },
    )
  })
})

describe('client identity on the consent page', () => {
  const params = {
    response_type: 'code',
    redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    code_challenge: 'abc',
    code_challenge_method: 'S256',
    scope: 'mcp',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key'
    mocks.createClient.mockResolvedValue(buildSupabase({ id: 'user-1' }))
    mocks.getActiveCompanyId.mockResolvedValue('company-1')
    mocks.getBranding.mockReturnValue({ appName: 'Accounted' })
  })

  it('names Claude as a verified client and shows the redirect host', async () => {
    mocks.resolveRedirectUri.mockResolvedValue(CLAUDE)
    const html = await (await GET(new Request(buildAuthorizeUrl(params)))).text()

    expect(html).toContain('Claude (Anthropic)')
    expect(html).toContain('Verifierad')
    expect(html).toContain('Skickar dig vidare till')
    expect(html).toContain('claude.ai')
    // The generic "en extern applikation" wording is gone: the client is named.
    expect(html).not.toContain('En extern applikation')
  })

  it('names ChatGPT for chatgpt.com callbacks', async () => {
    mocks.resolveRedirectUri.mockResolvedValue(CHATGPT)
    const html = await (
      await GET(
        new Request(
          buildAuthorizeUrl({ ...params, redirect_uri: 'https://chatgpt.com/connector/oauth/abc' }),
        ),
      )
    ).text()

    expect(html).toContain('ChatGPT (OpenAI)')
    expect(html).toContain('chatgpt.com')
  })

  it('names Grok as a verified client for the grok.com callback', async () => {
    mocks.resolveRedirectUri.mockResolvedValue(GROK)
    const html = await (
      await GET(
        new Request(
          buildAuthorizeUrl({
            ...params,
            redirect_uri: 'https://grok.com/connectors-oauth-exchange-code/',
          }),
        ),
      )
    ).text()

    expect(html).toContain('Grok (xAI)')
    expect(html).toContain('Verifierad')
    expect(html).toContain('grok.com')
    expect(html).not.toContain('En extern applikation')
  })

  it('names Squidler as a verified client for its own callback', async () => {
    mocks.resolveRedirectUri.mockResolvedValue(SQUIDLER)
    const html = await (
      await GET(
        new Request(
          buildAuthorizeUrl({
            ...params,
            redirect_uri: 'https://squidler.io/api/oauth/callback/accounted',
          }),
        ),
      )
    ).text()

    expect(html).toContain('Squidler')
    expect(html).toContain('Verifierad')
    expect(html).toContain('squidler.io')
    expect(html).not.toContain('En extern applikation')
  })

  it('names a partner row by its name as a verified client, escaped', async () => {
    mocks.resolveRedirectUri.mockResolvedValue(PARTNER)
    const html = await (
      await GET(
        new Request(
          buildAuthorizeUrl({
            ...params,
            redirect_uri: 'https://gateway.example.com/upstream/a/callback',
          }),
        ),
      )
    ).text()

    expect(html).toContain('Acme &lt;Gateway&gt;')
    expect(html).not.toContain('Acme <Gateway>')
    expect(html).toContain('Verifierad')
    expect(html).not.toContain('En extern applikation')
  })

  it('names Celemine as a verified client for a callback under /upstream/', async () => {
    mocks.resolveRedirectUri.mockResolvedValue(CELEMINE)
    const html = await (
      await GET(
        new Request(
          buildAuthorizeUrl({
            ...params,
            redirect_uri: 'https://celemine.com/upstream/accounted/callback',
          }),
        ),
      )
    ).text()

    expect(html).toContain('Celemine')
    expect(html).toContain('Verifierad')
    expect(html).toContain('celemine.com')
    expect(html).not.toContain('En extern applikation')
  })

  it("names Accounted's own move extension for its chrome.identity redirect", async () => {
    mocks.resolveRedirectUri.mockResolvedValue(FLYTT_EXTENSION)
    const html = await (
      await GET(
        new Request(
          buildAuthorizeUrl({
            ...params,
            redirect_uri: 'https://ooeaogbjfhciekiidjaehikcbccomkmj.chromiumapp.org/',
          }),
        ),
      )
    ).text()

    expect(html).toContain('Flytta till Accounted')
    expect(html).toContain('Verifierad')
    expect(html).not.toContain('En extern applikation')
  })

  it('names Cursor as a verified client for the cursor.com callback', async () => {
    mocks.resolveRedirectUri.mockResolvedValue(CURSOR)
    const html = await (
      await GET(
        new Request(
          buildAuthorizeUrl({
            ...params,
            redirect_uri: 'https://www.cursor.com/agents/mcp/oauth/callback',
          }),
        ),
      )
    ).text()

    expect(html).toContain('Cursor (Anysphere)')
    expect(html).toContain('Verifierad')
    expect(html).toContain('www.cursor.com')
    expect(html).not.toContain('En extern applikation')
  })

  it('shows the cursor:// deeplink as Cursor but unverified, like localhost', async () => {
    // Any local app can claim a custom scheme (RFC 8252 section 8.4), so the
    // page must not present it as a vendor-verified callback.
    mocks.resolveRedirectUri.mockResolvedValue(CURSOR_DEEPLINK)
    const html = await (
      await GET(
        new Request(
          buildAuthorizeUrl({
            ...params,
            redirect_uri: 'cursor://anysphere.cursor-mcp/oauth/callback',
          }),
        ),
      )
    ).text()

    expect(html).toContain('Cursor (Anysphere)')
    expect(html).toContain('Din egen dator')
    expect(html).not.toContain('Verifierad')
    expect(html).not.toContain('En extern applikation')
  })

  it('form-action uses a scheme-source for a custom-scheme redirect_uri', async () => {
    // new URL('cursor://...').origin is the string "null", which CSP reads as
    // a host named "null": with that the post-consent 303 to the deeplink is
    // blocked in Chromium. The scheme-source form (cursor:) lets it through.
    mocks.resolveRedirectUri.mockResolvedValue(CURSOR_DEEPLINK)
    const response = await GET(
      new Request(
        buildAuthorizeUrl({
          ...params,
          redirect_uri: 'cursor://anysphere.cursor-mcp/oauth/callback',
        }),
      ),
    )
    expect(response.status).toBe(200)
    const csp = response.headers.get('Content-Security-Policy')
    expect(csp).toMatch(/form-action 'self' cursor:(;|$)/)
    expect(csp).not.toContain('null')
  })

  it('shows client_name and redirect host for a DB-registered client, never marked verified', async () => {
    mocks.resolveRedirectUri.mockResolvedValue(REGISTERED)
    const html = await (
      await GET(
        new Request(buildAuthorizeUrl({ ...params, redirect_uri: 'https://app.example.com/cb' })),
      )
    ).text()

    expect(html).toContain('Byråns bokföringsbot')
    expect(html).toContain('app.example.com')
    expect(html).toContain('Registrerad av en kollega')
    expect(html).not.toContain('Verifierad')
    expect(html).not.toContain('Claude')
  })

  it('HTML-escapes a hostile client_name', async () => {
    mocks.resolveRedirectUri.mockResolvedValue({
      ...REGISTERED,
      clientName: '<img src=x onerror=alert(1)>Claude (Anthropic)',
      registeredByConsentingUser: true,
    })
    const html = await (
      await GET(
        new Request(buildAuthorizeUrl({ ...params, redirect_uri: 'https://app.example.com/cb' })),
      )
    ).text()

    expect(html).not.toContain('<img src=x')
    expect(html).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(html).toContain('Registrerad av dig')
  })
})

describe('a partner client that holds a secret (confidential client)', () => {
  const params = {
    response_type: 'code',
    redirect_uri: 'https://gateway.example.com/oauth/callback',
    client_id: 'acme',
    code_challenge: 'abc',
    code_challenge_method: 'S256',
    state: 'xyz',
  }
  const refusal = () =>
    Response.json(
      { error: 'invalid_request', error_description: 'client_id is not the client this redirect_uri belongs to' },
      { status: 400 },
    )

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key'
    mocks.createClient.mockResolvedValue(buildSupabase({ id: 'user-1' }))
    mocks.resolveRedirectUri.mockResolvedValue(PARTNER)
    mocks.refuseForeignPartnerClientId.mockResolvedValue(null)
    mocks.getActiveCompanyId.mockResolvedValue('company-1')
    mocks.getBranding.mockReturnValue({ appName: 'Accounted' })
  })

  it('shows no consent for its callback under another client_id, and never redirects (RFC 6749 section 4.1.2.1)', async () => {
    mocks.refuseForeignPartnerClientId.mockResolvedValueOnce(refusal())
    const res = await GET(new Request(buildAuthorizeUrl({ ...params, client_id: 'b9f6a1e2-1111-4222-8333-944455556666' })))

    expect(res.status).toBe(400)
    expect(res.headers.get('location')).toBeNull()
    expect((await res.json()).error).toBe('invalid_request')
    expect(mocks.refuseForeignPartnerClientId).toHaveBeenCalledWith('acme', 'b9f6a1e2-1111-4222-8333-944455556666')
  })

  it('mints no code on a POST under another client_id', async () => {
    mocks.refuseForeignPartnerClientId.mockResolvedValueOnce(refusal())
    const res = await POST(
      new Request(buildAuthorizeUrl({ ...params, client_id: 'other' }), { method: 'POST', body: consentForm('') }),
    )

    expect(res.status).toBe(400)
    expect(mocks.createAuthCode).not.toHaveBeenCalled()
  })

  it('binds the code it issues to the partner client', async () => {
    const res = await POST(new Request(buildAuthorizeUrl(params), { method: 'POST', body: consentForm('') }))

    expect(res.status).toBe(303)
    expect(mocks.refuseForeignPartnerClientId).toHaveBeenCalledWith('acme', 'acme')
    expect(lastMintedPayload().partnerClientId).toBe('acme')
  })

  it('binds no partner and asks nothing for a built-in client', async () => {
    mocks.resolveRedirectUri.mockResolvedValue(CLAUDE)
    const res = await POST(
      new Request(buildAuthorizeUrl({ ...params, redirect_uri: 'https://claude.ai/api/mcp/auth_callback' }), {
        method: 'POST',
        body: consentForm(''),
      }),
    )

    expect(res.status).toBe(303)
    expect(mocks.refuseForeignPartnerClientId).not.toHaveBeenCalled()
    expect(lastMintedPayload()).not.toHaveProperty('partnerClientId')
  })
})

describe('scope defaults for DB-registered clients', () => {
  const params = {
    response_type: 'code',
    redirect_uri: 'https://app.example.com/cb',
    code_challenge: 'abc',
    code_challenge_method: 'S256',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key'
    mocks.createClient.mockResolvedValue(buildSupabase({ id: 'user-1' }))
    mocks.resolveRedirectUri.mockResolvedValue(REGISTERED)
    mocks.getActiveCompanyId.mockResolvedValue('company-1')
    mocks.getBranding.mockReturnValue({ appName: 'Accounted' })
  })

  it('pre-checks only read scopes when a registered client sends no scope', async () => {
    // The ceiling stays ALL_SCOPES so the user can still opt in, but a
    // registration is just a URL a member typed into settings: writes and
    // approval must be a deliberate tick, never a default.
    const html = await (await GET(new Request(buildAuthorizeUrl(params)))).text()

    expect(checkboxFor(html, 'transactions:read')).toContain('checked')
    expect(checkboxFor(html, 'reports:read')).toContain('checked')

    expect(checkboxFor(html, 'transactions:write')).toBeDefined()
    expect(checkboxFor(html, 'transactions:write')).not.toContain('checked')
    expect(checkboxFor(html, 'bookkeeping:write')).not.toContain('checked')
    expect(checkboxFor(html, 'pending_operations:approve')).not.toContain('checked')
    expect(checkboxFor(html, 'webhooks:manage')).not.toContain('checked')

    expect(html).toContain('Endast läs förvalt')
    expect(html).toContain('Endast läsbehörigheter är förvalda')
  })

  it('pre-checks write scopes only when the registered client explicitly requested them', async () => {
    const html = await (
      await GET(
        new Request(
          buildAuthorizeUrl({ ...params, scope: 'transactions:read transactions:write' }),
        ),
      )
    ).text()

    expect(checkboxFor(html, 'transactions:write')).toContain('checked')
    expect(checkboxFor(html, 'transactions:read')).toContain('checked')
    // Not requested: not even rendered.
    expect(html).not.toContain('value="pending_operations:approve"')
  })

  it('states the segregation-of-duties rule when stage and approve scopes are both on offer', async () => {
    const html = await (await GET(new Request(buildAuthorizeUrl(params)))).text()
    expect(html).toContain('medgivande')
    // Rendered visible (the no-script fallback); the inline script hides it
    // until approve is ticked together with a staging scope.
    expect(html).toMatch(/<p class="warn-sod" id="sod-note">[^<]*medgivande/)

    const readOnly = await (
      await GET(new Request(buildAuthorizeUrl({ ...params, scope: 'transactions:read' })))
    ).text()
    expect(readOnly).not.toContain('medgivande')
  })
})

describe('approve is never pre-ticked (issue #3408, product decision 2026-10-03, option B)', () => {
  const params = {
    response_type: 'code',
    redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    code_challenge: 'abc',
    code_challenge_method: 'S256',
    scope: 'mcp',
    state: 'xyz',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key'
    mocks.createClient.mockResolvedValue(buildSupabase({ id: 'user-1' }))
    mocks.resolveRedirectUri.mockResolvedValue(CLAUDE)
    mocks.getActiveCompanyId.mockResolvedValue('company-1')
    mocks.getBranding.mockReturnValue({ appName: 'Accounted' })
  })

  it.each([
    ['Claude', CLAUDE],
    ['ChatGPT', CHATGPT],
    ['Grok', GROK],
    ['Gemini', GEMINI],
    ['Copilot Studio', COPILOT],
    ['Cursor', CURSOR],
    ['Cursor deeplink', CURSOR_DEEPLINK],
  ])('%s, owner: pre-ticks every scope in the ceiling except pending_operations:approve', async (_name, resolution) => {
    mocks.resolveRedirectUri.mockResolvedValue(resolution)
    const html = await (await GET(new Request(buildAuthorizeUrl(params)))).text()

    for (const scope of ALL_SCOPES) {
      const box = checkboxFor(html, scope)
      expect(box, scope).toBeDefined()
      if (scope === 'pending_operations:approve') {
        expect(box, scope).not.toContain('checked')
      } else {
        expect(box, scope).toContain('checked')
      }
    }
    // Every write scope that stages a proposal is in the default, so the
    // agent flow keeps working without an insufficient-scope dead-end.
    for (const scope of STAGING_SCOPES) expect(checkboxFor(html, scope), scope).toContain('checked')
    expect(findStageApproveConflict(checkedScopes(html) as typeof ALL_SCOPES)).toBeNull()
  })

  it('keeps approve unticked even when a client asks for it explicitly', async () => {
    const scope = 'transactions:read transactions:write pending_operations:read pending_operations:approve'
    for (const resolution of [CLAUDE, REGISTERED]) {
      mocks.resolveRedirectUri.mockResolvedValue(resolution)
      const html = await (await GET(new Request(buildAuthorizeUrl({ ...params, scope })))).text()
      expect(checkboxFor(html, 'transactions:write')).toContain('checked')
      expect(checkboxFor(html, 'pending_operations:read')).toContain('checked')
      expect(checkboxFor(html, 'pending_operations:approve')).toBeDefined()
      expect(checkboxFor(html, 'pending_operations:approve')).not.toContain('checked')
    }
  })

  it('says that everything except Godkänn is pre-selected', async () => {
    const html = await (await GET(new Request(buildAuthorizeUrl(params)))).text()
    expect(html).toContain('Allt utom Godkänn är förvalt; Godkänn väljer du själv nedan.')
    expect(html).toContain('Allt utom Godkänn förvalt')
    expect(html).not.toContain('Alla behörigheter är förvalda')
  })

  it('POSTing the boxes the page pre-ticks grants the write scopes without approve', async () => {
    const html = await (await GET(new Request(buildAuthorizeUrl(params)))).text()
    const response = await POST(
      new Request(buildAuthorizeUrl(params), { method: 'POST', body: consentForm('mcp', checkedScopes(html)) }),
    )
    expect(response.status).toBe(303)
    const granted = lastMintedPayload().scopes as typeof ALL_SCOPES
    expect(granted).toContain('transactions:write')
    expect(granted).toContain('bookkeeping:write')
    expect(granted).toContain('pending_operations:read')
    expect(granted).not.toContain('pending_operations:approve')
    expect(findStageApproveConflict(granted)).toBeNull()
  })

  it('explains read, write and approve in three plain lines, without staging jargon or a contradiction', async () => {
    const html = await (await GET(new Request(buildAuthorizeUrl(params)))).text()
    expect(html).toContain('<strong>Läs:</strong> Claude kan läsa och svara på frågor om bokföringen men ändrar inget.')
    // Bookkeeping always stages; a few non-ledger writes (document uploads,
    // quote status) commit directly, so the line does not promise more.
    expect(html).toContain(
      `<strong>Skriv:</strong> Claude förbereder bokföring som förslag som du godkänner under ${PROPOSALS_PLACE_SV}. Enklare saker, som att ladda upp underlag, görs direkt.`,
    )
    expect(html).toContain('<strong>Godkänn:</strong> Claude får godkänna sina egna förslag och då bokförs det utan din granskning.')
    expect(html).toContain(
      'Behörigheterna går inte att ändra på en befintlig anslutning, så koppla från under Agenter &rsaquo; Koppla en agent och anslut igen.',
    )
    expect(html).not.toMatch(/stagea/i)
    expect(html).not.toContain('Varje skrivoperation kräver ditt godkännande')
  })

  it.each([
    ['a partner', PARTNER],
    ['a registered client', REGISTERED],
    ['a native app', NATIVE_APP],
    ['a local client', LOCAL],
    ['Cursor, whose sign-in ends with a program on the computer', CURSOR],
    ['a program on the scheme Cursor signs in with', CURSOR_DEEPLINK],
    ['a Power Platform connector', COPILOT],
  ])('%s: says that it can post directly, since its key also opens the REST API', async (_name, resolution) => {
    mocks.resolveRedirectUri.mockResolvedValue(resolution)
    const scope = 'companies:read reports:read bookkeeping:write documents:write'
    const html = await (await GET(new Request(buildAuthorizeUrl({ ...params, scope })))).text()
    expect(checkedScopes(html)).toContain('bookkeeping:write')
    expect(html).toMatch(/<strong>Skriv:<\/strong> [^<]* kan göra ändringar direkt, till exempel bokföra verifikat, utan att du godkänner dem först\./)
    expect(html).not.toContain('förbereder bokföring som förslag')
    expect(html).not.toContain('kräver ändå ditt godkännande')
  })

  it('a client that asks for documents alone is not said to post vouchers', async () => {
    mocks.resolveRedirectUri.mockResolvedValue(LOCAL)
    const html = await (await GET(new Request(buildAuthorizeUrl({ ...params, scope: 'documents:write' })))).text()
    expect(html).toMatch(/<strong>Skriv:<\/strong> [^<]* kan göra ändringar direkt, utan att du godkänner dem först\./)
    expect(html).not.toContain('bokföra verifikat')
  })

  it('a client that asks only to file with Skatteverket is not said to write directly: that scope only stages', async () => {
    mocks.resolveRedirectUri.mockResolvedValue(LOCAL)
    const html = await (await GET(new Request(buildAuthorizeUrl({ ...params, scope: 'skatteverket:write' })))).text()
    expect(html).toContain('förbereder bokföring som förslag som du godkänner')
    expect(html).not.toContain('kan göra ändringar direkt')
  })

  it.each([
    ['Claude', CLAUDE],
    ['ChatGPT', CHATGPT],
    ['Grok', GROK],
    ['Gemini', GEMINI],
    ['Squidler', SQUIDLER],
    ['Celemine', CELEMINE],
    ['the move extension', FLYTT_EXTENSION],
  ])('%s: works over MCP, so its bookkeeping is described as proposals', async (_name, resolution) => {
    mocks.resolveRedirectUri.mockResolvedValue(resolution)
    const scope = 'reports:read bookkeeping:write'
    const html = await (await GET(new Request(buildAuthorizeUrl({ ...params, scope })))).text()
    expect(html).toContain('förbereder bokföring som förslag som du godkänner')
    expect(html).not.toContain('utan att du godkänner dem först')
    expect(html).toContain('Alla behörigheter är förvalda.')
  })

  it('names the actual client in the lines, never a hardcoded Claude', async () => {
    mocks.resolveRedirectUri.mockResolvedValue(CHATGPT)
    const chatgpt = await (await GET(new Request(buildAuthorizeUrl(params)))).text()
    expect(chatgpt).toContain('ChatGPT kan läsa och svara på frågor om bokföringen')
    expect(chatgpt).toContain('ChatGPT får godkänna sina egna förslag')

    mocks.resolveRedirectUri.mockResolvedValue({ ...REGISTERED, clientName: 'Bot <b>&</b> Co' })
    const registered = await (
      await GET(new Request(buildAuthorizeUrl({ ...params, redirect_uri: 'https://app.example.com/cb' })))
    ).text()
    expect(registered).toContain('Bot &lt;b&gt;&amp;&lt;/b&gt; Co kan läsa och svara på frågor om bokföringen')
    expect(registered).not.toContain('<b>&</b>')
  })

  it('shows a viewer only the read line, with no approve line and no SoD sentence', async () => {
    mocks.createClient.mockResolvedValue(
      buildSupabase({ id: 'user-1' }, 'Test AB', undefined, undefined, { role: 'viewer' }),
    )
    const html = await (await GET(new Request(buildAuthorizeUrl(params)))).text()
    expect(html).toContain('<strong>Läs:</strong>')
    expect(html).not.toContain('<strong>Skriv:</strong>')
    expect(html).not.toContain('<strong>Godkänn:</strong>')
    expect(html).not.toContain('id="sod-note"')
    expect(html).not.toContain('medgivande')
  })

  it('renders the SoD sentence visible, so a page whose script cannot run still states it', async () => {
    // The click may be recorded as the acknowledgement (token route), so the
    // sentence must not depend on JavaScript: the server renders it visible
    // and only the inline script hides it. The wording holds either way.
    const html = await (await GET(new Request(buildAuthorizeUrl(params)))).text()
    expect(html).toMatch(
      /<p class="warn-sod" id="sod-note">När Godkänn är valt kan Claude både förbereda och godkänna bokföring utan din granskning, och ditt klick på Tillåt åtkomst registreras då som ditt medgivande till det\.<\/p>/,
    )
    expect(html).not.toContain('Du har valt Godkänn')
    // The marker the script keys on matches findStageApproveConflict.
    for (const scope of STAGING_SCOPES) expect(checkboxFor(html, scope), scope).toContain('data-staging="1"')
    expect(checkboxFor(html, 'agent:write')).not.toContain('data-staging')
    expect(checkboxFor(html, 'webhooks:manage')).not.toContain('data-staging')
    expect(checkboxFor(html, 'pending_operations:approve')).not.toContain('data-staging')
  })

  it('the inline script shows the SoD sentence only while approve is ticked together with a staging scope', async () => {
    const html = await (await GET(new Request(buildAuthorizeUrl(params)))).text()
    const page = runConsentScript(html)
    expect(page.sodNote).not.toBeNull()
    // Visible as served, hidden by the script on load: approve is unticked.
    expect(page.sodNote!.hidden).toBe(true)

    page.set('pending_operations:approve', true)
    expect(page.sodNote!.hidden).toBe(false)

    page.set('pending_operations:approve', false)
    expect(page.sodNote!.hidden).toBe(true)

    // Approve with only non-staging writes and reads: no conflict, no sentence.
    page.click('select-none')
    page.set('pending_operations:read', true)
    page.set('agent:write', true)
    page.set('webhooks:manage', true)
    page.set('pending_operations:approve', true)
    expect(page.sodNote!.hidden).toBe(true)
    page.set('transactions:write', true)
    expect(page.sodNote!.hidden).toBe(false)

    // The shortcut buttons keep it in step too.
    page.click('select-read')
    expect(page.sodNote!.hidden).toBe(true)
    page.click('select-all')
    expect(page.sodNote!.hidden).toBe(false)
  })

  it('a client that asks for approve alone gets nothing pre-ticked, an open fold and a clear POST error', async () => {
    const scope = 'pending_operations:approve'
    for (const resolution of [CLAUDE, REGISTERED]) {
      mocks.resolveRedirectUri.mockResolvedValue(resolution)
      const html = await (await GET(new Request(buildAuthorizeUrl({ ...params, scope })))).text()
      expect(checkboxFor(html, 'pending_operations:approve')).not.toContain('checked')
      expect(checkedScopes(html)).toEqual([])
      // Says nothing is pre-selected instead of claiming read is. The one box
      // to tick is outside the fold, and a fold with nothing left in it is
      // not rendered at all.
      expect(html).toContain('Inget är förvalt: välj själv nedan vad')
      expect(html).not.toContain('Endast läsbehörigheter är förvalda')
      expect(html).not.toContain('<details')
      expect(html).toMatch(/<li class="warn-choice">\s*<input[^>]*value="pending_operations:approve"/)
      // The inline script runs without the fold's shortcut buttons.
      const page = runConsentScript(html)
      page.set('pending_operations:approve', true)
    }

    // Allow with nothing ticked: no read default to fall back on, and the
    // error says so instead of blaming the role.
    const empty = await POST(
      new Request(buildAuthorizeUrl({ ...params, scope }), { method: 'POST', body: consentForm(scope, []) }),
    )
    expect(empty.status).toBe(303)
    const location = new URL(empty.headers.get('location')!)
    expect(location.searchParams.get('error')).toBe('invalid_scope')
    expect(location.searchParams.get('error_description')).toBe(
      'No permission was ticked on the consent page; tick at least one to allow access',
    )

    // Ticking approve is the affirmative choice and is granted.
    const ticked = await POST(
      new Request(buildAuthorizeUrl({ ...params, scope }), {
        method: 'POST',
        body: consentForm(scope, ['pending_operations:approve']),
      }),
    )
    expect(ticked.status).toBe(303)
    expect(lastMintedPayload().scopes).toEqual(['pending_operations:approve'])
  })

  it('keeps the fold closed when something is pre-ticked', async () => {
    const html = await (await GET(new Request(buildAuthorizeUrl(params)))).text()
    expect(html).toContain('<details class="scopes-details">')
  })

  it('shows the approve box unfolded, in the line that explains it, with the other permissions folded', async () => {
    const html = await (await GET(new Request(buildAuthorizeUrl(params)))).text()
    const fold = html.match(/<details class="scopes-details"[^>]*>[\s\S]*?<\/details>/)?.[0]
    expect(fold).toBeDefined()
    expect(fold).toContain('value="transactions:write"')
    expect(fold).toContain('value="pending_operations:read"')
    expect(fold).not.toContain('value="pending_operations:approve"')

    const approveLine = html.match(/<li class="warn-choice">[\s\S]*?<\/li>/)?.[0]
    expect(approveLine).toBeDefined()
    const box = checkboxFor(approveLine!, 'pending_operations:approve')
    expect(box).toBeDefined()
    expect(box).toContain('name="scopes"')
    expect(box).not.toContain('checked')
    const id = box!.match(/id="([^"]*)"/)![1]
    expect(approveLine).toContain(
      `<label for="${id}"><strong>Godkänn:</strong> Claude får godkänna sina egna förslag och då bokförs det utan din granskning.</label>`,
    )
    // One approve box on the page, so the form can never post it twice.
    expect(html.match(/value="pending_operations:approve"/g)).toHaveLength(1)
  })

  it('lets the folded row be selected and copied', async () => {
    const html = await (await GET(new Request(buildAuthorizeUrl(params)))).text()
    const summaryCss = html.match(/\.scopes-details summary \{[^}]*\}/)?.[0]
    expect(summaryCss).toBeDefined()
    expect(summaryCss).not.toContain('user-select')
  })

  it('keeps Agentförslag as the name of the fold group, without staging jargon', async () => {
    const html = await (await GET(new Request(buildAuthorizeUrl(params)))).text()
    expect(html).toContain('<div class="scope-group-title">Agentförslag</div>')
    expect(html).not.toMatch(/stagade operationer/i)
  })
})

describe('role cap on consent', () => {
  const params = {
    response_type: 'code',
    redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    code_challenge: 'abc',
    code_challenge_method: 'S256',
    scope: 'mcp',
    state: 'xyz',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key'
    mocks.resolveRedirectUri.mockResolvedValue(CLAUDE)
    mocks.getActiveCompanyId.mockResolvedValue('company-1')
    mocks.getBranding.mockReturnValue({ appName: 'Accounted' })
  })

  it('viewer: GET offers read scopes only and says why', async () => {
    mocks.createClient.mockResolvedValue(
      buildSupabase({ id: 'user-1' }, 'Test AB', undefined, undefined, { role: 'viewer' }),
    )
    const response = await GET(new Request(buildAuthorizeUrl(params)))
    expect(response.status).toBe(200)
    const html = await response.text()

    expect(checkboxFor(html, 'transactions:read')).toContain('checked')
    expect(html).not.toContain('value="transactions:write"')
    expect(html).not.toContain('value="pending_operations:approve"')
    expect(html).not.toContain('value="webhooks:manage"')
    expect(html).toContain('läsare')
  })

  it.each([
    ['proposes over MCP', CLAUDE,
      `förbereder bokföring som förslag som någon annan i företaget godkänner under ${PROPOSALS_PLACE_SV}. Enklare saker görs direkt.`],
    ['may write directly', LOCAL,
      `kan göra ändringar direkt, utan att du godkänner dem först. Det som i stället läggs som förslag godkänner någon annan i företaget under ${PROPOSALS_PLACE_SV}.`],
  ])('invoicer: GET says what the role may grant, and that a proposal is for someone else to approve: a client that %s', async (_does, resolution, says) => {
    mocks.createClient.mockResolvedValue(
      buildSupabase({ id: 'user-1' }, 'Test AB', undefined, undefined, { role: 'invoicer' }),
    )
    mocks.resolveRedirectUri.mockResolvedValue(resolution)
    const html = await (await GET(new Request(buildAuthorizeUrl(params)))).text()

    expect(checkboxFor(html, 'invoices:write')).toContain('checked')
    expect(html).not.toContain('value="bookkeeping:write"')
    expect(html).not.toContain('value="pending_operations:approve"')
    expect(html).toContain('Din roll i företaget är Fakturering, så bara behörigheter för kunder, fakturor och artiklar kan ges här.')
    expect(html).not.toContain('läsare')
    expect(html).toContain('kan läsa och svara på frågor om kunder, fakturor och artiklar men ändrar inget.')
    expect(html).toContain(says)
  })

  it('viewer: POST caps a forged write selection to read scopes and records the company', async () => {
    mocks.createClient.mockResolvedValue(
      buildSupabase({ id: 'user-1' }, 'Test AB', undefined, undefined, { role: 'viewer' }),
    )
    const response = await POST(
      new Request(buildAuthorizeUrl(params), {
        method: 'POST',
        body: consentForm('mcp', ['transactions:read', 'transactions:write', 'pending_operations:approve']),
      }),
    )
    expect(response.status).toBe(303)
    expect(new URL(response.headers.get('location')!).searchParams.get('code')).toBe('test-auth-code')

    const payload = lastMintedPayload()
    expect(payload.scopes).toEqual(['transactions:read'])
    expect(payload.companyId).toBe('company-1')
    expect(payload.userId).toBe('user-1')
  })

  it('viewer: a write-only client request is bounced with invalid_scope instead of a read grant it never asked for', async () => {
    mocks.createClient.mockResolvedValue(
      buildSupabase({ id: 'user-1' }, 'Test AB', undefined, undefined, { role: 'viewer' }),
    )
    const response = await GET(
      new Request(buildAuthorizeUrl({ ...params, scope: 'transactions:write' })),
    )
    expect(response.status).toBe(303)
    const location = new URL(response.headers.get('location')!)
    expect(location.origin).toBe('https://claude.ai')
    expect(location.searchParams.get('error')).toBe('invalid_scope')
    expect(location.searchParams.get('state')).toBe('xyz')
    expect(location.searchParams.get('code')).toBeNull()
  })

  it('member: POST keeps requested write and approve scopes', async () => {
    // Mirrors app/api/settings/api-keys: any writer role may hold approve;
    // the stage+approve combination is acknowledged, not blocked.
    mocks.createClient.mockResolvedValue(
      buildSupabase({ id: 'user-1' }, 'Test AB', undefined, undefined, { role: 'member' }),
    )
    const response = await POST(
      new Request(buildAuthorizeUrl(params), {
        method: 'POST',
        body: consentForm('mcp', ['transactions:read', 'transactions:write', 'pending_operations:approve']),
      }),
    )
    expect(response.status).toBe(303)
    expect(lastMintedPayload().scopes).toEqual([
      'transactions:read',
      'transactions:write',
      'pending_operations:approve',
    ])
  })

  it('no membership row: caps to read scopes rather than trusting the form', async () => {
    mocks.createClient.mockResolvedValue(
      buildSupabase({ id: 'user-1' }, 'Test AB', undefined, undefined, { role: null }),
    )
    const response = await POST(
      new Request(buildAuthorizeUrl(params), {
        method: 'POST',
        body: consentForm('mcp', ['reports:read', 'bookkeeping:write']),
      }),
    )
    expect(response.status).toBe(303)
    expect(lastMintedPayload().scopes).toEqual(['reports:read'])
  })

  it('GET fails closed with server_error when the role lookup errors', async () => {
    // A transient error must neither widen the grant (treat as owner) nor
    // silently downgrade a legitimate connection to read-only.
    mocks.createClient.mockResolvedValue(
      buildSupabase({ id: 'user-1' }, 'Test AB', undefined, undefined, { error: 'boom' }),
    )
    const response = await GET(new Request(buildAuthorizeUrl(params)))
    expect(response.status).toBe(500)
    expect((await response.json()).error).toBe('server_error')
  })

  it('POST fails closed with server_error when the role lookup errors', async () => {
    mocks.createClient.mockResolvedValue(
      buildSupabase({ id: 'user-1' }, 'Test AB', undefined, undefined, { error: 'boom' }),
    )
    const response = await POST(
      new Request(buildAuthorizeUrl(params), { method: 'POST', body: consentForm('mcp', ['reports:read']) }),
    )
    expect(response.status).toBe(303)
    const location = new URL(response.headers.get('location')!)
    expect(location.searchParams.get('error')).toBe('server_error')
    expect(location.searchParams.get('code')).toBeNull()
    expect(mocks.createAuthCode).not.toHaveBeenCalled()
  })

  it('POST answers 400, not 500, and mints no code when the consent form cannot be read', async () => {
    mocks.createClient.mockResolvedValue(buildSupabase({ id: 'user-1' }))
    const response = await POST(
      new Request(buildAuthorizeUrl(params), {
        method: 'POST',
        headers: { 'content-type': 'multipart/form-data' },
        body: 'consent=allow',
      }),
    )
    expect(response.status).toBe(400)
    expect(response.headers.get('location')).toBeNull()
    expect((await response.json()).error.code).toBe('REQUEST_FORM_UNREADABLE')
    expect(mocks.createAuthCode).not.toHaveBeenCalled()
  })
})

describe('Copilot Studio connectors', () => {
  const params = {
    response_type: 'code',
    redirect_uri: 'https://global.consent.azure-apim.net/redirect/cr7d9-5fmonday-20mcp-20test-2077-5f0f516cbecf05asda',
    code_challenge: 'abc',
    code_challenge_method: 'S256',
    state: 'xyz',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key'
    mocks.createClient.mockResolvedValue(buildSupabase({ id: 'user-1' }))
    mocks.resolveRedirectUri.mockResolvedValue(COPILOT)
    mocks.getActiveCompanyId.mockResolvedValue('company-1')
    mocks.getBranding.mockReturnValue({ appName: 'Accounted' })
  })

  it("names Copilot Studio as a verified client and shows Power Platform's consent host", async () => {
    const html = await (await GET(new Request(buildAuthorizeUrl(params)))).text()

    expect(html).toContain('Copilot Studio (Microsoft)')
    expect(html).toContain('Verifierad')
    expect(html).toContain('global.consent.azure-apim.net')
  })

  /** The URL a navigation page sends the browser to, read from its meta refresh. */
  function refreshTarget(html: string): URL {
    const content = html.match(/<meta http-equiv="refresh" content="0;url=([^"]+)">/)?.[1]
    expect(content).toBeDefined()
    return new URL(content!.replace(/&amp;/g, '&'))
  }

  // Power Platform's global consent host forwards the callback to a regional
  // consent server and on from there along a chain Microsoft does not
  // publish. Chromium checks a form post's CSP form-action on every redirect
  // hop, so a 303 from the consent POST stopped at an unnamed hop: Allow
  // issued a code that never reached Copilot Studio. A page that navigates
  // on its own is not a form submission, so its hops are not checked.
  it('POST answers with a page that navigates to the callback, not a redirect form-action would stop', async () => {
    const response = await POST(
      new Request(buildAuthorizeUrl({ ...params, scope: 'mcp' }), { method: 'POST', body: consentForm('mcp') }),
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('location')).toBeNull()
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    const target = refreshTarget(await response.text())
    expect(target.origin).toBe('https://global.consent.azure-apim.net')
    expect(target.pathname).toBe('/redirect/cr7d9-5fmonday-20mcp-20test-2077-5f0f516cbecf05asda')
    expect(target.searchParams.get('code')).toBe('test-auth-code')
    expect(target.searchParams.get('state')).toBe('xyz')
  })

  it('POST sends a denial to the callback through the same page', async () => {
    const formData = consentForm('mcp')
    formData.set('consent', 'deny')
    const response = await POST(new Request(buildAuthorizeUrl({ ...params, scope: 'mcp' }), { method: 'POST', body: formData }))

    expect(response.status).toBe(200)
    const target = refreshTarget(await response.text())
    expect(target.searchParams.get('error')).toBe('access_denied')
    expect(target.searchParams.get('state')).toBe('xyz')
  })
})

describe('native apps on their own URI scheme (RFC 8252)', () => {
  const params = {
    response_type: 'code',
    redirect_uri: 'se.example.dashboard:/oauth/callback',
    code_challenge: 'abc',
    code_challenge_method: 'S256',
    state: 'xyz',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key'
    mocks.createClient.mockResolvedValue(buildSupabase({ id: 'user-1' }))
    mocks.resolveRedirectUri.mockResolvedValue(NATIVE_APP)
    mocks.getActiveCompanyId.mockResolvedValue('company-1')
    mocks.getBranding.mockReturnValue({ appName: 'Accounted' })
  })

  it('names the app by kind and its scheme as where the code goes, never as verified', async () => {
    const html = await (await GET(new Request(buildAuthorizeUrl(params)))).text()

    expect(html).toContain('Mobil- eller datorapp')
    expect(html).toContain('Din egen enhet')
    expect(html).toContain('se.example.dashboard')
    expect(html).not.toContain('Verifierad')
  })

  it("lets the post-consent redirect through CSP with the app's scheme-source", async () => {
    const response = await GET(new Request(buildAuthorizeUrl(params)))
    expect(response.status).toBe(200)
    const csp = response.headers.get('Content-Security-Policy')
    expect(csp).toMatch(/form-action 'self' se\.example\.dashboard:(;|$)/)
    expect(csp).not.toContain('null')
  })

  it('sends the code and state to the exact scheme URI after consent', async () => {
    const response = await POST(
      new Request(buildAuthorizeUrl(params), { method: 'POST', body: consentForm('', ['transactions:read']) }),
    )
    expect(response.status).toBe(303)
    const location = response.headers.get('location')!
    expect(location.startsWith('se.example.dashboard:/oauth/callback?')).toBe(true)
    const query = new URLSearchParams(location.slice(location.indexOf('?') + 1))
    expect(query.get('code')).toBe('test-auth-code')
    expect(query.get('state')).toBe('xyz')
    expect(lastMintedPayload().redirectUri).toBe('se.example.dashboard:/oauth/callback')
  })
})

describe('Gemini custom apps', () => {
  const params = {
    response_type: 'code',
    redirect_uri: 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-1234567890-app_accounted_se',
    code_challenge: 'abc',
    code_challenge_method: 'S256',
    scope: 'mcp offline_access',
    state: 'xyz',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key'
    mocks.createClient.mockResolvedValue(buildSupabase({ id: 'user-1' }))
    mocks.resolveRedirectUri.mockResolvedValue(GEMINI)
    mocks.getActiveCompanyId.mockResolvedValue('company-1')
    mocks.getBranding.mockReturnValue({ appName: 'Accounted' })
  })

  it('names Gemini as a verified client and shows Google\'s relay as the redirect host', async () => {
    const html = await (await GET(new Request(buildAuthorizeUrl(params)))).text()

    expect(html).toContain('Gemini (Google)')
    expect(html).toContain('Verifierad')
    expect(html).toContain('oauth-redirect.googleusercontent.com')
  })

  it.each(['mcp offline_access', 'offline_access'])(
    'treats offline_access as a marker like mcp, so scope=%s offers the full set',
    async (scope) => {
      // Gemini adds offline_access to ask for a refresh token, which every
      // grant gets anyway. Refusing it as an unknown scope would end the
      // sign-in; reading it as a granular request would cap the consent.
      const response = await GET(new Request(buildAuthorizeUrl({ ...params, scope })))
      expect(response.status).toBe(200)
      const html = await response.text()

      expect(checkboxFor(html, 'transactions:write')).toContain('checked')
      expect(checkboxFor(html, 'pending_operations:approve')).not.toContain('checked')
      expect(checkboxFor(html, 'transactions:read')).toContain('checked')
    },
  )

  it('still refuses a request whose only non-marker scopes are unknown', async () => {
    const response = await GET(
      new Request(buildAuthorizeUrl({ ...params, scope: 'offline_access not:a-scope' })),
    )
    expect(response.status).toBe(400)
    expect((await response.json()).error).toBe('invalid_scope')
  })

  /** The URL a navigation page sends the browser to, read from its meta refresh. */
  function refreshTarget(html: string): URL {
    const content = html.match(/<meta http-equiv="refresh" content="0;url=([^"]+)">/)?.[1]
    expect(content).toBeDefined()
    return new URL(content!.replace(/&amp;/g, '&'))
  }

  it('POST keeps the write scopes the user left ticked', async () => {
    const response = await POST(
      new Request(buildAuthorizeUrl(params), {
        method: 'POST',
        body: consentForm('mcp offline_access', ['transactions:read', 'transactions:write']),
      }),
    )
    const target = refreshTarget(await response.text())
    expect(target.origin).toBe('https://oauth-redirect.googleusercontent.com')
    expect(target.searchParams.get('code')).toBe('test-auth-code')
    expect(lastMintedPayload().scopes).toEqual(['transactions:read', 'transactions:write'])
  })

  // Google's relay forwards the callback to another Google origin before
  // Gemini reads the code. Chromium checks a form post's CSP form-action on
  // every redirect hop, so a 303 from the consent POST stops at that hop and
  // the Allow button looks dead. A page that navigates on its own is not a
  // form submission, so the hops after it are not checked.
  it('POST answers with a page that navigates to the callback, not a redirect form-action would stop', async () => {
    const response = await POST(
      new Request(buildAuthorizeUrl(params), { method: 'POST', body: consentForm('mcp offline_access') }),
    )

    expect(response.status).toBe(200)
    expect(response.headers.get('location')).toBeNull()
    expect(response.headers.get('content-type')).toContain('text/html')
    expect(response.headers.get('cache-control')).toBe('no-store')
    expect(response.headers.get('referrer-policy')).toBe('no-referrer')
    const html = await response.text()
    const target = refreshTarget(html)
    expect(target.pathname).toBe('/r/user_bound_custom-mcp-1234567890-app_accounted_se')
    expect(target.searchParams.get('code')).toBe('test-auth-code')
    expect(target.searchParams.get('state')).toBe('xyz')
    expect(target.searchParams.get('iss')).toBeTruthy()
    // A link for a browser that does not follow the refresh.
    expect(html).toContain(`href="${target.toString().replace(/&/g, '&amp;')}"`)
  })

  it('POST sends a denial to the callback through the same page', async () => {
    const formData = consentForm('mcp offline_access')
    formData.set('consent', 'deny')
    const response = await POST(new Request(buildAuthorizeUrl(params), { method: 'POST', body: formData }))

    expect(response.status).toBe(200)
    const target = refreshTarget(await response.text())
    expect(target.searchParams.get('error')).toBe('access_denied')
    expect(target.searchParams.get('state')).toBe('xyz')
  })
})

describe('MFA step-up on /api/mcp-oauth/authorize', () => {
  // Consent here ultimately mints a long-lived API key that bypasses MFA on
  // every subsequent request, so an AAL1 (password-only) session must never
  // reach the consent page or approve it. The middleware MFA gate exempts
  // /api/mcp-oauth/*, making the route responsible for its own step-up.
  const authorizeParams = {
    response_type: 'code',
    redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    code_challenge: 'abc',
    code_challenge_method: 'S256',
    scope: 'mcp',
    state: 'xyz',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key'
    vi.stubEnv('NEXT_PUBLIC_REQUIRE_MFA', 'true')
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'false')
    mocks.resolveRedirectUri.mockResolvedValue(CLAUDE)
    mocks.getActiveCompanyId.mockResolvedValue('company-1')
    mocks.getBranding.mockReturnValue({ appName: 'Accounted' })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('GET redirects an AAL1 session to /mfa/verify with returnTo', async () => {
    mocks.createClient.mockResolvedValue(
      buildSupabase({ id: 'user-1' }, 'Test AB', { currentLevel: 'aal1', nextLevel: 'aal2' }),
    )

    const response = await GET(new Request(buildAuthorizeUrl(authorizeParams)))

    expect(response.status).toBeGreaterThanOrEqual(300)
    expect(response.status).toBeLessThan(400)
    const location = new URL(response.headers.get('location')!)
    expect(location.pathname).toBe('/mfa/verify')
    const returnTo = new URL(location.searchParams.get('returnTo')!, location.origin)
    expect(returnTo.pathname).toBe('/api/mcp-oauth/authorize')
    expect(returnTo.searchParams.get('state')).toBe('xyz')
  })

  it('POST rejects an AAL1 session even when the consent form is forged', async () => {
    mocks.createClient.mockResolvedValue(
      buildSupabase({ id: 'user-1' }, 'Test AB', { currentLevel: 'aal1', nextLevel: 'aal2' }),
    )

    const formData = new FormData()
    formData.set('consent', 'allow')
    const response = await POST(
      new Request(buildAuthorizeUrl(authorizeParams), { method: 'POST', body: formData }),
    )

    expect(response.status).toBeGreaterThanOrEqual(300)
    expect(response.status).toBeLessThan(400)
    expect(new URL(response.headers.get('location')!).pathname).toBe('/mfa/verify')
    // No auth code must be minted: the redirect target is the step-up page,
    // never the client callback.
    expect(response.headers.get('location')).not.toContain('code=')
  })

  it('GET renders consent for an AAL2 session', async () => {
    mocks.createClient.mockResolvedValue(
      buildSupabase({ id: 'user-1' }, 'Test AB', { currentLevel: 'aal2', nextLevel: 'aal2' }),
    )

    const response = await GET(new Request(buildAuthorizeUrl(authorizeParams)))
    expect(response.status).toBe(200)
  })

  it('GET fails closed to /mfa/verify when the assurance lookup returns nothing', async () => {
    // A transient auth error must never read as "no MFA needed": consent
    // here mints a key that bypasses MFA on every later call.
    const supabase = buildSupabase({ id: 'user-1' }, 'Test AB', { currentLevel: 'aal1', nextLevel: 'aal1' }, 1)
    ;(supabase.auth.mfa.getAuthenticatorAssuranceLevel as ReturnType<typeof vi.fn>).mockResolvedValue({
      data: null,
      error: { message: 'boom' },
    })
    mocks.createClient.mockResolvedValue(supabase)

    const response = await GET(new Request(buildAuthorizeUrl(authorizeParams)))
    expect(new URL(response.headers.get('location')!).pathname).toBe('/mfa/verify')
  })

  it('GET steps up (not enroll) when a verified factor exists despite an AAL1 answer', async () => {
    mocks.createClient.mockResolvedValue(
      buildSupabase({ id: 'user-1' }, 'Test AB', { currentLevel: 'aal1', nextLevel: 'aal1' }, 1),
    )

    const response = await GET(new Request(buildAuthorizeUrl(authorizeParams)))
    expect(new URL(response.headers.get('location')!).pathname).toBe('/mfa/verify')
  })

  it('GET sends a password account with no factor to /mfa/enroll with returnTo', async () => {
    // A brand-new account created inside the OAuth popup (issue #1814) has no
    // company, so the middleware never forced enrollment. Without this leg the
    // consent would mint an MFA-exempt key for an account with no second factor.
    mocks.createClient.mockResolvedValue(
      buildSupabase({ id: 'user-1' }, 'Test AB', { currentLevel: 'aal1', nextLevel: 'aal1' }, 0),
    )

    const response = await GET(new Request(buildAuthorizeUrl(authorizeParams)))

    expect(response.status).toBeGreaterThanOrEqual(300)
    expect(response.status).toBeLessThan(400)
    const location = new URL(response.headers.get('location')!)
    expect(location.pathname).toBe('/mfa/enroll')
    const returnTo = new URL(location.searchParams.get('returnTo')!, location.origin)
    expect(returnTo.pathname).toBe('/api/mcp-oauth/authorize')
    expect(returnTo.searchParams.get('state')).toBe('xyz')
  })

  it('POST refuses consent from a password account with no factor', async () => {
    mocks.createClient.mockResolvedValue(
      buildSupabase({ id: 'user-1' }, 'Test AB', { currentLevel: 'aal1', nextLevel: 'aal1' }, 0),
    )

    const formData = new FormData()
    formData.set('consent', 'allow')
    const response = await POST(
      new Request(buildAuthorizeUrl(authorizeParams), { method: 'POST', body: formData }),
    )

    expect(new URL(response.headers.get('location')!).pathname).toBe('/mfa/enroll')
    expect(response.headers.get('location')).not.toContain('code=')
  })

  it('GET skips step-up for BankID-linked users (inherently 2FA)', async () => {
    const supabase = buildSupabase(
      { id: 'user-1' },
      'Test AB',
      { currentLevel: 'aal1', nextLevel: 'aal2' },
    )
    ;(supabase.auth.getUser as ReturnType<typeof vi.fn>).mockResolvedValue({
      data: { user: { id: 'user-1', app_metadata: { bankid_linked: true } } },
      error: null,
    })
    mocks.createClient.mockResolvedValue(supabase)

    const response = await GET(new Request(buildAuthorizeUrl(authorizeParams)))
    expect(response.status).toBe(200)
  })
})

describe('an anonymous sandbox visitor', () => {
  const authorizeParams = {
    response_type: 'code',
    redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    code_challenge: 'abc',
    code_challenge_method: 'S256',
    scope: 'mcp',
  }

  it('is refused consent on GET and POST, before any redirect_uri or company is read', async () => {
    const supabase = buildSupabase({ id: 'anon-1' })
    ;(supabase.auth.getUser as ReturnType<typeof vi.fn>).mockResolvedValue({
      data: { user: { id: 'anon-1', is_anonymous: true } },
      error: null,
    })
    mocks.createClient.mockResolvedValue(supabase)
    mocks.resolveRedirectUri.mockClear()

    const get = await GET(new Request(buildAuthorizeUrl(authorizeParams)))
    expect(get.status).toBe(403)
    expect(await get.json()).toMatchObject({ error: 'access_denied' })

    const post = await POST(new Request(buildAuthorizeUrl(authorizeParams), { method: 'POST', body: consentForm('mcp') }))
    expect(post.status).toBe(403)
    expect(mocks.resolveRedirectUri).not.toHaveBeenCalled()
  })
})

describe('account with no company yet (issue #1814)', () => {
  // Someone who signed up inside the MCP client's OAuth popup has an account
  // but no company. Consent must still complete: the key is minted unbound
  // and binds itself once the company exists.
  const authorizeParams = {
    response_type: 'code',
    redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    code_challenge: 'abc',
    code_challenge_method: 'S256',
    scope: 'mcp',
    state: 'xyz',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key'
    mocks.resolveRedirectUri.mockResolvedValue(CLAUDE)
    mocks.getActiveCompanyId.mockResolvedValue(null)
    mocks.getBranding.mockReturnValue({ appName: 'Accounted' })
  })

  it('GET renders consent labelled with the account instead of a company', async () => {
    const supabase = buildSupabase({ id: 'user-1', email: 'ny@example.se' })
    mocks.createClient.mockResolvedValue(supabase)

    const response = await GET(new Request(buildAuthorizeUrl(authorizeParams)))
    expect(response.status).toBe(200)

    const html = await response.text()
    expect(html).toContain('ny@example.se')
    expect(html).toContain('inget företag')
    expect(html).not.toContain('Test AB')
    // No company to look up: neither company_settings nor company_members is queried.
    expect(supabase.from).not.toHaveBeenCalled()
  })

  it('pre-ticks every scope for a companyless account (one-click consent covers the create flow)', async () => {
    mocks.createClient.mockResolvedValue(buildSupabase({ id: 'user-1', email: 'ny@example.se' }))

    const response = await GET(new Request(buildAuthorizeUrl(authorizeParams)))
    const html = await response.text()

    expect(checkboxFor(html, 'companies:write')).toContain('checked')
    expect(checkboxFor(html, 'transactions:write')).toContain('checked')
  })

  it('POST still issues an authorization code with no role cap and a null company', async () => {
    mocks.createClient.mockResolvedValue(buildSupabase({ id: 'user-1', email: 'ny@example.se' }))

    const response = await POST(
      new Request(buildAuthorizeUrl(authorizeParams), {
        method: 'POST',
        body: consentForm('mcp', ['companies:write', 'companies:read']),
      }),
    )

    expect(response.status).toBe(303)
    const location = new URL(response.headers.get('location')!)
    expect(location.searchParams.get('code')).toBe('test-auth-code')
    expect(location.searchParams.get('state')).toBe('xyz')

    const payload = lastMintedPayload()
    expect(payload.companyId).toBeNull()
    expect(payload.scopes).toEqual(['companies:write', 'companies:read'])
  })
})

describe('company picker on consent (per-key company allowlist)', () => {
  const ACTIVE = '11111111-1111-4111-8111-111111111111'
  const OTHER = '22222222-2222-4222-8222-222222222222'
  const THIRD = '33333333-3333-4333-8333-333333333333'
  const FOREIGN = '99999999-9999-4999-8999-999999999999'
  const twoCompanies: PickerCompany[] = [
    { company_id: ACTIVE, name: 'Aktiva AB', role: 'owner' },
    { company_id: OTHER, name: 'Andra & Co', role: 'owner' },
  ]
  const threeCompanies: PickerCompany[] = [
    ...twoCompanies,
    { company_id: THIRD, name: 'Tredje AB', role: 'owner' },
  ]
  const params = {
    response_type: 'code',
    redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    code_challenge: 'abc',
    code_challenge_method: 'S256',
    scope: 'mcp',
    state: 'xyz',
  }

  /** One `company_access=<id>:<level>` field per entry, as the picker posts them. */
  function consentWithAccess(entries: Array<[string, 'write' | 'read' | 'none']>): FormData {
    const form = consentForm('mcp', ['reports:read'])
    for (const [id, level] of entries) form.append('company_access', `${id}:${level}`)
    return form
  }

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key'
    mocks.createClient.mockResolvedValue(buildSupabase({ id: 'user-1' }, 'Aktiva AB'))
    mocks.resolveRedirectUri.mockResolvedValue(CLAUDE)
    mocks.getActiveCompanyId.mockResolvedValue(ACTIVE)
    mocks.getBranding.mockReturnValue({ appName: 'Accounted' })
  })

  // One-shot overrides: vi.clearAllMocks() keeps the last implementation, so
  // a persistent mockResolvedValue here would leak into later describes.
  it('GET renders an access choice per company, preset to read and write, active first and tagged', async () => {
    mocks.listUserCompaniesForPicker.mockResolvedValueOnce([
      ...twoCompanies,
      { company_id: THIRD, name: 'Läsbolaget AB', role: 'viewer' },
    ])
    const response = await GET(new Request(buildAuthorizeUrl(params)))
    expect(response.status).toBe(200)
    const html = await response.text()

    for (const id of [ACTIVE, OTHER, THIRD]) {
      const select = html.match(
        new RegExp(`<select[^>]*name="company_access"[^>]*data-company="${id}"[^>]*>[\\s\\S]*?</select>`),
      )?.[0]
      expect(select).toBeDefined()
      expect(select).toContain(`<option value="${id}:write" selected>Läsa och skriva</option>`)
      expect(select).toContain(`<option value="${id}:read">Bara läsa</option>`)
      expect(select).toContain(`<option value="${id}:none">Ingen åtkomst</option>`)
    }
    // Active company listed first and marked; a viewer company is marked too.
    expect(html.indexOf(ACTIVE)).toBeLessThan(html.indexOf(OTHER))
    expect(html).toContain('(aktivt)')
    expect(html).toContain('(du är läsare)')
    expect(html).toContain('Alla: bara läsa')
    expect(html).toContain('Lämnar du alla på Läsa och skriva följer anslutningen även företag du blir medlem i senare.')
    // Names are escaped like everything else on the page.
    expect(html).toContain('Andra &amp; Co')
    expect(html).not.toContain('Andra & Co')
    // The listing was asked for with the active company first.
    expect(mocks.listUserCompaniesForPicker).toHaveBeenCalledWith(
      expect.anything(),
      'user-1',
      { activeCompanyId: ACTIVE },
    )
  })

  it('GET renders no picker for a one-company user (unchanged UI)', async () => {
    const response = await GET(new Request(buildAuthorizeUrl(params)))
    expect(response.status).toBe(200)
    const html = await response.text()
    // No access selects (the inline script's selector string is always present).
    expect(html).not.toMatch(/<select[^>]*name="company_access"/)
    expect(html).not.toContain('(aktivt)')
    // The plain company fact row is still there.
    expect(html).toContain('Aktiva AB')
  })

  it('GET fails closed with server_error when the company listing errors', async () => {
    mocks.listUserCompaniesForPicker.mockRejectedValueOnce(new Error('boom'))
    const response = await GET(new Request(buildAuthorizeUrl(params)))
    expect(response.status).toBe(500)
    expect((await response.json()).error).toBe('server_error')
  })

  it('POST with every company at read and write carries companyIds null (unrestricted)', async () => {
    mocks.listUserCompaniesForPicker.mockResolvedValueOnce(twoCompanies)
    const response = await POST(
      new Request(buildAuthorizeUrl(params), {
        method: 'POST',
        body: consentWithAccess([[OTHER, 'write'], [ACTIVE, 'write']]),
      }),
    )
    expect(response.status).toBe(303)
    const payload = lastMintedPayload()
    expect(payload.companyIds).toBeNull()
    expect(payload.readOnlyCompanyIds).toBeNull()
    expect(payload.companyId).toBe(ACTIVE)
  })

  it('POST with a read-only company keeps every company as a list and carries the read-only one', async () => {
    mocks.listUserCompaniesForPicker.mockResolvedValueOnce(threeCompanies)
    const response = await POST(
      new Request(buildAuthorizeUrl(params), {
        method: 'POST',
        body: consentWithAccess([[ACTIVE, 'write'], [OTHER, 'read'], [THIRD, 'write']]),
      }),
    )
    expect(response.status).toBe(303)
    const payload = lastMintedPayload()
    expect(payload.companyIds).toEqual([ACTIVE, OTHER, THIRD])
    expect(payload.readOnlyCompanyIds).toEqual([OTHER])
    expect(payload.companyId).toBe(ACTIVE)
  })

  it('POST lets the most restrictive choice win when a company is posted twice', async () => {
    mocks.listUserCompaniesForPicker.mockResolvedValueOnce(twoCompanies)
    const response = await POST(
      new Request(buildAuthorizeUrl(params), {
        method: 'POST',
        body: consentWithAccess([[ACTIVE, 'write'], [OTHER, 'write'], [OTHER, 'read']]),
      }),
    )
    expect(response.status).toBe(303)
    const payload = lastMintedPayload()
    expect(payload.companyIds).toEqual([ACTIVE, OTHER])
    expect(payload.readOnlyCompanyIds).toEqual([OTHER])
  })

  it('POST with a strict subset carries companyIds and swaps the default when the active company is left out', async () => {
    mocks.listUserCompaniesForPicker.mockResolvedValueOnce(threeCompanies)
    const response = await POST(
      new Request(buildAuthorizeUrl(params), {
        method: 'POST',
        body: consentWithAccess([[ACTIVE, 'none'], [THIRD, 'write'], [OTHER, 'write']]),
      }),
    )
    expect(response.status).toBe(303)
    expect(new URL(response.headers.get('location')!).searchParams.get('code')).toBe('test-auth-code')
    const payload = lastMintedPayload()
    // Picker order, not submission order; the default is the first selected.
    expect(payload.companyIds).toEqual([OTHER, THIRD])
    expect(payload.readOnlyCompanyIds).toBeNull()
    expect(payload.companyId).toBe(OTHER)
  })

  it('POST keeps the active company as default when it is inside the subset, read-only or not', async () => {
    mocks.listUserCompaniesForPicker.mockResolvedValueOnce(threeCompanies)
    const response = await POST(
      new Request(buildAuthorizeUrl(params), {
        method: 'POST',
        body: consentWithAccess([[THIRD, 'write'], [ACTIVE, 'read'], [OTHER, 'none']]),
      }),
    )
    expect(response.status).toBe(303)
    const payload = lastMintedPayload()
    expect(payload.companyIds).toEqual([ACTIVE, THIRD])
    expect(payload.readOnlyCompanyIds).toEqual([ACTIVE])
    expect(payload.companyId).toBe(ACTIVE)
  })

  it('POST ignores an id outside the memberships instead of trusting the form', async () => {
    mocks.listUserCompaniesForPicker.mockResolvedValueOnce(twoCompanies)
    const form = consentWithAccess([[FOREIGN, 'write'], [ACTIVE, 'write'], [OTHER, 'none']])
    form.append('company_access', 'not-a-uuid:write')
    const response = await POST(new Request(buildAuthorizeUrl(params), { method: 'POST', body: form }))
    expect(response.status).toBe(303)
    const payload = lastMintedPayload()
    expect(payload.companyIds).toEqual([ACTIVE])
    expect(payload.companyId).toBe(ACTIVE)
  })

  it('POST with no company chosen answers 400 invalid_request and mints no code', async () => {
    mocks.listUserCompaniesForPicker.mockResolvedValueOnce(twoCompanies)
    const response = await POST(
      new Request(buildAuthorizeUrl(params), {
        method: 'POST',
        body: consentWithAccess([[ACTIVE, 'none'], [OTHER, 'none'], [FOREIGN, 'write']]),
      }),
    )
    expect(response.status).toBe(400)
    expect((await response.json()).error).toBe('invalid_request')
    expect(mocks.createAuthCode).not.toHaveBeenCalled()
  })

  it('POST for a one-company user ignores the access field and stays unrestricted', async () => {
    const response = await POST(
      new Request(buildAuthorizeUrl(params), {
        method: 'POST',
        body: consentWithAccess([[ACTIVE, 'read']]),
      }),
    )
    expect(response.status).toBe(303)
    const payload = lastMintedPayload()
    expect(payload.companyIds).toBeNull()
    expect(payload.readOnlyCompanyIds).toBeNull()
    expect(payload.companyId).toBe(ACTIVE)
  })
})

describe('RFC 9207 iss parameter on authorization responses', () => {
  const authorizeParams = {
    response_type: 'code',
    redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    code_challenge: 'abc',
    code_challenge_method: 'S256',
    scope: 'mcp',
    state: 'xyz',
  }

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key'
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://app.test.example')
    mocks.createClient.mockResolvedValue(buildSupabase({ id: 'user-1' }))
    mocks.resolveRedirectUri.mockResolvedValue(CLAUDE)
    mocks.getActiveCompanyId.mockResolvedValue('company-1')
    mocks.getBranding.mockReturnValue({ appName: 'Accounted' })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('includes iss alongside code and state on the success redirect', async () => {
    const response = await POST(
      new Request(buildAuthorizeUrl(authorizeParams), { method: 'POST', body: consentForm('mcp') }),
    )

    expect(response.status).toBe(303)
    const location = new URL(response.headers.get('location')!)
    expect(location.searchParams.get('code')).toBe('test-auth-code')
    expect(location.searchParams.get('state')).toBe('xyz')
    expect(location.searchParams.get('iss')).toBe('https://app.test.example')
  })

  it('includes iss on error redirects (access_denied)', async () => {
    const formData = new FormData()
    formData.set('consent', 'deny')

    const response = await POST(
      new Request(buildAuthorizeUrl(authorizeParams), { method: 'POST', body: formData }),
    )

    expect(response.status).toBe(303)
    const location = new URL(response.headers.get('location')!)
    expect(location.searchParams.get('error')).toBe('access_denied')
    expect(location.searchParams.get('iss')).toBe('https://app.test.example')
  })

  it('names the registered byrå domain as iss when the consent ran on it', async () => {
    // Discovery fetched on a brand domain advertises that domain as issuer;
    // the authorization response must carry the same value or the client's
    // mix-up check rejects it.
    mocks.resolveBrandResultByHost.mockResolvedValue({
      brand: { domain: 'byra.test.example' },
      lookupFailed: false,
    })
    const brandUrl = buildAuthorizeUrl(authorizeParams).replace(
      'http://localhost',
      'https://byra.test.example',
    )

    const success = await POST(
      new Request(brandUrl, {
        method: 'POST',
        body: consentForm('mcp'),
        headers: { host: 'byra.test.example' },
      }),
    )
    expect(new URL(success.headers.get('location')!).searchParams.get('iss')).toBe(
      'https://byra.test.example',
    )

    const deny = new FormData()
    deny.set('consent', 'deny')
    const denied = await POST(
      new Request(brandUrl, { method: 'POST', body: deny, headers: { host: 'byra.test.example' } }),
    )
    expect(new URL(denied.headers.get('location')!).searchParams.get('iss')).toBe(
      'https://byra.test.example',
    )
  })
})

describe('login and MFA redirects behind a reverse proxy', () => {
  const authorizeParams = {
    response_type: 'code',
    redirect_uri: 'https://claude.ai/api/mcp/auth_callback',
    code_challenge: 'abc',
    code_challenge_method: 'S256',
    scope: 'mcp',
    state: 'xyz',
  }

  // What a standalone Next.js server behind Nginx/Traefik sees: its own bind
  // address in request.url, the public host only in the Host header.
  function proxiedRequest(init?: RequestInit): Request {
    const url = new URL(buildAuthorizeUrl(authorizeParams))
    url.protocol = 'http:'
    url.host = '0.0.0.0:3000'
    return new Request(url.toString(), {
      ...init,
      headers: { host: 'app.test.example', 'x-forwarded-proto': 'https' },
    })
  }

  beforeEach(() => {
    vi.clearAllMocks()
    process.env.SUPABASE_SERVICE_ROLE_KEY = 'test-service-key'
    vi.stubEnv('NEXT_PUBLIC_APP_URL', 'https://app.test.example')
    vi.stubEnv('NEXT_PUBLIC_REQUIRE_MFA', 'true')
    vi.stubEnv('NEXT_PUBLIC_SELF_HOSTED', 'false')
    mocks.resolveRedirectUri.mockResolvedValue(CLAUDE)
    mocks.getActiveCompanyId.mockResolvedValue('company-1')
    mocks.getBranding.mockReturnValue({ appName: 'Accounted' })
    // clearAllMocks keeps implementations, so the brand registry from the
    // iss tests above would otherwise answer here: start from an empty one.
    mocks.resolveBrandResultByHost.mockResolvedValue({ brand: null, lookupFailed: false })
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  it('GET sends an anonymous visitor to /login on the public host, not the bind address', async () => {
    mocks.createClient.mockResolvedValue(buildSupabase(null))

    const response = await GET(proxiedRequest())

    const location = new URL(response.headers.get('location')!)
    expect(location.origin).toBe('https://app.test.example')
    expect(location.pathname).toBe('/login')
    const next = new URL(location.searchParams.get('next')!, location.origin)
    expect(next.pathname).toBe('/api/mcp-oauth/authorize')
    expect(next.searchParams.get('state')).toBe('xyz')
  })

  it('POST sends an anonymous visitor to /login on the public host', async () => {
    mocks.createClient.mockResolvedValue(buildSupabase(null))

    const response = await POST(proxiedRequest({ method: 'POST', body: consentForm('mcp') }))

    const location = new URL(response.headers.get('location')!)
    expect(location.origin).toBe('https://app.test.example')
    expect(location.pathname).toBe('/login')
  })

  it('GET steps an AAL1 session up to /mfa/verify on the public host', async () => {
    mocks.createClient.mockResolvedValue(
      buildSupabase({ id: 'user-1' }, 'Test AB', { currentLevel: 'aal1', nextLevel: 'aal2' }),
    )

    const response = await GET(proxiedRequest())

    const location = new URL(response.headers.get('location')!)
    expect(location.origin).toBe('https://app.test.example')
    expect(location.pathname).toBe('/mfa/verify')
  })

  it('an unrecognised Host header falls back to the canonical origin', async () => {
    mocks.createClient.mockResolvedValue(buildSupabase(null))
    const url = new URL(buildAuthorizeUrl(authorizeParams))
    url.host = '0.0.0.0:3000'

    const response = await GET(new Request(url.toString(), { headers: { host: 'evil.example' } }))

    expect(new URL(response.headers.get('location')!).origin).toBe('https://app.test.example')
  })

  // The Host header is attacker-controlled: whatever it names, the login and
  // step-up redirects may only land on a host this deployment serves.
  function spoofedRequest(headers: Record<string, string>, init?: RequestInit): Request {
    const url = new URL(buildAuthorizeUrl(authorizeParams))
    url.protocol = 'http:'
    url.host = '0.0.0.0:3000'
    return new Request(url.toString(), { ...init, headers })
  }

  it('a spoofed Host never becomes the login or step-up origin (GET, POST, MFA)', async () => {
    mocks.createClient.mockResolvedValue(buildSupabase(null))
    const login = await GET(spoofedRequest({ host: 'evil.example' }))
    expect(new URL(login.headers.get('location')!).origin).toBe('https://app.test.example')

    const posted = await POST(
      spoofedRequest({ host: 'evil.example' }, { method: 'POST', body: consentForm('mcp') }),
    )
    expect(new URL(posted.headers.get('location')!).origin).toBe('https://app.test.example')

    mocks.createClient.mockResolvedValue(
      buildSupabase({ id: 'user-1' }, 'Test AB', { currentLevel: 'aal1', nextLevel: 'aal2' }),
    )
    const stepUp = await GET(spoofedRequest({ host: 'evil.example' }))
    const location = new URL(stepUp.headers.get('location')!)
    expect(location.origin).toBe('https://app.test.example')
    expect(location.pathname).toBe('/mfa/verify')
  })

  it('a look-alike of a trusted host falls back to the canonical origin', async () => {
    mocks.createClient.mockResolvedValue(buildSupabase(null))
    for (const host of ['localhost.evil.example', 'app.test.example.evil.example', 'app.gnubok.se.evil.example']) {
      const response = await GET(spoofedRequest({ host }))
      expect(new URL(response.headers.get('location')!).origin).toBe('https://app.test.example')
    }
  })

  it('ignores a spoofed X-Forwarded-Host: only the Host header is classified', async () => {
    mocks.createClient.mockResolvedValue(buildSupabase(null))

    const response = await GET(
      spoofedRequest({ host: 'app.test.example', 'x-forwarded-host': 'evil.example' }),
    )

    expect(new URL(response.headers.get('location')!).origin).toBe('https://app.test.example')
    expect(mocks.resolveBrandResultByHost).not.toHaveBeenCalled()
  })

  it('falls back to the canonical origin when the brand registry cannot be read', async () => {
    mocks.createClient.mockResolvedValue(buildSupabase(null))
    mocks.resolveBrandResultByHost.mockResolvedValue({ brand: null, lookupFailed: true })

    const response = await GET(spoofedRequest({ host: 'unknown.example' }))

    expect(new URL(response.headers.get('location')!).origin).toBe('https://app.test.example')
  })

  it('keeps a registered byrå domain, upgraded to https', async () => {
    mocks.createClient.mockResolvedValue(buildSupabase(null))
    mocks.resolveBrandResultByHost.mockImplementation(async (host: unknown) => ({
      brand: host === 'byra.test.example' ? { domain: 'byra.test.example' } : null,
      lookupFailed: false,
    }))

    const response = await GET(spoofedRequest({ host: 'byra.test.example' }))

    const location = new URL(response.headers.get('location')!)
    expect(location.origin).toBe('https://byra.test.example')
    expect(location.pathname).toBe('/login')
  })
})
