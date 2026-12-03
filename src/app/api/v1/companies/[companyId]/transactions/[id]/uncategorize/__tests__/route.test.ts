/**
 * POST /api/v1/companies/{companyId}/transactions/{id}/uncategorize after its
 * storno, judged by the bank row. reverseEntry releases the row itself (the
 * engine's releaseBankRowsOfReversedEntry); the door answers what the row
 * then says and does not write the row itself.
 */
import { beforeAll, beforeEach, afterEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events'

const state = vi.hoisted(() => ({ client: null as unknown }))

beforeAll(() => {
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn(() => state.client) }
})
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})
vi.mock('@/lib/bookkeeping/engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/engine')>()),
  reverseEntry: vi.fn(),
  releaseBankRowsOfReversedEntry: vi.fn(),
}))

const { validateApiKey } = await import('@/lib/auth/api-keys')
const { reverseEntry, releaseBankRowsOfReversedEntry } = await import('@/lib/bookkeeping/engine')
const { POST } = await import('../route')

const COMPANY = '00000000-0000-4000-8000-00000000c001'
const USER = '00000000-0000-4000-8000-00000000a001'
const TRANSACTION = '00000000-0000-4000-8000-0000000a0001'
const ENTRY = '00000000-0000-4000-8000-0000000e0001'

let idempotency = 0

function setup(row: { id: string; journal_entry_id: string | null } | null, afterStorno: string | null) {
  const current = row ? { ...row } : null
  const mock = createTableMockSupabase({
    company_members: { data: { company_id: COMPANY, role: 'owner' } },
    // A fresh object per read, as PostgREST answers.
    transactions: (chain) =>
      chain.some((c) => c.method === 'update') ? { data: null } : { data: current ? { ...current } : null },
    journal_entries: { data: { id: ENTRY, status: 'posted' } },
  })
  state.client = mock.supabase
  vi.mocked(reverseEntry).mockImplementation(async () => {
    if (current) current.journal_entry_id = afterStorno
    return { id: 'storno-1', status: 'posted' } as never
  })
  vi.mocked(releaseBankRowsOfReversedEntry).mockResolvedValue(undefined)
  return { mock }
}

function uncategorize(id = TRANSACTION) {
  return POST(
    new Request(`https://x.test/api/v1/companies/${COMPANY}/transactions/${id}/uncategorize`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-fixture-not-a-real-key',
        'Idempotency-Key': `uncategorize-release-${++idempotency}-${Date.now()}`,
      },
    }),
    { params: Promise.resolve({ companyId: COMPANY, id }) },
  )
}

describe('POST /api/v1/.../transactions/{id}/uncategorize', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
    vi.stubEnv('POSTING_EVENTS', '')
    vi.spyOn(console, 'error').mockImplementation(() => {})
    vi.mocked(validateApiKey).mockResolvedValue({
      userId: USER,
      companyId: COMPANY,
      apiKeyId: 'ak_1',
      apiKeyName: 'CI key',
      scopes: ['transactions:write'],
      mode: 'live',
    } as never)
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('answers 400 for an id that is not a uuid, before anything is read', async () => {
    const { mock } = setup({ id: TRANSACTION, journal_entry_id: ENTRY }, null)

    const res = await uncategorize('not-a-uuid')

    expect(res.status).toBe(400)
    expect(mock.tables()).not.toContain('transactions')
    expect(reverseEntry).not.toHaveBeenCalled()
  })

  it('answers 404 for a transaction the company does not have', async () => {
    setup(null, null)

    const res = await uncategorize()

    expect(res.status).toBe(404)
    expect(reverseEntry).not.toHaveBeenCalled()
  })

  it('answers success for a storno that released the row, and writes the row no more', async () => {
    const { mock } = setup({ id: TRANSACTION, journal_entry_id: ENTRY }, null)

    const res = await uncategorize()
    const body = (await res.json()) as { data: unknown }

    expect(res.status).toBe(200)
    expect(body.data).toEqual({ success: true, reversed_journal_entry_id: ENTRY })
    expect(mock.payloads('transactions', 'update')).toEqual([])
    expect(releaseBankRowsOfReversedEntry).not.toHaveBeenCalled()
  })

  it('says the voucher is reversed when the row did not come back, after one more release', async () => {
    const { mock } = setup({ id: TRANSACTION, journal_entry_id: ENTRY }, ENTRY)

    const res = await uncategorize()
    const body = (await res.json()) as { error: { code: string; message: string; message_en: string } }

    expect(res.status).toBe(500)
    expect(body.error.code).toBe('INTERNAL_ERROR')
    expect(body.error.message).toBe('Verifikationen är makulerad, men transaktionen kom inte tillbaka till Att bokföra. Kontakta supporten.')
    expect(body.error.message_en).toBe('The voucher is reversed, but the transaction did not return to Att bokföra. Contact support.')
    expect(releaseBankRowsOfReversedEntry).toHaveBeenCalledWith(mock.supabase, COMPANY, ENTRY)
    expect(mock.payloads('transactions', 'update')).toEqual([])
  })
})
