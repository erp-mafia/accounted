import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase } from '@/tests/helpers'

const { sweep, logError, moveToBooks } = vi.hoisted(() => ({ sweep: vi.fn(), logError: vi.fn(), moveToBooks: vi.fn() }))
vi.mock('@/lib/bank-sync/ledger-from-books', () => ({ moveBankAccountsToBooksLedgers: moveToBooks }))
vi.mock('@/lib/reconciliation/unattended-sweep', async (load) => ({
  ...(await load<typeof import('@/lib/reconciliation/unattended-sweep')>()),
  runUnattendedReconciliationSweep: sweep,
}))
vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: vi.fn() }))
vi.mock('@/lib/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/logger')>()
  return {
    ...actual,
    createLogger: (module: string, base?: Parameters<typeof actual.createLogger>[1]) => ({
      ...actual.createLogger(module, base),
      error: logError,
    }),
  }
})

import {
  runPendingSIEBankSweeps,
  SIE_BANK_SWEEP_MAX_ATTEMPTS,
  sweepBankRowsAfterSIEImport,
  type SIEBankSweepJob,
} from '../sie-post-import-sweep'

const COMPANY = '11111111-1111-4111-8111-111111111111'
const IMPORT = '22222222-2222-4222-8222-222222222222'
const OWNER = '33333333-3333-4333-8333-333333333333'
const ACTOR = '44444444-4444-4444-8444-444444444444'

function job(overrides: Partial<SIEBankSweepJob> = {}): SIEBankSweepJob {
  return {
    id: IMPORT,
    company_id: COMPANY,
    user_id: OWNER,
    execution_actor_id: ACTOR,
    job_state: 'completed',
    job_kind: 'import',
    manifest: {},
    fiscal_year_start: '2026-01-01',
    fiscal_year_end: '2026-12-31',
    imported_at: new Date().toISOString(),
    ...overrides,
  }
}

const sweepResult = {
  accounts: [],
  applied: 3,
  errors: 0,
  skippedBelowThreshold: 1,
  suggested: 1,
  unmatched: 2,
}

describe('sweepBankRowsAfterSIEImport', () => {
  let mock: ReturnType<typeof createQueuedMockSupabase>
  let supabase: SupabaseClient

  beforeEach(() => {
    vi.clearAllMocks()
    delete process.env.SIE_IMPORT_WORKER_PAUSED
    mock = createQueuedMockSupabase()
    supabase = mock.supabase as unknown as SupabaseClient
    sweep.mockResolvedValue(sweepResult)
    moveToBooks.mockResolvedValue({ moves: [], stopped: false })
  })

  it('claims, runs the matcher over the fiscal year as the executing user, and records the receipt', async () => {
    mock.enqueueMany([
      { data: true }, // claim_sie_import_bank_sweep
      { count: 7 }, // unlinked bank rows in the year
      { data: true }, // record_sie_import_bank_sweep
    ])

    const receipt = await sweepBankRowsAfterSIEImport(supabase, job())

    expect(mock.supabase.rpc).toHaveBeenNthCalledWith(1, 'claim_sie_import_bank_sweep', {
      p_company_id: COMPANY,
      p_import_id: IMPORT,
    })
    expect(sweep).toHaveBeenCalledWith(supabase, COMPANY, ACTOR, {
      dateFrom: '2026-01-01',
      dateTo: '2026-12-31',
    })
    expect(receipt).toMatchObject({
      auto_linked: 3,
      suggested: 1,
      unmatched: 2,
      errors: 0,
      date_from: '2026-01-01',
      date_to: '2026-12-31',
    })
    expect(mock.supabase.rpc).toHaveBeenNthCalledWith(2, 'record_sie_import_bank_sweep', {
      p_company_id: COMPANY,
      p_import_id: IMPORT,
      p_summary: receipt,
    })
  })

  it('sweeps after a mailed SIE file only the accounts and days its verifikat book, and moves no bank account', async () => {
    // A register mails its days (lib/import/sie-mail-proposal.ts): no
    // migration, so neither the whole year nor the books' ledger accounts,
    // but a bank row one of its verifikat books is linked, not booked again.
    mock.enqueueMany([
      { data: true }, // claim_sie_import_bank_sweep
      { data: [{ id: 'k1', entry_date: '2026-03-02' }, { id: 'k2', entry_date: '2026-03-04' }] }, // its posted verifikat
      { data: [
        { id: 'l1', journal_entry_id: 'k1', account_number: '1580' },
        { id: 'l2', journal_entry_id: 'k1', account_number: '3001' },
        { id: 'l3', journal_entry_id: 'k2', account_number: '1930' },
      ] }, // their lines
      { data: true }, // record_sie_import_bank_sweep
    ])

    const receipt = await sweepBankRowsAfterSIEImport(supabase, job({ mailed_file: true }))

    expect(moveToBooks).not.toHaveBeenCalled()
    expect(mock.findCalls('journal_entries', 'eq')).toEqual(expect.arrayContaining([
      ['company_id', COMPANY], ['import_batch_id', IMPORT], ['status', 'posted'],
    ]))
    expect(sweep).toHaveBeenCalledWith(supabase, COMPANY, ACTOR, {
      dateFrom: '2026-03-02',
      dateTo: '2026-03-04',
      ledgerAccounts: ['1580', '3001', '1930'],
    })
    expect(receipt).toMatchObject({ auto_linked: 3, date_from: '2026-03-02', date_to: '2026-03-04' })
  })

  it('runs no matcher after a mailed SIE file whose import posted nothing', async () => {
    mock.enqueueMany([{ data: true }, { data: [] }, { data: true }])

    const receipt = await sweepBankRowsAfterSIEImport(supabase, job({ mailed_file: true }))

    expect(sweep).not.toHaveBeenCalled()
    expect(receipt).toMatchObject({ skipped: 'no_verifikat', auto_linked: 0 })
  })

  it('first moves a bank account the imported books keep on another ledger account, then sweeps the whole history', async () => {
    mock.enqueueMany([{ data: true }, { count: 300 }, { data: true }])
    moveToBooks.mockResolvedValue({ moves: [
      { cashAccountId: 'ca-busy', from: '1931', to: '1930' },
      { cashAccountId: 'ca-savings', from: '1930', to: '1931' },
    ], stopped: false })

    const receipt = await sweepBankRowsAfterSIEImport(supabase, job())

    expect(moveToBooks).toHaveBeenCalledWith(supabase, { companyId: COMPANY, userId: ACTOR })
    // The moved accounts' rows of other years were swept on the wrong ledger account too.
    expect(sweep).toHaveBeenCalledWith(supabase, COMPANY, ACTOR, {})
    expect(receipt).toMatchObject({ auto_linked: 3, suggested: 1, date_from: null, date_to: null })
  })

  it('reads nothing about the ledger accounts when the year holds no unlinked bank rows', async () => {
    mock.enqueueMany([{ data: true }, { count: 0 }, { data: true }])

    await sweepBankRowsAfterSIEImport(supabase, job())

    expect(moveToBooks).not.toHaveBeenCalled()
  })

  it('counts only rows the matcher would consider: open work dated in the year', async () => {
    mock.enqueueMany([{ data: true }, { count: 1 }, { data: true }])

    await sweepBankRowsAfterSIEImport(supabase, job())

    expect(mock.findCall('open_bank_rows', 'select')).toEqual(['id', { count: 'exact', head: true }])
    expect(mock.findCalls('open_bank_rows', 'eq')).toEqual([['company_id', COMPANY]])
    expect(mock.findCall('open_bank_rows', 'gte')).toEqual(['date', '2026-01-01'])
    expect(mock.findCall('open_bank_rows', 'lte')).toEqual(['date', '2026-12-31'])
  })

  it('skips the matcher, and still records a receipt, when the year holds no unlinked bank rows', async () => {
    mock.enqueueMany([{ data: true }, { count: 0 }, { data: true }])

    const receipt = await sweepBankRowsAfterSIEImport(supabase, job())

    expect(sweep).not.toHaveBeenCalled()
    expect(receipt).toMatchObject({ skipped: 'no_unlinked_bank_rows', auto_linked: 0, suggested: 0 })
    expect(mock.supabase.rpc).toHaveBeenLastCalledWith(
      'record_sie_import_bank_sweep',
      expect.objectContaining({ p_summary: receipt }),
    )
  })

  it('falls back to the import user and to the sealed manifest year', async () => {
    mock.enqueueMany([{ data: true }, { count: 2 }, { data: true }])

    await sweepBankRowsAfterSIEImport(
      supabase,
      job({
        execution_actor_id: null,
        fiscal_year_start: null,
        fiscal_year_end: null,
        manifest: { input: { fiscalYear: { start: '2025-07-01', end: '2026-06-30' } } },
      }),
    )

    expect(sweep).toHaveBeenCalledWith(supabase, COMPANY, OWNER, {
      dateFrom: '2025-07-01',
      dateTo: '2026-06-30',
    })
  })

  it('does nothing when another caller holds the claim', async () => {
    mock.enqueue({ data: false })

    expect(await sweepBankRowsAfterSIEImport(supabase, job())).toBeNull()

    expect(mock.supabase.rpc).toHaveBeenCalledTimes(1)
    expect(mock.supabase.from).not.toHaveBeenCalled()
    expect(sweep).not.toHaveBeenCalled()
  })

  it.each([
    ['an import that is not completed', { job_state: 'undone' as const }],
    ['a duplicate-repair job', { job_kind: 'duplicate_repair' as const }],
  ])('never touches the database for %s', async (_label, overrides) => {
    expect(await sweepBankRowsAfterSIEImport(supabase, job(overrides))).toBeNull()
    expect(mock.supabase.rpc).not.toHaveBeenCalled()
  })

  it('reports a matcher failure as an error and leaves the claim for the cron to retry', async () => {
    mock.enqueueMany([{ data: true }, { count: 4 }])
    const failure = new Error('Kunde inte hämta kassakonton för avstämningssvepet')
    sweep.mockRejectedValue(failure)

    await expect(sweepBankRowsAfterSIEImport(supabase, job())).resolves.toBeNull()

    // No receipt: state stays "running", which goes stale and is retried.
    expect(mock.supabase.rpc).toHaveBeenCalledTimes(1)
    expect(logError).toHaveBeenCalledWith('post-import bank sweep failed; the import itself is unaffected', failure, {
      alert: true,
      companyId: COMPANY,
      importId: IMPORT,
      claimed: true,
      attempt: 1,
      retried: true,
    })
  })

  it.each([
    ['the year', {}, [{ data: true }, { count: 4 }]],
    ['a mailed file', { mailed_file: true }, [
      { data: true },
      { data: [{ id: 'k1', entry_date: '2026-03-02' }] },
      { data: [{ id: 'l1', journal_entry_id: 'k1', account_number: '1930' }] },
    ]],
  ])('records no finished receipt when the matcher never saw an account of %s, so the cron sweeps again', async (_label, overrides, reads) => {
    // The sweep goes on past an account whose run threw: it reports it, and does not throw.
    mock.enqueueMany(reads)
    sweep.mockResolvedValue({ ...sweepResult, errors: 1, failedAccounts: 1 })

    await expect(sweepBankRowsAfterSIEImport(supabase, job(overrides))).resolves.toBeNull()

    expect(mock.supabase.rpc).toHaveBeenCalledTimes(1)
    expect(mock.supabase.rpc).not.toHaveBeenCalledWith('record_sie_import_bank_sweep', expect.anything())
    expect(logError).toHaveBeenCalledWith(expect.any(String), expect.any(Error),
      expect.objectContaining({ alert: true, claimed: true, attempt: 1, retried: true }))
  })

  it('covers the whole history on a retry, also with no open row in the year: the failed attempt may have moved an account', async () => {
    mock.enqueueMany([{ data: true }, { count: 0 }, { data: true }])

    const receipt = await sweepBankRowsAfterSIEImport(supabase, job({ bank_sweep: { state: 'running', attempt: 1 } }))

    expect(sweep).toHaveBeenCalledWith(supabase, COMPANY, ACTOR, { skipRejectedPairs: true })
    expect(receipt).toMatchObject({ auto_linked: 3, date_from: null, date_to: null })
  })

  it('records the last attempt with its errors, and says so, when an account still fails', async () => {
    mock.enqueueMany([{ data: true }, { count: 4 }, { data: true }])
    sweep.mockResolvedValue({ ...sweepResult, errors: 1, failedAccounts: 1 })

    const receipt = await sweepBankRowsAfterSIEImport(
      supabase,
      job({ bank_sweep: { state: 'running', attempt: SIE_BANK_SWEEP_MAX_ATTEMPTS - 1 } }),
    )

    expect(receipt).toMatchObject({ auto_linked: 3, errors: 1 })
    expect(mock.supabase.rpc).toHaveBeenLastCalledWith('record_sie_import_bank_sweep', expect.objectContaining({ p_summary: receipt }))
    expect(logError).toHaveBeenCalledWith(expect.any(String), expect.any(Error),
      expect.objectContaining({ alert: true, importId: IMPORT, attempt: SIE_BANK_SWEEP_MAX_ATTEMPTS }))
  })

  it('records no finished receipt when a link the matcher chose was refused, so the cron sweeps again', async () => {
    // The run goes on past a row whose link write was refused: it only counts it.
    mock.enqueueMany([{ data: true }, { count: 4 }])
    sweep.mockResolvedValue({ ...sweepResult, errors: 1, failedAccounts: 0 })

    await expect(sweepBankRowsAfterSIEImport(supabase, job())).resolves.toBeNull()

    expect(mock.supabase.rpc).not.toHaveBeenCalledWith('record_sie_import_bank_sweep', expect.anything())
    expect(logError).toHaveBeenCalledWith(expect.any(String), expect.any(Error),
      expect.objectContaining({ alert: true, claimed: true, attempt: 1, retried: true }))
  })

  it('records no finished receipt when moving a bank account onto the books\' ledger account stopped, so the cron sweeps again', async () => {
    // The move never throws: it stops on a failed read and the sweep then
    // reads the account on the ledger account the books do not use.
    const actual = await vi.importActual<typeof import('@/lib/bank-sync/ledger-from-books')>('@/lib/bank-sync/ledger-from-books')
    moveToBooks.mockImplementation(actual.moveBankAccountsToBooksLedgers)
    mock.enqueueMany([{ data: true }, { count: 4 }, { error: { message: 'statement timeout' } }])

    await expect(sweepBankRowsAfterSIEImport(supabase, job())).resolves.toBeNull()

    expect(mock.supabase.rpc).not.toHaveBeenCalledWith('record_sie_import_bank_sweep', expect.anything())
  })

  it('says so when the failed attempt was the last the claim grants', async () => {
    mock.enqueueMany([{ data: true }, { count: 4 }])
    sweep.mockRejectedValue(new Error('statement timeout'))

    await sweepBankRowsAfterSIEImport(supabase, job({ bank_sweep: { state: 'running', attempt: SIE_BANK_SWEEP_MAX_ATTEMPTS - 1 } }))

    expect(logError).toHaveBeenCalledWith(expect.any(String), expect.any(Error),
      expect.objectContaining({ claimed: true, attempt: SIE_BANK_SWEEP_MAX_ATTEMPTS, retried: false }))
  })

  it('swallows a failed claim, a failed count and a client that throws', async () => {
    mock.enqueue({ error: { message: 'permission denied' } })
    await expect(sweepBankRowsAfterSIEImport(supabase, job())).resolves.toBeNull()
    // The claim itself failed: no attempt was spent, the next caller claims.
    expect(logError).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ message: 'permission denied' }),
      expect.objectContaining({ claimed: false, attempt: null, retried: true }))

    mock.reset()
    mock.enqueueMany([{ data: true }, { error: { message: 'statement timeout' } }])
    await expect(sweepBankRowsAfterSIEImport(supabase, job())).resolves.toBeNull()
    expect(sweep).not.toHaveBeenCalled()

    const broken = {
      rpc: vi.fn().mockRejectedValue(new TypeError('fetch failed')),
    } as unknown as SupabaseClient
    await expect(sweepBankRowsAfterSIEImport(broken, job())).resolves.toBeNull()
  })

  it('still returns the receipt when only the recording fails', async () => {
    mock.enqueueMany([{ data: true }, { count: 3 }, { error: { message: 'connection reset' } }])

    expect(await sweepBankRowsAfterSIEImport(supabase, job())).toMatchObject({ auto_linked: 3 })
  })
})

describe('runPendingSIEBankSweeps', () => {
  let mock: ReturnType<typeof createQueuedMockSupabase>
  let supabase: SupabaseClient

  beforeEach(() => {
    vi.clearAllMocks()
    delete process.env.SIE_IMPORT_WORKER_PAUSED
    mock = createQueuedMockSupabase()
    supabase = mock.supabase as unknown as SupabaseClient
    sweep.mockResolvedValue(sweepResult)
  })

  it('nominates recent completed imports with no finished receipt and lets the claim decide', async () => {
    const done = { ...job({ id: '66666666-6666-4666-8666-666666666666' }), bank_sweep: { state: 'done' } }
    const unswept = { ...job(), bank_sweep: null }
    const stale = { ...job({ id: '55555555-5555-4555-8555-555555555555' }), bank_sweep: { state: 'running' } }
    mock.enqueueMany([
      { data: [done, unswept, stale] },
      { data: true }, // unswept: claimed
      { count: 0 },
      { data: true },
      { data: false }, // running: the claim RPC says it is not stale yet
    ])

    const result = await runPendingSIEBankSweeps({ supabase })

    expect(result).toEqual({ considered: 2, swept: 1 })
    expect(mock.supabase.rpc).not.toHaveBeenCalledWith(
      'claim_sie_import_bank_sweep',
      expect.objectContaining({ p_import_id: done.id }),
    )
    expect(mock.findCalls('sie_imports', 'eq')).toEqual([
      ['job_state', 'completed'],
      ['job_kind', 'import'],
    ])
    // The every-minute listing never carries the manifest (O10).
    const [columns] = mock.findCall('sie_imports', 'select') as [string]
    expect(columns.split(',').map((column) => column.trim())).toEqual([
      'id', 'company_id', 'user_id', 'execution_actor_id', 'job_state', 'job_kind', 'mailed_file',
      'fiscal_year_start', 'fiscal_year_end', 'imported_at', 'bank_sweep',
    ])
    expect(mock.findCalls('sie_imports', 'select')).toHaveLength(1)
    const since = mock.findCall('sie_imports', 'gte') as [string, string]
    // Every import and every claim or reopen of a receipt writes its row.
    expect(since[0]).toBe('updated_at')
    const ageMs = Date.now() - new Date(since[1]).getTime()
    expect(ageMs).toBeGreaterThan(23.9 * 3_600_000)
    expect(ageMs).toBeLessThan(24.1 * 3_600_000)
  })

  it('nominates an import of any age whose receipt a bank sweep reopened, and no other old one', async () => {
    const daysAgo = new Date(Date.now() - 3 * 86_400_000).toISOString()
    const reopened = { ...job({ imported_at: daysAgo }), bank_sweep: { state: 'running', started_at: new Date().toISOString(), attempt: 1 } }
    const old = { ...job({ id: '66666666-6666-4666-8666-666666666666', imported_at: daysAgo }), bank_sweep: { state: 'running', started_at: daysAgo, attempt: 5 } }
    mock.enqueueMany([{ data: [old, reopened] }, { data: true }, { count: 0 }, { data: true }])

    const result = await runPendingSIEBankSweeps({ supabase })

    expect(result).toEqual({ considered: 1, swept: 1 })
    expect(mock.supabase.rpc).toHaveBeenNthCalledWith(1, 'claim_sie_import_bank_sweep', { p_company_id: COMPANY, p_import_id: IMPORT })
    // Claimed as the second attempt: a retry, over the whole history.
    expect(sweep).toHaveBeenCalledWith(supabase, COMPANY, ACTOR, { skipRejectedPairs: true })
  })

  it('sweeps an import never tried before those that keep failing, so they cannot take every slot', async () => {
    const failing = Array.from({ length: 10 }, (_, i) => ({
      ...job({ id: `77777777-7777-4777-8777-77777777777${i}` }),
      bank_sweep: { state: 'running', attempt: SIE_BANK_SWEEP_MAX_ATTEMPTS },
    }))
    mock.enqueueMany([{ data: [...failing, { ...job(), bank_sweep: null }] }, { data: true }, { count: 0 }, { data: true }])

    await runPendingSIEBankSweeps({ supabase })

    expect(mock.supabase.rpc).toHaveBeenNthCalledWith(1, 'claim_sie_import_bank_sweep', { p_company_id: COMPANY, p_import_id: IMPORT })
  })

  it('reads the manifest only for a pending row without fiscal-year columns, and sweeps its sealed year', async () => {
    const done = { ...job({ id: '66666666-6666-4666-8666-666666666666' }), bank_sweep: { state: 'done' } }
    const legacy = { ...job({ fiscal_year_start: null, fiscal_year_end: null }), bank_sweep: null }
    delete (legacy as Partial<SIEBankSweepJob>).manifest
    mock.enqueueMany([
      { data: [done, legacy] },
      { data: { manifest: { input: { fiscalYear: { start: '2025-07-01', end: '2026-06-30' } } } } },
      { data: true }, // claimed
      { count: 4 },
      { data: true },
    ])

    const result = await runPendingSIEBankSweeps({ supabase })

    expect(result).toEqual({ considered: 1, swept: 1 })
    expect(mock.findCalls('sie_imports', 'select')).toEqual([
      [expect.not.stringContaining('manifest')],
      ['manifest'],
    ])
    expect(mock.findCalls('sie_imports', 'eq')).toContainEqual(['id', IMPORT])
    expect(sweep).toHaveBeenCalledWith(supabase, COMPANY, ACTOR, { dateFrom: '2025-07-01', dateTo: '2026-06-30' })
  })

  it('leaves a row whose manifest cannot be read for the next run and goes on with the rest', async () => {
    const legacy = { ...job({ fiscal_year_start: null, fiscal_year_end: null }), bank_sweep: null }
    const unswept = { ...job({ id: '55555555-5555-4555-8555-555555555555' }), bank_sweep: null }
    mock.enqueueMany([
      { data: [legacy, unswept] },
      { error: { message: 'statement timeout' } },
      { data: true }, // unswept: claimed
      { count: 0 },
      { data: true },
    ])

    const result = await runPendingSIEBankSweeps({ supabase })

    expect(result).toEqual({ considered: 2, swept: 1 })
    expect(mock.supabase.rpc).not.toHaveBeenCalledWith(
      'claim_sie_import_bank_sweep',
      expect.objectContaining({ p_import_id: IMPORT }),
    )
  })

  it('honours the worker pause switch', async () => {
    process.env.SIE_IMPORT_WORKER_PAUSED = 'true'

    expect(await runPendingSIEBankSweeps({ supabase })).toEqual({ considered: 0, swept: 0 })
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('never throws when the listing fails', async () => {
    mock.enqueue({ error: { message: 'boom' } })

    await expect(runPendingSIEBankSweeps({ supabase })).resolves.toEqual({ considered: 0, swept: 0 })
  })
})
