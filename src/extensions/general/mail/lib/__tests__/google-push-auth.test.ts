/**
 * The Pub/Sub push token against keys made here: a JWKS answered as Google's
 * would be, and tokens signed with the private half. Google is never called.
 */
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { FAILED_READ_MEMORY_MS, GOOGLE_CERTS_URL, MAX_LIFETIME_S, resetPushKeyCache, STALE_KEYS_MAX_MS, verifyPushToken } from '../google-push-auth'

const NOW = Date.parse('2026-12-17T12:00:00Z')
const NOW_S = NOW / 1000
const CONFIG = {
  audience: 'https://app.example/api/extensions/mail/push',
  serviceAccount: 'gmail-push@project.iam.gserviceaccount.com',
}

function keyPair(kid: string) {
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
  return { kid, privateKey, jwk: { ...publicKey.export({ format: 'jwk' }), kid, alg: 'RS256', use: 'sig' } }
}

const GOOGLE = keyPair('google-1')
const ROTATED = keyPair('google-2')
const STRANGER = keyPair('google-1')

const b64 = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url')

function token(claims: Record<string, unknown> = {}, opts: { kid?: string; key?: KeyObject; alg?: string } = {}): string {
  const header = b64({ alg: opts.alg ?? 'RS256', kid: opts.kid ?? GOOGLE.kid, typ: 'JWT' })
  const payload = b64({
    iss: 'https://accounts.google.com',
    aud: CONFIG.audience,
    azp: '1234567890',
    email: CONFIG.serviceAccount,
    email_verified: true,
    sub: '1234567890',
    iat: NOW_S - 30,
    exp: NOW_S + 3570,
    ...claims,
  })
  const signature = sign('RSA-SHA256', Buffer.from(`${header}.${payload}`), opts.key ?? GOOGLE.privateKey).toString('base64url')
  return `${header}.${payload}.${signature}`
}

let served: Array<Record<string, unknown>>
const serve = async (url: string) => {
  if (url !== GOOGLE_CERTS_URL) throw new Error(`unexpected ${url}`)
  return new Response(JSON.stringify({ keys: served }), { status: 200, headers: { 'Cache-Control': 'public, max-age=19000' } })
}
const certs = vi.fn(serve)
let clock = NOW
const deps = () => ({ fetch: certs as unknown as typeof fetch, now: () => clock })
const check = (authorization: string | null) => verifyPushToken(authorization, CONFIG, deps())

beforeEach(() => {
  vi.clearAllMocks()
  certs.mockReset()
  certs.mockImplementation(serve)
  resetPushKeyCache()
  served = [GOOGLE.jwk]
  clock = NOW
})

describe('verifyPushToken', () => {
  it("accepts the subscription's token: Google's signature, issuer, audience and service account", async () => {
    await expect(check(`Bearer ${token()}`)).resolves.toEqual({ ok: true })
    await expect(check(`Bearer ${token({ iss: 'accounts.google.com' })}`)).resolves.toEqual({ ok: true })
    expect(certs).toHaveBeenCalledTimes(1)
  })

  it('refuses a token for another audience', async () => {
    await expect(check(`Bearer ${token({ aud: 'https://evil.example/push' })}`)).resolves.toEqual({ ok: false, reason: 'audience' })
    await expect(check(`Bearer ${token({ aud: undefined })}`)).resolves.toEqual({ ok: false, reason: 'audience' })
  })

  it('refuses a token for another service account, or one whose address Google has not verified', async () => {
    await expect(check(`Bearer ${token({ email: 'someone@project.iam.gserviceaccount.com' })}`)).resolves.toEqual({ ok: false, reason: 'email' })
    await expect(check(`Bearer ${token({ email_verified: false })}`)).resolves.toEqual({ ok: false, reason: 'email_unverified' })
    await expect(check(`Bearer ${token({ email_verified: undefined })}`)).resolves.toEqual({ ok: false, reason: 'email_unverified' })
  })

  it('refuses an expired token, one not yet valid and one meant to live past a day', async () => {
    await expect(check(`Bearer ${token({ iat: NOW_S - 7200, exp: NOW_S - 3600 })}`)).resolves.toEqual({ ok: false, reason: 'expired' })
    await expect(check(`Bearer ${token({ iat: NOW_S + 600, exp: NOW_S + 4200 })}`)).resolves.toEqual({ ok: false, reason: 'not_yet_valid' })
    await expect(check(`Bearer ${token({ iat: NOW_S - 10, exp: NOW_S + MAX_LIFETIME_S })}`)).resolves.toEqual({ ok: false, reason: 'lifetime' })
    // Within the skew either way is still on time.
    await expect(check(`Bearer ${token({ iat: NOW_S - 3630, exp: NOW_S - 30 })}`)).resolves.toEqual({ ok: true })
  })

  it('refuses a bad signature: another key under Google\'s kid, or claims changed after signing', async () => {
    await expect(check(`Bearer ${token({}, { key: STRANGER.privateKey })}`)).resolves.toEqual({ ok: false, reason: 'signature' })
    const [header, , signature] = token().split('.')
    const forged = b64({ iss: 'https://accounts.google.com', aud: CONFIG.audience, email: CONFIG.serviceAccount, email_verified: true, iat: NOW_S, exp: NOW_S + 3600 })
    await expect(check(`Bearer ${header}.${forged}.${signature}`)).resolves.toEqual({ ok: false, reason: 'signature' })
  })

  it('refuses a token from another issuer even when signed', async () => {
    await expect(check(`Bearer ${token({ iss: 'https://accounts.example.com' })}`)).resolves.toEqual({ ok: false, reason: 'issuer' })
  })

  it('refuses any algorithm but RS256, and a header without a kid, before reading keys', async () => {
    await expect(check(`Bearer ${token({}, { alg: 'none' })}`)).resolves.toEqual({ ok: false, reason: 'algorithm' })
    await expect(check(`Bearer ${token({}, { alg: 'HS256' })}`)).resolves.toEqual({ ok: false, reason: 'algorithm' })
    await expect(check(`Bearer ${token({}, { kid: '' })}`)).resolves.toEqual({ ok: false, reason: 'algorithm' })
    expect(certs).not.toHaveBeenCalled()
  })

  it('refuses a missing or malformed Authorization', async () => {
    for (const value of [null, '', 'Basic abc', `Bearer`, 'Bearer a.b', 'Bearer a.b.c.d', 'Bearer a+b.c.d', 'Bearer e30.e30.e30']) {
      const result = await check(value)
      expect(result.ok, String(value)).toBe(false)
    }
    expect(certs).not.toHaveBeenCalled()
  })

  it('reads the keys again for a kid it does not hold (Google rotated them), at most once a minute', async () => {
    await expect(check(`Bearer ${token()}`)).resolves.toEqual({ ok: true })
    served = [GOOGLE.jwk, ROTATED.jwk]
    clock = NOW + 120_000
    await expect(check(`Bearer ${token({}, { kid: ROTATED.kid, key: ROTATED.privateKey })}`)).resolves.toEqual({ ok: true })
    expect(certs).toHaveBeenCalledTimes(2)
    // An unknown kid right after a read: refused without asking Google again.
    await expect(check(`Bearer ${token({}, { kid: 'google-9' })}`)).resolves.toEqual({ ok: false, reason: 'unknown_key' })
    expect(certs).toHaveBeenCalledTimes(2)
  })

  it('verifies nothing while Google\'s keys cannot be read', async () => {
    certs.mockRejectedValueOnce(new TypeError('fetch failed'))
    await expect(check(`Bearer ${token()}`)).resolves.toEqual({ ok: false, reason: 'keys_unavailable' })
  })
})

describe('the key cache', () => {
  /** A token valid at `at` (seconds), signed by Google's key. */
  const tokenAt = (at: number) => token({ iat: at - 30, exp: at + 3570 })

  it('shares one read under way between callers that arrive together', async () => {
    const results = await Promise.all(Array.from({ length: 5 }, () => check(`Bearer ${token()}`)))
    expect(results.every((r) => r.ok)).toBe(true)
    expect(certs).toHaveBeenCalledTimes(1)
  })

  it('remembers a failed read, so requests without a valid token cannot each make one', async () => {
    certs.mockRejectedValue(new TypeError('fetch failed'))
    for (let i = 0; i < 5; i++) await expect(check(`Bearer ${token()}`)).resolves.toEqual({ ok: false, reason: 'keys_unavailable' })
    expect(certs).toHaveBeenCalledTimes(1)
    certs.mockReset()
    certs.mockImplementation(serve)
    clock = NOW + FAILED_READ_MEMORY_MS + 1
    await expect(check(`Bearer ${tokenAt(clock / 1000)}`)).resolves.toEqual({ ok: true })
    expect(certs).toHaveBeenCalledTimes(1)
  })

  it('goes on with the keys it holds, up to a day past their time, while a new read fails', async () => {
    await expect(check(`Bearer ${token()}`)).resolves.toEqual({ ok: true })
    certs.mockRejectedValue(new TypeError('fetch failed'))
    // Past the 19000 s Google gave the keys: a new read is tried, fails, and the held keys answer.
    clock = NOW + 19_000_000 + 60_000
    await expect(check(`Bearer ${tokenAt(clock / 1000)}`)).resolves.toEqual({ ok: true })
    expect(certs).toHaveBeenCalledTimes(2)
    // More than a day past their time: no key is believed any more.
    clock = NOW + 19_000_000 + STALE_KEYS_MAX_MS + 60_000
    await expect(check(`Bearer ${tokenAt(clock / 1000)}`)).resolves.toEqual({ ok: false, reason: 'keys_unavailable' })
  })
})
