import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { credentialsOf, decryptCredential, encryptCredential, isNyehandelConfigured } from '../lib/credentials'
import { IDENTIFIER, makeConnection } from './fixtures'

const KEY = 'NYEHANDEL_CREDENTIALS_ENCRYPTION_KEY'

describe('nyehandel credentials', () => {
  beforeEach(() => vi.stubEnv(KEY, 'test-key'))
  afterEach(() => vi.unstubAllEnvs())

  it('round-trips a secret, never the same ciphertext twice', () => {
    const first = encryptCredential('exempel-hemlighet')
    const second = encryptCredential('exempel-hemlighet')
    expect(first).not.toContain('exempel')
    expect(first).not.toBe(second)
    expect(decryptCredential(first)).toBe('exempel-hemlighet')
    expect(decryptCredential(second)).toBe('exempel-hemlighet')
  })

  it('refuses a ciphertext sealed with another key', () => {
    const sealed = encryptCredential('exempel-hemlighet')
    vi.stubEnv(KEY, 'another-key')
    expect(() => decryptCredential(sealed)).toThrow()
  })

  it('is dormant without its key: not configured, and nothing can be sealed', () => {
    expect(isNyehandelConfigured()).toBe(true)
    vi.stubEnv(KEY, '')
    expect(isNyehandelConfigured()).toBe(false)
    expect(() => encryptCredential('x')).toThrow(KEY)
  })

  it('opens a connection, and refuses one whose credentials were wiped', () => {
    const connection = makeConnection({
      client_id_encrypted: encryptCredential('klient'),
      client_secret_encrypted: encryptCredential('hemlighet'),
    })
    expect(credentialsOf(connection)).toEqual({ identifier: IDENTIFIER, clientId: 'klient', clientSecret: 'hemlighet' })
    expect(() => credentialsOf({ ...connection, client_secret_encrypted: null })).toThrow('no stored credentials')
  })
})
