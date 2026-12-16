/**
 * POST /v1/.../journal-entries/:id/commit releases the skattekonto rows a
 * draft no longer books before it commits
 * (lib/skatteverket/skattekonto-draft-release.ts, tested there), as the app's
 * Bokför does, and says so in the answer.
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
// The booking-time warnings have their own tests; here they pass.
vi.mock('@/lib/bookkeeping/voucher-warnings-guard', () => ({
  runVoucherWarningsGuard: vi.fn().mockResolvedValue({ ok: true, acknowledged: [] }),
  recordVoucherWarningsAcknowledged: vi.fn(),
}))
vi.mock('@/lib/reconciliation/voucher-bank-link', () => ({
  linkOpenBankRowsToVoucher: vi.fn().mockResolvedValue({ linked: 0, suggested: 0 }),
}))
const mockRelease = vi.hoisted(() => vi.fn())
vi.mock('@/lib/skatteverket/skattekonto-draft-release', () => ({
  releaseSkattekontoRowsTheDraftNoLongerBooks: (...args: unknown[]) => mockRelease(...args),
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

/** A skattekonto moms debit's draft, edited off the skattekonto. */
const LINES = [
  { account_number: '2650', debit_amount: 5000, credit_amount: 0 },
  { account_number: '2018', debit_amount: 0, credit_amount: 5000 },
]

/** company_members proves the key's reach, journal_entries is the draft, every other read is empty. */
function makeSupabase(sourceType: string) {
  return createTableMockSupabase({
    company_members: { data: { company_id: COMPANY_ID, user_id: 'user-1', role: 'owner' } },
    journal_entries: {
      data: {
        id: ENTRY_ID,
        status: 'draft',
        fiscal_period_id: 'fp-1',
        voucher_series: 'A',
        entry_date: '2026-09-01',
        description: 'Skattekonto: Moms',
        source_type: sourceType,
        lines: LINES,
      },
    },
  }).supabase
}

function makeRequest(): Request {
  return new Request(`http://localhost/api/v1/companies/${COMPANY_ID}/journal-entries/${ENTRY_ID}/commit`, {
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
  mockRelease.mockResolvedValue(null)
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

describe('journal-entries.commit: skattekonto rows the draft no longer books', () => {
  it('releases them before the commit and names them in the answer', async () => {
    mockServiceClient.mockReturnValue(makeSupabase('tax_account'))
    const released = {
      skattekonto_transaction_ids: ['cccccccc-cccc-4ccc-8ccc-cccccccccccc'],
      message: 'Händelsen ligger åter under Att bokföra.',
    }
    mockRelease.mockResolvedValue(released)

    const res = await POST(makeRequest(), routeParams)
    const body = (await res.json()) as { data: Record<string, unknown> }

    expect(res.status).toBe(200)
    expect(mockRelease).toHaveBeenCalledWith(expect.anything(), COMPANY_ID, ENTRY_ID)
    expect(mockRelease.mock.invocationCallOrder[0]).toBeLessThan(mockCommitEntry.mock.invocationCallOrder[0])
    expect(body.data.skattekonto_rows_released).toEqual(released)
  })

  it('answers as before when nothing was released', async () => {
    mockServiceClient.mockReturnValue(makeSupabase('tax_account'))

    const res = await POST(makeRequest(), routeParams)
    const body = (await res.json()) as { data: Record<string, unknown> }

    expect(res.status).toBe(200)
    expect(body.data).not.toHaveProperty('skattekonto_rows_released')
  })

  it('commits nothing when the rows cannot be read', async () => {
    mockServiceClient.mockReturnValue(makeSupabase('tax_account'))
    mockRelease.mockRejectedValue(new Error('Kunde inte läsa kopplade rader'))

    const res = await POST(makeRequest(), routeParams)

    expect(res.status).toBe(500)
    expect(mockCommitEntry).not.toHaveBeenCalled()
  })

  it('releases nothing on a dry run', async () => {
    mockServiceClient.mockReturnValue(makeSupabase('tax_account'))
    const req = makeRequest()
    const dry = new Request(`${req.url}?dry_run=true`, { method: 'POST', headers: req.headers })

    const res = await POST(dry, routeParams)

    expect(res.status).toBe(200)
    expect(mockRelease).not.toHaveBeenCalled()
  })
})
