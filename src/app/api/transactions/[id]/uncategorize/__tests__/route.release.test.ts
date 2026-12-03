import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { createMockRequest, createMockRouteParams, createTableMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events'

/**
 * What the uncategorize door answers after its storno, judged by the bank
 * row. reverseEntry releases every bank row the reversed verifikat anchored
 * (the engine's releaseBankRowsOfReversedEntry). The door answers what the
 * row then says and does not write the row itself: its own reset could
 * answer a failure for a storno that had gone through, and nulled the
 * pointer by row id whatever verifikat it named by then.
 */

const state = vi.hoisted(() => ({ client: null as unknown }))

vi.mock('@/lib/auth/require-auth', () => ({
  requireAuth: vi.fn(async () => ({ user: { id: 'user-1' }, supabase: state.client, error: null })),
}))
vi.mock('@/lib/company/context', () => ({
  getActiveCompanyId: vi.fn().mockResolvedValue('company-1'),
}))
vi.mock('@/lib/auth/require-write', () => ({
  requireWritePermission: vi.fn().mockResolvedValue({ ok: true }),
}))
vi.mock('@/lib/bookkeeping/engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/engine')>()),
  reverseEntry: vi.fn(),
  releaseBankRowsOfReversedEntry: vi.fn(),
}))

const { reverseEntry, releaseBankRowsOfReversedEntry } = await import('@/lib/bookkeeping/engine')
const { POST } = await import('../route')

interface Setup {
  /** What reverseEntry leaves on the row: null (released) or a verifikat id. */
  afterStorno: string | null
  /** Whether the second release clears a row still on the reversed verifikat. */
  retryReleases?: boolean
  /** Whether a door's own write to the row fails (the old reset). */
  rowWriteFails?: boolean
}

function setup({ afterStorno, retryReleases = false, rowWriteFails = false }: Setup) {
  const row = { journal_entry_id: 'je-1' as string | null }
  const mock = createTableMockSupabase({
    transactions: (chain) => {
      if (chain.some((c) => c.method === 'update')) {
        if (rowWriteFails) return { error: { message: 'canceling statement due to statement timeout', code: '57014' } }
        row.journal_entry_id = null
        return { data: null }
      }
      return { data: { id: 'tx-1', journal_entry_id: row.journal_entry_id } }
    },
    journal_entries: { data: { id: 'je-1', status: 'posted' } },
  })
  state.client = mock.supabase
  vi.mocked(reverseEntry).mockImplementation(async () => {
    row.journal_entry_id = afterStorno
    return { id: 'storno-1', status: 'posted' } as never
  })
  vi.mocked(releaseBankRowsOfReversedEntry).mockImplementation(async () => {
    if (retryReleases && row.journal_entry_id === 'je-1') row.journal_entry_id = null
  })
  return { row, mock }
}

function uncategorize() {
  return POST(createMockRequest('/api/transactions/tx-1/uncategorize', { method: 'POST' }), createMockRouteParams({ id: 'tx-1' }))
}

describe('POST /api/transactions/[id]/uncategorize: the bank row after the storno', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    eventBus.clear()
    vi.stubEnv('POSTING_EVENTS', '')
    vi.spyOn(console, 'error').mockImplementation(() => {})
  })

  afterEach(() => {
    vi.unstubAllEnvs()
    vi.restoreAllMocks()
  })

  it('answers success for a storno that released the row, and writes the row no more', async () => {
    const { mock } = setup({ afterStorno: null, rowWriteFails: true })

    const res = await uncategorize()

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ success: true })
    expect(reverseEntry).toHaveBeenCalledWith(mock.supabase, 'company-1', 'user-1', 'je-1')
    expect(mock.payloads('transactions', 'update')).toEqual([])
    expect(releaseBankRowsOfReversedEntry).not.toHaveBeenCalled()
  })

  it('leaves a row that points at another verifikat by now where it is', async () => {
    const { row, mock } = setup({ afterStorno: 'je-2' })

    const res = await uncategorize()

    expect(res.status).toBe(200)
    expect(row.journal_entry_id).toBe('je-2')
    expect(mock.payloads('transactions', 'update')).toEqual([])
  })

  it('gives a row the storno could not release the engine\'s release once more', async () => {
    const { row, mock } = setup({ afterStorno: 'je-1', retryReleases: true })

    const res = await uncategorize()

    expect(res.status).toBe(200)
    expect(row.journal_entry_id).toBeNull()
    expect(releaseBankRowsOfReversedEntry).toHaveBeenCalledWith(mock.supabase, 'company-1', 'je-1')
    expect(mock.payloads('transactions', 'update')).toEqual([])
  })

  it('says the verifikat is reversed, and logs it, when the row is still on it', async () => {
    const { row } = setup({ afterStorno: 'je-1', rowWriteFails: true })

    const res = await uncategorize()
    const body = (await res.json()) as { error: { code: string; message: string } }

    expect(res.status).toBe(500)
    expect(body.error.code).toBe('INTERNAL_ERROR')
    expect(body.error.message).toBe('Verifikationen är makulerad, men transaktionen kom inte tillbaka till Att bokföra. Kontakta supporten.')
    expect(row.journal_entry_id).toBe('je-1')
    const logged = vi.mocked(console.error).mock.calls.map((args) => args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
    expect(logged.some((line) => line.includes('tx-1') && line.includes('je-1'))).toBe(true)
  })
})
