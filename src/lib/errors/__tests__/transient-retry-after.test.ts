import { describe, expect, it, vi } from 'vitest'
import { errorResponse, errorResponseFromCode } from '../get-structured-error'
import { getErrorEntry, listErrorCodes } from '../structured-errors'
import { v1ErrorResponse, v1ErrorResponseFromCode } from '@/lib/api/v1/errors'
import type { Logger } from '@/lib/logger'

// A 503 that asks the caller to repeat the request says when: without
// Retry-After a client backs off blindly, or gives up.

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: () => log } as unknown as Logger
const transient = Object.assign(new Error('The company was not read'), { code: 'TRANSIENT_ERROR' })

describe('Retry-After on TRANSIENT_ERROR', () => {
  it('is on the envelope of a thrown failure and of a named code, in the wait the registry holds', () => {
    expect(getErrorEntry('TRANSIENT_ERROR')?.retryAfterSeconds).toBe(5)
    for (const response of [errorResponse(transient, log), errorResponseFromCode('TRANSIENT_ERROR', log)]) {
      expect(response.status).toBe(503)
      expect(response.headers.get('Retry-After')).toBe('5')
    }
  })

  it('is carried into the v1 envelope, and a wait the route knows wins over it', async () => {
    const ctx = { requestId: 'req_1' }
    expect((await v1ErrorResponse(transient, log, ctx)).headers.get('Retry-After')).toBe('5')
    expect((await v1ErrorResponseFromCode('TRANSIENT_ERROR', log, ctx)).headers.get('Retry-After')).toBe('5')
    expect((await v1ErrorResponseFromCode('TRANSIENT_ERROR', log, { ...ctx, retryAfterSeconds: 30 })).headers.get('Retry-After')).toBe('30')
  })

  it('is on no failure a repeat does not help', async () => {
    expect(errorResponseFromCode('INTERNAL_ERROR', log).headers.get('Retry-After')).toBeNull()
    expect((await v1ErrorResponseFromCode('UNAUTHORIZED', log, { requestId: 'req_1' })).headers.get('Retry-After')).toBeNull()
    expect(listErrorCodes().filter((code) => getErrorEntry(code)?.retryAfterSeconds !== undefined)).toEqual(['TRANSIENT_ERROR'])
  })
})
