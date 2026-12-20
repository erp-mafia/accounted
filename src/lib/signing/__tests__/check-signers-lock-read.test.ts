/**
 * The lock on a member's signature: a member with a BankID login signs only
 * with that login. A read of the login that fails must stop the request, not
 * read as "no login" and leave the signature open to any BankID.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

const mock = vi.hoisted(() => ({ supabase: null as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => mock.supabase }))

import { checkSigners } from '../requests'

let db: ReturnType<typeof createTableMockSupabase>
beforeEach(() => {
  db = createTableMockSupabase({
    company_members: { data: [{ user_id: 'user-1' }] },
    bankid_identities: { data: { user_id: 'user-1' } },
  })
  mock.supabase = db.supabase
})

const signer = [{ name: 'Anna Svensson', email: 'anna@example.se', userId: 'user-1' }]

describe('checkSigners and the member lock', () => {
  it('locks a member with a BankID login to it', async () => {
    const outcome = await checkSigners(db.supabase as never, 'company-1', signer)
    expect(outcome).toMatchObject({ ok: true, signers: [{ userId: 'user-1', lock: 'member' }] })
  })

  it('stops when the BankID login cannot be read, instead of leaving the signature unlocked', async () => {
    db.setTable('bankid_identities', { data: null, error: { message: 'statement timeout' } })
    await expect(checkSigners(db.supabase as never, 'company-1', signer)).rejects.toMatchObject({ message: 'statement timeout' })
  })
})
