import { describe, it, expect, vi, beforeEach } from 'vitest'
import {
  fetchMigrationCoverageEnd,
  fetchOpenPreMigrationRows,
  preMigrationScanAccount,
} from '@/lib/transactions/migration-coverage'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createRowsMockSupabase, createTableMockSupabase, withImportedEntries } from '@/tests/helpers'
import { IMPORTED_VOUCHER_SCAN } from '@/lib/bookkeeping/imported-voucher-dated-ahead'
import { MIGRATION_COVERAGE_PAGES } from '@/lib/bookkeeping/migration-coverage-end'

/**
 * Recording chain mock: remembers every chained call so the test can assert
 * the exact filters. The generic createMockSupabase proxy swallows arguments.
 * Results are dequeued per from() call: first for sie_imports (arm gate),
 * second for imported_entries.
 */
function createRecordingSupabase(results: Array<{ data: unknown; error: unknown }>) {
  const calls: Array<{ method: string; args: unknown[] }> = []
  const queue = [...results]
  const buildChain = () => {
    const result = queue.shift() ?? { data: null, error: null }
    const chain: Record<string, unknown> = {}
    const record =
      (method: string) =>
      (...args: unknown[]) => {
        calls.push({ method, args })
        return chain
      }
    for (const method of ['select', 'eq', 'neq', 'not', 'or', 'order', 'limit', 'range']) {
      chain[method] = record(method)
    }
    chain.maybeSingle = vi.fn().mockImplementation(() => {
      calls.push({ method: 'maybeSingle', args: [] })
      return Promise.resolve(result)
    })
    // The voucher read takes a page (no maybeSingle): awaiting the chain resolves it.
    chain.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) =>
      Promise.resolve(result).then(resolve, reject)
    return chain
  }
  const from = vi.fn().mockImplementation((...args: unknown[]) => {
    calls.push({ method: 'from', args })
    return buildChain()
  })
  return { supabase: { from } as unknown as SupabaseClient, calls }
}

const armed = { data: { id: 'import-1' }, error: null }

describe('fetchMigrationCoverageEnd', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('returns the latest imported entry date for a migrated company', async () => {
    const { supabase } = createRecordingSupabase([
      armed,
      { data: [{ entry_date: '2026-06-30', created_at: '2026-07-02T09:00:00+00:00' }], error: null },
    ])
    await expect(fetchMigrationCoverageEnd(supabase, 'company-1')).resolves.toBe('2026-06-30')
  })

  it('returns null without a completed SIE import, even if import-typed entries exist', async () => {
    // Arm gate: source_type='import' is accepted from API clients, so a
    // company that never migrated must never get a cutoff from such entries.
    const { supabase, calls } = createRecordingSupabase([
      { data: null, error: null },
      { data: [{ entry_date: '2026-12-31', created_at: null }], error: null },
    ])
    await expect(fetchMigrationCoverageEnd(supabase, 'company-1')).resolves.toBeNull()
    expect(calls.filter((c) => c.method === 'from').map((c) => c.args[0])).toEqual(['sie_imports'])
  })

  it('returns null when a migrated company has no imported entries', async () => {
    const { supabase } = createRecordingSupabase([armed, { data: null, error: null }])
    await expect(fetchMigrationCoverageEnd(supabase, 'company-1')).resolves.toBeNull()
  })

  it('arms on completed imports and takes the max over posted import entries excluding the omföringsverifikation', async () => {
    const { supabase, calls } = createRecordingSupabase([armed, { data: null, error: null }])
    await fetchMigrationCoverageEnd(supabase, 'company-1')

    expect(calls.filter((c) => c.method === 'from').map((c) => c.args[0])).toEqual([
      'sie_imports',
      'imported_entries',
    ])
    expect(calls).toContainEqual({ method: 'eq', args: ['status', 'completed'] })
    // A mailed SIE file is no migration: neither its import arms the end nor
    // its verifikat set it (lib/bookkeeping/imported-entries.ts).
    expect(calls.filter((c) => c.args[0] === 'mailed_file')).toEqual([
      { method: 'eq', args: ['mailed_file', false] },
      { method: 'not', args: ['mailed_file', 'is', true] },
    ])
    // Armed only by an import in place: not one being undone, not a repair row.
    expect(calls).toContainEqual({ method: 'or', args: ['job_state.is.null,and(job_state.eq.completed,job_kind.eq.import)'] })
    expect(calls).toContainEqual({ method: 'eq', args: ['company_id', 'company-1'] })
    expect(calls).toContainEqual({ method: 'eq', args: ['status', 'posted'] })
    // The importer's omföringsverifikation is dated at fiscal year end; without
    // this exclusion a mid-year migration with skipped vouchers would get a
    // future cutoff again (the bug this module exists to fix). Excluded by its
    // hardcoded description prefix, NOT by voucher series: imported vouchers
    // keep the source file's series, and real files use series M.
    expect(calls).toContainEqual({
      method: 'not',
      args: ['description', 'like', 'Omföringsverifikation:%'],
    })
    expect(calls.filter((c) => c.method === 'neq')).toEqual([])
    expect(calls).toContainEqual({
      method: 'order',
      args: ['entry_date', { ascending: false }],
    })
    expect(calls).toContainEqual({ method: 'limit', args: [1] })
    // Paged in a total order: a voucher sharing a date never falls between pages.
    expect(calls).toContainEqual({ method: 'order', args: ['id', { ascending: true }] })
    expect(calls).toContainEqual({ method: 'limit', args: [IMPORTED_VOUCHER_SCAN] })
    // The first page has no cursor: the only .or() is the in-place import filter.
    expect(calls.filter((c) => c.method === 'or')).toHaveLength(1)
  })

  it('never reads sie_imports.fiscal_year_end as the cutoff', async () => {
    // Regression guard for the original bug: the cutoff value must come from
    // actual imported data, never the #RAR-declared fiscal year. sie_imports
    // is consulted only as the arm gate (select id).
    const { supabase, calls } = createRecordingSupabase([armed, { data: null, error: null }])
    await fetchMigrationCoverageEnd(supabase, 'company-1')
    const selects = calls.filter((c) => c.method === 'select').map((c) => c.args[0])
    expect(selects).toEqual(['id', 'id, entry_date, created_at'])
  })

  // A file exported at the switch carries vouchers the old system dated
  // ahead of it. The old books cannot hold money that had not moved when the
  // file was imported, so such a date never sets the coverage.
  const imported = (id: string, entry_date: string, created_at: string | null, description = 'Avskrivningar - prel.') => ({
    id, company_id: 'company-1', status: 'posted', source_type: 'import', entry_date, created_at, description,
  })
  const completed = { id: 'import-1', company_id: 'company-1', status: 'completed' }
  const SWITCH = '2026-10-01T08:29:36.92227+00:00'

  it('a file imported at the switch with preliminary depreciation to year end covers the switch, not the year', async () => {
    // The shape seen in production: the last real vouchers dated 30
    // September, and planned vouchers dated 10 and 12 October and the last
    // day of each remaining month, all written by the import on 1 October.
    const { supabase: client } = createRowsMockSupabase(withImportedEntries({
      sie_imports: [completed],
      journal_entries: [
        imported('e-1', '2026-09-30', SWITCH, 'Momsredovisning juli-september 2026'),
        imported('e-2', '2026-10-10', SWITCH, 'Leverantörsfaktura'),
        imported('e-3', '2026-10-12', SWITCH, 'AGI'),
        imported('e-4', '2026-10-31', SWITCH),
        imported('e-5', '2026-11-30', SWITCH),
        imported('e-6', '2026-12-31', SWITCH),
      ],
    }))
    await expect(fetchMigrationCoverageEnd(client as unknown as SupabaseClient, 'company-1')).resolves.toBe('2026-09-30')
  })

  it('judges each voucher by its own import: a later import of another year does not let the planned vouchers back in', async () => {
    const { supabase: client } = createRowsMockSupabase(withImportedEntries({
      sie_imports: [completed, { ...completed, id: 'import-2' }],
      journal_entries: [
        imported('e-1', '2026-09-30', SWITCH, 'Bankavgift'),
        imported('e-2', '2026-11-30', SWITCH),
        imported('e-3', '2026-12-31', SWITCH),
        // The year before, imported in December for comparatives.
        imported('e-4', '2025-12-31', '2026-12-10T10:00:00+00:00', 'Bokslut'),
      ],
    }))
    await expect(fetchMigrationCoverageEnd(client as unknown as SupabaseClient, 'company-1')).resolves.toBe('2026-09-30')
  })

  it('counts a voucher dated the Swedish day it was imported', async () => {
    // 22:30 UTC on 30 September is already 1 October in Stockholm.
    const { supabase: client } = createRowsMockSupabase(withImportedEntries({
      sie_imports: [completed],
      journal_entries: [imported('e-1', '2026-10-01', '2026-09-30T22:30:00+00:00', 'Kassa')],
    }))
    await expect(fetchMigrationCoverageEnd(client as unknown as SupabaseClient, 'company-1')).resolves.toBe('2026-10-01')
  })

  it('reads past a page of planned vouchers to the last real one', async () => {
    // An accrual for every remaining month of several costs: more vouchers
    // dated ahead than one page holds. Stopping at the first page would
    // leave no end, and the guard against booking old money twice with it.
    const planned = Array.from({ length: IMPORTED_VOUCHER_SCAN + 10 }, (_, i) =>
      imported(`p-${String(i).padStart(3, '0')}`, `2026-${String(10 + (i % 3)).padStart(2, '0')}-28`, SWITCH, 'Periodisering'))
    const { supabase: client } = createRowsMockSupabase(withImportedEntries({
      sie_imports: [completed],
      journal_entries: [...planned, imported('e-1', '2026-09-30', SWITCH, 'Bankavgift')],
    }))
    await expect(fetchMigrationCoverageEnd(client as unknown as SupabaseClient, 'company-1')).resolves.toBe('2026-09-30')
  })

  it('has no end when every voucher is dated ahead of its import', async () => {
    const { supabase: client } = createRowsMockSupabase(withImportedEntries({
      sie_imports: [completed],
      journal_entries: [imported('e-1', '2026-12-31', SWITCH)],
    }))
    await expect(fetchMigrationCoverageEnd(client as unknown as SupabaseClient, 'company-1')).resolves.toBeNull()
  })

  it('stops after a full page of planned vouchers when the ledger holds no more', async () => {
    const planned = Array.from({ length: IMPORTED_VOUCHER_SCAN }, (_, i) =>
      imported(`p-${String(i).padStart(3, '0')}`, '2026-12-31', SWITCH))
    const { supabase: client, calls } = createRowsMockSupabase(withImportedEntries({
      sie_imports: [completed],
      journal_entries: planned,
    }))
    await expect(fetchMigrationCoverageEnd(client as unknown as SupabaseClient, 'company-1')).resolves.toBeNull()
    const voucherReads = calls.filter((c) => c.table === 'imported_entries')
    expect(voucherReads.filter((c) => c.method === 'limit').map((c) => c.args)).toEqual([
      [IMPORTED_VOUCHER_SCAN],
      [IMPORTED_VOUCHER_SCAN],
    ])
    // The second page continues after the last voucher the first one read.
    expect(voucherReads.filter((c) => c.method === 'or').map((c) => c.args[0])).toEqual([
      'entry_date.lt.2026-12-31,and(entry_date.eq.2026-12-31,id.gt.p-049)',
    ])
  })

  it('reads at most MIGRATION_COVERAGE_PAGES pages and then ends at the last voucher read', async () => {
    // Every booking of a feed row reads the end: a ledger of planned vouchers
    // cannot make it page without bound. The last voucher read bounds the
    // real end from above, and is never later than the newest imported date.
    const count = MIGRATION_COVERAGE_PAGES * IMPORTED_VOUCHER_SCAN
    const planned = Array.from({ length: count + 5 }, (_, i) => {
      // Twelve a day from 31 December back, all after the import on 1 October.
      const day = new Date(Date.UTC(2026, 11, 31) - Math.floor(i / 12) * 86_400_000).toISOString().slice(0, 10)
      return imported(`p-${String(i).padStart(4, '0')}`, day, SWITCH)
    })
    const { supabase: client, calls } = createRowsMockSupabase(withImportedEntries({
      sie_imports: [completed],
      journal_entries: [...planned, imported('e-1', '2026-09-30', SWITCH, 'Bankavgift')],
    }))
    const lastRead = planned[count - 1].entry_date
    await expect(fetchMigrationCoverageEnd(client as unknown as SupabaseClient, 'company-1')).resolves.toBe(lastRead)
    expect(lastRead > '2026-10-01' && lastRead < '2026-12-31').toBe(true)
    expect(calls.filter((c) => c.table === 'imported_entries' && c.method === 'limit')).toHaveLength(MIGRATION_COVERAGE_PAGES)
  })

  it('an undo that reverses vouchers already read between two pages skips no unread voucher', async () => {
    // A page of planned vouchers from an import being undone, then another
    // import's planned vouchers and its last real one. The undo reverses the
    // first page right after it is read: an offset would then start the second
    // page past every voucher still posted, and the end would read as none.
    const undone = Array.from({ length: IMPORTED_VOUCHER_SCAN }, (_, i) =>
      imported(`u-${String(i).padStart(3, '0')}`, '2026-12-31', SWITCH))
    const kept = Array.from({ length: 10 }, (_, i) =>
      imported(`k-${String(i).padStart(3, '0')}`, '2026-11-30', SWITCH))
    const { supabase: client } = createRowsMockSupabase(withImportedEntries({
      sie_imports: [completed],
      journal_entries: [...undone, ...kept, imported('e-1', '2026-09-30', SWITCH, 'Bankavgift')],
    }))
    const from = client.from.getMockImplementation()!
    let voucherReads = 0
    client.from.mockImplementation((table: string) => {
      if (table === 'imported_entries' && ++voucherReads === 2) {
        for (const entry of undone) entry.status = 'reversed'
      }
      return from(table)
    })
    await expect(fetchMigrationCoverageEnd(client as unknown as SupabaseClient, 'company-1')).resolves.toBe('2026-09-30')
  })

  it('throws, never answering no end, when the import or the first voucher page cannot be read', async () => {
    // No end would let a feed row be booked on a day the previous system
    // already booked (ledgerCoverage, the booking guard).
    const timeout = { data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } }
    const unreadImport = createRecordingSupabase([timeout])
    await expect(fetchMigrationCoverageEnd(unreadImport.supabase, 'company-1')).rejects.toThrow(/migration import read failed/)
    const unreadFirstPage = createRecordingSupabase([armed, timeout])
    await expect(fetchMigrationCoverageEnd(unreadFirstPage.supabase, 'company-1')).rejects.toThrow(/migrated vouchers read failed/)
  })

  it('a later page that cannot be read ends at the last voucher read, not at no end', async () => {
    // The first page proved imported books exist: a failed second read must
    // not switch the double-booking guard off by reading as no migration.
    const planned = Array.from({ length: IMPORTED_VOUCHER_SCAN }, (_, i) =>
      imported(`p-${String(i).padStart(3, '0')}`, i < 25 ? '2026-12-31' : '2026-11-30', SWITCH))
    const { supabase: client } = createRecordingSupabase([
      armed,
      { data: planned, error: null },
      { data: null, error: { message: 'canceling statement due to statement timeout' } },
    ])
    await expect(fetchMigrationCoverageEnd(client, 'company-1')).resolves.toBe('2026-11-30')
  })

  // A cash register that mails its day as an SIE file (lib/import/sie-mail-proposal.ts)
  // adds to the books kept here: its import and its verifikat are imports in
  // the ledger, but no previous system's books.
  const mailedImport = { id: 'mailed-1', company_id: 'company-1', status: 'completed', job_state: 'completed', job_kind: 'import', mailed_file: true }
  const migrationImport = { id: 'import-1', company_id: 'company-1', status: 'completed', job_state: 'completed', job_kind: 'import' }
  const fromBatch = (batch: string, id: string, entry_date: string) => ({
    ...imported(id, entry_date, `${entry_date}T20:00:00+00:00`, 'Dagskassa'), import_batch_id: batch,
  })

  it('the daily files a register mails do not move the end of the migrated ledger', async () => {
    const { supabase: client } = createRowsMockSupabase(withImportedEntries({
      sie_imports: [migrationImport, mailedImport],
      journal_entries: [
        fromBatch('import-1', 'e-1', '2026-09-30'),
        fromBatch('mailed-1', 'm-1', '2026-12-09'),
        fromBatch('mailed-1', 'm-2', '2026-12-10'),
      ],
    }))
    await expect(fetchMigrationCoverageEnd(client as unknown as SupabaseClient, 'company-1')).resolves.toBe('2026-09-30')
  })

  it('a company whose only import is a mailed file has no migrated ledger', async () => {
    const { supabase: client } = createRowsMockSupabase(withImportedEntries({
      sie_imports: [mailedImport],
      journal_entries: [fromBatch('mailed-1', 'm-1', '2026-12-10')],
    }))
    await expect(fetchMigrationCoverageEnd(client as unknown as SupabaseClient, 'company-1')).resolves.toBeNull()
  })

})

describe('preMigrationScanAccount', () => {
  it('widens every bank account (1910-1949) and a missing ledger to the whole bank range', () => {
    // crm#1239: the cash account's ledger mapping is set up after the old
    // system booked, so the movement may sit on another bank account.
    expect(preMigrationScanAccount('1930')).toBeNull()
    expect(preMigrationScanAccount('1940')).toBeNull()
    expect(preMigrationScanAccount('1910')).toBeNull()
    expect(preMigrationScanAccount('1949')).toBeNull()
    expect(preMigrationScanAccount(null)).toBeNull()
    expect(preMigrationScanAccount(undefined)).toBeNull()
    expect(preMigrationScanAccount('  ')).toBeNull()
  })

  it('keeps any other settlement account exactly itself', () => {
    expect(preMigrationScanAccount('1686')).toBe('1686')
    expect(preMigrationScanAccount('2890')).toBe('2890')
    expect(preMigrationScanAccount('1950')).toBe('1950')
    expect(preMigrationScanAccount('19300')).toBe('19300')
  })
})

describe('fetchOpenPreMigrationRows', () => {
  const openRow = (id: string, date: string, amount: number | string, cashAccountId: string | null) => ({
    id,
    date,
    amount,
    currency: 'SEK',
    amount_sek: null,
    exchange_rate: null,
    cash_account_id: cashAccountId,
  })

  it('reads the open inbox rows on or before the coverage end, in a stable paging order', async () => {
    const { supabase, setTable, findCall, findCalls, tables } = createTableMockSupabase()
    setTable('open_bank_rows', { data: [openRow('tx-1', '2026-09-18', -27500, null)] })

    await fetchOpenPreMigrationRows(supabase as unknown as SupabaseClient, 'company-1', '2026-10-16')

    expect(findCall('open_bank_rows', 'select')).toEqual([
      'id, date, amount, currency, amount_sek, exchange_rate, cash_account_id',
    ])
    expect(findCalls('open_bank_rows', 'eq')).toEqual([['company_id', 'company-1']])
    expect(findCalls('open_bank_rows', 'is')).toEqual([['is_business', null]])
    expect(findCall('open_bank_rows', 'lte')).toEqual(['date', '2026-10-16'])
    expect(findCalls('open_bank_rows', 'order')).toEqual([
      ['date', { ascending: true }],
      ['id', { ascending: true }],
    ])
    // No row names a cash account: no lookup.
    expect(tables()).toEqual(['open_bank_rows'])
  })

  it('groups the rows per cash account with the ledger scope each one is searched in', async () => {
    const { supabase, setTable, findCall } = createTableMockSupabase()
    setTable('open_bank_rows', {
      data: [
        openRow('tx-bank-1', '2026-09-18', '-27500', 'ca-bank'),
        openRow('tx-card', '2026-09-20', -199, 'ca-card'),
        openRow('tx-bank-2', '2026-09-30', -7874, 'ca-bank'),
        openRow('tx-loose', '2026-10-01', -292.95, null),
      ],
    })
    setTable('cash_accounts', {
      data: [
        { id: 'ca-bank', ledger_account: '1940' },
        { id: 'ca-card', ledger_account: '2890' },
      ],
    })

    const groups = await fetchOpenPreMigrationRows(supabase as unknown as SupabaseClient, 'company-1', '2026-10-16')

    expect(findCall('cash_accounts', 'eq')).toEqual(['company_id', 'company-1'])
    expect(groups.map((g) => ({ scan: g.scanAccount, ids: g.rows.map((r) => r.id) }))).toEqual([
      { scan: null, ids: ['tx-bank-1', 'tx-bank-2'] },
      { scan: '2890', ids: ['tx-card'] },
      { scan: null, ids: ['tx-loose'] },
    ])
    // PostgREST hands numerics over as strings; the detector sums numbers.
    expect(groups[0].rows[0]).toEqual({
      id: 'tx-bank-1',
      date: '2026-09-18',
      amount: -27500,
      currency: 'SEK',
      amount_sek: null,
      exchange_rate: null,
    })
  })

  it('returns no groups without open rows and reads no cash accounts', async () => {
    const { supabase, setTable, tables } = createTableMockSupabase()
    setTable('open_bank_rows', { data: [] })

    await expect(
      fetchOpenPreMigrationRows(supabase as unknown as SupabaseClient, 'company-1', '2026-10-16'),
    ).resolves.toEqual([])
    expect(tables()).toEqual(['open_bank_rows'])
  })

  it('throws when the cash account lookup fails: a row scope would be a guess', async () => {
    const { supabase, setTable } = createTableMockSupabase()
    setTable('open_bank_rows', { data: [openRow('tx-1', '2026-09-18', -27500, 'ca-1')] })
    setTable('cash_accounts', { error: { message: 'boom' } })

    await expect(
      fetchOpenPreMigrationRows(supabase as unknown as SupabaseClient, 'company-1', '2026-10-16'),
    ).rejects.toThrow('cash account lookup failed')
  })
})
