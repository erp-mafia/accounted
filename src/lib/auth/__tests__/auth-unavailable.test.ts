import { AuthPKCECodeVerifierMissingError, createClient } from '@supabase/supabase-js'
import { describe, expect, it } from 'vitest'
import {
  AUTH_UNAVAILABLE_CODE,
  apiPathAnswersWithoutSession,
  authGaveNoAnswer,
  authUnavailableApiResponse,
  authUnavailablePageResponse,
} from '../auth-unavailable'

describe('the answer to a session that could not be checked', () => {
  it('is a 503 with a wait for the API, in both languages, never cached', async () => {
    const response = authUnavailableApiResponse(null)

    expect(response.status).toBe(503)
    expect(response.headers.get('retry-after')).toBe('10')
    expect(response.headers.get('cache-control')).toBe('no-store')
    const body = await response.json()
    expect(body.error.code).toBe(AUTH_UNAVAILABLE_CODE)
    expect(body.error.message).toContain('Du är fortfarande inloggad')
    expect(body.error.message_en).toContain('You are still signed in')
  })

  it('is a page that says the user is still signed in and reloads by itself', async () => {
    const response = authUnavailablePageResponse(20, 'sv')

    expect(response.status).toBe(503)
    expect(response.headers.get('content-type')).toBe('text/html; charset=utf-8')
    expect(response.headers.get('retry-after')).toBe('20')
    const html = await response.text()
    expect(html).toContain('<html lang="sv"')
    expect(html).toContain('http-equiv="refresh" content="20"')
    expect(html).toContain('Du är fortfarande inloggad')
    expect(html).toContain('<a href="">Ladda om nu</a>')
    // Written by the proxy on any host: no script, nothing from the request.
    expect(html).not.toContain('<script')
  })

  it('speaks English to an English session', async () => {
    const html = await authUnavailablePageResponse(null, 'en').text()
    expect(html).toContain('<html lang="en"')
    expect(html).toContain('You are still signed in')
  })

  // Which error stands for what is auth-js's own choice, so auth-js itself is asked.
  const JSON_429 = JSON.stringify({ code: 429, error_code: 'over_request_rate_limit', msg: 'Request rate limit reached' })
  it.each<[string, number, string, boolean]>([
    ['an error of its own', 500, JSON.stringify({ code: 500, msg: 'Internal Server Error' }), true],
    ['a service that is down', 503, '<html>Service Unavailable</html>', true],
    ['a rate limit', 429, JSON_429, true],
    ['a rate limit from the gateway', 429, '<html>Too many requests</html>', true],
    ['a gateway that let nothing through', 403, '<html>Blocked</html>', true],
    ['a link that is used up', 403, JSON.stringify({ code: 403, error_code: 'otp_expired', msg: 'Email link is invalid or has expired' }), false],
    ['a link it does not understand', 400, JSON.stringify({ code: 400, error_code: 'validation_failed', msg: 'Verify requires a token' }), false],
  ])('tells no answer from a refusal: %s (%i)', async (_what, status, body, unanswered) => {
    const auth = createClient('http://auth.test', 'key', {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: async () => new Response(body, { status }) },
    }).auth

    const { error } = await auth.verifyOtp({ token_hash: 'abc', type: 'recovery' })

    expect(error).not.toBeNull()
    expect(authGaveNoAnswer(error)).toBe(unanswered)
  })

  it('counts a service that was not reached as no answer, and nothing else as one', async () => {
    const auth = createClient('http://auth.test', 'key', {
      auth: { persistSession: false, autoRefreshToken: false },
      global: { fetch: () => Promise.reject(new TypeError('fetch failed')) },
    }).auth
    expect(authGaveNoAnswer((await auth.verifyOtp({ token_hash: 'abc', type: 'recovery' })).error)).toBe(true)

    expect(authGaveNoAnswer(new AuthPKCECodeVerifierMissingError())).toBe(false)
    expect(authGaveNoAnswer({ message: 'No held token for this link' })).toBe(false)
    expect(authGaveNoAnswer(null)).toBe(false)
  })

  it('tells nobody who is signing in that they are signed in', async () => {
    const api = await authUnavailableApiResponse(null, 'sign-in').json()
    expect(api.error).toEqual({
      code: AUTH_UNAVAILABLE_CODE,
      message: 'Inloggningstjänsten svarar inte just nu. Försök igen om en stund.',
      message_en: 'The sign-in service is not answering right now. Try again in a moment.',
    })

    const page = authUnavailablePageResponse(null, 'sv', 'sign-in')
    expect(page.status).toBe(503)
    const html = await page.text()
    expect(html).toContain('Inloggningstjänsten svarar inte just nu.')
    expect(html).toContain('<a href="">Ladda om nu</a>')
    expect(html).not.toContain('inloggad')
  })

  it('keeps the wait between 5 seconds and a minute', () => {
    expect(authUnavailableApiResponse(0).headers.get('retry-after')).toBe('5')
    expect(authUnavailableApiResponse(1.2).headers.get('retry-after')).toBe('5')
    expect(authUnavailableApiResponse(600).headers.get('retry-after')).toBe('60')
  })

  it('lets only the sign-in and sign-out routes answer without a checked session', () => {
    for (const path of ['/api/auth/login', '/api/auth/logout', '/api/auth/otp', '/api/auth/signup', '/api/auth/password-reset', '/api/extensions/ext/tic/bankid/collect', '/api/attest/abc/approve', '/api/signera/abc', '/api/verifiera']) {
      expect(apiPathAnswersWithoutSession(path)).toBe(true)
    }
    for (const path of ['/api/auth/session-token', '/api/auth/me', '/api/auth/heartbeat', '/api/auth/login/extra', '/api/invoices']) {
      expect(apiPathAnswersWithoutSession(path)).toBe(false)
    }
  })
})
