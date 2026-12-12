import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'

const { runReconciliation } = vi.hoisted(() => ({ runReconciliation: vi.fn() }))
vi.mock('@/lib/reconciliation/bank-reconciliation', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reconciliation/bank-reconciliation')>()),
  runReconciliation,
}))
const { warn } = vi.hoisted(() => ({ warn: vi.fn() }))
vi.mock('@/lib/logger', () => ({ createLogger: () => ({ warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() }) }))

import { proposeMatchForRow } from '../propose-match'

const COMPANY = 'company-1'
const row = (extra: Record<string, unknown> = {}) => ({
  id: 'tx-1', date: '2026-11-23', currency: 'SEK', cash_account_id: 'acct-1', journal_entry_id: null,
  is_ignored: false, potential_journal_entry_id: null, ...extra,
})
const match = { transaction: { id: 'tx-1' }, glLine: { journal_entry_id: 'je-1' }, method: 'auto_reference', confidence: 0.9 }

describe('proposeMatchForRow', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    runReconciliation.mockResolvedValue({ matches: [match] })
  })

  it('reads across the reference window, so a reference match weeks away is proposed', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: row() })
    enqueue({ data: { id: 'acct-1', ledger_account: '1930', currency: 'SEK', is_primary: false } })
    enqueue({ data: [{ id: 'tx-1' }] })
    await expect(proposeMatchForRow(supabase as unknown as SupabaseClient, COMPANY, 'user-1', 'tx-1')).resolves.toBe('je-1')
    expect(runReconciliation).toHaveBeenCalledWith(expect.anything(), COMPANY, 'user-1', expect.objectContaining({
      dryRun: true, cashAccountId: 'acct-1', accountNumber: '1930', includeUnassigned: false, dateFrom: '2026-08-25', dateTo: '2027-02-21',
    }))
  })

  it('matches a row on no account on the primary account, which claims unassigned rows', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: row({ cash_account_id: null }) })
    enqueue({ data: { id: 'acct-primary', ledger_account: '1930', currency: 'SEK', is_primary: true } })
    enqueue({ data: [{ id: 'tx-1' }] })
    await expect(proposeMatchForRow(supabase as unknown as SupabaseClient, COMPANY, 'user-1', 'tx-1')).resolves.toBe('je-1')
    expect(runReconciliation).toHaveBeenCalledWith(expect.anything(), COMPANY, 'user-1', expect.objectContaining({ cashAccountId: 'acct-primary', includeUnassigned: true }))
  })

  it('uses the settlement account for a company with no bank account', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: row({ cash_account_id: null }) })
    enqueue({ data: null })
    enqueue({ data: null, count: 0 })
    enqueue({ data: [{ id: 'tx-1' }] })
    await expect(proposeMatchForRow(supabase as unknown as SupabaseClient, COMPANY, 'user-1', 'tx-1')).resolves.toBe('je-1')
    expect(runReconciliation).toHaveBeenCalledWith(expect.anything(), COMPANY, 'user-1', expect.objectContaining({ cashAccountId: undefined, includeUnassigned: true, accountNumber: '1930' }))
  })

  it.each([
    ['the row read', [{ error: { message: 'boom' } }]],
    ['the account read', [{ data: row() }, { error: { message: 'boom' } }]],
    ['the suggestion write', [{ data: row() }, { data: { id: 'acct-1', ledger_account: '1930', currency: 'SEK', is_primary: false } }, { error: { message: 'boom' } }]],
  ])('logs a failed %s and proposes nothing', async (_name, results) => {
    const { supabase, enqueueMany } = createQueuedMockSupabase()
    enqueueMany(results)
    await expect(proposeMatchForRow(supabase as unknown as SupabaseClient, COMPANY, 'user-1', 'tx-1')).resolves.toBeNull()
    expect(warn).toHaveBeenCalledWith('Match proposal for a restored bank row failed', expect.objectContaining({ transactionId: 'tx-1' }))
  })
})
