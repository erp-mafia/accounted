/**
 * POST /v1/.../journal-entries/:id/commit asks the voucher warnings without
 * the advice meant for a person at the voucher (personAdvice: false): an
 * integration posts the date and the moms its own system gives, with nobody
 * there to confirm a date after today or a personbil's full moms. The guard's
 * own tests cover what personAdvice turns off; here that the door asks for
 * it, and says the personbil's moms in its answer.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn() }
})
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})
vi.mock('@/lib/bookkeeping/engine', () => ({
  commitEntry: vi.fn(),
  peekNextVoucherNumber: vi.fn().mockResolvedValue(143),
}))
const mockGuard = vi.hoisted(() => vi.fn())
vi.mock('@/lib/bookkeeping/voucher-warnings-guard', () => ({
  runVoucherWarningsGuard: (...args: unknown[]) => mockGuard(...args),
  recordVoucherWarningsAcknowledged: vi.fn(),
}))
const mockLink = vi.hoisted(() => vi.fn())
vi.mock('@/lib/reconciliation/voucher-bank-link', () => ({
  linkOpenBankRowsToVoucher: (...args: unknown[]) => mockLink(...args),
}))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { commitEntry } from '@/lib/bookkeeping/engine'
import { createTableMockSupabase } from '@/tests/helpers'
import { POST } from '../route'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>
const mockCommitEntry = commitEntry as ReturnType<typeof vi.fn>

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const ENTRY_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

// A personbil lease with all its moms, dated after today.
const LINES = [
  { account_number: '5615', debit_amount: 4000, credit_amount: 0 },
  { account_number: '2641', debit_amount: 1000, credit_amount: 0 },
  { account_number: '1930', debit_amount: 0, credit_amount: 5000 },
]

/** company_members proves the key's reach, journal_entries is the draft, every other read is empty. */
function makeSupabase(sourceType: string, lines = LINES) {
  return createTableMockSupabase({
    company_members: { data: { company_id: COMPANY_ID, user_id: 'user-1', role: 'owner' } },
    journal_entries: {
      data: {
        id: ENTRY_ID,
        status: 'draft',
        fiscal_period_id: 'fp-1',
        voucher_series: 'A',
        entry_date: '2099-01-31',
        description: 'Billeasing',
        source_type: sourceType,
        lines,
      },
    },
  }).supabase
}

function makeRequest(query = ''): Request {
  return new Request(`http://localhost/api/v1/companies/${COMPANY_ID}/journal-entries/${ENTRY_ID}/commit${query}`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Content-Type': 'application/json',
      'Idempotency-Key': `idem${Math.floor(Math.random() * 1e6)}-1010-4abc-8def-1234567890ab`,
    },
  })
}

const routeParams = { params: Promise.resolve({ companyId: COMPANY_ID, id: ENTRY_ID }) }

beforeEach(() => {
  vi.clearAllMocks()
  mockCommitEntry.mockResolvedValue({ id: ENTRY_ID, status: 'posted' })
  mockLink.mockResolvedValue({ linked: 0, suggested: 0 })
  mockGuard.mockResolvedValue({ ok: true, acknowledged: [] })
  mockValidate.mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['bookkeeping:write'],
    mode: 'live',
    unattendedCommitLimit: null,
  })
})

describe('journal-entries.commit: no advice meant for a person', () => {
  it('asks the warnings guard with personAdvice false, and commits', async () => {
    mockServiceClient.mockReturnValue(makeSupabase('manual'))

    const res = await POST(makeRequest(), routeParams)

    expect(res.status).toBe(200)
    expect(mockGuard).toHaveBeenCalledTimes(1)
    const [, companyId, input, , options] = mockGuard.mock.calls[0]
    expect(companyId).toBe(COMPANY_ID)
    expect(input).toMatchObject({ entry_date: '2099-01-31' })
    expect(options).toMatchObject({ personAdvice: false, excludeJournalEntryId: ENTRY_ID })
    expect(mockCommitEntry).toHaveBeenCalledTimes(1)
  })

  it('posts a personbil lease with all its moms and says so in meta.warnings, on the dry run too', async () => {
    const warning = {
      code: 'PERSONBIL_VAT_ABOVE_HALF',
      message_sv: expect.stringContaining('hälften'),
      message_en: expect.stringContaining('half'),
      details: expect.objectContaining({ accounts: ['5615'], input_vat: 1000 }),
    }
    mockServiceClient.mockReturnValue(makeSupabase('manual'))
    const dry = await (await POST(makeRequest('?dry_run=true'), routeParams)).json()
    expect(dry.meta.warnings).toEqual([warning])
    expect(mockCommitEntry).not.toHaveBeenCalled()

    mockServiceClient.mockReturnValue(makeSupabase('manual'))
    const res = await POST(makeRequest(), routeParams)
    expect(res.status).toBe(200)
    expect((await res.json()).meta.warnings).toEqual([warning])
    expect(mockCommitEntry).toHaveBeenCalledTimes(1)
  })

  it('says nothing about a lease that deducts half of it', async () => {
    mockServiceClient.mockReturnValue(makeSupabase('manual', [
      { account_number: '5615', debit_amount: 4500, credit_amount: 0 },
      { account_number: '2641', debit_amount: 500, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: 5000 },
    ]))
    expect((await (await POST(makeRequest(), routeParams)).json()).meta.warnings).toBeUndefined()
  })
})
