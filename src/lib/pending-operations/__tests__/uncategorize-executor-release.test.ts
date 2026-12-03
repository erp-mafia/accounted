/**
 * The staged uncategorize (uncategorize_transaction) after its storno,
 * judged by the bank row. reverseEntry releases the row itself (the engine's
 * releaseBankRowsOfReversedEntry); the executor answers what the row then
 * says, so an approval never reads as refused for a storno that went through.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'
import { eventBus } from '@/lib/events'
import type { PendingOperation } from '@/types'

vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
vi.mock('@/lib/bookkeeping/engine', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/engine')>()),
  reverseEntry: vi.fn(),
  releaseBankRowsOfReversedEntry: vi.fn(),
}))

const { reverseEntry, releaseBankRowsOfReversedEntry } = await import('@/lib/bookkeeping/engine')
const { commitPendingOperation } = await import('../commit')

const COMPANY = '00000000-0000-4000-8000-00000000c001'
const USER = '00000000-0000-4000-8000-00000000a001'
const TRANSACTION = '00000000-0000-4000-8000-00000000b201'
const ENTRY = '00000000-0000-4000-8000-00000000e201'
const STORNO = '00000000-0000-4000-8000-00000000e202'
const OP = '00000000-0000-4000-8000-0000000c0201'

function setup(afterStorno: string | null, stornoAnswer: { id: string } | null = { id: STORNO }) {
  const row = { journal_entry_id: ENTRY as string | null }
  const mock = createTableMockSupabase({
    transactions: (chain) =>
      chain.some((c) => c.method === 'update') ? { data: null } : { data: { journal_entry_id: row.journal_entry_id } },
    pending_operations: { data: { id: OP, updated_at: '2026-03-20T10:00:00Z' } },
  })
  vi.mocked(reverseEntry).mockImplementation(async () => {
    row.journal_entry_id = afterStorno
    return (stornoAnswer ? { ...stornoAnswer, status: 'posted', voucher_series: 'A', voucher_number: 9 } : null) as never
  })
  vi.mocked(releaseBankRowsOfReversedEntry).mockResolvedValue(undefined)
  return { row, mock }
}

function approve(supabase: unknown) {
  const op = {
    id: OP,
    user_id: USER,
    company_id: COMPANY,
    operation_type: 'uncategorize_transaction',
    status: 'pending',
    title: 'Ångra bokföringen av en banktransaktion',
    params: { transaction_id: TRANSACTION, journal_entry_id: ENTRY },
    preview_data: {},
    result_data: null,
    actor_type: 'api_key',
    actor_id: null,
    actor_label: 'Bokföringsagent',
    risk_level: 'medium',
    created_at: '2026-03-20T09:00:00Z',
    resolved_at: null,
    updated_at: '2026-03-20T09:00:00Z',
  } as unknown as PendingOperation
  return commitPendingOperation(supabase as never, USER, COMPANY, op, { commitMethod: 'user_accept', actor: { type: 'user' } })
}

describe('staged uncategorize: the bank row after the storno', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    vi.unstubAllEnvs()
    eventBus.clear()
    vi.stubEnv('POSTING_EVENTS', '')
  })

  it('commits once the storno released the row, without writing the row itself', async () => {
    const { mock } = setup(null)

    const result = await approve(mock.supabase)

    expect(result.status).toBe('committed')
    expect(result.data).toEqual({ transaction_id: TRANSACTION, reversed_journal_entry_id: ENTRY })
    expect(mock.payloads('transactions', 'update')).toEqual([])
    expect(releaseBankRowsOfReversedEntry).not.toHaveBeenCalled()
  })

  it('lands as failed_partial, naming the storno, when the row is still on the reversed verifikat', async () => {
    const { mock } = setup(ENTRY)

    const result = await approve(mock.supabase)

    expect(releaseBankRowsOfReversedEntry).toHaveBeenCalledWith(mock.supabase, COMPANY, ENTRY)
    expect(result.status).toBe('failed')
    expect(result.operation_status).toBe('failed_partial')
    expect(result.error).toBe('Verifikationen är makulerad, men transaktionen kom inte tillbaka till Att bokföra. Kontakta supporten.')
    expect(result.data).toEqual({ posted_ids: { journal_entry_id: STORNO } })
    expect(mock.payloads('transactions', 'update')).toEqual([])
  })

  it('commits when the engine answers the posted storno from an empty last read', async () => {
    const { mock } = setup(null, null)

    const result = await approve(mock.supabase)

    expect(result.status).toBe('committed')
    expect(result.data).toEqual({ transaction_id: TRANSACTION, reversed_journal_entry_id: ENTRY })
  })

  it('names the reversed verifikat in failed_partial when the storno itself was not read back', async () => {
    const { mock } = setup(ENTRY, null)

    const result = await approve(mock.supabase)

    expect(result.operation_status).toBe('failed_partial')
    expect(result.data).toEqual({ posted_ids: { reversed_journal_entry_id: ENTRY } })
  })
})
