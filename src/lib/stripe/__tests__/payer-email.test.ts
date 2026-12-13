import { beforeEach, describe, expect, it, vi } from 'vitest'
import type Stripe from 'stripe'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { putPayerEmail, readPayerEmail } from '../payer-email'

const { supabase, enqueue, reset, findCall } = createQueuedMockSupabase()
const db = supabase as unknown as Parameters<typeof readPayerEmail>[0]

beforeEach(() => {
  vi.clearAllMocks()
  reset()
})

describe('readPayerEmail', () => {
  it("answers the account's current address over the one in the session", async () => {
    enqueue({ data: { email: ' new@example.com ' } })
    expect(await readPayerEmail(db, { id: 'user-1', email: 'old@example.com' })).toBe('new@example.com')
    expect(findCall('profiles', 'eq')).toEqual(['id', 'user-1'])
  })

  it('falls back to the session when the profile cannot be read or holds none', async () => {
    enqueue({ error: { message: 'boom' } })
    expect(await readPayerEmail(db, { id: 'user-1', email: 'old@example.com' })).toBe('old@example.com')
    enqueue({ data: { email: null } })
    expect(await readPayerEmail(db, { id: 'user-1', email: 'old@example.com' })).toBe('old@example.com')
  })

  it('answers null for an account without an address', async () => {
    enqueue({ data: { email: null } })
    expect(await readPayerEmail(db, { id: 'user-1' })).toBeNull()
  })
})

describe('putPayerEmail', () => {
  const update = vi.fn()
  const stripe = { customers: { update } } as unknown as Stripe

  it('writes the address and nothing else', async () => {
    update.mockResolvedValue({})
    await putPayerEmail(stripe, 'cus_1', 'new@example.com')
    expect(update.mock.calls).toEqual([['cus_1', { email: 'new@example.com' }]])
  })

  it('never clears the address the customer holds', async () => {
    await putPayerEmail(stripe, 'cus_1', null)
    expect(update).not.toHaveBeenCalled()
  })

  it('does not throw when Stripe refuses', async () => {
    update.mockRejectedValue(new Error('email_invalid'))
    await expect(putPayerEmail(stripe, 'cus_1', 'new@example.com')).resolves.toBeUndefined()
  })
})
