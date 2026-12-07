import { describe, it, expect } from 'vitest'
import { POST } from '../route'

function createRequest(body: unknown) {
  return new Request('http://localhost/api/mcp-oauth/register', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  })
}

describe('POST /api/mcp-oauth/register', () => {
  it('returns 400 for invalid JSON', async () => {
    const request = new Request('http://localhost/api/mcp-oauth/register', {
      method: 'POST',
      body: 'not json',
    })
    const response = await POST(request)
    expect(response.status).toBe(400)
  })

  it('accepts registration with valid claude.ai redirect_uris', async () => {
    const response = await POST(createRequest({
      client_name: 'Test Client',
      redirect_uris: ['https://claude.ai/api/oauth/callback'],
    }))
    expect(response.status).toBe(201)
    const body = await response.json()
    expect(body.client_id).toBeDefined()
    expect(body.redirect_uris).toEqual(['https://claude.ai/api/oauth/callback'])
  })

  it('accepts registration with localhost redirect_uris', async () => {
    const response = await POST(createRequest({
      redirect_uris: ['http://localhost:3000/callback'],
    }))
    expect(response.status).toBe(201)
  })

  it('accepts registration with 127.0.0.1 redirect_uris', async () => {
    const response = await POST(createRequest({
      redirect_uris: ['http://127.0.0.1:8080/callback'],
    }))
    expect(response.status).toBe(201)
  })

  it('accepts registration with claude.com redirect_uris', async () => {
    const response = await POST(createRequest({
      redirect_uris: ['https://claude.com/api/oauth/callback'],
    }))
    expect(response.status).toBe(201)
  })

  it('accepts registration with the grok.com connector callback', async () => {
    const response = await POST(createRequest({
      client_name: 'Grok',
      redirect_uris: ['https://grok.com/connectors-oauth-exchange-code/'],
      token_endpoint_auth_method: 'none',
    }))
    expect(response.status).toBe(201)
    const body = await response.json()
    expect(body.redirect_uris).toEqual(['https://grok.com/connectors-oauth-exchange-code/'])
    expect(body.token_endpoint_auth_method).toBe('none')
  })

  it('accepts registration with the Squidler callbacks, production and dev', async () => {
    const redirectUris = [
      'https://squidler.io/api/oauth/callback/accounted',
      'https://dev.squidler.io/api/oauth/callback/accounted',
    ]
    const response = await POST(createRequest({
      client_name: 'Squidler',
      redirect_uris: redirectUris,
      token_endpoint_auth_method: 'none',
    }))
    expect(response.status).toBe(201)
    const body = await response.json()
    expect(body.redirect_uris).toEqual(redirectUris)
  })

  it('rejects other squidler.io paths and subdomains', async () => {
    for (const uri of [
      'https://squidler.io/api/oauth/callback/other',
      'https://www.squidler.io/api/oauth/callback/accounted',
    ]) {
      const response = await POST(createRequest({
        redirect_uris: [uri],
        token_endpoint_auth_method: 'none',
      }))
      expect(response.status).toBe(400)
    }
  })

  it('accepts registration with a callback under celemine.com/upstream/', async () => {
    const redirectUris = ['https://celemine.com/upstream/accounted/callback']
    const response = await POST(createRequest({
      client_name: 'Celemine',
      redirect_uris: redirectUris,
      token_endpoint_auth_method: 'none',
    }))
    expect(response.status).toBe(201)
    const body = await response.json()
    expect(body.redirect_uris).toEqual(redirectUris)
  })

  it('rejects celemine.com callbacks that leave /upstream/ or the bare host', async () => {
    for (const uri of [
      'https://celemine.com/upstream/../evil',
      'https://celemine.com/other/callback',
      'https://app.celemine.com/upstream/callback',
    ]) {
      const response = await POST(createRequest({
        redirect_uris: [uri],
        token_endpoint_auth_method: 'none',
      }))
      expect(response.status).toBe(400)
    }
  })

  it('accepts the three redirect_uris Cursor registers in one request', async () => {
    // Cursor sends the legacy deeplink, the Cloud Agents web fallback and the
    // RFC 8252 loopback together; one unknown URI used to fail the whole set.
    const uris = [
      'cursor://anysphere.cursor-mcp/oauth/callback',
      'https://www.cursor.com/agents/mcp/oauth/callback',
      'http://localhost:8787/callback',
    ]
    const response = await POST(createRequest({
      client_name: 'Cursor',
      redirect_uris: uris,
      token_endpoint_auth_method: 'none',
    }))
    expect(response.status).toBe(201)
    const body = await response.json()
    expect(body.redirect_uris).toEqual(uris)
  })

  it("registers a native app on its own reverse-domain scheme (RFC 8252)", async () => {
    // An iPhone or Android app signs in through the system browser sheet and
    // gets the code back on its private-use scheme; no registration needed.
    const uris = ['se.example.dashboard:/oauth/callback']
    const response = await POST(createRequest({
      client_name: 'Dashboard',
      redirect_uris: uris,
      token_endpoint_auth_method: 'none',
    }))
    expect(response.status).toBe(201)
    expect((await response.json()).redirect_uris).toEqual(uris)
  })

  it('rejects a scheme without a reverse domain name', async () => {
    for (const uri of ['myapp://callback', 'javascript:alert(1)', 'Se.Example.Dashboard:/oauth/callback']) {
      const response = await POST(createRequest({ redirect_uris: [uri] }))
      expect(response.status, uri).toBe(400)
    }
  })

  it('rejects other cursor.com paths and other cursor:// authorities', async () => {
    for (const uri of [
      'https://www.cursor.com/agents/mcp/oauth/callback2',
      'https://cursor.com/agents/mcp/oauth/callback',
      'cursor://evil.extension/oauth/callback',
    ]) {
      const response = await POST(createRequest({ redirect_uris: [uri] }))
      expect(response.status, uri).toBe(400)
    }
  })

  it('rejects other grok.com paths', async () => {
    const response = await POST(createRequest({
      redirect_uris: ['https://grok.com/oauth/callback'],
    }))
    expect(response.status).toBe(400)
  })

  it('registers Gemini as a public client although it asks for a client secret', async () => {
    // The body Gemini custom apps send (github.com/a91453/mml-tools pull 136):
    // a confidential-client request on Google's relay. The answer is the same
    // public PKCE client every caller gets, with no secret to hold.
    const redirect = 'https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-1234567890-app_accounted_se'
    const response = await POST(createRequest({
      client_name: 'Gemini',
      redirect_uris: [redirect],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'client_secret_basic',
      scope: 'mcp offline_access',
      application_type: 'web',
    }))
    expect(response.status).toBe(201)
    const body = await response.json()
    expect(body.redirect_uris).toEqual([redirect])
    expect(body.token_endpoint_auth_method).toBe('none')
    expect(body.client_secret).toBeUndefined()
  })

  // The body Gemini custom apps send today: one callback on each of Google's
  // three relay hosts, under /r/ and /a/ (captured verbatim on other MCP
  // servers, BerriAI/litellm issue 46640 and emergent-company/emergent.memory
  // issue 411; the id here is made up).
  const geminiId = 'user_bound_custom-mcp-4815162342c0ffee15deadbe'
  const geminiSix = [
    `https://oauth-redirect-sandbox.googleusercontent.com/r/${geminiId}`,
    `https://oauth-redirect-test.googleusercontent.com/r/${geminiId}`,
    `https://oauth-redirect.googleusercontent.com/r/${geminiId}`,
    `https://oauth-redirect-sandbox.googleusercontent.com/a/${geminiId}`,
    `https://oauth-redirect-test.googleusercontent.com/a/${geminiId}`,
    `https://oauth-redirect.googleusercontent.com/a/${geminiId}`,
  ]

  it('registers the six callbacks Gemini sends by keeping only the production /r/ one', async () => {
    const response = await POST(createRequest({
      client_name: 'Google',
      redirect_uris: geminiSix,
      response_types: ['code'],
      grant_types: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_method: 'client_secret_post',
    }))
    expect(response.status).toBe(201)
    const body = await response.json()
    expect(body.redirect_uris).toEqual([`https://oauth-redirect.googleusercontent.com/r/${geminiId}`])
    expect(body.token_endpoint_auth_method).toBe('none')
  })

  it('refuses Gemini\'s test, sandbox and /a/ callbacks without the production one', async () => {
    const response = await POST(createRequest({
      redirect_uris: geminiSix.filter((u) => !u.startsWith('https://oauth-redirect.googleusercontent.com/r/')),
    }))
    expect(response.status).toBe(400)
    expect((await response.json()).error).toBe('invalid_redirect_uri')
  })

  it('still refuses a Gemini registration that also holds an unknown callback', async () => {
    for (const extra of [
      'https://evil.com/callback',
      'https://oauth-redirect-test.googleusercontent.com/r/some-cloud-project',
      'https://oauth-redirect.googleusercontent.com/a/some-cloud-project',
      // A twin of another user-bound id is not a twin of the admitted one.
      'https://oauth-redirect-test.googleusercontent.com/r/user_bound_custom-mcp-otherid',
      'https://oauth-redirect.googleusercontent.com/a/user_bound_custom-mcp-otherid',
    ]) {
      const response = await POST(createRequest({ redirect_uris: [...geminiSix, extra] }))
      expect(response.status, extra).toBe(400)
    }
  })

  it('registers a Copilot Studio connector on Power Platform\'s consent callback as a public client', async () => {
    const redirect = 'https://global.consent.azure-apim.net/redirect/cr7d9-5fmonday-20mcp-20test-2077-5f0f516cbecf05asda'
    const response = await POST(createRequest({
      client_name: 'Copilot Studio',
      redirect_uris: [redirect],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'client_secret_post',
    }))
    expect(response.status).toBe(201)
    const body = await response.json()
    expect(body.redirect_uris).toEqual([redirect])
    expect(body.token_endpoint_auth_method).toBe('none')
    expect(body.client_secret).toBeUndefined()
  })

  it('rejects a path on Power Platform\'s consent host other than /redirect', async () => {
    for (const uri of [
      'https://global.consent.azure-apim.net/redirect/a/b',
      'https://global.consent.azure-apim.net/other',
      'https://evil.consent.azure-apim.net/redirect/abc',
    ]) {
      const response = await POST(createRequest({ redirect_uris: [uri] }))
      expect(response.status, uri).toBe(400)
    }
  })

  it('rejects a Google relay callback that is not a Gemini custom app', async () => {
    const response = await POST(createRequest({
      redirect_uris: ['https://oauth-redirect.googleusercontent.com/r/some-cloud-project'],
    }))
    expect(response.status).toBe(400)
  })

  it('rejects registration with disallowed redirect_uris', async () => {
    const response = await POST(createRequest({
      redirect_uris: ['https://evil.com/callback'],
    }))
    expect(response.status).toBe(400)
    const body = await response.json()
    expect(body.error).toBe('invalid_redirect_uri')
  })

  it('rejects if any redirect_uri in array is invalid', async () => {
    const response = await POST(createRequest({
      redirect_uris: [
        'https://claude.ai/api/callback',
        'https://evil.com/steal',
      ],
    }))
    expect(response.status).toBe(400)
  })

  it('accepts twenty redirect_uris and refuses twenty-one', async () => {
    const uris = Array.from({ length: 21 }, (_, i) => `http://localhost:${3000 + i}/callback`)
    expect((await POST(createRequest({ redirect_uris: uris.slice(0, 20) }))).status).toBe(201)

    const response = await POST(createRequest({ redirect_uris: uris }))
    expect(response.status).toBe(400)
    expect((await response.json()).error).toBe('invalid_redirect_uri')
  })

  it('accepts registration with no redirect_uris', async () => {
    const response = await POST(createRequest({
      client_name: 'No URIs',
    }))
    expect(response.status).toBe(201)
    const body = await response.json()
    expect(body.redirect_uris).toEqual([])
  })

  it('registers the refresh_token grant the token endpoint honours', async () => {
    // A client that reads its registered grant_types (RFC 7591 section
    // 3.2.1) only refreshes when refresh_token is among them.
    const response = await POST(createRequest({
      client_name: 'Strict Client',
      redirect_uris: ['https://claude.ai/api/oauth/callback'],
      grant_types: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_method: 'none',
    }))
    expect(response.status).toBe(201)
    const body = await response.json()
    expect(body.grant_types).toEqual(['authorization_code', 'refresh_token'])
  })

  it('defaults client_name to MCP Client', async () => {
    const response = await POST(createRequest({}))
    expect(response.status).toBe(201)
    const body = await response.json()
    expect(body.client_name).toBe('MCP Client')
  })
})
