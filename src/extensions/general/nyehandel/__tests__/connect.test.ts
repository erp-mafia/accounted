import { describe, expect, it } from 'vitest'
import { looksLikeUserFacingSwedish } from '@/lib/errors/get-error-message'
import { NyehandelApiError, type NyehandelFailure } from '../lib/api-error'
import { normalizeIdentifier, readConnectBody, verificationLogFields, verificationRefusal } from '../lib/connect'
import { storeLabelOf } from '../types'

describe('normalizeIdentifier', () => {
  it('takes the UUID the admin shows and the word the documentation shows, lower-cased', () => {
    expect(normalizeIdentifier(' 00000000-0000-4000-8000-00000000BEEF ')).toBe('00000000-0000-4000-8000-00000000beef')
    expect(normalizeIdentifier('Acme-Outlet')).toBe('acme-outlet')
  })

  it('refuses what cannot be a header or a store scope', () => {
    for (const value of ['', '   ', 'two words', 'a\r\nX-Other: 1', 'butik/1', 'å', undefined, 42, 'a'.repeat(101)]) {
      expect(normalizeIdentifier(value)).toBeNull()
    }
  })
})

describe('storeLabelOf', () => {
  it('shortens a UUID to something a person can tell apart, and keeps a word', () => {
    expect(storeLabelOf('0a1b2c3d-0000-4000-8000-000000000000')).toBe('Nyehandel 0a1b2c3d')
    expect(storeLabelOf('acme-outlet')).toBe('acme-outlet')
  })
})

describe('readConnectBody', () => {
  const body = { store_identifier: 'Acme-Outlet', client_id: ' id ', client_secret: ' secret ' }

  it('trims what was pasted', () => {
    expect(readConnectBody(body)).toEqual({ creds: { identifier: 'acme-outlet', clientId: 'id', clientSecret: 'secret' } })
  })

  it('says which part is missing', () => {
    expect(readConnectBody(null)).toMatchObject({ refusal: { status: 400, body: { code: 'INVALID_IDENTIFIER' } } })
    expect(readConnectBody({ ...body, client_secret: ' ' })).toMatchObject({
      refusal: { status: 400, body: { code: 'MISSING_CREDENTIALS' } },
    })
  })
})

describe('verificationRefusal', () => {
  const failures: Array<[NyehandelFailure, number]> = [
    ['credentials_rejected', 400],
    ['scope_missing', 400],
    ['identifier_mismatch', 400],
    ['forbidden', 400],
    ['rate_limited', 502],
    ['unreachable', 502],
    ['unreadable', 502],
    ['rejected', 502],
  ]

  it.each(failures)('%s answers %i with a sentence a person can act on', (failure, status) => {
    const answer = verificationRefusal(new NyehandelApiError(failure, 401, 'token: invalid_client'))
    expect(answer.status).toBe(status)
    expect(looksLikeUserFacingSwedish(answer.body.error)).toBe(true)
    expect(answer.body.error).not.toContain('invalid_client')
    expect(answer.body.error_en).not.toBe(answer.body.error)
  })

  it('names the two rights to tick when one is missing', () => {
    const { body } = verificationRefusal(new NyehandelApiError('scope_missing', 400, ''))
    expect(body.error).toContain('Hämta för Ordrar')
    expect(body.error).toContain('Betalsätt')
  })

  it('logs what Nyehandel answered, and never more than that', () => {
    expect(verificationLogFields(new NyehandelApiError('scope_missing', 400, 'token: invalid_scope'))).toEqual({
      failure: 'scope_missing',
      status: 400,
      detail: 'token: invalid_scope',
    })
  })
})
