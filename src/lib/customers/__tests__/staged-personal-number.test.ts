/**
 * An approved staged customer update carries the personnummer as ciphertext.
 * When the same change also puts a personnummer in org_number, the two are
 * compared before org_number is cleared. A ciphertext that cannot be
 * decrypted cannot be compared, so the update stops instead of writing it
 * and dropping the other number unseen. Every number is a test number.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

vi.mock('@/lib/invoices/sync-draft-vat-headers', () => ({
  syncDraftVatHeadersForCustomer: vi.fn().mockResolvedValue(0),
}))

const reveal = vi.hoisted(() => vi.fn())
vi.mock('../protect-personal-number', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../protect-personal-number')>()),
  revealStoredCustomerPersonalNumber: reveal,
}))

import { createQueuedMockSupabase } from '@/tests/helpers'
import { UpdateCustomerSchema } from '@/lib/api/schemas'
import { updateCustomer } from '../customer-commands'
import type { Logger } from '@/lib/logger'

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as unknown as Logger
const CUSTOMER_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const CIPHERTEXT = 'ab'.repeat(40)
const stored = {
  id: CUSTOMER_ID,
  company_id: 'company-1',
  name: 'Alex Example',
  customer_type: 'individual',
  country: 'SE',
  personal_number: null,
  org_number: null,
  vat_number: null,
}

function context() {
  const mock = createQueuedMockSupabase()
  return { ...mock, ctx: { supabase: mock.supabase as unknown as SupabaseClient, companyId: 'company-1', userId: 'user-1', log } }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('updateCustomer with a staged personnummer ciphertext', () => {
  it('refuses when the ciphertext cannot be decrypted and org_number holds a personnummer', async () => {
    reveal.mockImplementation(() => {
      throw new Error('decrypt failed')
    })
    const { ctx, enqueue, findCall } = context()
    enqueue({ data: stored })
    const outcome = await updateCustomer(ctx, CUSTOMER_ID, UpdateCustomerSchema.parse({ org_number: '19320402-9064' }), {
      personalNumberCiphertext: CIPHERTEXT,
    })
    expect(outcome).toMatchObject({ ok: false, code: 'CUSTOMER_UPDATE_FAILED' })
    expect(findCall('customers', 'update')).toBeUndefined()
    expect(log.error).toHaveBeenCalled()
  })

  it('writes when the ciphertext decrypts to the same personnummer', async () => {
    reveal.mockReturnValue('19320402-9064')
    const { ctx, enqueue, findCall } = context()
    enqueue({ data: stored })
    enqueue({ data: { ...stored, personal_number: CIPHERTEXT } })
    const outcome = await updateCustomer(ctx, CUSTOMER_ID, UpdateCustomerSchema.parse({ org_number: '19320402-9064' }), {
      personalNumberCiphertext: CIPHERTEXT,
    })
    expect(outcome.ok).toBe(true)
    expect(findCall('customers', 'update')?.[0]).toMatchObject({ org_number: null, personal_number: CIPHERTEXT })
  })
})
