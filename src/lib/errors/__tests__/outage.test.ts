/**
 * What isOutage is for: a job that handles files must tell "the service was
 * away" from "this file was refused", because the first leaves the file for a
 * new try and the second passes it. The errors are the ones the drivers hand
 * back: supabase-js answers a plain object, storage-js throws or answers its
 * own classes, and storage names its real status in statusCode.
 */
import { describe, expect, it } from 'vitest'
import { AuthApiError, AuthRetryableFetchError, AuthSessionMissingError, PostgrestError, StorageApiError } from '@supabase/supabase-js'
import { BokioApiError } from '@/lib/providers/bokio/client'
import { FortnoxApiError } from '@/lib/providers/fortnox/client'
import { ExecutionBudgetExceeded } from '@/lib/http/execution-budget'
import { RESOLVER_FAILURES } from '@/tests/fixtures/company-resolver-failures'
import { dbError } from '../db-error'
import { isOutage } from '../outage'

const overloaded = new StorageApiError('Too many connections issued to the database', 429, '429')
const fetchFailed = Object.assign(new TypeError('fetch failed'), { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) })
/** storage-js around a fetch that got no answer: the class is not exported by supabase-js. */
const storageUnknown = Object.assign(new Error('fetch failed'), { name: 'StorageUnknownError', originalError: fetchFailed })

const OUTAGES: ReadonlyArray<readonly [string, unknown]> = [
  ...RESOLVER_FAILURES,
  ['an answer with an empty body', { message: '' }],
  ['a statement timeout', { code: '57014', message: 'canceling statement due to statement timeout', details: null, hint: null }],
  ['a database that shuts down', { code: '57P01', message: 'terminating connection due to administrator command' }],
  ['no connection left', { code: '53300', message: 'too many connections for role' }],
  ['a lost connection', { code: '08006', message: 'connection failure' }],
  ['a conflict with another transaction', { code: '40001', message: 'could not serialize access' }],
  ['a deadlock', { code: '40P01', message: 'deadlock detected' }],
  ['a database that takes no writes', { code: '25006', message: 'cannot execute INSERT in a read-only transaction' }],
  ['PostgREST waiting for a connection', { code: 'PGRST003', message: 'Timed out acquiring connection from connection pool.' }],
  ['the thrown form of a supabase-js error', new PostgrestError({ message: 'TypeError: fetch failed', details: '', hint: '', code: '' })],
  ['storage without a connection', overloaded],
  ['storage answering 400 with the real status in the body', new StorageApiError('The database is not responding', 400, '544')],
  ['a gateway timeout with a message that says nothing', new StorageApiError('<none>', 522, '522')],
  ['storage that did not answer', storageUnknown],
  // auth-js: every 5xx, and status 0 for no answer at all.
  ['an auth service that did not answer', new AuthRetryableFetchError('fetch failed', 0)],
  ['an auth service that is down', new AuthRetryableFetchError('Service Unavailable', 503)],
  ['an auth service that asks for a pause', new AuthApiError('Request rate limit reached', 429, 'over_request_rate_limit')],
  ['a provider that is down', new FortnoxApiError('Fortnox API error: 503', 503)],
  ['a provider that asks for a pause', new BokioApiError('Bokio API error: 429', 429)],
  ['a call past its time limit', new DOMException('The operation was aborted due to timeout', 'TimeoutError')],
  ['a fetch that got no answer', fetchFailed],
  ['an answer that broke off', new TypeError('terminated')],
]

const ANSWERS: ReadonlyArray<readonly [string, unknown]> = [
  ['a refused row', { code: '23514', message: 'new row violates check constraint' }],
  ['a row that is there already', { code: '23505', message: 'duplicate key value' }],
  ['a missing right', { code: '42501', message: 'permission denied' }],
  ['a trigger that refuses', { code: 'P0001', message: 'Cannot link a document in a locked period' }],
  ['no row', { code: 'PGRST116', message: 'JSON object requested, multiple (or no) rows returned' }],
  // It has its own waits (retryWhileLocked).
  ['a row another transaction holds', { code: '55P03', message: 'could not obtain lock on row' }],
  ['a missing object', new StorageApiError('Object not found', 400, '404')],
  ['an object over the size limit', new StorageApiError('The object exceeded the maximum allowed size', 400, '413')],
  ['a key storage does not take', new StorageApiError('Invalid key', 400, 'InvalidKey')],
  ['a key outside the company', { message: 'storage key is not inside the document company', status: 403 }],
  ['a file the provider does not have', new FortnoxApiError('Fortnox API error: 404', 404)],
  ['a file the provider refuses', new BokioApiError('Bokio API error: 403', 403)],
  ['a sign-in link that is used up', new AuthApiError('Email link is invalid or has expired', 403, 'otp_expired')],
  ['nobody signed in', new AuthSessionMissingError()],
  // The slice's own stop, which the import reads by itself (cutInFlight).
  ['the end of our own time', new ExecutionBudgetExceeded('download')],
  ['a bug', new TypeError("Cannot read properties of undefined (reading 'id')")],
  ['an error of our own', new Error('Declared file type is application/pdf but the content is not')],
  ['nothing', null],
  ['a text', 'fetch failed'],
]

describe('isOutage', () => {
  it.each(OUTAGES)('%s', (_case, error) => {
    expect(isOutage(error)).toBe(true)
  })

  it.each(OUTAGES)('%s, as the cause of an error of our own', (_case, error) => {
    expect(isOutage(new Error('Failed to upload document', { cause: error }))).toBe(true)
  })

  it.each(ANSWERS)('not: %s', (_case, error) => {
    expect(isOutage(error)).toBe(false)
    expect(isOutage(new Error('Failed to upload document', { cause: error }))).toBe(false)
  })
})

describe('isOutage through dbError, which every thrown database error goes through', () => {
  const plain = (rows: typeof OUTAGES) => rows.filter(([, error]) => error !== null && typeof error === 'object' && !(error instanceof Error))

  it.each(plain(OUTAGES))('%s', (_case, error) => {
    expect(isOutage(dbError(error, 'Failed to create document record'))).toBe(true)
    // Wrapped again on its way up.
    expect(isOutage(dbError(dbError(error, null), 'Import failed'))).toBe(true)
  })

  it.each(plain(ANSWERS).filter(([, error]) => 'code' in (error as object)))('not: %s', (_case, error) => {
    expect(isOutage(dbError(error, 'Failed to create document record'))).toBe(false)
  })

  it('says it only of an error the database gave: no error, or one of our own, is no outage', () => {
    expect(isOutage(dbError(null))).toBe(false)
    expect(isOutage(dbError(new Error('x')))).toBe(false)
    expect(dbError({ code: '57014', message: 'x' })).not.toHaveProperty('outage')
  })
})
