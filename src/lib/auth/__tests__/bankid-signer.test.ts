import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

const mock = vi.hoisted(() => ({ supabase: null as unknown }))
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: () => mock.supabase }))
vi.mock('@/lib/auth/bankid', () => ({
  encryptPersonalNumberForStorage: (v: string) => `enc:${v}`,
  decryptStoredPersonalNumber: (v: string) => v.replace(/^enc:/, ''),
}))

import { hasBankIdLogin, rememberSignerPersonalNumber, signerPersonalNumberOnFile, signerSourceOnFile } from '../bankid-signer'

const OWN = '199001012385'
const OTHER = '198001019879'

let db: ReturnType<typeof createTableMockSupabase>
beforeEach(() => {
  db = createTableMockSupabase({ bankid_identities: { data: null }, company_payment_signers: { data: null } })
  mock.supabase = db.supabase
})

describe('the signer on file', () => {
  it('is the BankID login first, else the number remembered, else nothing', async () => {
    expect(await signerPersonalNumberOnFile('u1', 'co-1')).toBeNull()
    expect(await signerSourceOnFile('u1', 'co-1')).toBeNull()

    db.setTable('company_payment_signers', { data: { user_id: 'u1', personal_number_enc: `enc:${OTHER}` } })
    expect(await signerPersonalNumberOnFile('u1', 'co-1')).toBe(OTHER)
    expect(await signerSourceOnFile('u1', 'co-1')).toBe('remembered')

    db.setTable('bankid_identities', { data: { user_id: 'u1', personal_number_enc: `enc:${OWN}` } })
    expect(await signerPersonalNumberOnFile('u1', 'co-1')).toBe(OWN)
    expect(await signerSourceOnFile('u1', 'co-1')).toBe('bankid_login')
  })

  it('reads a remembered number in the company it was typed in only (#4960)', async () => {
    await signerPersonalNumberOnFile('u1', 'co-2')
    await signerSourceOnFile('u1', 'co-2')
    const filters = db.findCalls('company_payment_signers', 'eq')
    expect(filters).toEqual([['company_id', 'co-2'], ['user_id', 'u1'], ['company_id', 'co-2'], ['user_id', 'u1']])
    expect(db.tables()).not.toContain('payment_signers')
  })

  it('remembers a valid typed number encrypted, for the person in that company, and ignores an invalid one', async () => {
    await rememberSignerPersonalNumber('u1', 'co-1', '800101-9879')
    expect(db.findCall('company_payment_signers', 'upsert')).toEqual([
      { company_id: 'co-1', user_id: 'u1', personal_number_enc: `enc:${OTHER}` },
      { onConflict: 'company_id,user_id' },
    ])

    db.reset()
    await rememberSignerPersonalNumber('u1', 'co-1', 'not-a-number')
    expect(db.findCall('company_payment_signers', 'upsert')).toBeUndefined()
  })

  it('keeps the number typed last: the first may have been somebody else\'s', async () => {
    db.setTable('company_payment_signers', { data: { user_id: 'u1', personal_number_enc: `enc:${OTHER}` } })
    await rememberSignerPersonalNumber('u1', 'co-1', OWN)
    expect(db.findCall('company_payment_signers', 'upsert')).toEqual([
      { company_id: 'co-1', user_id: 'u1', personal_number_enc: `enc:${OWN}` },
      { onConflict: 'company_id,user_id' },
    ])
  })

  it('never remembers a number typed by a person with a BankID login: somebody else signed that time', async () => {
    db.setTable('bankid_identities', { data: { user_id: 'u1', personal_number_enc: `enc:${OWN}` } })
    await rememberSignerPersonalNumber('u1', 'co-1', OTHER)
    expect(db.findCall('company_payment_signers', 'upsert')).toBeUndefined()
  })
})

describe('a BankID login that cannot be read', () => {
  const failed = { data: null, error: { message: 'statement timeout' } }

  it('throws, so a member-locked signature is never left unlocked by a failed read', async () => {
    db.setTable('bankid_identities', failed)
    await expect(hasBankIdLogin('u1')).rejects.toMatchObject({ message: 'statement timeout' })
  })

  it('reads as no signer on file for display, and the number is asked for', async () => {
    db.setTable('bankid_identities', failed)
    db.setTable('company_payment_signers', failed)
    expect(await signerSourceOnFile('u1', 'co-1')).toBeNull()
    expect(await signerPersonalNumberOnFile('u1', 'co-1')).toBeNull()
  })
})
