import { describe, expect, it } from 'vitest'
import { isHeldByBank } from '../held-by-bank'

describe('isHeldByBank', () => {
  it('is a connection that is not revoked: a revoked one holds nothing, although its id can still be on the row', () => {
    const held = (bank_connection_id: string | null, status?: string) =>
      isHeldByBank({ bank_connection_id, bank_connection: status ? { status } : null })
    for (const status of ['active', 'pending', 'expired', 'error']) expect(held('conn-1', status), status).toBe(true)
    expect(held('conn-1', 'revoked')).toBe(false)
    expect(held(null)).toBe(false)
    // A status nobody could read is not a revoked one.
    expect(held('conn-1')).toBe(true)
  })
})
