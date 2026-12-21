import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'

const { serviceRpc, logged } = vi.hoisted(() => ({ serviceRpc: vi.fn(), logged: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }))
vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: () => ({ rpc: serviceRpc }) }))
vi.mock('@/lib/logger', () => ({ createLogger: () => logged }))

import { PENDING_WINDOW_MS, hasPendingSIEBankSweep, isBankSweepDue, reopenSIEBankSweep } from '../sie-bank-sweep-pending'

const since = new Date(Date.now() - PENDING_WINDOW_MS).toISOString()
const now = new Date().toISOString()
const daysAgo = new Date(Date.now() - 3 * 86_400_000).toISOString()

beforeEach(() => {
  vi.clearAllMocks()
})

describe('isBankSweepDue', () => {
  it.each([
    ['a recent import with no receipt', { imported_at: now, bank_sweep: null }, true],
    ['a recent import whose claim runs', { imported_at: now, bank_sweep: { state: 'running', started_at: now, attempt: 1 } }, true],
    ['a recent import swept', { imported_at: now, bank_sweep: { state: 'done', attempt: 1 } }, false],
    ['an old import a bank sweep reopened', { imported_at: daysAgo, bank_sweep: { state: 'running', started_at: now, attempt: 2 } }, true],
    ['an old import whose last claim died long ago', { imported_at: daysAgo, bank_sweep: { state: 'running', started_at: daysAgo, attempt: 5 } }, false],
    ['an old import never swept', { imported_at: daysAgo, bank_sweep: null }, false],
    ['a row without an import date', { bank_sweep: null }, false],
  ])('%s: %s', (_label, row, due) => {
    expect(isBankSweepDue(row, since)).toBe(due)
  })
})

describe('hasPendingSIEBankSweep', () => {
  it('waits for a receipt a bank sweep reopened on an old import, and reads rows written within the day', async () => {
    const mock = createQueuedMockSupabase()
    mock.enqueue({ data: [{ imported_at: daysAgo, bank_sweep: { state: 'running', started_at: now, attempt: 2 } }] })

    expect(await hasPendingSIEBankSweep(mock.supabase as unknown as SupabaseClient, 'co-1')).toBe(true)
    expect((mock.findCall('sie_imports', 'gte') as [string, string])[0]).toBe('updated_at')
  })

  it('does not wait for an old import that nothing reopened', async () => {
    const mock = createQueuedMockSupabase()
    mock.enqueue({ data: [{ imported_at: daysAgo, bank_sweep: { state: 'done', attempt: 1 } }, { imported_at: daysAgo, bank_sweep: null }] })

    expect(await hasPendingSIEBankSweep(mock.supabase as unknown as SupabaseClient, 'co-1')).toBe(false)
  })
})

describe('reopenSIEBankSweep', () => {
  it('reopens the receipt of the import through the service role', async () => {
    serviceRpc.mockResolvedValue({ data: true, error: null })

    expect(await reopenSIEBankSweep('co-1', 'imp-1')).toBe(true)
    expect(serviceRpc).toHaveBeenCalledWith('reopen_sie_import_bank_sweep', { p_company_id: 'co-1', p_import_id: 'imp-1' })
  })

  it('says no without an import, and calls nothing', async () => {
    expect(await reopenSIEBankSweep('co-1', null)).toBe(false)
    expect(serviceRpc).not.toHaveBeenCalled()
  })

  it('says no when the import has no attempt left or its own sweep runs', async () => {
    serviceRpc.mockResolvedValue({ data: false, error: null })

    expect(await reopenSIEBankSweep('co-1', 'imp-1')).toBe(false)
    expect(logged.warn).not.toHaveBeenCalled()
  })

  it.each([
    ['refuses', () => serviceRpc.mockResolvedValue({ data: null, error: { message: 'permission denied' } }), 'permission denied'],
    ['throws', () => serviceRpc.mockRejectedValue(new TypeError('fetch failed')), 'fetch failed'],
  ])('never throws, and leaves a trace, when the call %s', async (_label, arrange, message) => {
    arrange()

    expect(await reopenSIEBankSweep('co-1', 'imp-1')).toBe(false)
    expect(logged.warn).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ companyId: 'co-1', importId: 'imp-1', message }))
  })
})
