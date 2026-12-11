/**
 * POST /api/v1/companies/{companyId}/journal-entries/{id}/correct of the
 * verifikat a booked transition to K3 was posted with, in its open year:
 * refused with 409 K3_TRANSITION_CORRECTION_OWN_FLOW before the storno
 * service runs, on a dry run too. Its storno would reverse the verifikat,
 * which opens the transition again, and the corrected verifikat would book
 * the adjustment beside the transition once it is booked again: Återför and
 * booking it again under Bokslut is the way. Moved past a lock the
 * rättelse writes nothing to the verifikat, so the transition stays booked
 * on it, and it goes through as for any verifikat (own-correction-flow.test.ts
 * has the rule; storno-service.test.ts what is written).
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events'

const state = vi.hoisted(() => ({ client: null as unknown }))

beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn(() => state.client) }
})
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})
vi.mock('@/lib/entitlements/multi-user', async () => {
  const actual = await vi.importActual<typeof import('@/lib/entitlements/multi-user')>('@/lib/entitlements/multi-user')
  return { ...actual, getMultiUserState: vi.fn().mockResolvedValue({ state: 'active' }), isMembershipDormant: () => false }
})
vi.mock('@/lib/api/v1/check-period-lock', () => ({ checkPeriodLock: vi.fn().mockResolvedValue({ locked: false }) }))
// Where the storno lands (storno-target.test.ts): the original's own date in
// its open year, unless a test moves it past a lock.
const mockAssertStornoTarget = vi.hoisted(() => vi.fn())
vi.mock('@/lib/core/bookkeeping/storno-target', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/bookkeeping/storno-target')>()),
  assertStornoTarget: mockAssertStornoTarget,
}))
vi.mock('@/lib/core/bookkeeping/correction-chain', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/bookkeeping/correction-chain')>()),
  correctionChainDepth: vi.fn().mockResolvedValue({ depth: 0, rootVoucher: null }),
}))
vi.mock('@/lib/core/bookkeeping/storno-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/bookkeeping/storno-service')>()),
  correctEntry: vi.fn(),
}))

const { validateApiKey } = await import('@/lib/auth/api-keys')
const { correctEntry } = await import('@/lib/core/bookkeeping/storno-service')
const { POST } = await import('../[id]/correct/route')

const COMPANY = '00000000-0000-4000-8000-00000000c001'
const USER = '00000000-0000-4000-8000-00000000a001'
const ENTRY = '00000000-0000-4000-8000-0000000e0001'

// The opening deferred tax booked again at another amount.
const LINES = [
  { account_number: '2091', debit_amount: 20000, credit_amount: 0 },
  { account_number: '2240', debit_amount: 0, credit_amount: 20000 },
]

let idempotency = 0

function call(query = ''): Promise<Response> {
  const request = new Request(`https://x.test/api/v1/companies/${COMPANY}/journal-entries/${ENTRY}/correct${query}`, {
    method: 'POST',
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Content-Type': 'application/json',
      'Idempotency-Key': `k3-transition-${++idempotency}-${Date.now()}`,
    },
    body: JSON.stringify({ lines: LINES }),
  })
  return POST(request, { params: Promise.resolve({ companyId: COMPANY, id: ENTRY }) } as never)
}

/** The client, the transition naming `recordedEntryId` as its verifikat (null: no transition). */
function client(recordedEntryId: string | null) {
  const original = {
    id: ENTRY,
    status: 'posted',
    entry_date: '2026-01-01',
    fiscal_period_id: 'fp-2026',
    voucher_series: 'A',
    correction_of_id: null,
    reverses_id: null,
    source_type: 'system',
    source_id: null,
    lines: [
      { account_number: '2091', debit_amount: '20600.00', credit_amount: '0' },
      { account_number: '2240', debit_amount: '0', credit_amount: '20600.00' },
    ],
  }
  return createTableMockSupabase({
    business_events: { data: null },
    company_members: { data: { company_id: COMPANY, role: 'owner' } },
    journal_entries: { data: original },
    // k3TransitionRecordsVoucher reads by company and verifikat.
    k3_transitions: (chain) =>
      recordedEntryId !== null && chain.some(({ method, args }) => method === 'eq' && args[0] === 'journal_entry_id' && args[1] === recordedEntryId)
        ? { data: { id: 'k3t-1' } }
        : { data: null },
  })
}

describe("v1 correct: the K3 transition's verifikat", () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
    vi.mocked(validateApiKey).mockResolvedValue({
      userId: USER,
      companyId: COMPANY,
      apiKeyId: 'ak_1',
      apiKeyName: 'CI key',
      scopes: ['bookkeeping:read', 'bookkeeping:write'],
      mode: 'live',
    } as never)
    mockAssertStornoTarget.mockImplementation(
      async (_s: unknown, _c: unknown, original: { entry_date: string; fiscal_period_id: string }) => ({
        date: original.entry_date,
        fiscal_period_id: original.fiscal_period_id,
        moved: false,
      }),
    )
    vi.mocked(correctEntry).mockResolvedValue({
      reversal: { id: 'storno-1', voucher_series: 'A', voucher_number: 48 },
      corrected: { id: 'correction-1', voucher_series: 'A', voucher_number: 49, entry_date: '2026-01-01' },
    } as never)
  })

  it('refuses it in its open year with 409 K3_TRANSITION_CORRECTION_OWN_FLOW, naming the verifikat, and posts nothing', async () => {
    const mock = client(ENTRY)
    state.client = mock.supabase
    const response = await call()
    const body = (await response.json()) as {
      error: { code: string; message: string; details?: { journal_entry_id?: string }; recovery_hint?: string }
    }

    expect(response.status).toBe(409)
    expect(body.error.code).toBe('K3_TRANSITION_CORRECTION_OWN_FLOW')
    expect(body.error.details?.journal_entry_id).toBe(ENTRY)
    expect(body.error.message).toMatch(/övergången till K3.*Återför det med storno/)
    expect(body.error.recovery_hint).toMatch(/gnubok_reverse_journal_entry/)
    expect(correctEntry).not.toHaveBeenCalled()
    expect(mock.findCalls('k3_transitions', 'eq')).toEqual([
      ['company_id', COMPANY],
      ['journal_entry_id', ENTRY],
    ])
  })

  it('gives a dry run the same verdict', async () => {
    state.client = client(ENTRY).supabase
    const response = await call('?dry_run=true')
    const body = (await response.json()) as { error: { code: string } }

    expect(response.status).toBe(409)
    expect(body.error.code).toBe('K3_TRANSITION_CORRECTION_OWN_FLOW')
    expect(correctEntry).not.toHaveBeenCalled()
  })

  it('lets it through to the storno service moved past a lock, without reading the transition', async () => {
    mockAssertStornoTarget.mockResolvedValue({ date: '2026-02-02', fiscal_period_id: 'fp-2026', moved: true })
    const mock = client(ENTRY)
    state.client = mock.supabase

    const dryRun = await call('?dry_run=true')
    expect(dryRun.status).toBe(200)
    expect(((await dryRun.json()) as { data: { preview: { entry_date: string } } }).data.preview.entry_date).toBe('2026-02-02')

    const response = await call()
    expect(response.status).toBe(200)
    expect(correctEntry).toHaveBeenCalledTimes(1)
    expect(mock.calls.filter((c) => c.table === 'k3_transitions')).toEqual([])
  })

  it('lets a system verifikat no transition names through', async () => {
    state.client = client('00000000-0000-4000-8000-0000000e0099').supabase
    const response = await call()

    expect(response.status).toBe(200)
    expect(correctEntry).toHaveBeenCalledTimes(1)
  })
})
