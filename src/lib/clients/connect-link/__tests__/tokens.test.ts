import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createHash } from 'crypto'
import {
  clientLinkExpiresAt,
  clientLinkUrl,
  generateClientLinkToken,
  generateSittingSecret,
  isClientLinkSecretFormat,
  sha256Hex,
  sittingExpiresAt,
} from '../tokens'

describe('client link tokens', () => {
  it('makes a 43-character base64url token and its sha256', () => {
    const { token, hash } = generateClientLinkToken()
    expect(isClientLinkSecretFormat(token)).toBe(true)
    expect(hash).toBe(createHash('sha256').update(token).digest('hex'))
    expect(generateClientLinkToken().token).not.toBe(token)
  })

  it('makes a sitting secret of the same shape, hashed the same way', () => {
    const { secret, hash } = generateSittingSecret()
    expect(isClientLinkSecretFormat(secret)).toBe(true)
    expect(hash).toBe(sha256Hex(secret))
  })

  it('refuses anything that is not a token', () => {
    for (const value of ['', 'short', 'a'.repeat(44), 'a'.repeat(42) + '/', null, undefined, 42]) {
      expect(isClientLinkSecretFormat(value)).toBe(false)
    }
  })

  it('builds the /anslut URL on the brand base, with or without a trailing slash', () => {
    expect(clientLinkUrl('https://app.example.se/', 'T'.repeat(43))).toBe(`https://app.example.se/anslut/${'T'.repeat(43)}`)
    expect(clientLinkUrl('https://byra.example.se', 'x')).toBe('https://byra.example.se/anslut/x')
  })

  it('counts 30 days for a link and 4 hours for a sitting', () => {
    const now = Date.parse('2026-12-16T10:00:00Z')
    expect(clientLinkExpiresAt(now)).toBe('2027-01-15T10:00:00.000Z')
    expect(sittingExpiresAt(now)).toBe('2026-12-16T14:00:00.000Z')
  })
})

describe('the sealed BankID session cookie', () => {
  const original = process.env.BANKID_ENCRYPTION_KEY
  beforeEach(() => {
    process.env.BANKID_ENCRYPTION_KEY = 'a'.repeat(64)
    vi.resetModules()
  })
  afterEach(() => {
    process.env.BANKID_ENCRYPTION_KEY = original
  })

  it('opens for the same link before it expires, and for nothing else', async () => {
    vi.doMock('@/lib/digital-mailboxes/connect', () => ({ loadCompanyIdentity: vi.fn() }))
    const { openBankIdSession, sealBankIdSession } = await import('../sitting')
    const now = Date.parse('2026-12-16T10:00:00Z')
    const sealed = sealBankIdSession('tic-session-1', 'link-1', now + 60_000)
    expect(sealed).not.toContain('tic-session-1')
    expect(openBankIdSession(sealed, 'link-1', now)).toBe('tic-session-1')
    expect(openBankIdSession(sealed, 'link-2', now)).toBeNull()
    expect(openBankIdSession(sealed, 'link-1', now + 120_000)).toBeNull()
    // The first character, changed for certain: a fixed ending can spell the bytes already there.
    const tampered = (sealed[0] === 'A' ? 'B' : 'A') + sealed.slice(1)
    expect(openBankIdSession(tampered, 'link-1', now)).toBeNull()
    expect(openBankIdSession(undefined, 'link-1', now)).toBeNull()
  })
})
