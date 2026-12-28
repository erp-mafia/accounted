/**
 * Tests for lib/vat/filed-period-changes.ts: what moved a filed
 * momsdeklaration after it was filed. The ledger reads are answered per
 * table (createTableMockSupabase), so each test states what the database
 * holds, not the order the module asks in.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createTableMockSupabase, type TableMockResult } from '@/tests/helpers'
import type { VatFilingRecord } from '@/lib/vat/filing-record'

vi.mock('@/lib/reports/vat-revenue-accounts', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/reports/vat-revenue-accounts')>()),
  fetchDynamicVatAccounts: vi.fn(async () => ({
    accounts: [],
    unconfiguredRevenueAccounts: new Map(),
    unconfiguredVatAccounts: new Map(),
    rateByAccount: new Map(),
    staticRateByAccount: new Map(),
    mappingByAccount: new Map(),
    explicitAccounts: new Set(),
  })),
}))

const store = vi.hoisted(() => ({ listVatFilings: vi.fn() }))
vi.mock('@/lib/vat/filing-record-store', () => store)

import {
  baselineAfterImports,
  filingBaseline,
  listVatFilingsWithChanges,
  withChangesAfterFiling,
} from '../filed-period-changes'

const COMPANY = 'company-1'

const JULY: VatFilingRecord = {
  deadline_id: '11111111-1111-4111-8111-111111111111',
  period_type: 'monthly',
  year: 2026,
  period: 7,
  tax_period: '2026-07',
  period_start: '2026-07-01',
  period_end: '2026-07-31',
  filed_on: '2026-08-10',
  source: 'manual',
  reference: null,
}

type Entry = {
  id: string
  voucher_series: string
  voucher_number: number
  entry_date: string
  source_type: string
  status: string
  committed_at: string | null
  created_at: string
  import_batch_id: string | null
}

const entry = (overrides: Partial<Entry> & Pick<Entry, 'id' | 'voucher_number' | 'committed_at'>): Entry => ({
  voucher_series: 'A',
  entry_date: '2026-07-20',
  source_type: 'manual',
  status: 'posted',
  created_at: overrides.committed_at ?? '2026-07-20T10:00:00Z',
  import_batch_id: null,
  ...overrides,
})

const line = (journal_entry_id: string, account_number: string, debit: number, credit: number) => ({
  id: `${journal_entry_id}-${account_number}`,
  journal_entry_id,
  account_number,
  debit_amount: debit,
  credit_amount: credit,
})

/** A sale of 16 952 + 25 % moms booked into July. */
const SALE_LINES = (id: string) => [line(id, '1510', 21190, 0), line(id, '3001', 0, 16952), line(id, '2611', 0, 4238)]

function ledger(opts: {
  late?: Entry[]
  rattelseEntries?: Entry[]
  rattelser?: unknown[]
  lines?: ReturnType<typeof line>[]
  special?: Array<{ journal_entry_id: string; reason: string }>
  deferrals?: Array<{ journal_entry_id: string; target_account: string; share: number; accrued_share?: number }>
  /** Assets sold with moms, as the asset register records them. */
  soldAssets?: Array<{ id: string; disposal_journal_entry_id: string; disposed_proceeds: number; disposed_proceeds_vat: number; disposed_vat_treatment: string }>
  submissions?: Array<{ id: string; key: string; value: unknown }>
  closing?: string[]
  marks?: Array<{ journal_entry_id: string; action: string; created_at: string; id: string }>
  /** sie_imports ids that are a mailed SIE file's imports (sie_imports.mailed_file). */
  mailedBatches?: string[]
  /** Posted verifikat of other periods. */
  earlier?: Entry[]
}) {
  const lines = opts.lines ?? []
  const posted = [...new Map([...(opts.late ?? []), ...(opts.rattelseEntries ?? []), ...(opts.earlier ?? [])].map((e) => [e.id, e])).values()]
  return createTableMockSupabase({
    sie_imports: (chain): TableMockResult => {
      const ids = (chain.find((c) => c.method === 'in' && c.args[0] === 'id')?.args[1] ?? []) as string[]
      const mailed = chain.some((c) => c.method === 'eq' && c.args[0] === 'mailed_file' && c.args[1] === true)
      return { data: mailed ? (opts.mailedBatches ?? []).filter((id) => ids.includes(id)).map((id) => ({ id })) : [] }
    },
    vat_momsredovisning_marks: { data: opts.marks ?? [] },
    assets: { data: opts.soldAssets ?? [] },
    extension_data: { data: opts.submissions ?? [] },
    journal_entry_rattelse_log: { data: opts.rattelser ?? [] },
    fiscal_periods: { data: (opts.closing ?? []).map((id) => ({ closing_entry_id: id })) },
    imported_entries: (chain): TableMockResult => {
      const [from, to] = ['gte', 'lte'].map((method) => chain.find((c) => c.method === method)?.args[1] as string)
      return { data: posted.filter((e) => e.source_type === 'import' && !opts.mailedBatches?.includes(e.import_batch_id ?? '') && from <= e.entry_date && e.entry_date <= to) }
    },
    journal_entries: (chain): TableMockResult => {
      const byId = chain.find((c) => c.method === 'in' && c.args[0] === 'id')
      if (byId) {
        const ids = byId.args[1] as string[]
        const since = chain.find((c) => c.method === 'gt' && c.args[0] === 'committed_at')?.args[1] as string | undefined
        return { data: posted.filter((e) => ids.includes(e.id) && (!since || Date.parse(e.committed_at ?? '') > Date.parse(since))) }
      }
      return { data: opts.late ?? [] }
    },
    journal_entry_lines: (chain): TableMockResult => {
      const ids = (chain.find((c) => c.method === 'in')?.args[1] ?? []) as string[]
      return { data: lines.filter((l) => ids.includes(l.journal_entry_id)) }
    },
    'rpc:get_entries_with_account_lines': {
      data: posted
        .map((e) => ({ reverses_id: null, correction_of_id: null, ...e, lines: lines.filter((l) => l.journal_entry_id === e.id) }))
        .filter((e) => e.lines.some((l) => l.account_number === '2420')),
    },
    'rpc:vat_declaration_special_entries': { data: opts.special ?? [] },
    'rpc:vat_invoice_deferral_shares': { data: opts.deferrals ?? [] },
    'rpc:skattekonto_shape_accounts': { data: ['1630'] },
  })
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('filingBaseline', () => {
  it('starts after the Stockholm day a hand mark was filed on', () => {
    expect(filingBaseline(JULY)).toBe('2026-08-10T21:59:59Z')
  })

  it('never starts before the period has ended (an old mark dated inside it)', () => {
    expect(filingBaseline({ ...JULY, filed_on: '2026-07-15' })).toBe('2026-07-31T21:59:59Z')
  })

  it('takes the exact instant of a later signing through the connection (a corrected declaration)', () => {
    expect(filingBaseline(JULY, '2026-10-05T18:30:43.000Z')).toBe('2026-10-05T18:30:43.000Z')
  })

  it('takes the signing instant on the filed day itself, so a change the next morning counts', () => {
    expect(filingBaseline({ ...JULY, filed_on: '2026-10-03' }, '2026-10-02T22:30:42.837Z')).toBe('2026-10-02T22:30:42.837Z')
  })

  it('keeps the hand mark when it is newer than the connection signing (filed again elsewhere)', () => {
    expect(filingBaseline({ ...JULY, filed_on: '2026-09-20' }, '2026-08-21T14:30:00Z')).toBe('2026-09-20T21:59:59Z')
  })
})

describe('baselineAfterImports', () => {
  it('moves the baseline past the first history import batch after the filing', () => {
    const entries = [
      entry({ id: 'i1', voucher_number: 1, source_type: 'import', import_batch_id: 'b1', committed_at: '2026-09-01T10:00:00Z' }),
      entry({ id: 'i2', voucher_number: 2, source_type: 'import', import_batch_id: 'b1', committed_at: '2026-09-01T10:05:00Z' }),
      entry({ id: 'i3', voucher_number: 3, source_type: 'import', import_batch_id: 'b2', committed_at: '2026-09-03T09:00:00Z' }),
    ]
    expect(baselineAfterImports(entries, '2026-08-10T21:59:59Z')).toBe('2026-09-01T10:05:00Z')
  })

  it('keeps the baseline when no history was imported after it', () => {
    const entries = [entry({ id: 'm1', voucher_number: 1, committed_at: '2026-09-01T10:00:00Z' })]
    expect(baselineAfterImports(entries, '2026-08-10T21:59:59Z')).toBe('2026-08-10T21:59:59Z')
  })

  it('never moves past a mailed SIE file\'s batch: it is no history, each verifikat a change', () => {
    const entries = [
      entry({ id: 'k1', voucher_number: 1, source_type: 'import', import_batch_id: 'mailed-1', committed_at: '2026-09-01T10:00:00Z' }),
      entry({ id: 'i1', voucher_number: 2, source_type: 'import', import_batch_id: 'b1', committed_at: '2026-09-03T09:00:00Z' }),
    ]
    expect(baselineAfterImports(entries, '2026-08-10T21:59:59Z', new Set(['mailed-1']))).toBe('2026-09-03T09:00:00Z')
    expect(baselineAfterImports(entries.slice(0, 1), '2026-08-10T21:59:59Z', new Set(['mailed-1']))).toBe('2026-08-10T21:59:59Z')
  })
})

describe('withChangesAfterFiling', () => {
  it('reads nothing for a company with no filings', async () => {
    const mock = ledger({})
    expect(await withChangesAfterFiling(mock.supabase as never, COMPANY, [])).toEqual([])
    expect(mock.calls).toEqual([])
  })

  it('names a verifikat posted into the filed month afterwards, with the rutor it moved', async () => {
    const sale = entry({ id: 'e1', voucher_series: 'B', voucher_number: 2, entry_date: '2026-07-29', source_type: 'invoice_created', committed_at: '2026-10-24T18:29:38Z' })
    const settlement = entry({ id: 'e2', voucher_number: 9, source_type: 'vat_settlement', committed_at: '2026-10-24T19:00:00Z' })
    const shaped = entry({ id: 'e3', voucher_number: 10, committed_at: '2026-10-24T19:05:00Z' })
    const mock = ledger({
      late: [sale, settlement, shaped],
      lines: [...SALE_LINES('e1'), line('e3', '2611', 4238, 0), line('e3', '2650', 0, 4238)],
      special: [{ journal_entry_id: 'e3', reason: 'momsredovisning_shape' }],
    })

    const [record] = await withChangesAfterFiling(mock.supabase as never, COMPANY, [JULY])

    expect(record.changed_after_filing).toEqual({
      changed_after: '2026-08-10T21:59:59Z',
      rutor_change: { ruta05: 16952, ruta10: 4238, ruta49: 4238 },
      verifikat: [
        {
          journal_entry_id: 'e1',
          voucher: 'B2',
          entry_date: '2026-07-29',
          changed_at: '2026-10-24T18:29:38Z',
          kind: 'posted',
          rutor_change: { ruta05: 16952, ruta10: 4238, ruta49: 4238 },
        },
      ],
    })
    expect(mock.findCall('journal_entries', 'gte')).toEqual(['entry_date', '2026-07-01'])
    expect(mock.findCall('journal_entries', 'lte')).toEqual(['entry_date', '2026-07-31'])
    expect(mock.supabase.rpc).toHaveBeenCalledWith('vat_declaration_special_entries', expect.objectContaining({
      p_company_id: COMPANY,
      p_start: '2026-07-01',
      p_end: '2026-07-31',
    }))
  })

  it('counts the periodiserad part of an invoice posted afterwards as sale, with its moms (crm#1919)', async () => {
    const sale = entry({ id: 'e5', voucher_number: 12, entry_date: '2026-07-29', source_type: 'invoice_created', committed_at: '2026-10-24T18:29:38Z' })
    const mock = ledger({
      late: [sale],
      // 4 000 on 3001 and 12 000 periodiserad on 2970, 25 % moms on both.
      lines: [line('e5', '1510', 20000, 0), line('e5', '2970', 0, 12000), line('e5', '3001', 0, 4000), line('e5', '2611', 0, 4000)],
      deferrals: [{ journal_entry_id: 'e5', target_account: '3001', share: 1 }],
    })

    const [record] = await withChangesAfterFiling(mock.supabase as never, COMPANY, [JULY])

    expect(record.changed_after_filing?.rutor_change).toEqual({ ruta05: 16000, ruta10: 4000, ruta49: 4000 })
  })

  it('leaves a release of a periodiserad invoice line out, also when it is moved out of the period (crm#1919)', async () => {
    // Different amounts, so neither can hide the other: read off the
    // accounts alone, the late release adds 2 000 and the moved one takes
    // 3 000 away.
    const release = entry({ id: 'e6', voucher_number: 13, entry_date: '2026-07-01', source_type: 'accrual', committed_at: '2026-10-24T18:29:38Z' })
    const movedOut = entry({ id: 'e7', voucher_number: 14, entry_date: '2026-08-01', source_type: 'accrual', committed_at: '2026-07-01T08:00:00Z' })
    const filed = (deferrals: Array<{ journal_entry_id: string; target_account: string; share: number }>) => ledger({
      late: [release],
      rattelseEntries: [movedOut],
      rattelser: [{
        id: 'r7', journal_entry_id: 'e7', rattelse_type: 'metadata',
        old_entry_date: '2026-07-01', new_entry_date: '2026-08-01',
        struck_lines: null, added_lines: null, created_at: '2026-10-24T19:00:00Z',
      }],
      lines: [line('e6', '2970', 2000, 0), line('e6', '3001', 0, 2000), line('e7', '2970', 3000, 0), line('e7', '3001', 0, 3000)],
      deferrals,
    })

    const [read] = await withChangesAfterFiling(filed([
      { journal_entry_id: 'e6', target_account: '3001', share: 1 },
      { journal_entry_id: 'e7', target_account: '3001', share: 1 },
    ]).supabase as never, COMPANY, [JULY])
    const [unread] = await withChangesAfterFiling(filed([]).supabase as never, COMPANY, [JULY])

    expect(read.changed_after_filing).toBeNull()
    expect(unread.changed_after_filing?.rutor_change).toEqual({ ruta05: -1000 })
  })

  it('leaves out the month of an upplupen intäkt an invoice books into the filed month afterwards (crm#1919)', async () => {
    // An August invoice for July work: its July month, Dr 1790 / Cr 3001 on
    // 2026-07-31, is posted with the invoice, after July was filed. The sale
    // and its moms are the invoice's, in August; July holds nothing of it.
    const month = entry({ id: 'e8', voucher_number: 15, entry_date: '2026-07-31', source_type: 'accrual', committed_at: '2026-08-20T09:00:00Z' })
    const filed = (deferrals: Array<{ journal_entry_id: string; target_account: string; share: number; accrued_share?: number }>) => ledger({
      late: [month],
      lines: [line('e8', '1790', 8000, 0), line('e8', '3001', 0, 8000)],
      deferrals,
    })

    const [read] = await withChangesAfterFiling(
      filed([{ journal_entry_id: 'e8', target_account: '3001', share: 0, accrued_share: 1 }]).supabase as never,
      COMPANY,
      [JULY],
    )
    const [unread] = await withChangesAfterFiling(filed([]).supabase as never, COMPANY, [JULY])

    expect(read.changed_after_filing).toBeNull()
    expect(unread.changed_after_filing?.rutor_change).toEqual({ ruta05: 8000 })
  })

  it('moves no ruta when an inline rättelse changes what a release releases (crm#1919)', async () => {
    const release = entry({ id: 'e9', voucher_number: 16, entry_date: '2026-07-01', source_type: 'accrual', committed_at: '2026-07-01T08:00:00Z' })
    const mock = ledger({
      rattelseEntries: [release],
      rattelser: [{
        id: 'r9', journal_entry_id: 'e9', rattelse_type: 'lines',
        old_entry_date: null, new_entry_date: null,
        struck_lines: [
          { account_number: '2970', debit_amount: 2000, credit_amount: 0 },
          { account_number: '3001', debit_amount: 0, credit_amount: 2000 },
        ],
        added_lines: [
          { account_number: '2970', debit_amount: 1500, credit_amount: 0 },
          { account_number: '3001', debit_amount: 0, credit_amount: 1500 },
        ],
        created_at: '2026-09-01T12:00:00Z',
      }],
      lines: [line('e9', '2970', 1500, 0), line('e9', '3001', 0, 1500)],
      deferrals: [{ journal_entry_id: 'e9', target_account: '3001', share: 1 }],
    })

    const [record] = await withChangesAfterFiling(mock.supabase as never, COMPANY, [JULY])

    expect(record.changed_after_filing).toBeNull()
  })

  it('counts the sale an inline rättelse of a release adds, with its moms, and the release still as nothing (crm#1919)', async () => {
    const release = entry({ id: 'e8', voucher_number: 15, entry_date: '2026-07-01', source_type: 'accrual', committed_at: '2026-07-01T08:00:00Z' })
    const mock = ledger({
      rattelseEntries: [release],
      rattelser: [{
        id: 'r8', journal_entry_id: 'e8', rattelse_type: 'lines',
        old_entry_date: null, new_entry_date: null,
        struck_lines: [],
        added_lines: [
          { account_number: '1510', debit_amount: 1250, credit_amount: 0 },
          { account_number: '3001', debit_amount: 0, credit_amount: 1000 },
          { account_number: '2611', debit_amount: 0, credit_amount: 250 },
        ],
        created_at: '2026-09-01T12:00:00Z',
      }],
      lines: [
        line('e8', '2970', 2000, 0), line('e8', '3001', 0, 2000),
        line('e8', '1510', 1250, 0), line('e8', '3001', 0, 1000), line('e8', '2611', 0, 250),
      ],
      deferrals: [{ journal_entry_id: 'e8', target_account: '3001', share: 1 }],
    })

    const [record] = await withChangesAfterFiling(mock.supabase as never, COMPANY, [JULY])

    expect(record.changed_after_filing?.rutor_change).toEqual({ ruta05: 1000, ruta10: 250, ruta49: 250 })
  })

  it('counts an asset sale posted late at its price without moms, not at the loss it made', async () => {
    const sale = entry({ id: 'e10', voucher_number: 17, source_type: 'system', committed_at: '2026-10-01T08:00:00Z' })
    const mock = ledger({
      late: [sale],
      lines: [
        line('e10', '1930', 5000, 0), line('e10', '2611', 0, 1000),
        line('e10', '1220', 0, 4100), line('e10', '7973', 100, 0),
      ],
      soldAssets: [{ id: 'asset-1', disposal_journal_entry_id: 'e10', disposed_proceeds: 5000, disposed_proceeds_vat: 1000, disposed_vat_treatment: 'standard_25' }],
    })

    const [record] = await withChangesAfterFiling(mock.supabase as never, COMPANY, [JULY])

    expect(record.changed_after_filing?.rutor_change).toEqual({ ruta05: 4000, ruta10: 1000, ruta49: 1000 })
  })

  it('counts an advance from a customer posted late at its price on 2420, and its delivery as nothing', async () => {
    const advance = entry({ id: 'e20', voucher_number: 30, committed_at: '2026-10-01T08:00:00Z' })
    const delivery = entry({ id: 'e21', voucher_number: 31, entry_date: '2026-07-28', committed_at: '2026-10-01T08:05:00Z' })
    const mock = ledger({
      late: [advance, delivery],
      lines: [
        line('e20', '1930', 10000, 0), line('e20', '2420', 0, 8000), line('e20', '2611', 0, 2000),
        line('e21', '2420', 8000, 0), line('e21', '3001', 0, 8000),
      ],
    })

    const [record] = await withChangesAfterFiling(mock.supabase as never, COMPANY, [JULY])

    expect(record.changed_after_filing?.rutor_change).toEqual({ ruta05: 8000, ruta10: 2000, ruta49: 2000 })
    expect(record.changed_after_filing?.verifikat).toMatchObject([{ journal_entry_id: 'e20', kind: 'posted' }])
  })

  describe('with an advance from a customer in an earlier period', () => {
    const paidInJune = (more: Partial<Entry> = {}) =>
      entry({ id: 'e24', voucher_number: 33, entry_date: '2026-06-20', committed_at: '2026-06-20T10:00:00Z', ...more })
    const deliveredInJuly = entry({ id: 'e25', voucher_number: 34, committed_at: '2026-07-20T10:00:00Z' })
    const paid = [line('e24', '1930', 10000, 0), line('e24', '2420', 0, 8000), line('e24', '2611', 0, 2000)]
    const delivered = [line('e25', '2420', 8000, 0), line('e25', '3001', 0, 8000)]
    const changeOf = async (opts: Parameters<typeof ledger>[0]) => {
      const { supabase } = ledger(opts)
      return (await withChangesAfterFiling(supabase as never, COMPANY, [JULY]))[0].changed_after_filing
    }

    it('names the advance when it is booked after the filing: the delivery no longer reads as a sale', async () => {
      const change = await changeOf({ earlier: [paidInJune({ committed_at: '2026-10-01T08:00:00Z' }), deliveredInJuly], lines: [...paid, ...delivered] })
      expect(change?.rutor_change).toEqual({ ruta05: -8000 })
      expect(change?.verifikat).toEqual([{
        journal_entry_id: 'e24', voucher: 'A33', entry_date: '2026-06-20', changed_at: '2026-10-01T08:00:00Z', kind: 'posted', rutor_change: { ruta05: -8000 },
      }])
    })

    it('says nothing when both were there when it was filed, or came with imported history', async () => {
      expect(await changeOf({ earlier: [paidInJune(), deliveredInJuly], lines: [...paid, ...delivered] })).toBeNull()
      const imported = paidInJune({ committed_at: '2026-10-01T08:00:00Z', source_type: 'import', import_batch_id: 'b1' })
      const julyImported = { ...deliveredInJuly, source_type: 'import', import_batch_id: 'b0' }
      expect(await changeOf({ earlier: [imported, julyImported], lines: [...paid, ...delivered] })).toBeNull()
    })

    it('says nothing of the ingående balans an import books after its vouchers', async () => {
      const at = (seconds: string) => ({ committed_at: `2026-10-01T08:00:${seconds}Z`, source_type: 'import', import_batch_id: 'b1' })
      const balance = entry({ id: 'e29', voucher_number: 38, entry_date: '2026-01-01', ...at('05'), source_type: 'opening_balance' })
      const old = entry({ id: 'e30', voucher_number: 39, entry_date: '2026-02-10', ...at('00') })
      const lines = [
        line('e29', '1930', 8000, 0), line('e29', '2420', 0, 8000), line('e30', '2420', 8000, 0), line('e30', '3001', 0, 8000),
        ...paid.map((l) => ({ ...l, journal_entry_id: 'e25' })),
      ]
      const july = { ...deliveredInJuly, ...at('00') }
      const special = [{ journal_entry_id: 'e29', reason: 'carried_opening_balance' }]
      expect(await changeOf({ late: [july], earlier: [balance, old], lines, special })).toBeNull()
      // Typed by hand it is a change: the advance then stands on its own, not for what went out before it.
      const typed = { ...balance, import_batch_id: null }
      expect((await changeOf({ late: [july], earlier: [typed, old], lines, special }))?.verifikat).toMatchObject([{ journal_entry_id: 'e29' }])
    })

    it('leaves out what a rättelse had made a momsredovisning before the filing, as the filing did', async () => {
      const shaped = paidInJune()
      // The rättelse is in the log read for an earlier filing.
      const late = entry({ id: 'e31', voucher_number: 40, entry_date: '2026-07-25', committed_at: '2026-10-01T08:00:00Z' })
      const mock = {
        rattelseEntries: [shaped], earlier: [deliveredInJuly], late: [late],
        rattelser: [{
          id: 'r31', journal_entry_id: 'e24', rattelse_type: 'lines', old_entry_date: null, new_entry_date: null, created_at: '2026-07-01T10:00:00Z',
          struck_lines: [{ account_number: '1930', debit_amount: 10000, credit_amount: 0 }],
          added_lines: [{ account_number: '2650', debit_amount: 10000, credit_amount: 0 }],
        }],
        lines: [
          line('e24', '2650', 10000, 0), paid[1], paid[2], ...delivered,
          line('e31', '1930', 3750, 0), line('e31', '2420', 0, 3000), line('e31', '2611', 0, 750),
        ],
        special: [{ journal_entry_id: 'e24', reason: 'momsredovisning_shape' }],
      }
      // The delivery was filed at its price, and the late payment pays a part of it.
      expect((await changeOf(mock))?.rutor_change).toEqual({ ruta10: 750, ruta49: 750 })
    })

    it('keeps an ingående balans that a rättelse of lines corrected, though its lines had the shape of a momsredovisning', async () => {
      const balance = entry({ id: 'e32', voucher_number: 41, entry_date: '2026-01-01', source_type: 'opening_balance', committed_at: '2026-01-01T10:00:00Z' })
      // The delivery is of its 5 000 kr, in ruta 05 when it was filed as now.
      expect(await changeOf({
        rattelseEntries: [balance], earlier: [paidInJune(), deliveredInJuly],
        rattelser: [{
          id: 'r32', journal_entry_id: 'e32', rattelse_type: 'lines', old_entry_date: null, new_entry_date: null, created_at: '2026-10-01T10:00:00Z',
          struck_lines: [{ account_number: '2650', debit_amount: 6250, credit_amount: 0 }],
          added_lines: [{ account_number: '1930', debit_amount: 6250, credit_amount: 0 }],
        }],
        lines: [
          line('e32', '1930', 6250, 0), line('e32', '2420', 0, 5000), line('e32', '2611', 0, 1250), ...paid,
          line('e25', '2420', 5000, 0), line('e25', '3001', 0, 5000),
        ],
        special: [{ journal_entry_id: 'e32', reason: 'carried_opening_balance' }],
      })).toBeNull()
    })

    it('asks once per filing whether its period was imported, however many verifikat turn on it', async () => {
      const many = Array.from({ length: 5 }, (_, i) =>
        paidInJune({ id: `m${i}`, voucher_number: 50 + i, committed_at: '2026-10-01T08:00:00Z', source_type: 'import', import_batch_id: 'b1' }))
      const { supabase } = ledger({ earlier: [...many, deliveredInJuly], lines: [...many.flatMap((e) => paid.map((l) => ({ ...l, journal_entry_id: e.id }))), ...delivered] })
      const from = vi.spyOn(supabase as unknown as { from: (table: string) => unknown }, 'from')
      await withChangesAfterFiling(supabase as never, COMPANY, [JULY])
      expect(from.mock.calls.filter(([table]) => table === 'imported_entries')).toHaveLength(1)
    })

    it('names an advance imported after a filing of what was booked here: the delivery it filed as a sale is none now', async () => {
      const imported = paidInJune({ committed_at: '2026-10-01T08:00:00Z', source_type: 'import', import_batch_id: 'b1' })
      const change = await changeOf({ earlier: [imported, deliveredInJuly], lines: [...paid, ...delivered] })
      expect(change?.verifikat).toMatchObject([{ journal_entry_id: 'e24', kind: 'posted', rutor_change: { ruta05: -8000 } }])
    })

    it('says nothing of an imported advance moved out of the filed period after the import, as of its moms', async () => {
      const imported = paidInJune({ committed_at: '2026-10-01T08:00:00Z', source_type: 'import', import_batch_id: 'b1' })
      const julyImported = { ...deliveredInJuly, source_type: 'import', import_batch_id: 'b0' }
      expect(await changeOf({
        rattelseEntries: [imported], earlier: [julyImported], lines: [...paid, ...delivered],
        rattelser: [{
          id: 'r24', journal_entry_id: 'e24', created_at: '2026-10-02T10:00:00Z', rattelse_type: 'metadata',
          old_entry_date: '2026-07-02', new_entry_date: '2026-06-20', struck_lines: null, added_lines: null,
        }],
      })).toBeNull()
    })

    it('counts an advance from a mailed SIE file as one booked by hand', async () => {
      const mailed = paidInJune({ committed_at: '2026-10-01T08:00:00Z', source_type: 'import', import_batch_id: 'b1' })
      const change = await changeOf({ earlier: [mailed, deliveredInJuly], lines: [...paid, ...delivered], mailedBatches: ['b1'] })
      expect(change?.verifikat).toMatchObject([{ journal_entry_id: 'e24', kind: 'posted', rutor_change: { ruta05: -8000 } }])
    })

    it('names the advance that came before the delivery, not one posted later into a later period', async () => {
      const august = entry({ id: 'e26', voucher_number: 35, entry_date: '2026-08-20', committed_at: '2026-10-05T08:00:00Z' })
      const change = await changeOf({
        earlier: [paidInJune({ committed_at: '2026-10-01T08:00:00Z' }), deliveredInJuly, august],
        lines: [...paid, ...delivered, ...paid.map((l) => ({ ...l, id: `aug-${l.id}`, journal_entry_id: 'e26' }))],
      })
      expect(change?.verifikat).toMatchObject([{ journal_entry_id: 'e24', rutor_change: { ruta05: -8000 } }])
      expect(await changeOf({ earlier: [august], lines: paid.map((l) => ({ ...l, journal_entry_id: 'e26' })) })).toBeNull()
    })

    it('reads an anläggningstillgång sold at a loss, with the advance as its deposit, at its own moms', async () => {
      const sale = entry({ id: 'e27', voucher_number: 36, committed_at: '2026-10-01T08:00:00Z' })
      const change = await changeOf({
        late: [sale], earlier: [paidInJune()],
        soldAssets: [{ id: 'a1', disposal_journal_entry_id: 'e27', disposed_proceeds: 25000, disposed_proceeds_vat: 5000, disposed_vat_treatment: 'standard_25' }],
        lines: [
          ...paid, line('e27', '1930', 15000, 0), line('e27', '2420', 8000, 0), line('e27', '7973', 10000, 0),
          line('e27', '1220', 0, 30000), line('e27', '2611', 0, 3000),
        ],
      })
      expect(change?.rutor_change).toEqual({ ruta05: 12000, ruta10: 3000, ruta49: 3000 })
    })

    it('reads a delivery posted late as nothing', async () => {
      const late = { ...deliveredInJuly, committed_at: '2026-10-01T08:00:00Z' }
      expect(await changeOf({ late: [late], earlier: [paidInJune()], lines: [...paid, ...delivered] })).toBeNull()
    })

    it('names the advance when an inline rättelse takes it off 2420, or its date is moved past the delivery', async () => {
      const row = { id: 'r24', journal_entry_id: 'e24', created_at: '2026-09-04T10:00:00Z' }
      const asSale = await changeOf({
        rattelseEntries: [paidInJune()], earlier: [deliveredInJuly],
        rattelser: [{
          ...row, rattelse_type: 'lines', old_entry_date: null, new_entry_date: null,
          struck_lines: [{ account_number: '2420', debit_amount: 0, credit_amount: 8000 }],
          added_lines: [{ account_number: '3001', debit_amount: 0, credit_amount: 8000 }],
        }],
        lines: [paid[0], line('e24', '3001', 0, 8000), paid[2], ...delivered],
      })
      expect(asSale?.verifikat).toMatchObject([{ journal_entry_id: 'e24', kind: 'rattelse', rutor_change: { ruta05: 8000 } }])
      const redated = await changeOf({
        rattelseEntries: [paidInJune({ entry_date: '2026-08-02' })], earlier: [deliveredInJuly],
        rattelser: [{ ...row, rattelse_type: 'metadata', old_entry_date: '2026-06-20', new_entry_date: '2026-08-02', struck_lines: null, added_lines: null }],
        lines: [...paid, ...delivered],
      })
      expect(redated?.verifikat).toMatchObject([{ journal_entry_id: 'e24', kind: 'redated', rutor_change: { ruta05: 8000 } }])
    })
  })

  it('reads no advance in an ingående balans the rutor count', async () => {
    const ib = entry({ id: 'e22', voucher_number: 32, source_type: 'opening_balance', committed_at: '2026-10-01T08:00:00Z' })
    const mock = ledger({
      late: [ib],
      lines: [line('e22', '1930', 10000, 0), line('e22', '2420', 0, 8000), line('e22', '2611', 0, 2000)],
      special: [{ journal_entry_id: 'e22', reason: 'counted_opening_balance' }],
    })

    const [record] = await withChangesAfterFiling(mock.supabase as never, COMPANY, [JULY])

    expect(record.changed_after_filing?.rutor_change).toEqual({ ruta10: 2000, ruta49: 2000 })
  })

  it('leaves the posted bokslut out', async () => {
    const bokslut = entry({ id: 'e4', voucher_number: 11, source_type: 'year_end', committed_at: '2026-10-01T08:00:00Z' })
    const mock = ledger({ late: [bokslut], lines: [line('e4', '3001', 16952, 0), line('e4', '8999', 0, 16952)], closing: ['e4'] })

    const [record] = await withChangesAfterFiling(mock.supabase as never, COMPANY, [JULY])

    expect(record.changed_after_filing).toBeNull()
  })

  it('counts an inline rättelse of a verifikat the filing already read', async () => {
    const purchase = entry({ id: 'e5', voucher_number: 4, entry_date: '2026-07-15', committed_at: '2026-08-01T09:00:00Z' })
    const mock = ledger({
      rattelseEntries: [purchase],
      rattelser: [
        {
          id: 'r1',
          journal_entry_id: 'e5',
          rattelse_type: 'lines',
          old_entry_date: null,
          new_entry_date: null,
          struck_lines: [
            { account_number: '5410', debit_amount: 400, credit_amount: 0 },
            { account_number: '2641', debit_amount: 100, credit_amount: 0 },
            { account_number: '1930', debit_amount: 0, credit_amount: 500 },
          ],
          added_lines: [
            { account_number: '5410', debit_amount: 500, credit_amount: 0 },
            { account_number: '2641', debit_amount: 125, credit_amount: 0 },
            { account_number: '1930', debit_amount: 0, credit_amount: 625 },
          ],
          created_at: '2026-09-01T12:00:00Z',
        },
      ],
    })

    const [record] = await withChangesAfterFiling(mock.supabase as never, COMPANY, [JULY])

    expect(record.changed_after_filing?.rutor_change).toEqual({ ruta48: 25, ruta49: -25 })
    expect(record.changed_after_filing?.verifikat).toMatchObject([{ journal_entry_id: 'e5', kind: 'rattelse', voucher: 'A4' }])
  })

  it('judges an inline rättelse to or from 2420 on the whole verifikat', async () => {
    const booked = entry({ id: 'e23', voucher_number: 27, committed_at: '2026-08-01T09:00:00Z' })
    const bare = (account_number: string, debit_amount: number, credit_amount: number) => ({ account_number, debit_amount, credit_amount })
    const change = async (struck_lines: unknown[], added_lines: unknown[], now: ReturnType<typeof line>[]) => {
      const mock = ledger({
        rattelseEntries: [booked],
        rattelser: [{
          id: 'r23', journal_entry_id: 'e23', rattelse_type: 'lines', old_entry_date: null, new_entry_date: null,
          struck_lines, added_lines, created_at: '2026-09-04T10:00:00Z',
        }],
        lines: now,
      })
      const [record] = await withChangesAfterFiling(mock.supabase as never, COMPANY, [JULY])
      return record.changed_after_filing?.rutor_change ?? null
    }
    const bankAndMoms = [line('e23', '1930', 10000, 0), line('e23', '2611', 0, 2000)]

    // Booked as income too early: its price is in ruta 05 before and after.
    expect(await change([bare('3001', 0, 8000)], [bare('2420', 0, 8000)], [...bankAndMoms, line('e23', '2420', 0, 8000)])).toBeNull()
    expect(await change([bare('2420', 0, 8000)], [bare('3001', 0, 8000)], [...bankAndMoms, line('e23', '3001', 0, 8000)])).toBeNull()
    // Booked without its moms: the whole advance is new to the period.
    expect(await change(
      [bare('2420', 0, 10000)],
      [bare('2420', 0, 8000), bare('2611', 0, 2000)],
      [...bankAndMoms, line('e23', '2420', 0, 8000)],
    )).toEqual({ ruta05: 8000, ruta10: 2000, ruta49: 2000 })
  })

  it.each<[string, string, string, boolean, number]>([
    ['makes an advance a momsredovisning', '1930', '2650', true, -1],
    ['makes a momsredovisning an advance', '2650', '1930', false, 1],
  ])('moves ruta 05 with its moms when an inline rättelse %s', async (_, from, to, shapedNow, sign) => {
    const booked = entry({ id: 'e28', voucher_number: 37, committed_at: '2026-08-01T09:00:00Z' })
    const mock = ledger({
      rattelseEntries: [booked],
      rattelser: [{
        id: 'r28', journal_entry_id: 'e28', rattelse_type: 'lines', old_entry_date: null, new_entry_date: null, created_at: '2026-09-04T10:00:00Z',
        struck_lines: [{ account_number: from, debit_amount: 10000, credit_amount: 0 }],
        added_lines: [{ account_number: to, debit_amount: 10000, credit_amount: 0 }],
      }],
      lines: [line('e28', to, 10000, 0), line('e28', '2420', 0, 8000), line('e28', '2611', 0, 2000)],
      special: shapedNow ? [{ journal_entry_id: 'e28', reason: 'momsredovisning_shape' }] : [],
    })

    const [record] = await withChangesAfterFiling(mock.supabase as never, COMPANY, [JULY])

    expect(record.changed_after_filing?.rutor_change).toEqual({ ruta05: 8000 * sign, ruta10: 2000 * sign, ruta49: 2000 * sign })
    expect(record.changed_after_filing?.verifikat).toMatchObject([{ journal_entry_id: 'e28', kind: 'rattelse' }])
  })

  it('judges an inline rättelse of an asset sale on the whole verifikat', async () => {
    const sale = entry({ id: 'e11', voucher_number: 26, committed_at: '2026-08-01T09:00:00Z' })
    const bare = (account_number: string, debit_amount: number, credit_amount: number) => ({ account_number, debit_amount, credit_amount })
    const change = async (struck_lines: unknown[], added_lines: unknown[], now: ReturnType<typeof line>[]) => {
      const mock = ledger({
        rattelseEntries: [sale],
        rattelser: [{
          id: 'r11', journal_entry_id: 'e11', rattelse_type: 'lines', old_entry_date: null, new_entry_date: null,
          struck_lines, added_lines, created_at: '2026-09-04T10:00:00Z',
        }],
        lines: now,
        soldAssets: [{ id: 'asset-1', disposal_journal_entry_id: 'e11', disposed_proceeds: 5000, disposed_proceeds_vat: 1000, disposed_vat_treatment: 'standard_25' }],
      })
      const [record] = await withChangesAfterFiling(mock.supabase as never, COMPANY, [JULY])
      return record.changed_after_filing?.rutor_change ?? null
    }

    // The price written out on 3001 was in ruta 05 already.
    expect(await change(
      [bare('7973', 100, 0)],
      [bare('7973', 4100, 0), bare('3001', 0, 4000)],
      [line('e11', '1930', 5000, 0), line('e11', '2611', 0, 1000), line('e11', '1220', 0, 4100), line('e11', '7973', 4100, 0), line('e11', '3001', 0, 4000)],
    )).toBeNull()
    // The price was 6 000 kr with moms: 800 kr more underlag, 200 kr more moms.
    expect(await change(
      [bare('1930', 5000, 0), bare('2611', 0, 1000), bare('7973', 100, 0)],
      [bare('1930', 6000, 0), bare('2611', 0, 1200), bare('3973', 0, 700)],
      [line('e11', '1930', 6000, 0), line('e11', '2611', 0, 1200), line('e11', '1220', 0, 4100), line('e11', '3973', 0, 700)],
    )).toEqual({ ruta05: 800, ruta10: 200, ruta49: 200 })
  })

  describe('a verifikat both redated and corrected after the filing', () => {
    const bare = (account_number: string, debit_amount: number, credit_amount: number) => ({ account_number, debit_amount, credit_amount })
    const MOMSFRI_NOW = [line('e12', '1930', 5000, 0), line('e12', '1220', 0, 4100), line('e12', '3973', 0, 900)]
    const moved = (id: string, from: string, to: string, created_at: string) => ({
      id, journal_entry_id: 'e12', rattelse_type: 'metadata', old_entry_date: from, new_entry_date: to,
      struck_lines: null, added_lines: null, created_at,
    })
    // The sale was booked with 1 000 kr moms at a loss of 100 kr, and is momsfri now.
    const corrected = (created_at: string) => ({
      id: 'r-lines', journal_entry_id: 'e12', rattelse_type: 'lines', old_entry_date: null, new_entry_date: null,
      struck_lines: [bare('2611', 0, 1000), bare('7973', 100, 0)], added_lines: [bare('3973', 0, 900)], created_at,
    })
    const change = async (entry_date: string, rattelser: unknown[]) => {
      const mock = ledger({
        rattelseEntries: [entry({ id: 'e12', voucher_number: 27, entry_date, committed_at: '2026-08-01T09:00:00Z' })],
        rattelser: rattelser as NonNullable<Parameters<typeof ledger>[0]['rattelser']>,
        lines: MOMSFRI_NOW,
        soldAssets: [{ id: 'asset-1', disposal_journal_entry_id: 'e12', disposed_proceeds: 5000, disposed_proceeds_vat: 1000, disposed_vat_treatment: 'standard_25' }],
      })
      const [record] = await withChangesAfterFiling(mock.supabase as never, COMPANY, [JULY])
      return record.changed_after_filing
    }
    // What the filing read of it: 4 000 kr in ruta 05 and 1 000 kr in ruta 10.
    const GONE = { ruta05: -4000, ruta10: -1000, ruta49: -1000 }

    it.each([
      ['moved out, then corrected', '2026-09-03T10:00:00Z', '2026-09-04T10:00:00Z'],
      ['corrected, then moved out', '2026-09-04T10:00:00Z', '2026-09-03T10:00:00Z'],
    ])('takes back what the filing read when it was %s', async (_case, movedAt, correctedAt) => {
      const changed = await change('2026-08-05', [moved('r-out', '2026-07-20', '2026-08-05', movedAt), corrected(correctedAt)])
      expect(changed?.rutor_change).toEqual(GONE)
      expect(changed?.verifikat).toMatchObject([{ journal_entry_id: 'e12', kind: 'redated' }])
    })

    it('counts the correction once when it was moved out and back', async () => {
      const changed = await change('2026-07-20', [
        moved('r-out', '2026-07-20', '2026-08-05', '2026-09-03T10:00:00Z'),
        corrected('2026-09-04T10:00:00Z'),
        moved('r-in', '2026-08-05', '2026-07-20', '2026-09-05T10:00:00Z'),
      ])
      expect(changed?.rutor_change).toEqual(GONE)
      expect(changed?.verifikat).toHaveLength(1)
    })

    it('counts one moved in at its lines now, not at its correction as well', async () => {
      const changed = await change('2026-07-20', [
        moved('r-in', '2026-08-05', '2026-07-20', '2026-09-03T10:00:00Z'),
        corrected('2026-09-04T10:00:00Z'),
      ])
      // Momsfri now, and the filing never read it.
      expect(changed).toBeNull()
    })
  })

  describe('an inline rättelse that moves a filed verifikat into or out of a momsredovisning shape', () => {
    type ImpactLine = { account_number: string; debit_amount: number; credit_amount: number }
    const CLEARING: ImpactLine[] = [
      { account_number: '2614', debit_amount: 100, credit_amount: 0 },
      { account_number: '2645', debit_amount: 0, credit_amount: 100 },
    ]
    const WITH_COST: ImpactLine[] = [
      { account_number: '2614', debit_amount: 100, credit_amount: 0 },
      { account_number: '2645', debit_amount: 0, credit_amount: 90 },
      { account_number: '6992', debit_amount: 0, credit_amount: 10 },
    ]
    const corrected = (struck: ImpactLine[], added: ImpactLine[]) => ({
      id: 'r7',
      journal_entry_id: 'e7',
      rattelse_type: 'lines',
      old_entry_date: null,
      new_entry_date: null,
      struck_lines: struck,
      added_lines: added,
      created_at: '2026-09-02T12:00:00Z',
    })
    const filed = entry({ id: 'e7', voucher_number: 30, entry_date: '2026-07-31', committed_at: '2026-08-01T09:00:00Z' })
    const linesNow = (lines: ImpactLine[]) => lines.map((l) => line('e7', l.account_number, l.debit_amount, l.credit_amount))

    it('takes back what the filing read when the verifikat becomes a momsredovisning', async () => {
      const mock = ledger({
        rattelseEntries: [filed],
        rattelser: [corrected(WITH_COST, CLEARING)],
        lines: linesNow(CLEARING),
        special: [{ journal_entry_id: 'e7', reason: 'momsredovisning_shape' }],
      })

      const [record] = await withChangesAfterFiling(mock.supabase as never, COMPANY, [JULY])

      // The filing read WITH_COST: 2614 in debit takes 100 off ruta 30,
      // 2645 in credit 90 off ruta 48. Now none of it is read.
      expect(record.changed_after_filing?.rutor_change).toEqual({ ruta30: 100, ruta48: 90, ruta49: 10 })
      expect(record.changed_after_filing?.verifikat).toMatchObject([{ journal_entry_id: 'e7', kind: 'rattelse' }])
    })

    it('counts the whole verifikat when it stops being a momsredovisning', async () => {
      const mock = ledger({
        rattelseEntries: [filed],
        rattelser: [corrected(CLEARING, WITH_COST)],
        lines: linesNow(WITH_COST),
      })

      const [record] = await withChangesAfterFiling(mock.supabase as never, COMPANY, [JULY])

      expect(record.changed_after_filing?.rutor_change).toEqual({ ruta30: -100, ruta48: -90, ruta49: -10 })
    })

    it('moves only the rättelse\'s own lines when a mark kept the verifikat read all along', async () => {
      const mock = ledger({
        rattelseEntries: [filed],
        rattelser: [corrected(CLEARING, WITH_COST)],
        lines: linesNow(WITH_COST),
        marks: [{ journal_entry_id: 'e7', action: 'not_momsredovisning', created_at: '2026-08-05T08:00:00Z', id: 'm1' }],
      })

      const [record] = await withChangesAfterFiling(mock.supabase as never, COMPANY, [JULY])

      // The filing read CLEARING too: only 2645 moved, from 100 to 90 in credit.
      expect(record.changed_after_filing?.rutor_change).toEqual({ ruta48: 10, ruta49: -10 })
    })

    it('counts the whole verifikat when its mark came after the filing', async () => {
      const mock = ledger({
        rattelseEntries: [filed],
        rattelser: [corrected(CLEARING, WITH_COST)],
        lines: linesNow(WITH_COST),
        marks: [{ journal_entry_id: 'e7', action: 'not_momsredovisning', created_at: '2026-08-20T08:00:00Z', id: 'm1' }],
      })

      const [record] = await withChangesAfterFiling(mock.supabase as never, COMPANY, [JULY])

      expect(record.changed_after_filing?.rutor_change).toEqual({ ruta30: -100, ruta48: -90, ruta49: -10 })
    })

    describe('moved out of the filed period', () => {
      const redatedOut = {
        id: 'r8',
        journal_entry_id: 'e7',
        rattelse_type: 'metadata',
        old_entry_date: '2026-07-31',
        new_entry_date: '2026-08-01',
        struck_lines: null,
        added_lines: null,
        created_at: '2026-09-03T12:00:00Z',
      }

      it('takes back what the filing read when a mark made by then kept it read', async () => {
        const mock = ledger({
          rattelseEntries: [{ ...filed, entry_date: '2026-08-01' }],
          rattelser: [redatedOut],
          lines: linesNow(CLEARING),
          marks: [{ journal_entry_id: 'e7', action: 'not_momsredovisning', created_at: '2026-08-05T08:00:00Z', id: 'm1' }],
        })

        const [record] = await withChangesAfterFiling(mock.supabase as never, COMPANY, [JULY])

        expect(record.changed_after_filing?.rutor_change).toEqual({ ruta30: 100, ruta48: 100 })
        expect(record.changed_after_filing?.verifikat).toMatchObject([{ journal_entry_id: 'e7', kind: 'redated' }])
      })

      it('moves no ruta when the filing left it out as a momsredovisning', async () => {
        const mock = ledger({
          rattelseEntries: [{ ...filed, entry_date: '2026-08-01' }],
          rattelser: [redatedOut],
          lines: linesNow(CLEARING),
          marks: [{ journal_entry_id: 'e7', action: 'not_momsredovisning', created_at: '2026-08-20T08:00:00Z', id: 'm1' }],
        })

        const [record] = await withChangesAfterFiling(mock.supabase as never, COMPANY, [JULY])

        expect(record.changed_after_filing).toBeNull()
      })
    })

    it('moves only the rättelse\'s own lines on an opening balance, which no shape applies to', async () => {
      const opening: ImpactLine[] = [
        { account_number: '1930', debit_amount: 6000, credit_amount: 0 },
        { account_number: '2641', debit_amount: 2000, credit_amount: 0 },
        { account_number: '2611', debit_amount: 0, credit_amount: 5000 },
        { account_number: '2650', debit_amount: 0, credit_amount: 3000 },
      ]
      const openingNow: ImpactLine[] = [...opening.slice(0, 3), { account_number: '1630', debit_amount: 0, credit_amount: 3000 }]
      const mock = ledger({
        rattelseEntries: [{ ...filed, source_type: 'opening_balance' }],
        rattelser: [corrected([opening[3]], [openingNow[3]])],
        lines: linesNow(openingNow),
        special: [{ journal_entry_id: 'e7', reason: 'counted_opening_balance' }],
      })

      const [record] = await withChangesAfterFiling(mock.supabase as never, COMPANY, [JULY])

      // 2650 and 1630 move no ruta.
      expect(record.changed_after_filing).toBeNull()
    })
  })

  it('does not count a rättelse twice on a verifikat posted after the filing', async () => {
    const late = entry({ id: 'e1', voucher_series: 'B', voucher_number: 2, entry_date: '2026-07-29', committed_at: '2026-10-24T18:29:38Z' })
    const mock = ledger({
      late: [late],
      rattelseEntries: [late],
      lines: SALE_LINES('e1'),
      rattelser: [
        {
          id: 'r2',
          journal_entry_id: 'e1',
          rattelse_type: 'lines',
          old_entry_date: null,
          new_entry_date: null,
          struck_lines: [{ account_number: '2611', debit_amount: 0, credit_amount: 1000 }],
          added_lines: [{ account_number: '2611', debit_amount: 0, credit_amount: 4238 }],
          created_at: '2026-10-25T08:00:00Z',
        },
      ],
    })

    const [record] = await withChangesAfterFiling(mock.supabase as never, COMPANY, [JULY])

    expect(record.changed_after_filing?.rutor_change).toEqual({ ruta05: 16952, ruta10: 4238, ruta49: 4238 })
  })

  it('counts a verifikat re-dated into the filed month', async () => {
    // Posted on the filed day, dated in August, then re-dated into July.
    const moved = entry({ id: 'e6', voucher_number: 87, entry_date: '2026-07-31', committed_at: '2026-08-10T08:00:00Z' })
    const mock = ledger({
      rattelseEntries: [moved],
      lines: [line('e6', '1930', 1250, 0), line('e6', '3001', 0, 1000), line('e6', '2611', 0, 250)],
      rattelser: [
        {
          id: 'r3',
          journal_entry_id: 'e6',
          rattelse_type: 'metadata',
          old_entry_date: '2026-08-09',
          new_entry_date: '2026-07-31',
          struck_lines: null,
          added_lines: null,
          created_at: '2026-08-13T06:51:02Z',
        },
      ],
    })

    const [record] = await withChangesAfterFiling(mock.supabase as never, COMPANY, [JULY])

    expect(record.changed_after_filing?.rutor_change).toEqual({ ruta05: 1000, ruta10: 250, ruta49: 250 })
    expect(record.changed_after_filing?.verifikat).toMatchObject([{ journal_entry_id: 'e6', kind: 'redated' }])
  })

  it('takes a corrected declaration signed through the connection as the latest filing', async () => {
    const sale = entry({ id: 'e1', voucher_series: 'B', voucher_number: 2, entry_date: '2026-07-29', committed_at: '2026-10-24T18:29:38Z' })
    const mock = ledger({
      late: [sale],
      lines: SALE_LINES('e1'),
      submissions: [
        { id: 'x1', key: 'submission_202607', value: JSON.stringify({ status: 'signed', updatedAt: '2026-10-25T10:00:00.000Z' }) },
      ],
    })

    const [record] = await withChangesAfterFiling(mock.supabase as never, COMPANY, [JULY])

    expect(record.changed_after_filing).toBeNull()
  })

  it('treats history imported after the filing as the books as filed', async () => {
    const mock = ledger({
      late: [
        entry({ id: 'i1', voucher_number: 1, source_type: 'import', import_batch_id: 'b1', entry_date: '2026-07-05', committed_at: '2026-09-01T10:00:00Z' }),
        entry({ id: 'e7', voucher_number: 5, entry_date: '2026-07-31', committed_at: '2026-09-02T10:00:00Z' }),
      ],
      lines: [...SALE_LINES('i1'), line('e7', '6110', 800, 0), line('e7', '2641', 200, 0), line('e7', '1930', 0, 1000)],
    })

    const [record] = await withChangesAfterFiling(mock.supabase as never, COMPANY, [JULY])

    expect(record.changed_after_filing).toMatchObject({
      changed_after: '2026-09-01T10:00:00Z',
      rutor_change: { ruta48: 200, ruta49: -200 },
    })
    expect(record.changed_after_filing?.verifikat.map((v) => v.journal_entry_id)).toEqual(['e7'])
  })

  it('names a verifikat a mailed SIE file posted into the filed month afterwards (no history: the books kept here)', async () => {
    // A register mails its days (lib/import/sie-mail-proposal.ts); a file for
    // a July day approved after July was filed changes the declaration.
    const mock = ledger({
      late: [
        entry({ id: 'k1', voucher_series: 'K', voucher_number: 12, source_type: 'import', import_batch_id: 'mailed-1', entry_date: '2026-07-29', committed_at: '2026-09-01T10:00:00Z' }),
      ],
      lines: SALE_LINES('k1'),
      mailedBatches: ['mailed-1'],
    })

    const [record] = await withChangesAfterFiling(mock.supabase as never, COMPANY, [JULY])

    expect(record.changed_after_filing).toMatchObject({
      changed_after: '2026-08-10T21:59:59Z',
      rutor_change: { ruta05: 16952, ruta10: 4238, ruta49: 4238 },
    })
    expect(record.changed_after_filing?.verifikat.map((v) => v.journal_entry_id)).toEqual(['k1'])
    expect(mock.findCall('sie_imports', 'in')).toEqual(['id', ['mailed-1']])
  })

  it('keeps the filing list when the changes cannot be read', async () => {
    store.listVatFilings.mockResolvedValue([JULY])
    const mock = ledger({
      late: [entry({ id: 'e1', voucher_number: 2, committed_at: '2026-10-24T18:29:38Z' })],
    })
    mock.setTable('rpc:vat_declaration_special_entries', { data: null, error: { message: 'statement timeout' } })

    const records = await listVatFilingsWithChanges(mock.supabase as never, COMPANY)

    expect(records).toEqual([{ ...JULY, changed_after_filing: null }])
  })

  it('answers null for a filed period nothing touched since', async () => {
    const mock = ledger({})

    const [record] = await withChangesAfterFiling(mock.supabase as never, COMPANY, [JULY])

    expect(record).toEqual({ ...JULY, changed_after_filing: null })
    // The one read: whether the company has any advances from customers.
    expect(mock.supabase.rpc.mock.calls.map(([name]) => name)).toEqual(['get_entries_with_account_lines'])
  })
})
