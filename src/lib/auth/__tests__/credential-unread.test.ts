import type { SupabaseClient } from '@supabase/supabase-js'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { resolveInviteToken, generateInviteToken } from '@/lib/bank-feed/invites'
import { resolveClientLinkToken } from '@/lib/clients/connect-link/links'
import { readSitting } from '@/lib/clients/connect-link/sitting'
import { generateClientLinkToken, generateSittingSecret } from '@/lib/clients/connect-link/tokens'
import { errorResponse } from '@/lib/errors/get-structured-error'
import { resolvePaymentSigningLink } from '@/lib/payments/orders/signing-links'
import { resolveBankIdLink } from '@/lib/pending-operations/bankid-link/links'
import { bankIdLinkToken } from '@/lib/pending-operations/bankid-link/token'
import { generatePayslipToken, resolvePayslipToken } from '@/lib/salary/payslips/links'
import { resolveSignerByToken } from '@/lib/signing/ceremony'
import { generateSigningToken } from '@/lib/signing/tokens'
import { resolveAttestBatch } from '@/lib/supplier-invoices/attest-batches'
import { resolveAttestLink } from '@/lib/supplier-invoices/attest-links'
import { RESOLVER_FAILURES } from '@/tests/fixtures/company-resolver-failures'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { credentialUnread, unreadRfc6749Response, temporarilyUnavailable, unreadTextResponse } from '../credential-unread'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() }

/** Faults that stay until somebody repairs them. */
const LASTING = [
  ['a missing grant', { code: '42501', message: 'permission denied for table links' }],
  ['a missing table', { code: '42P01', message: 'relation "links" does not exist' }],
  ['a missing function', { code: 'PGRST202', message: 'Could not find the function' }],
] as const

/** A database whose every read fails with this error. */
function down(error: unknown): SupabaseClient {
  const mock = createQueuedMockSupabase()
  mock.enqueueMany(Array.from({ length: 5 }, () => ({ data: null, error })))
  return mock.supabase as unknown as SupabaseClient
}

/** Every reader of a public link's token, by the page the link opens. */
const READERS: ReadonlyArray<readonly [string, (db: SupabaseClient) => Promise<unknown>]> = [
  ['/koppla', (db) => resolveInviteToken(db, generateInviteToken().token)],
  ['/payslip', (db) => resolvePayslipToken(db, generatePayslipToken().token)],
  ['/attest', (db) => resolveAttestLink(db, generateInviteToken().token)],
  ['/attest/lista', (db) => resolveAttestBatch(db, generateInviteToken().token)],
  ['/betala', (db) => resolvePaymentSigningLink(db, generateInviteToken().token)],
  [
    '/godkann',
    (db) =>
      resolveBankIdLink(
        db,
        bankIdLinkToken({
          pending_operation_id: '11111111-1111-4111-8111-111111111111',
          expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        }),
      ),
  ],
  ['/anslut', (db) => resolveClientLinkToken(db, generateClientLinkToken().token)],
  ["/anslut, the browser's sitting", (db) => readSitting(db, { id: 'link-1' }, generateSittingSecret().secret)],
  ['/signera', (db) => resolveSignerByToken(db, generateSigningToken().token)],
]

beforeEach(() => {
  vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', 'test-service-role-secret')
})

describe.each(READERS)('the token of %s', (_page, read) => {
  it.each(RESOLVER_FAILURES)('is never called unknown when it could not be read: %s', async (_case, error) => {
    const thrown = await read(down(error)).then(
      (answer) => {
        throw new Error(`answered ${JSON.stringify(answer)} for a read that failed`)
      },
      (err: unknown) => err,
    )
    const response = errorResponse(thrown, log)
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('5')
    const body = (await response.json()) as { error: { code: string } }
    expect(body.error.code).toBe('TRANSIENT_ERROR')
    // What the database said stays in the log.
    expect(JSON.stringify(body)).not.toMatch(/fetch failed|<html|schema cache/i)
  })

  it.each(LASTING)('is not told to try again on %s, nor that the token is unknown', async (_case, error) => {
    const thrown = await read(down(error)).then(() => null, (err: unknown) => err)
    const response = errorResponse(thrown, log)
    expect(response.status).toBe(500)
    expect(response.headers.get('Retry-After')).toBeNull()
    const body = (await response.json()) as { error: { code: string } }
    expect(body.error.code).toBe('INTERNAL_ERROR')
    expect(JSON.stringify(body)).not.toMatch(/links|function/)
  })
})

describe('a signer whose company could not be read', () => {
  it('is not told that the link is gone', async () => {
    const mock = createQueuedMockSupabase()
    mock.enqueueMany([
      { data: { id: 'signer-1', signing_request_id: 'request-1' } },
      { data: { id: 'request-1', company_id: 'company-1' } },
      { error: { message: 'TypeError: fetch failed', code: '' } },
    ])
    await expect(resolveSignerByToken(mock.supabase as unknown as SupabaseClient, generateSigningToken().token)).rejects.toMatchObject({
      code: 'TRANSIENT_ERROR',
    })
  })
})

describe('the forms of the answer', () => {
  it('carries what was read and why it failed for the log, and the code every door knows', () => {
    const error = credentialUnread('The attest link', { message: 'canceling statement due to statement timeout', code: '57014' })
    expect(error.message).toBe('The attest link could not be read: canceling statement due to statement timeout')
    expect(error).toMatchObject({ code: 'TRANSIENT_ERROR' })
  })

  it('is temporarily_unavailable on OAuth, not invalid_grant or server_error', async () => {
    const response = temporarilyUnavailable('Try again in a moment')
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('5')
    expect(await response.json()).toEqual({ error: 'temporarily_unavailable', error_description: 'Try again in a moment' })
  })

  it.each(RESOLVER_FAILURES)('names what was not checked and what to do next on OAuth: %s', async (_case, error) => {
    const response = unreadRfc6749Response('The refresh token', error, 'Keep it and try again in a moment.')
    expect(response.status).toBe(503)
    expect(response.headers.get('Retry-After')).toBe('5')
    expect(await response.json()).toEqual({
      error: 'temporarily_unavailable',
      error_description: 'The refresh token could not be checked just now. Keep it and try again in a moment.',
    })
  })

  it.each(LASTING)('is server_error on OAuth, without a wait, on %s', async (_case, error) => {
    const response = unreadRfc6749Response('The refresh token', error, 'Keep it and try again in a moment.')
    expect(response.status).toBe(500)
    expect(response.headers.get('Retry-After')).toBeNull()
    expect(await response.json()).toEqual({ error: 'server_error', error_description: 'The refresh token could not be checked' })
  })

  it.each(RESOLVER_FAILURES)('is plain text where the errors are plain text: %s', async (_case, error) => {
    for (const cause of [error, credentialUnread('The payslip link', error)]) {
      const response = unreadTextResponse(cause)
      expect(response.status).toBe(503)
      expect(response.headers.get('Retry-After')).toBe('5')
      expect(await response.text()).toBe('Temporarily unavailable, try again in a moment')
    }
  })

  it.each(LASTING)('names no wait in plain text either on %s', async (_case, error) => {
    for (const cause of [error, credentialUnread('The payslip link', error)]) {
      const response = unreadTextResponse(cause)
      expect(response.status).toBe(500)
      expect(response.headers.get('Retry-After')).toBeNull()
      expect(await response.text()).toBe('Internal error')
    }
  })
})
