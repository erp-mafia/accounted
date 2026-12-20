/**
 * A Storage call that failed answers by its HTTP status: a 503 is a moment's
 * outage an agent retries, a 400 is a fault on our side no retry fixes.
 */
import { describe, expect, it } from 'vitest'
import { storageFailure } from '../storage-failure'
import { toToolError } from '../tool-result'

describe('storageFailure', () => {
  it('a 503 is TRANSIENT_ERROR, retryable', () => {
    const error = toToolError(storageFailure({ message: 'Service Unavailable', status: 503 }, 'Failed to create signed URL')).error
    expect(error.code).toBe('TRANSIENT_ERROR')
    expect(error.retryable).toBe(true)
    expect(error.message_en).toBe('Failed to create signed URL: 503: Service Unavailable')
  })

  it('a 400 is INTERNAL_ERROR, not retryable', () => {
    const error = toToolError(storageFailure({ message: 'Invalid key', status: 400 }, 'Failed to upload archive')).error
    expect(error.code).toBe('INTERNAL_ERROR')
    expect(error.retryable).toBe(false)
  })
})
