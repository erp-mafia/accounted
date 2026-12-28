import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'

const warn = vi.hoisted(() => vi.fn())
vi.mock('@/lib/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/logger')>()
  return { ...actual, createLogger: (name: string) => ({ ...actual.createLogger(name), warn }) }
})

import { registeredVatAccountsAmong } from '../registered-vat-accounts'

const db = createQueuedMockSupabase()
const among = (accounts: string[]) => registeredVatAccountsAmong(db.supabase as never, 'company-1', accounts)

beforeEach(() => {
  vi.clearAllMocks()
  db.reset()
})

describe('registeredVatAccountsAmong', () => {
  it('names the accounts of a registration, of the company asked about', async () => {
    db.enqueue({ data: [{ account_number: '2680', registration: { country: 'NL' } }, { account_number: '2682', registration: { country: 'NL' } }] })

    expect([...(await among(['2611', '2680', '2690']))]).toEqual(['2680'])
    expect(db.findCall('vat_registration_accounts', 'eq')).toEqual(['company_id', 'company-1'])
  })

  it('reads nothing for the numbers of the Swedish return, the redovisningskonto and OSS', async () => {
    expect([...(await among(['1930', '2611', '2615', '2641', '2645', '2650', '2670', '3001']))]).toEqual([])
    expect(db.calls).toEqual([])
  })

  it('answers none and logs it when the read fails', async () => {
    db.enqueue({ error: { message: 'read failed' } })

    expect([...(await among(['2680']))]).toEqual([])
    expect(warn).toHaveBeenCalledTimes(1)
  })
})
