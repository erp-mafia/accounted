/**
 * The filed-momsperiod note on a staged operation (../filed-vat-note.ts):
 * which dates each judged type is asked about, what it hands the VAT block's
 * check, read off the staged row, and the note it becomes. The filed periods
 * and the check are stubbed here; the real chain is
 * lib/vat/__tests__/filed-period-chain.test.ts, and the check's own test is
 * lib/vat/__tests__/voucher-filed-period-warning.test.ts.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const filed = vi.hoisted(() => ({ dates: new Set<string>(), before: new Set<string>() }))
vi.mock('@/lib/vat/filed-period-for-date', () => {
  const filedVatPeriodsOfDates = vi.fn(async (_s: unknown, _c: unknown, dates: readonly string[]) => {
    const q3 = { tax_period: '2026-Q3', period_start: '2026-07-01', period_end: '2026-09-30', filed_on: '2026-11-11' }
    return new Map(dates.filter((d) => filed.dates.has(d)).map((d) => [d, q3]))
  })
  return {
    filedVatPeriodsOfDates,
    filedVatPeriodsReached: async (s: unknown, c: unknown, dates: readonly string[]) =>
      ({ filed: await filedVatPeriodsOfDates(s, c, dates), before: new Set(dates.filter((d) => filed.before.has(d))) }),
  }
})
// The VAT block's one check has its own tests: here, what each judged
// verifikat is, and (handedIn) the filing record read once and handed in.
const leaf = vi.hoisted(() => ({ filedPeriodVoucherWarning: vi.fn(), handedIn: vi.fn(), filedPeriodVouchersWarning: vi.fn() }))
vi.mock('@/lib/vat/voucher-filed-period-warning', async (importOriginal) => ({
  describeFiledPeriods: (await importOriginal<typeof import('@/lib/vat/voucher-filed-period-warning')>()).describeFiledPeriods,
  filedPeriodVoucherWarning: (supabase: unknown, companyId: unknown, posting: unknown, ...rest: unknown[]) => {
    leaf.handedIn(...rest)
    return leaf.filedPeriodVoucherWarning(supabase, companyId, posting)
  },
  // The same check over the many verifikat of one approval (an SIE file), tested there.
  filedPeriodVouchersWarning: leaf.filedPeriodVouchersWarning,
}))
// What the approval builds at the click, each with its own tests: the
// supplier invoice's dry run (approval-verifikat.test.ts), the invoice's
// verifikat (invoice-entries), the bulk booking's preparation and question
// (categorize-core.bulk.test.ts, filed-vat-categorize.test.ts).
const built = vi.hoisted(() => ({
  approvalVerifikat: vi.fn(),
  buildInvoiceJournalEntryInput: vi.fn(),
  bulkBookMatchedInboxItems: vi.fn(),
  filedPeriodCategorizeWarning: vi.fn(),
}))
vi.mock('../approval-verifikat', () => ({ approvalVerifikat: built.approvalVerifikat }))
vi.mock('@/lib/bookkeeping/invoice-entries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/bookkeeping/invoice-entries')>()),
  buildInvoiceJournalEntryInput: built.buildInvoiceJournalEntryInput,
}))
vi.mock('@/lib/company/entity-type', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/entity-type')>()),
  resolveCompanyEntityType: async () => 'aktiebolag',
}))
vi.mock('@/lib/transactions/categorize-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/transactions/categorize-core')>()),
  bulkBookMatchedInboxItems: built.bulkBookMatchedInboxItems,
}))
vi.mock('@/lib/transactions/filed-vat-categorize', () => ({ filedPeriodCategorizeWarning: built.filedPeriodCategorizeWarning }))
// The SIE parser, real, with every file it is handed recorded.
const sieParsed = vi.hoisted(() => ({ files: [] as string[] }))
vi.mock('@/lib/import/sie-parser', async (importOriginal) => {
  const real = await importOriginal<typeof import('@/lib/import/sie-parser')>()
  return {
    ...real,
    parseSIEFile: (content: string) => {
      sieParsed.files.push(content)
      return real.parseSIEFile(content)
    },
  }
})
// A kundförlust recovered is planned at the click (lib/customer-loss, tested there).
const loss = vi.hoisted(() => ({ loadCustomerLossState: vi.fn(), planRecovery: vi.fn() }))
vi.mock('@/lib/customer-loss/state', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/customer-loss/state')>()),
  loadCustomerLossState: loss.loadCustomerLossState,
}))
vi.mock('@/lib/customer-loss/recovered', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/customer-loss/recovered')>()),
  planRecovery: loss.planRecovery,
}))

import type { Logger } from '@/lib/logger'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { createTableMockSupabase } from '@/tests/helpers'
import { filedVatPeriodsOfDates } from '@/lib/vat/filed-period-for-date'
import { stagedFiledVatNote } from '../filed-vat-note'

const log = { warn: vi.fn() }

/** The staged note's text, as compliance_warning carries it. */
async function stagedNote(
  supabase: SupabaseClient,
  companyId: string,
  op: Parameters<typeof stagedFiledVatNote>[1],
  logger: { warn: unknown },
): Promise<string | null> {
  return (await stagedFiledVatNote({ supabase, companyId, userId: 'u-1', log: logger as unknown as Logger }, op))?.text ?? null
}
const Q2 = { tax_period: '2026-Q2', period_start: '2026-04-01', period_end: '2026-06-30', filed_on: '2026-08-17' }
const Q3 = { tax_period: '2026-Q3', period_start: '2026-07-01', period_end: '2026-09-30', filed_on: '2026-11-11' }
const warningFor = (periods: unknown[]) => ({
  code: 'VAT_PERIOD_ALREADY_FILED',
  message_sv: 'sv',
  message_en: 'en',
  details: { entry_date: '2026-09-27', filed_periods: periods },
})

/** A database that answers the corrected verifikat's read (source type and lines), and records it. */
function db(entry: { source_type: string; lines: unknown[] } | null = { source_type: 'manual', lines: [] }) {
  const read = vi.fn(async (..._query: unknown[]) => ({ data: entry, error: null }))
  const client = {
    from: (table: string) => ({
      select: (columns: string) => ({
        eq: (c1: string, v1: string) => ({
          eq: (c2: string, v2: string) => ({ maybeSingle: () => read(table, columns, { [c1]: v1, [c2]: v2 }) }),
        }),
      }),
    }),
  } as unknown as SupabaseClient
  return { client, read }
}

const purchase = [
  { account_number: '6540', debit_amount: 400, credit_amount: 0, line_description: 'Loopia' },
  { account_number: '2641', debit_amount: 100, credit_amount: 0 },
  { account_number: '1930', debit_amount: 0, credit_amount: 500 },
]
const bare = (lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>) =>
  lines.map(({ account_number, debit_amount, credit_amount }) => ({ account_number, debit_amount, credit_amount }))
const mirrored = purchase.map((l) => ({ ...l, debit_amount: l.credit_amount, credit_amount: l.debit_amount }))

beforeEach(() => {
  vi.clearAllMocks()
  filed.dates = new Set(['2026-09-27'])
  leaf.filedPeriodVoucherWarning.mockResolvedValue(null)
  leaf.filedPeriodVouchersWarning.mockResolvedValue(null)
  sieParsed.files = []
})

describe('stagedFiledVatNote: what each judged type posts', () => {
  it('a bank row: the lines of the preview on the row\'s own date, with nothing read', async () => {
    const { client, read } = db()

    await stagedNote(
      client,
      'c-1',
      { operation_type: 'categorize_transaction', params: { transaction_id: 't-1' }, preview_data: { date: '2026-09-27', lines: purchase } },
      log,
    )

    expect(read).not.toHaveBeenCalled()
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(client, 'c-1', { entry_date: '2026-09-27', lines: bare(purchase) })
  })

  it('a new samlingsverifikat: the lines of the preview on the rows\' one date, with nothing read', async () => {
    const { client, read } = db()
    leaf.filedPeriodVoucherWarning.mockResolvedValue(warningFor([{ ...Q3, rutor_change: { ruta48: 100 } }]))

    const note = await stagedNote(
      client,
      'c-1',
      {
        operation_type: 'bulk_book_transactions',
        params: { tx_ids: ['t-1', 't-2'] },
        // The preview the operation stores (lib/operations/transactions.ts): named lines.
        preview_data: {
          mode: 'create_new',
          tx_count: 2,
          tx_date: '2026-09-27',
          lines: purchase.map((l) => ({ ...l, account_name: 'Konto', line_description: null })),
        },
      },
      log,
    )

    expect(read).not.toHaveBeenCalled()
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(client, 'c-1', { entry_date: '2026-09-27', lines: bare(purchase) })
    expect(note).toBe(
      'Momsdeklarationen för 2026-Q3 är redan inlämnad (2026-11-11), och samlingsverifikationen ändrar underlaget för den. ' +
        'Godkänns förslaget kan deklarationen behöva rättas.',
    )
  })

  it('rows linked to a verifikat already posted: nothing is posted, so nothing is asked', async () => {
    const { client } = db()

    const note = await stagedNote(
      client,
      'c-1',
      {
        operation_type: 'bulk_book_transactions',
        params: { tx_ids: ['t-1'], existing_journal_entry_id: 'e-1' },
        preview_data: { mode: 'link_existing', tx_count: 1, tx_date: '2026-09-27' },
      },
      log,
    )

    expect(note).toBeNull()
    expect(leaf.filedPeriodVoucherWarning).not.toHaveBeenCalled()
  })

  it('a makulering: the storno\'s mirrored lines on the storno\'s date, read as a storno, and as an ingående balans when the original is one', async () => {
    const { client, read } = db({ source_type: 'opening_balance', lines: purchase })

    await stagedNote(
      client,
      'c-1',
      {
        operation_type: 'reverse_entry',
        params: { entry_id: 'e-1' },
        preview_data: { original: { entry_date: '2026-09-27', lines: purchase }, reversal: { entry_date: '2026-09-27', lines: mirrored } },
      },
      log,
    )

    expect(read).toHaveBeenCalledWith(
      'journal_entries',
      'source_type, lines:journal_entry_lines(account_number, debit_amount, credit_amount)',
      { id: 'e-1', company_id: 'c-1' },
    )
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(client, 'c-1', {
      entry_date: '2026-09-27',
      lines: bare(mirrored),
      opening_balance: true,
      storno: true,
      reverses_id: 'e-1',
    })
  })

  it('a rättelse: the new lines in and the original out, both on the original\'s date', async () => {
    const { client } = db()
    const corrected = [{ ...purchase[0], account_number: '5410' }, purchase[1], purchase[2]]

    await stagedNote(
      client,
      'c-1',
      {
        operation_type: 'correct_entry',
        params: { entry_id: 'e-1', lines: corrected },
        preview_data: { original: { entry_date: '2026-09-27', lines: purchase } },
      },
      log,
    )

    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(client, 'c-1', {
      entry_date: '2026-09-27',
      lines: bare(corrected),
      replaces: { entry_date: '2026-09-27', lines: bare(purchase) },
      opening_balance: false,
    })
  })

  it('struck lines: the verifikat before (resulting without the added, with the struck) and after (resulting)', async () => {
    const { client } = db()
    // A momsredovisning corrected inside itself: 2611 and 2641 struck and
    // re-added with new amounts, 2650 kept. Judged whole, it stays a
    // momsredovisning on both sides.
    const kept = { account_number: '2650', debit_amount: 0, credit_amount: 1000 }
    const struck = [
      { account_number: '2611', debit_amount: 2500, credit_amount: 0 },
      { account_number: '2641', debit_amount: 0, credit_amount: 1500 },
    ]
    const added = [
      { account_number: '2611', debit_amount: 2600, credit_amount: 0 },
      { account_number: '2641', debit_amount: 0, credit_amount: 1600 },
    ]

    await stagedNote(
      client,
      'c-1',
      {
        operation_type: 'correct_entry_lines_inline',
        params: { journal_entry_id: 'e-1' },
        preview_data: {
          journal_entry_id: 'e-1',
          entry_date: '2026-09-27',
          struck_lines: struck,
          added_lines: added,
          resulting_lines: [kept, ...added],
        },
      },
      log,
    )

    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(client, 'c-1', {
      entry_date: '2026-09-27',
      lines: [kept, ...added],
      replaces: { entry_date: '2026-09-27', lines: [kept, ...struck] },
      opening_balance: false,
    })
  })

  it('struck lines: an added line identical to a kept one takes only itself out of the verifikat before', async () => {
    const { client } = db()
    const kept = { account_number: '6540', debit_amount: 200, credit_amount: 0 }
    const struck = [{ account_number: '2641', debit_amount: 100, credit_amount: 0 }]
    const bank = { account_number: '1930', debit_amount: 0, credit_amount: 500 }
    // The moms line is struck and its 100 goes onto a second 6540 line of 200
    // beside the one already there... as two identical lines after.
    const added = [{ account_number: '6540', debit_amount: 200, credit_amount: 0 }, { account_number: '6540', debit_amount: 100, credit_amount: 0 }]
    const before = [kept, bank, struck[0]]

    await stagedNote(
      client,
      'c-1',
      {
        operation_type: 'correct_entry_lines_inline',
        params: {},
        preview_data: {
          journal_entry_id: 'e-1',
          entry_date: '2026-09-27',
          struck_lines: struck,
          added_lines: added,
          resulting_lines: [kept, bank, ...added],
        },
      },
      log,
    )

    const [, , posting] = leaf.filedPeriodVoucherWarning.mock.calls[0]
    const sorted = (lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>) =>
      [...lines].sort((a, b) => `${a.account_number} ${a.debit_amount} ${a.credit_amount}`.localeCompare(`${b.account_number} ${b.debit_amount} ${b.credit_amount}`))
    // Before: the kept 6540 200 is still there once, although an added line
    // equals it. The declaration reads the lines as a set, so the order is free.
    expect(sorted(posting.replaces.lines)).toEqual(sorted(before))
    expect(posting.lines).toEqual([kept, bank, ...added])
  })

  it('a redate: the same lines out on the old date and in on the new one', async () => {
    const { client } = db()
    filed.dates = new Set(['2026-09-30'])

    await stagedNote(
      client,
      'c-1',
      {
        operation_type: 'redate_entry',
        params: { journal_entry_id: 'e-1', new_entry_date: '2026-09-30' },
        preview_data: {
          journal_entry_id: 'e-1',
          storno: { entry_date: '2026-10-05', lines: mirrored },
          corrected: { entry_date: '2026-09-30', lines: purchase },
        },
      },
      log,
    )

    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(client, 'c-1', {
      entry_date: '2026-09-30',
      lines: bare(purchase),
      replaces: { entry_date: '2026-10-05', lines: bare(purchase) },
      opening_balance: false,
    })
  })

  it('a date corrected inside the verifikat: its lines, read, out on the old date and in on the new one', async () => {
    const { client, read } = db({ source_type: 'manual', lines: purchase })
    filed.dates = new Set(['2026-09-30'])
    const row = (old_entry_date: string, new_entry_date: string) => ({
      operation_type: 'correct_entry_metadata',
      params: { journal_entry_id: 'e-1' },
      preview_data: { journal_entry_id: 'e-1', old_entry_date, new_entry_date },
    })

    await stagedNote(client, 'c-1', row('2026-10-05', '2026-09-30'), log)
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(client, 'c-1', {
      entry_date: '2026-09-30',
      lines: bare(purchase),
      replaces: { entry_date: '2026-10-05', lines: bare(purchase) },
      opening_balance: false,
    })

    // Only the text changes: nothing to ask, nothing read.
    read.mockClear()
    leaf.filedPeriodVoucherWarning.mockClear()
    expect(await stagedNote(client, 'c-1', row('2026-09-30', '2026-09-30'), log)).toBeNull()
    expect(read).not.toHaveBeenCalled()
    expect(leaf.filedPeriodVoucherWarning).not.toHaveBeenCalled()
  })

  it('reads nothing and asks nothing when no date lies in a filed period', async () => {
    const { client, read } = db()
    filed.dates = new Set()

    expect(
      await stagedNote(
        client,
        'c-1',
        { operation_type: 'reverse_entry', params: { entry_id: 'e-1' }, preview_data: { reversal: { entry_date: '2026-10-20', lines: mirrored } } },
        log,
      ),
    ).toBeNull()
    expect(read).not.toHaveBeenCalled()
    expect(leaf.filedPeriodVoucherWarning).not.toHaveBeenCalled()
  })

  it('asks nothing of a type it does not judge, create_voucher included (the guard asks that one)', async () => {
    const { client } = db()
    for (const operation_type of ['create_voucher', 'create_invoice', 'update_bookkeeping_lock', 'submit_vat_declaration']) {
      expect(
        await stagedNote(client, 'c-1', { operation_type, params: { entry_date: '2026-09-27', lines: purchase }, preview_data: {} }, log),
      ).toBeNull()
    }
    expect(leaf.filedPeriodVoucherWarning).not.toHaveBeenCalled()
  })

  it('asks nothing of a row that states no lines or no date', async () => {
    const { client } = db()
    const rows = [
      { operation_type: 'categorize_transaction', params: {}, preview_data: { date: '2026-09-27' } },
      { operation_type: 'categorize_transaction', params: {}, preview_data: { lines: purchase } },
      { operation_type: 'categorize_transaction', params: {}, preview_data: { date: '2026-09-27', lines: [{ debit_amount: 1 }] } },
      { operation_type: 'reverse_entry', params: {}, preview_data: {} },
      { operation_type: 'correct_entry', params: { lines: purchase }, preview_data: {} },
      { operation_type: 'correct_entry', params: {}, preview_data: null },
      { operation_type: 'correct_entry_lines_inline', params: {}, preview_data: { entry_date: '2026-09-27', struck_lines: [], added_lines: [], resulting_lines: purchase } },
    ]
    for (const row of rows) expect(await stagedNote(client, 'c-1', row, log)).toBeNull()
    expect(leaf.filedPeriodVoucherWarning).not.toHaveBeenCalled()
  })
})

describe('stagedFiledVatNote: the note', () => {
  const row = { operation_type: 'categorize_transaction', params: {}, preview_data: { date: '2026-09-27', lines: purchase } }

  it('names the filed period, its filing date and what approving means, in Swedish like the proposal', async () => {
    leaf.filedPeriodVoucherWarning.mockResolvedValue(warningFor([{ ...Q3, rutor_change: { ruta48: 100 } }]))

    expect(await stagedNote(db().client, 'c-1', row, log)).toBe(
      'Momsdeklarationen för 2026-Q3 är redan inlämnad (2026-11-11), och bokningen ändrar underlaget för den. ' +
        'Godkänns förslaget kan deklarationen behöva rättas.',
    )
  })

  it('speaks of both declarations in the plural when a move touches two filed periods', async () => {
    leaf.filedPeriodVoucherWarning.mockResolvedValue(
      warningFor([
        { ...Q2, rutor_change: { ruta48: -100 } },
        { ...Q3, rutor_change: { ruta48: 100 } },
      ]),
    )
    filed.dates = new Set(['2026-06-30', '2026-09-27'])

    const note = await stagedNote(
      db().client,
      'c-1',
      {
        operation_type: 'redate_entry',
        params: {},
        preview_data: { journal_entry_id: 'e-1', storno: { entry_date: '2026-06-30', lines: mirrored }, corrected: { entry_date: '2026-09-27', lines: purchase } },
      },
      log,
    )

    expect(note).toBe(
      'Momsdeklarationerna för 2026-Q2 (inlämnad 2026-08-17) och 2026-Q3 (inlämnad 2026-11-11) är redan inlämnade, ' +
        'och flytten ändrar underlaget för dem. Godkänns förslaget kan deklarationerna behöva rättas.',
    )
  })

  it('is no note when the approval changes the underlag for no filed declaration', async () => {
    expect(await stagedNote(db().client, 'c-1', row, log)).toBeNull()
  })

  it('is no note, and never an error, when the check cannot be made', async () => {
    leaf.filedPeriodVoucherWarning.mockRejectedValue(new Error('filing record unreadable'))

    expect(await stagedNote(db().client, 'c-1', row, log)).toBeNull()
    expect(log.warn).toHaveBeenCalledTimes(1)
  })
})

/** A database that answers each table's reads with its rows (or a resolver's answer), and records the tables read. */
function tables(rows: Record<string, unknown>) {
  const { supabase, tables: read, findCalls } = createTableMockSupabase(
    Object.fromEntries(
      Object.entries(rows).map(([table, data]) => [table, typeof data === 'function' ? data : { data }]),
    ) as Parameters<typeof createTableMockSupabase>[0],
  )
  return { client: supabase as unknown as SupabaseClient, reads: read, calls: findCalls }
}

/** The invoices table: the original read by its id, and its credit note (none unless given) by credited_invoice_id. */
const invoiceReads =
  (original: unknown, creditNote: unknown = null) =>
  (calls: Array<{ method: string; args: unknown[] }>) => ({
    data: calls.some((call) => call.method === 'eq' && call.args[0] === 'credited_invoice_id') ? creditNote : original,
  })

const q3Warning = (rutor: Record<string, number> = { ruta48: 100 }) => warningFor([{ ...Q3, rutor_change: rutor }])
const ONE_Q3 = (what: string) =>
  `Momsdeklarationen för 2026-Q3 är redan inlämnad (2026-11-11), och ${what} ändrar underlaget för den. ` +
  'Godkänns förslaget kan deklarationen behöva rättas.'

describe('stagedFiledVatNote: a verifikat the approval builds at the click', () => {
  const invoiceParams = {
    inbox_item_id: 'i-1',
    supplier_id: 's-1',
    invoice_date: '2026-09-27',
    total: 500,
    items: [{ account_number: '6540', line_total: 400, vat_rate: 0.25 }],
  }

  it('a supplier invoice from the inbox: the registration verifikat its approval would post, asked of the check', async () => {
    const { client } = tables({})
    built.approvalVerifikat.mockResolvedValue({
      posts: 'verifikat',
      verifikat: [{ entry_date: '2026-09-27', lines: purchase, total_debit: 500, total_credit: 500 }],
    })
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning())

    const note = await stagedFiledVatNote(
      { supabase: client, companyId: 'c-1', userId: 'u-1', log: log as unknown as Logger },
      { operation_type: 'create_supplier_invoice_from_inbox', params: invoiceParams, preview_data: {} },
    )

    expect(built.approvalVerifikat).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'c-1', userId: 'u-1' }), invoiceParams)
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(client, 'c-1', { entry_date: '2026-09-27', lines: bare(purchase) })
    expect(note?.text).toBe(ONE_Q3('leverantörsfakturans verifikation'))
    // The periods as data, for the rule that would book it without a person.
    expect(note?.periods).toEqual([{ ...Q3, rutor_change: { ruta48: 100 } }])
  })

  it('a supplier invoice dated in no filed period: the dry run is never run', async () => {
    filed.dates = new Set()

    expect(await stagedNote(tables({}).client, 'c-1', { operation_type: 'create_supplier_invoice_from_inbox', params: invoiceParams, preview_data: {} }, log)).toBeNull()
    expect(built.approvalVerifikat).not.toHaveBeenCalled()
  })

  it('a supplier invoice that posts nothing now (kontantmetoden, deferred booking) or registers a verifikat already posted: no note', async () => {
    built.approvalVerifikat.mockResolvedValue({ posts: 'nothing' })
    expect(await stagedNote(tables({}).client, 'c-1', { operation_type: 'create_supplier_invoice_from_inbox', params: invoiceParams, preview_data: {} }, log)).toBeNull()

    built.approvalVerifikat.mockClear()
    const registerBooked = { ...invoiceParams, mode: 'register_booked', journal_entry_id: 'e-1' }
    expect(await stagedNote(tables({}).client, 'c-1', { operation_type: 'create_supplier_invoice_from_inbox', params: registerBooked, preview_data: {} }, log)).toBeNull()
    expect(built.approvalVerifikat).not.toHaveBeenCalled()
    expect(leaf.filedPeriodVoucherWarning).not.toHaveBeenCalled()
  })

  it('a draft sent or marked sent: the invoice\'s verifikat on its invoice date, built from the invoice as it stands', async () => {
    const invoice = { id: 'inv-1', invoice_date: '2026-09-27', customer: { name: 'Kund AB' }, items: [] }
    const sale = [
      { account_number: '1510', debit_amount: 1250, credit_amount: 0 },
      { account_number: '3001', debit_amount: 0, credit_amount: 1000 },
      { account_number: '2611', debit_amount: 0, credit_amount: 250 },
    ]
    built.buildInvoiceJournalEntryInput.mockResolvedValue({ entry_date: '2026-09-27', lines: sale })
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta05: 1000, ruta10: 250 }))

    for (const operation_type of ['send_invoice', 'mark_invoice_sent']) {
      const { client, reads } = tables({ invoices: invoice })
      const note = await stagedNote(
        client,
        'c-1',
        { operation_type, params: { invoice_id: 'inv-1' }, preview_data: { will_post_journal_entry: true } },
        log,
      )
      expect(reads()).toEqual(['invoices'])
      expect(built.buildInvoiceJournalEntryInput).toHaveBeenLastCalledWith(client, 'c-1', invoice, 'aktiebolag', 'Kund AB')
      expect(leaf.filedPeriodVoucherWarning).toHaveBeenLastCalledWith(client, 'c-1', { entry_date: '2026-09-27', lines: sale })
      expect(note).toBe(ONE_Q3('fakturans verifikation'))
    }
  })

  it('a send that posts no verifikat (kontantmetoden, deferred booking, a quote) reads nothing', async () => {
    const { client, reads } = tables({})

    expect(await stagedNote(client, 'c-1', { operation_type: 'send_invoice', params: { invoice_id: 'inv-1' }, preview_data: { will_post_journal_entry: false } }, log)).toBeNull()
    expect(reads()).toEqual([])
  })

  it('a draft whose invoice date lies in no filed period builds nothing', async () => {
    const { client } = tables({ invoices: { id: 'inv-1', invoice_date: '2026-10-05', items: [] } })

    expect(await stagedNote(client, 'c-1', { operation_type: 'send_invoice', params: { invoice_id: 'inv-1' }, preview_data: { will_post_journal_entry: true } }, log)).toBeNull()
    expect(built.buildInvoiceJournalEntryInput).not.toHaveBeenCalled()
  })

  it('underlag booked in bulk: only the items whose row is dated in a filed period are prepared, asked only, and their warnings make the note', async () => {
    const { client } = tables({
      invoice_inbox_items: [
        { id: 'i-1', matched_transaction_id: 't-1' },
        { id: 'i-2', matched_transaction_id: 't-2' },
        { id: 'i-3', matched_transaction_id: null },
      ],
      transactions: [
        { id: 't-1', date: '2026-09-27' },
        { id: 't-2', date: '2026-10-05' },
      ],
    })
    const warning = q3Warning()
    built.bulkBookMatchedInboxItems.mockResolvedValue({
      booked: [],
      skipped: [{ item_id: 'i-1', reason: 'filed_vat_period', detail: 'sv', warning }],
    })
    const params = { item_ids: ['00000000-0000-4000-8000-000000000001'], category: 'expense_software', vat_treatment: 'standard_25' }

    const note = await stagedNote(client, 'c-1', { operation_type: 'bulk_book_inbox_items', params, preview_data: {} }, log)

    expect(note).toBe(ONE_Q3('bokningarna'))
    const [, userId, companyId, input, options] = built.bulkBookMatchedInboxItems.mock.calls[0]
    expect([userId, companyId]).toEqual(['u-1', 'c-1'])
    expect(input).toMatchObject({ category: 'expense_software', vat_treatment: 'standard_25', item_ids: ['i-1'] })
    expect(options.filedVat).toEqual({ askOnly: true, ask: expect.any(Function) })
    // The question the dashboard's Bokför valda asks, about a booking.
    await options.filedVat.ask('t-1', { category: 'expense_software' }, { onBooked: 'refuse' })
    expect(built.filedPeriodCategorizeWarning).toHaveBeenCalledWith(
      client, 'u-1', 'c-1', 't-1', { category: 'expense_software' }, expect.objectContaining({ onBooked: 'refuse', subject: 'booking' }),
    )
  })

  it('underlag whose rows lie in no filed period: nothing is prepared', async () => {
    const { client } = tables({
      invoice_inbox_items: [{ id: 'i-2', matched_transaction_id: 't-2' }],
      transactions: [{ id: 't-2', date: '2026-10-05' }],
    })
    const params = { item_ids: ['00000000-0000-4000-8000-000000000001'], category: 'expense_software' }

    expect(await stagedNote(client, 'c-1', { operation_type: 'bulk_book_inbox_items', params, preview_data: {} }, log)).toBeNull()
    expect(built.bulkBookMatchedInboxItems).not.toHaveBeenCalled()
  })

  it('a customer invoice created as a draft posts nothing at approval: not judged', async () => {
    const { client, reads } = tables({})

    expect(await stagedNote(client, 'c-1', { operation_type: 'create_invoice', params: { invoice_date: '2026-09-27' }, preview_data: {} }, log)).toBeNull()
    expect(reads()).toEqual([])
  })
})

describe('stagedFiledVatNote: verifikat a customer or supplier invoice proposal states', () => {
  const sale = [
    { account_number: '1930', debit_amount: 1250, credit_amount: 0, line_description: 'Betalning' },
    { account_number: '3001', debit_amount: 0, credit_amount: 1000 },
    { account_number: '2611', debit_amount: 0, credit_amount: 250 },
  ]

  it('a kontantfaktura: its one cash verifikat on the voucher date, nothing read', async () => {
    const { client, reads } = tables({})
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta05: 1000 }))

    const note = await stagedNote(
      client,
      'c-1',
      {
        operation_type: 'mark_invoice_sent',
        params: { invoice_id: 'inv-1', paid_at_issue: { account_number: '1930' } },
        preview_data: { will_post_journal_entry: true, voucher_date: '2026-09-27', journal_entry_preview: { lines: sale } },
      },
      log,
    )

    expect(reads()).toEqual([])
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(client, 'c-1', { entry_date: '2026-09-27', lines: bare(sale) })
    expect(note).toBe(ONE_Q3('fakturans verifikation'))
  })

  it('a payment: the sale booked first and the payment, each on its own date, one note for both', async () => {
    filed.dates = new Set(['2026-09-15', '2026-09-27'])
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta05: 1000 }))
    built.buildInvoiceJournalEntryInput.mockResolvedValue({ entry_date: '2026-09-15', lines: sale })
    const payment = [
      { account_number: '1930', debit_amount: 1250, credit_amount: 0 },
      { account_number: '1510', debit_amount: 0, credit_amount: 1250 },
    ]

    const note = await stagedFiledVatNote(
      { supabase: tables({ invoices: { id: 'inv-1', invoice_date: '2026-09-15', items: [] } }).client, companyId: 'c-1', userId: 'u-1', log: log as unknown as Logger },
      {
        operation_type: 'mark_invoice_paid',
        params: { invoice_id: 'inv-1' },
        preview_data: {
          payment_date: '2026-09-27',
          journal_entry_preview: { lines: payment },
          books_sale_first: true,
          sale_entry: { entry_date: '2026-09-15', lines: sale },
        },
      },
    )

    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(expect.anything(), 'c-1', { entry_date: '2026-09-15', lines: bare(sale) })
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(expect.anything(), 'c-1', { entry_date: '2026-09-27', lines: bare(payment) })
    expect(note?.text).toBe(ONE_Q3('bokningen'))
    // Two verifikat in one period: one period, what moves in it summed.
    expect(note?.periods).toEqual([{ ...Q3, rutor_change: { ruta05: 2000 } }])
  })

  it('the bulk Bokför: each invoice\'s verifikat as its dry run states it, nothing rebuilt, and a periodiserad line\'s months', async () => {
    filed.dates = new Set(['2026-09-27', '2026-07-31', '2026-08-31', '2026-09-30'])
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning())
    const periodised = {
      id: 'inv-9',
      invoice_date: '2026-11-20',
      vat_treatment: 'standard_25',
      currency: 'SEK',
      exchange_rate: null,
      items: [{ id: 'it-1', line_total: 3000, vat_rate: 0, line_type: 'service', accrual_period_start: '2026-07-01', accrual_period_end: '2026-09-30', accrual_balance_account: '1790' }],
    }
    const { client, calls } = tables({ invoices: [{ id: 'inv-1', invoice_date: '2026-09-27', items: [] }, periodised] })

    expect(
      await stagedNote(
        client,
        'c-1',
        {
          operation_type: 'bulk_book_invoices',
          params: {},
          preview_data: {
            results: [
              { id: 'inv-1', status: 'would_book', journal_entry: { entry_date: '2026-09-27', lines: sale } },
              { id: 'inv-9', status: 'would_book', journal_entry: { entry_date: '2026-11-20', lines: sale } },
              { id: 'inv-2', status: 'failed' },
            ],
          },
        },
        log,
      ),
    ).toBe(ONE_Q3('fakturornas verifikationer'))
    expect(built.buildInvoiceJournalEntryInput).not.toHaveBeenCalled()
    // Only the invoices that would book are read: a failed one books nothing.
    expect(calls('invoices', 'in')).toEqual([['id', ['inv-1', 'inv-9']]])
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(client, 'c-1', { entry_date: '2026-09-27', lines: bare(sale) })
    // The months the second invoice's line books, each on its own last day; its own verifikat lies in no filed period.
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledTimes(4)
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(client, 'c-1', expect.objectContaining({ entry_date: '2026-08-31' }))
    // The filing record is read once and handed to each check.
    expect(leaf.handedIn).toHaveBeenCalledWith('voucher', { filed: expect.any(Map) })
  })

  it('the deferred Bokför of a supplier invoice, and one marked as paid: the verifikat the preview states', async () => {
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning())
    const entry = { entry_date: '2026-09-27', lines: sale }
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['book_supplier_invoice', { journal_entry: entry }, 'leverantörsfakturans verifikation'],
      // Kontantmetoden: the payment books the purchase and its moms.
      ['mark_supplier_invoice_paid', { journal_entry: entry }, 'bokningen'],
    ]
    for (const [operation_type, preview_data, what] of cases) {
      leaf.filedPeriodVoucherWarning.mockClear()
      expect(await stagedNote(db().client, 'c-1', { operation_type, params: {}, preview_data }, log)).toBe(ONE_Q3(what))
      expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledTimes(1)
      expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(expect.anything(), 'c-1', { entry_date: '2026-09-27', lines: bare(sale) })
    }
  })
})

describe('stagedFiledVatNote: the rest of what approvals post (#4176)', () => {
  const sale = [
    { account_number: '1510', debit_amount: 1250, credit_amount: 0 },
    { account_number: '3001', debit_amount: 0, credit_amount: 1000 },
    { account_number: '2611', debit_amount: 0, credit_amount: 250 },
  ]

  it('a bank row matched to an invoice: the payment rows it states on the row\'s date, and the sale booked first as Bokför books it', async () => {
    filed.dates = new Set(['2026-09-15', '2026-09-27'])
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta05: 1000 }))
    built.buildInvoiceJournalEntryInput.mockResolvedValue({ entry_date: '2026-09-15', lines: sale })
    const { client } = tables({ invoices: { id: 'inv-1', invoice_date: '2026-09-15', items: [] } })
    const cash = [
      { account_number: '1930', description: 'Betalning', debit: 1250, credit: 0 },
      { account_number: '3001', description: 'Försäljning', debit: 0, credit: 1000 },
      { account_number: '2611', description: 'Moms', debit: 0, credit: 250 },
    ]

    const note = await stagedNote(
      client,
      'c-1',
      {
        operation_type: 'match_transaction_invoice',
        params: { transaction_id: 't-1', invoice_id: 'inv-1' },
        preview_data: { transaction_date: '2026-09-27', expected_lines: cash, books_sale_first: true, sale_entry: { entry_date: '2026-09-15', lines: sale } },
      },
      log,
    )

    expect(note).toBe(ONE_Q3('bokningen'))
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(expect.anything(), 'c-1', { entry_date: '2026-09-15', lines: bare(sale) })
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(expect.anything(), 'c-1', {
      entry_date: '2026-09-27',
      lines: cash.map((l) => ({ account_number: l.account_number, debit_amount: l.debit, credit_amount: l.credit })),
    })
  })

  it('a customer kreditfaktura: its verifikat reverses the original\'s on the day it is approved', async () => {
    const today = todayIsoStockholm()
    filed.dates = new Set([today])
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta05: -1000 }))
    const { client } = tables({
      invoices: invoiceReads({ id: 'inv-1', invoice_date: '2026-06-10', journal_entry_id: 'je-1', items: [] }),
      journal_entries: { entry_date: '2026-06-10', lines: sale },
    })

    const note = await stagedNote(
      client,
      'c-1',
      { operation_type: 'credit_invoice', params: { invoice_id: 'inv-1' }, preview_data: { posts_journal_entry: true, books_original_first: false } },
      log,
    )

    expect(note).toBe(ONE_Q3('kreditfakturan'))
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(client, 'c-1', {
      entry_date: today,
      lines: sale.map((l) => ({ account_number: l.account_number, debit_amount: l.credit_amount, credit_amount: l.debit_amount })),
    })
  })

  it('a customer kreditfaktura on an unbooked original: the original first, on its invoice date, as Bokför builds it', async () => {
    filed.dates = new Set(['2026-09-27'])
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta05: 1000 }))
    built.buildInvoiceJournalEntryInput.mockResolvedValue({ entry_date: '2026-09-27', lines: sale })
    const { client } = tables({ invoices: invoiceReads({ id: 'inv-1', invoice_date: '2026-09-27', journal_entry_id: null, items: [] }) })

    const note = await stagedNote(
      client,
      'c-1',
      { operation_type: 'credit_invoice', params: { invoice_id: 'inv-1' }, preview_data: { posts_journal_entry: true, books_original_first: true } },
      log,
    )

    expect(note).toBe(ONE_Q3('kreditfakturan'))
    // Only the original lies in the filed period; the credit note is dated today.
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledTimes(1)
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(client, 'c-1', { entry_date: '2026-09-27', lines: sale })
  })

  it('a customer kreditfaktura from an earlier draft books on the draft\'s own date', async () => {
    // Only the draft's date is filed: the original's date or the day would say nothing.
    filed.dates = new Set(['2026-09-20'])
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta05: -1000 }))
    const { client } = tables({
      invoices: invoiceReads(
        { id: 'inv-1', invoice_date: '2026-06-10', journal_entry_id: 'je-1', items: [] },
        { invoice_date: '2026-09-20', status: 'draft', journal_entry_id: null },
      ),
      journal_entries: { entry_date: '2026-06-10', lines: sale },
    })

    expect(
      await stagedNote(client, 'c-1', { operation_type: 'credit_invoice', params: { invoice_id: 'inv-1' }, preview_data: { posts_journal_entry: true } }, log),
    ).toBe(ONE_Q3('kreditfakturan'))
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(client, 'c-1', {
      entry_date: '2026-09-20',
      lines: sale.map((l) => ({ account_number: l.account_number, debit_amount: l.credit_amount, credit_amount: l.debit_amount })),
    })
  })

  it('a credit note left sent without its verifikat books on its own date; a cancelled one that never booked, on the day', async () => {
    filed.dates = new Set(['2026-09-20'])
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta05: -1000 }))
    const original = { id: 'inv-1', invoice_date: '2026-06-10', journal_entry_id: 'je-1', items: [] }
    const op = { operation_type: 'credit_invoice', params: { invoice_id: 'inv-1' }, preview_data: { posts_journal_entry: true } }

    const sent = tables({
      invoices: invoiceReads(original, { invoice_date: '2026-09-20', status: 'sent', journal_entry_id: null }),
      journal_entries: { entry_date: '2026-06-10', lines: sale },
    })
    expect(await stagedNote(sent.client, 'c-1', op, log)).toBe(ONE_Q3('kreditfakturan'))

    // createCreditNoteDraft reopens it dated today, which lies in no filed period here.
    const cancelled = tables({
      invoices: invoiceReads(original, { invoice_date: '2026-09-20', status: 'cancelled', journal_entry_id: null }),
      journal_entries: { entry_date: '2026-06-10', lines: sale },
    })
    expect(await stagedNote(cancelled.client, 'c-1', op, log)).toBeNull()
  })

  it('a customer kreditfaktura takes back the posted months of a momsfri line, on their own dates in an earlier fiscal year', async () => {
    filed.dates = new Set(['2025-07-31', '2025-08-31', '2025-10-31'])
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta42: -1000 }))
    const lines = [
      { account_number: '2970', debit_amount: 1000, credit_amount: 0 },
      { account_number: '3004', debit_amount: 0, credit_amount: 1000 },
    ]
    const months = [
      { id: 'e-1', status: 'posted', entry_date: '2025-07-31', lines },
      { id: 'e-2', status: 'posted', entry_date: '2025-08-31', lines },
    ]
    const { client, calls } = tables({
      invoices: invoiceReads({
        id: 'inv-1',
        invoice_date: '2025-07-01',
        journal_entry_id: 'je-1',
        items: [{ id: 'it-1', vat_rate: 0, accrual_period_start: '2025-07-01', accrual_period_end: '2026-06-30' }],
      }),
      // The months' verifikat by the ids the installments name; the original's by its own id.
      journal_entries: (chain: Array<{ method: string; args: unknown[] }>) => {
        const ids = chain.find((call) => call.method === 'in' && call.args[0] === 'id')?.args[1] as string[] | undefined
        if (ids) return { data: months.filter((month) => ids.includes(month.id)) }
        // No storno stands for either.
        if (chain.some((call) => call.args[0] === 'reverses_id')) return { data: [] }
        return {
          data: {
            entry_date: '2025-07-01',
            lines: [
              { account_number: '1510', debit_amount: 12000, credit_amount: 0 },
              { account_number: '2970', debit_amount: 0, credit_amount: 12000 },
            ],
          },
        }
      },
      accrual_schedules: [
        {
          id: 's-1',
          installments: [
            { status: 'posted', journal_entry_id: 'e-1' },
            { status: 'posted', journal_entry_id: 'e-2' },
            { status: 'pending', journal_entry_id: null },
          ],
        },
        // A line with moms: the declaration reads its months as nothing.
        { id: 's-2', installments: [{ status: 'posted', journal_entry_id: 'e-3' }] },
      ],
      'rpc:vat_invoice_deferral_schedules': [
        { schedule_id: 's-1', with_moms: false },
        { schedule_id: 's-2', with_moms: true },
      ],
      company_settings: { accounting_method: 'accrual' },
      fiscal_periods: [
        { period_start: '2025-01-01', period_end: '2025-12-31', is_closed: false, locked_at: null },
        { period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false, locked_at: null },
      ],
    })

    const note = await stagedNote(client, 'c-1', { operation_type: 'credit_invoice', params: { invoice_id: 'inv-1' }, preview_data: { posts_journal_entry: true } }, log)

    expect(note).toBe(ONE_Q3('kreditfakturan'))
    // Each storno on its month's own date, the month's lines the other way; the credit note itself is dated today,
    // so the original's verifikat is not read, and the months of the schedule with moms are not asked for.
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledTimes(2)
    expect(calls('journal_entries', 'in')).toEqual([['id', ['e-1', 'e-2']], ['reverses_id', ['e-1', 'e-2']]])
    expect(calls('journal_entries', 'eq').filter(([column]) => column === 'id')).toEqual([])
    for (const date of ['2025-07-31', '2025-08-31']) {
      expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(client, 'c-1', {
        entry_date: date,
        lines: [
          { account_number: '2970', debit_amount: 0, credit_amount: 1000 },
          { account_number: '3004', debit_amount: 1000, credit_amount: 0 },
        ],
        storno: true,
      })
    }
  })

  describe('a customer kreditfaktura\'s posted months, as the books carry them now (#5058)', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-12-13T12:00:00+01:00'))
    })
    afterEach(() => {
      vi.useRealTimers()
    })
    const monthLines = (amount: number) => [
      { account_number: '2970', debit_amount: amount, credit_amount: 0 },
      { account_number: '3004', debit_amount: 0, credit_amount: amount },
    ]
    const stornoLines = (amount: number) => [
      { account_number: '2970', debit_amount: 0, credit_amount: amount },
      { account_number: '3004', debit_amount: amount, credit_amount: 0 },
    ]
    const OPEN_2025 = { period_start: '2025-01-01', period_end: '2025-12-31', is_closed: false, locked_at: null }
    const OPEN_2026 = { period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false, locked_at: null }
    const op = { operation_type: 'credit_invoice', params: { invoice_id: 'inv-1' }, preview_data: { posts_journal_entry: true } }
    /** A booked invoice with a momsfri periodiserad line whose schedule posted the months on these verifikat. */
    const books = (
      entries: Array<{ id: string; status: string; entry_date: string; lines: unknown[]; correction_of_id?: string; reverses_id?: string }>,
      calendar: { years: unknown[]; lockedThrough?: string | null },
    ) =>
      tables({
        invoices: invoiceReads({
          id: 'inv-1',
          invoice_date: '2025-07-01',
          journal_entry_id: 'je-1',
          items: [{ id: 'it-1', vat_rate: 0, accrual_period_start: '2025-07-01', accrual_period_end: '2026-06-30' }],
        }),
        accrual_schedules: [
          {
            id: 's-1',
            installments: entries
              .filter((entry) => !entry.correction_of_id && !entry.reverses_id)
              .map((entry) => ({ status: 'posted', journal_entry_id: entry.id, entry: { entry_date: entry.entry_date, lines: entry.lines } })),
          },
        ],
        'rpc:vat_invoice_deferral_schedules': [{ schedule_id: 's-1', with_moms: false }],
        company_settings: { accounting_method: 'accrual', bookkeeping_locked_through: calendar.lockedThrough ?? null },
        fiscal_periods: calendar.years,
        // Each read answers by what it asks: the months by id, their stornos and any other standing one by reverses_id, the chain by id or correction_of_id.
        journal_entries: (chain: Array<{ method: string; args: unknown[] }>) => {
          const eq = (column: string) => chain.find((call) => call.method === 'eq' && call.args[0] === column)?.args[1]
          const ids = chain.find((call) => call.method === 'in' && call.args[0] === 'id')?.args[1] as string[] | undefined
          if (ids) return { data: entries.filter((entry) => ids.includes(entry.id)) }
          const stornoed = chain.find((call) => call.method === 'in' && call.args[0] === 'reverses_id')?.args[1] as string[] | undefined
          if (stornoed) return { data: entries.filter((entry) => entry.status === 'posted' && stornoed.includes(entry.reverses_id ?? '')) }
          const reverses = eq('reverses_id')
          if (reverses) return { data: entries.filter((entry) => entry.reverses_id === reverses && entry.status === 'posted').map(({ id }) => ({ id })) }
          const correctionOf = eq('correction_of_id')
          if (correctionOf) return { data: entries.filter((entry) => entry.correction_of_id === correctionOf).map(({ id }) => ({ id })) }
          return { data: entries.find((entry) => entry.id === eq('id')) ?? null }
        },
      })

    it('a month already stornoed posts nothing again; a corrected one is stornoed through its live correction, with its lines', async () => {
      filed.dates = new Set(['2025-07-31', '2025-08-31', '2025-09-30'])
      leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta42: 900 }))
      const { client } = books(
        [
          { id: 'e-1', status: 'reversed', entry_date: '2025-07-31', lines: monthLines(1000) },
          { id: 'e-2', status: 'reversed', entry_date: '2025-08-31', lines: monthLines(1000) },
          { id: 'e-2c', status: 'posted', entry_date: '2025-09-30', lines: monthLines(900), correction_of_id: 'e-2' },
        ],
        { years: [OPEN_2025, OPEN_2026] },
      )

      expect(await stagedNote(client, 'c-1', op, log)).toBe(ONE_Q3('kreditfakturan'))
      // The credit date lies in 2026, so the storno takes the correction's own date.
      expect(leaf.filedPeriodVoucherWarning.mock.calls.map((call) => call[2])).toEqual([
        { entry_date: '2025-09-30', lines: stornoLines(900), storno: true },
      ])
    })

    it('a storno a closed or locked year, or the lock date, would refuse is not judged', async () => {
      filed.dates = new Set(['2025-07-31'])
      leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta42: -1000 }))
      const month = [{ id: 'e-1', status: 'posted', entry_date: '2025-07-31', lines: monthLines(1000) }]

      for (const calendar of [
        { years: [{ ...OPEN_2025, is_closed: true }, OPEN_2026] },
        { years: [{ ...OPEN_2025, locked_at: '2026-02-01T00:00:00Z' }, OPEN_2026] },
        { years: [OPEN_2025, OPEN_2026], lockedThrough: '2025-12-31' },
      ]) {
        expect(await stagedNote(books(month, calendar).client, 'c-1', op, log)).toBeNull()
      }
      expect(leaf.filedPeriodVoucherWarning).not.toHaveBeenCalled()

      // The same month in an open year: its storno posts on its own date.
      expect(await stagedNote(books(month, { years: [OPEN_2025, OPEN_2026] }).client, 'c-1', op, log)).toBe(ONE_Q3('kreditfakturan'))
      expect(leaf.filedPeriodVoucherWarning.mock.calls.map((call) => call[2])).toEqual([
        { entry_date: '2025-07-31', lines: stornoLines(1000), storno: true },
      ])
    })

    it('a month a storno moved out of a locked year already reverses, though it stays posted, is not stornoed again', async () => {
      filed.dates = new Set(['2025-07-31'])
      leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta42: -1000 }))
      const { client } = books(
        [
          { id: 'e-1', status: 'posted', entry_date: '2025-07-31', lines: monthLines(1000) },
          { id: 'e-1s', status: 'posted', entry_date: '2026-01-15', lines: stornoLines(1000), reverses_id: 'e-1' },
        ],
        { years: [OPEN_2025, OPEN_2026] },
      )

      expect(await stagedNote(client, 'c-1', op, log)).toBeNull()
      expect(leaf.filedPeriodVoucherWarning).not.toHaveBeenCalled()
    })

    it('a month corrected out of a locked year, which stays posted there, is stornoed through its rättelse in the open one', async () => {
      filed.dates = new Set(['2024-12-31', '2025-07-15'])
      leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta42: -900 }))
      const { client } = books(
        [
          { id: 'e-1', status: 'posted', entry_date: '2024-12-31', lines: monthLines(1000) },
          { id: 'e-1s', status: 'posted', entry_date: '2025-07-15', lines: stornoLines(1000), reverses_id: 'e-1' },
          { id: 'e-1c', status: 'posted', entry_date: '2025-07-15', lines: monthLines(900), correction_of_id: 'e-1' },
        ],
        { years: [{ period_start: '2024-01-01', period_end: '2024-12-31', is_closed: false, locked_at: '2025-06-30T00:00:00Z' }, OPEN_2025, OPEN_2026] },
      )

      expect(await stagedNote(client, 'c-1', op, log)).toBe(ONE_Q3('kreditfakturan'))
      expect(leaf.filedPeriodVoucherWarning.mock.calls.map((call) => call[2])).toEqual([
        { entry_date: '2025-07-15', lines: stornoLines(900), storno: true },
      ])
    })

    it('months dated in no filed period: the lock date and the fiscal years are not read', async () => {
      filed.dates = new Set()
      const { client, reads } = books(
        [{ id: 'e-1', status: 'posted', entry_date: '2025-07-31', lines: monthLines(1000) }],
        { years: [OPEN_2025, OPEN_2026] },
      )

      expect(await stagedNote(client, 'c-1', op, log)).toBeNull()
      expect(reads()).not.toContain('fiscal_periods')
      expect(leaf.filedPeriodVoucherWarning).not.toHaveBeenCalled()
    })
  })

  it('a kreditfaktura that books the original first takes its months back on their own dates in an earlier year: together they move nothing', async () => {
    filed.dates = new Set(['2025-07-31', '2025-08-31', '2025-09-30'])
    // What a verifikat moves in ruta 42: its revenue accounts' credit less their debit.
    leaf.filedPeriodVoucherWarning.mockImplementation(
      async (_supabase: unknown, _companyId: unknown, posting: { lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }> }) => {
        const net = posting.lines
          .filter((line) => line.account_number.startsWith('3'))
          .reduce((sum, line) => sum + line.credit_amount - line.debit_amount, 0)
        return net === 0 ? null : q3Warning({ ruta42: net })
      },
    )
    built.buildInvoiceJournalEntryInput.mockResolvedValue({
      entry_date: '2025-11-20',
      lines: [
        { account_number: '1510', debit_amount: 3000, credit_amount: 0 },
        { account_number: '1790', debit_amount: 0, credit_amount: 3000 },
      ],
    })
    const invoice = {
      id: 'inv-1',
      invoice_date: '2025-11-20',
      vat_treatment: 'standard_25',
      currency: 'SEK',
      exchange_rate: null,
      journal_entry_id: null,
      items: [{ id: 'it-1', line_total: 3000, vat_rate: 0, line_type: 'service', accrual_period_start: '2025-07-01', accrual_period_end: '2025-09-30', accrual_balance_account: '1790' }],
    }
    const { client } = tables({
      invoices: invoiceReads(invoice),
      fiscal_periods: [
        { period_start: '2025-01-01', period_end: '2025-12-31' },
        { period_start: '2026-01-01', period_end: '2026-12-31' },
      ],
    })

    const note = await stagedNote(
      client,
      'c-1',
      { operation_type: 'credit_invoice', params: { invoice_id: 'inv-1' }, preview_data: { posts_journal_entry: true, books_original_first: true } },
      log,
    )

    expect(note).toBeNull()
    // Each month the Bokför step posts, and its storno on the same date.
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledTimes(6)
  })

  it('a kreditfaktura that posts nothing (an unpaid kontantmetod original) reads nothing', async () => {
    const { client, reads } = tables({})

    expect(
      await stagedNote(client, 'c-1', { operation_type: 'credit_invoice', params: { invoice_id: 'inv-1' }, preview_data: { posts_journal_entry: false } }, log),
    ).toBeNull()
    expect(reads()).toEqual([])
  })

  it('a supplier kreditfaktura: the original\'s rows reversed on the staged credit date, the original booked first on its own', async () => {
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning())
    const { client } = tables({
      supplier_invoices: { registration_journal_entry_id: 'je-2', payment_journal_entry_id: null },
      journal_entries: { entry_date: '2026-05-02', lines: purchase },
    })

    expect(
      await stagedNote(
        client,
        'c-1',
        { operation_type: 'credit_supplier_invoice', params: { supplier_invoice_id: 'si-1' }, preview_data: { credit_date: '2026-09-27', posts_journal_entry: true } },
        log,
      ),
    ).toBe(ONE_Q3('kreditfakturan'))
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(client, 'c-1', { entry_date: '2026-09-27', lines: bare(mirrored) })

    leaf.filedPeriodVoucherWarning.mockClear()
    filed.dates = new Set(['2026-09-20'])
    await stagedNote(
      tables({}).client,
      'c-1',
      {
        operation_type: 'credit_supplier_invoice',
        params: { supplier_invoice_id: 'si-1' },
        preview_data: {
          credit_date: '2026-10-05',
          posts_journal_entry: true,
          books_original_first: true,
          original_journal_entry: { entry_date: '2026-09-20', lines: purchase },
        },
      },
      log,
    )
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledTimes(1)
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(expect.anything(), 'c-1', { entry_date: '2026-09-20', lines: bare(purchase) })
  })

  describe('a supplier kreditfaktura\'s posted months (#5058)', () => {
    /** One month of an EU service (4535, ruta 21) deferred on 1790. */
    const monthLines = [
      { account_number: '4535', debit_amount: 1000, credit_amount: 0 },
      { account_number: '1790', debit_amount: 0, credit_amount: 1000 },
    ]
    const stornoLines = [
      { account_number: '4535', debit_amount: 0, credit_amount: 1000 },
      { account_number: '1790', debit_amount: 1000, credit_amount: 0 },
    ]
    const months = [
      { id: 'e-1', status: 'posted', entry_date: '2025-08-01', lines: monthLines },
      { id: 'e-2', status: 'posted', entry_date: '2026-09-01', lines: monthLines },
      { id: 'e-3', status: 'reversed', entry_date: '2025-07-01', lines: monthLines },
    ]
    const books = (year2025: Record<string, unknown> = {}, overrides: Record<string, unknown> = {}) =>
      tables({
        supplier_invoices: { registration_journal_entry_id: 'je-2', payment_journal_entry_id: null },
        accrual_schedules: [
          {
            installments: [
              ...months.map((month) => ({ status: 'posted', journal_entry_id: month.id })),
              { status: 'pending', journal_entry_id: null },
            ],
          },
        ],
        // The months by id, no storno or rättelse standing for any, and the original's verifikat by its own id.
        journal_entries: (chain: Array<{ method: string; args: unknown[] }>) => {
          const asked = (method: string, column: string) => chain.find((call) => call.method === method && call.args[0] === column)?.args[1]
          const ids = asked('in', 'id') as string[] | undefined
          if (ids) return { data: months.filter((month) => ids.includes(month.id)) }
          if (asked('in', 'reverses_id') || asked('eq', 'reverses_id') || asked('eq', 'correction_of_id')) return { data: [] }
          return { data: months.find((month) => month.id === asked('eq', 'id')) ?? { entry_date: '2025-07-01', lines: purchase } }
        },
        company_settings: { bookkeeping_locked_through: null },
        fiscal_periods: [
          { period_start: '2025-01-01', period_end: '2025-12-31', is_closed: false, locked_at: null, ...year2025 },
          { period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false, locked_at: null },
        ],
        ...overrides,
      })
    const credit = (creditDate: string, preview: Record<string, unknown> = {}) => ({
      operation_type: 'credit_supplier_invoice',
      params: { supplier_invoice_id: 'si-1' },
      preview_data: { credit_date: creditDate, posts_journal_entry: true, ...preview },
    })
    const judgedPostings = () => leaf.filedPeriodVoucherWarning.mock.calls.map((call) => call[2])

    it('an earlier year\'s month is taken back on its own date, though the credit note lies in no filed period', async () => {
      filed.dates = new Set(['2025-07-01', '2025-08-01'])
      leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta21: -1000 }))
      const { client, calls } = books()

      expect(await stagedNote(client, 'c-1', credit('2026-12-10'), log)).toBe(ONE_Q3('kreditfakturan'))
      // The month already stornoed (e-3) posts nothing again, and the original's verifikat is not read.
      expect(judgedPostings()).toEqual([{ entry_date: '2025-08-01', lines: stornoLines, storno: true }])
      expect(calls('accrual_schedules', 'eq')).toEqual([['company_id', 'c-1'], ['supplier_invoice_id', 'si-1']])
      expect(calls('supplier_invoices', 'eq')).toEqual([])
    })

    it('a month in the credit note\'s own year is taken back on the credit date, beside the credit verifikat', async () => {
      leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta21: -1000 }))

      expect(await stagedNote(books().client, 'c-1', credit('2026-09-27'), log)).toBe(ONE_Q3('kreditfakturan'))
      expect(judgedPostings()).toEqual([
        { entry_date: '2026-09-27', lines: bare(mirrored) },
        { entry_date: '2026-09-27', lines: stornoLines, storno: true },
      ])
    })

    it('a storno a closed year would refuse is not judged', async () => {
      filed.dates = new Set(['2025-08-01'])

      expect(await stagedNote(books({ is_closed: true }).client, 'c-1', credit('2026-12-10'), log)).toBeNull()
      expect(judgedPostings()).toEqual([])
    })

    it.each(['accrual_schedules', 'fiscal_periods'])('%s that cannot be read: the credit verifikat is judged all the same', async (table) => {
      leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning())
      const { client } = books({}, { [table]: () => ({ data: null, error: { message: 'timeout' } }) })

      expect(await stagedNote(client, 'c-1', credit('2026-09-27'), log)).toBe(ONE_Q3('kreditfakturan'))
      expect(judgedPostings()).toEqual([{ entry_date: '2026-09-27', lines: bare(mirrored) }])
      expect(log.warn).toHaveBeenCalledTimes(1)
    })

    it('an original booked first, or a credit that posts nothing, reads no months', async () => {
      const { client, reads } = books()
      await stagedNote(client, 'c-1', credit('2026-09-27', { books_original_first: true, original_journal_entry: { entry_date: '2026-09-20', lines: purchase } }), log)
      await stagedNote(client, 'c-1', credit('2026-09-27', { posts_journal_entry: false }), log)
      expect(reads()).not.toContain('accrual_schedules')
    })
  })

  it('a kundförlust: a confirmed write-off\'s rows on its date, a recovery planned at the click', async () => {
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta10: -250 }))
    const writeOff = [
      { account_number: '6351', debit_amount: 1000, credit_amount: 0 },
      { account_number: '2611', debit_amount: 250, credit_amount: 0 },
      { account_number: '1510', debit_amount: 0, credit_amount: 1250 },
    ]

    expect(
      await stagedNote(
        db().client,
        'c-1',
        {
          operation_type: 'record_customer_loss',
          params: { invoice_id: 'inv-1', kind: 'confirmed', entry_date: '2026-09-27', reason: 'Konkurs' },
          preview_data: { kind: 'confirmed', confirmed: { available: true, lines: writeOff } },
        },
        log,
      ),
    ).toBe(ONE_Q3('kundförlusten'))
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(expect.anything(), 'c-1', { entry_date: '2026-09-27', lines: writeOff })

    loss.loadCustomerLossState.mockResolvedValue({ ok: true, state: { confirmed: { id: 'wo-1' } } })
    loss.planRecovery.mockReturnValue({ ok: true, plan: { amount: 1250, received: 1250, net: 1000, vat: 250, shares: [{ account: '2611', rate: 25, vat: 250 }] } })
    expect(
      await stagedNote(
        db().client,
        'c-1',
        {
          operation_type: 'record_customer_loss',
          params: { invoice_id: 'inv-1', kind: 'recovered', entry_date: '2026-09-27', amount: 1250, payment_account: '1930', reason: 'Betalning' },
          preview_data: { kind: 'recovered' },
        },
        log,
      ),
    ).toBe(ONE_Q3('den återvunna kundförlusten'))
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenLastCalledWith(expect.anything(), 'c-1', {
      entry_date: '2026-09-27',
      lines: [
        { account_number: '1930', debit_amount: 1250, credit_amount: 0 },
        { account_number: '3950', debit_amount: 0, credit_amount: 1000 },
        { account_number: '2611', debit_amount: 0, credit_amount: 250 },
      ],
    })
  })

  it('a webshop order, a webshop day and a till\'s day: the verifikat each preview states', async () => {
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta05: 1000 }))
    for (const [operation_type, what] of [
      ['book_webshop_order', 'orderns verifikation'],
      ['book_webshop_day', 'dagens verifikation'],
      ['book_pos_sales_day', 'dagskassans verifikation'],
    ]) {
      expect(
        await stagedNote(db().client, 'c-1', { operation_type, params: {}, preview_data: { journal_entry: { entry_date: '2026-09-27', lines: sale } } }, log),
      ).toBe(ONE_Q3(what))
    }
  })

  it('an SIE file mailed to the inbox: every verifikat its proposal states, as the job prepared them', async () => {
    // lib/import/sie-mail-proposal.ts keeps the file as bytes, not file_content,
    // and lists every verifikat the approval adds.
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta05: 1000 }))
    expect(
      await stagedNote(db().client, 'c-1', {
        operation_type: 'import_sie',
        params: { on_existing_year: 'append_if_imported', file_base64: Buffer.from('#FLAGGA 0\n').toString('base64'), filename: 'kassa.si' },
        preview_data: { journal_entries: [{ entry_date: '2026-09-27', lines: sale }] },
      }, log),
    ).toBe(ONE_Q3('importen'))
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenLastCalledWith(expect.anything(), 'c-1', expect.objectContaining({ entry_date: '2026-09-27' }))
  })

  it('verifikat on 242x of one approval together, since one delivers what another paid, and the rest one by one', async () => {
    const paid = [{ account_number: '1930', debit_amount: 10000, credit_amount: 0 }, { account_number: '2420', debit_amount: 0, credit_amount: 8000 }, { account_number: '2611', debit_amount: 0, credit_amount: 2000 }]
    const delivered = [{ account_number: '2420', debit_amount: 8000, credit_amount: 0 }, { account_number: '3001', debit_amount: 0, credit_amount: 8000 }]
    const op = {
      operation_type: 'import_sie',
      params: { on_existing_year: 'append_if_imported' },
      preview_data: { journal_entries: [
        { entry_date: '2026-06-20', lines: paid }, { entry_date: '2026-09-27', lines: delivered }, { entry_date: '2026-09-27', lines: sale },
      ] },
    }
    leaf.filedPeriodVouchersWarning.mockResolvedValue(null)
    leaf.filedPeriodVoucherWarning.mockResolvedValue(null)

    expect(await stagedNote(db().client, 'c-1', op, log)).toBeNull()

    expect(leaf.filedPeriodVouchersWarning.mock.calls.map(([, , postings]) => postings)).toEqual([
      [expect.objectContaining({ entry_date: '2026-06-20' }), expect.objectContaining({ entry_date: '2026-09-27' })],
    ])
    expect(leaf.filedPeriodVoucherWarning.mock.calls.map(([, , posting]) => (posting as { lines: unknown }).lines)).toEqual([sale])
  })

  it('the storno of an advance dated before a filed period, which can change the period of its delivery', async () => {
    const reversal = { entry_date: '2026-06-20', lines: [{ account_number: '2420', debit_amount: 8000, credit_amount: 0 }] }
    const op = { operation_type: 'reverse_entry', params: { entry_id: 'e-1' }, preview_data: { reversal } }
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta05: 8000 }))
    expect(await stagedNote(db().client, 'c-1', op, log)).toBeNull()
    filed.before = new Set(['2026-06-20'])
    expect(await stagedNote(db().client, 'c-1', op, log)).toContain('2026-Q3')
    filed.before = new Set()
  })

  it('a bank row split over several invoices: the samlingsverifikation and a registration as stated, a sale first as Bokför books it', async () => {
    filed.dates = new Set(['2026-09-27', '2026-09-20', '2026-09-15'])
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning())
    built.buildInvoiceJournalEntryInput.mockResolvedValue({ entry_date: '2026-09-15', lines: sale })
    const rows = [
      { account_number: '1930', description: 'Bank', debit: 1250, credit: 0 },
      { account_number: '1510', description: 'Kundfaktura 1 av 2', debit: 0, credit: 1250 },
    ]
    // The deferred invoices are read together, in slices.
    const { client } = tables({ invoices: [{ id: 'inv-1', invoice_date: '2026-09-15', items: [] }] })

    const note = await stagedNote(
      client,
      'c-1',
      {
        operation_type: 'match_batch_allocate',
        params: {},
        preview_data: {
          expected_entry_date: '2026-09-27',
          expected_lines: rows,
          books_registration_first: true,
          registration_entries: [{ supplier_invoice_id: 'si-1', journal_entry: { entry_date: '2026-09-20', lines: purchase } }],
          books_sale_first: true,
          sale_entries: [{ invoice_id: 'inv-1', journal_entry: { entry_date: '2026-09-15', lines: sale } }],
        },
      },
      log,
    )

    expect(note).toBe(ONE_Q3('bokningen'))
    // One filing record for every verifikat of the approval.
    expect(filedVatPeriodsOfDates).toHaveBeenCalledTimes(1)
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(client, 'c-1', { entry_date: '2026-09-15', lines: sale })
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(client, 'c-1', { entry_date: '2026-09-20', lines: bare(purchase) })
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(client, 'c-1', {
      entry_date: '2026-09-27',
      lines: rows.map((l) => ({ account_number: l.account_number, debit_amount: l.debit, credit_amount: l.credit })),
    })
  })

  it('a verifikat or a bank row linked to an invoice: the sale booked first, nothing else; a link that books nothing reads nothing', async () => {
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta05: 1000 }))
    built.buildInvoiceJournalEntryInput.mockResolvedValue({ entry_date: '2026-09-27', lines: sale })
    for (const operation_type of ['link_invoice_voucher', 'link_transaction_journal_entry']) {
      const { client } = tables({ invoices: { id: 'inv-1', invoice_date: '2026-09-27', items: [] } })
      expect(
        await stagedNote(client, 'c-1', { operation_type, params: { invoice_id: 'inv-1' }, preview_data: { books_sale_first: true } }, log),
      ).toBe(ONE_Q3('fakturans verifikation'))
      const plain = tables({})
      expect(await stagedNote(plain.client, 'c-1', { operation_type, params: { invoice_id: 'inv-1' }, preview_data: {} }, log)).toBeNull()
      expect(plain.reads()).toEqual([])
    }
  })

  it('a verifikat linked to a supplier invoice: its registration first, as the preview states it', async () => {
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning())
    expect(
      await stagedNote(
        db().client,
        'c-1',
        {
          operation_type: 'link_supplier_invoice_voucher',
          params: { supplier_invoice_id: 'si-1' },
          preview_data: { books_registration_first: true, registration_entry: { entry_date: '2026-09-27', lines: purchase } },
        },
        log,
      ),
    ).toBe(ONE_Q3('leverantörsfakturans verifikation'))
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(expect.anything(), 'c-1', { entry_date: '2026-09-27', lines: bare(purchase) })
  })

  it('a periodiserad momsfri line: the months an issue books right after the invoice are asked, before the invoice date', async () => {
    filed.dates = new Set(['2026-07-31', '2026-08-31', '2026-09-30'])
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta42: 1000 }))
    const invoice = {
      id: 'inv-1',
      invoice_date: '2026-11-20',
      vat_treatment: 'standard_25',
      currency: 'SEK',
      exchange_rate: null,
      items: [
        // An upplupen intäkt without Swedish moms: its months keep the account reading.
        { id: 'it-1', line_total: 3000, vat_rate: 0, line_type: 'service', accrual_period_start: '2026-07-01', accrual_period_end: '2026-09-30', accrual_balance_account: '1790' },
        // With moms the declaration reads the sale in the invoice's period: its months are not asked.
        { id: 'it-2', line_total: 1200, vat_rate: 0.25, line_type: 'service', accrual_period_start: '2026-07-01', accrual_period_end: '2026-09-30', accrual_balance_account: '1790' },
      ],
    }
    const { client } = tables({ invoices: invoice })

    const note = await stagedNote(client, 'c-1', { operation_type: 'send_invoice', params: { invoice_id: 'inv-1' }, preview_data: { will_post_journal_entry: true } }, log)

    expect(note).toBe(ONE_Q3('fakturans verifikation'))
    // The invoice date lies in no filed period: its own verifikat is not built.
    expect(built.buildInvoiceJournalEntryInput).not.toHaveBeenCalled()
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledTimes(3)
    for (const monthEnd of ['2026-07-31', '2026-08-31', '2026-09-30']) {
      expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(client, 'c-1', {
        entry_date: monthEnd,
        lines: [
          { account_number: '1790', debit_amount: 1000, credit_amount: 0 },
          expect.objectContaining({ account_number: expect.stringMatching(/^3\d{3}$/), debit_amount: 0, credit_amount: 1000 }),
        ],
      })
    }
  })

  it('the deferred Bokför judges the invoice and its months as issuing does', async () => {
    built.buildInvoiceJournalEntryInput.mockResolvedValue({ entry_date: '2026-09-27', lines: sale })
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta05: 1000 }))
    const { client } = tables({ invoices: { id: 'inv-1', invoice_date: '2026-09-27', items: [] } })

    expect(await stagedNote(client, 'c-1', { operation_type: 'book_invoice', params: { invoice_id: 'inv-1' }, preview_data: {} }, log)).toBe(
      ONE_Q3('fakturans verifikation'),
    )
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(client, 'c-1', { entry_date: '2026-09-27', lines: sale })
  })
})

describe('stagedFiledVatNote: the rest of the types that post (#4191, #4655)', () => {
  const sale = [
    { account_number: '1930', debit_amount: 1250, credit_amount: 0 },
    { account_number: '3001', debit_amount: 0, credit_amount: 1000 },
    { account_number: '2611', debit_amount: 0, credit_amount: 250 },
  ]
  const swapped = (lines: Array<{ account_number: string; debit_amount: number; credit_amount: number }>) =>
    lines.map((l) => ({ account_number: l.account_number, debit_amount: l.credit_amount, credit_amount: l.debit_amount }))
  /** A month of a revenue periodisering: the interim account against the revenue account. */
  const month = (amount: number, target = '3001', interim = '2970') => [
    { account_number: interim, debit_amount: amount, credit_amount: 0 },
    { account_number: target, debit_amount: 0, credit_amount: amount },
  ]
  const ctxOf = (client: SupabaseClient) => ({ supabase: client, companyId: 'c-1', userId: 'u-1', log: log as unknown as Logger })
  /** The verifikat the one batch check was handed, in order. */
  const batchPostings = () => leaf.filedPeriodVouchersWarning.mock.calls.flatMap((call) => call[2] as unknown[])
  const YEAR_2026 = { start: '2026-01-01', end: '2026-12-31' }
  const OPEN_2026 = { period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false, locked_at: null }

  // An SIE file: an ingående balans written as a #VER, a sale in the filed
  // quarter, one after it, and one more on the quarter's last day.
  const SIE_HEAD = ['#FLAGGA 0', '#PROGRAM "Fortnox" "3.0"', '#SIETYP 4', '#ORGNR 5566778899']
  const SIE_ACCOUNTS = ['#KONTO 1930 "Bank"', '#KONTO 2611 "Utgående moms"', '#KONTO 3010 "Försäljning"']
  const SIE_VOUCHERS = [
    '#VER A 1 20260101 "Ingående balans"', '{', '#TRANS 1930 {} 1000.00', '#TRANS 2611 {} -1000.00', '}',
    '#VER A 2 20260927 "Faktura 2"', '{', '#TRANS 1930 {} 1250.00', '#TRANS 3010 {} -1000.00', '#TRANS 2611 {} -250.00', '}',
    '#VER A 3 20261005 "Faktura 3"', '{', '#TRANS 1930 {} 625.00', '#TRANS 3010 {} -500.00', '#TRANS 2611 {} -125.00', '}',
    '#VER A 4 20260930 "Faktura 4"', '{', '#TRANS 1930 {} 625.00', '#TRANS 3010 {} -500.00', '#TRANS 2611 {} -125.00', '}',
  ]
  const SIE = [...SIE_HEAD, '#RAR 0 20260101 20261231', ...SIE_ACCOUNTS, ...SIE_VOUCHERS].join('\n')
  // The file's 3010 is booked on 3001, the rest on their own numbers.
  const MAPPINGS = [['1930', '1930'], ['2611', '2611'], ['3010', '3001'], ['3001', '3001']].map(([sourceAccount, targetAccount]) => ({
    sourceAccount, sourceName: 'Konto', targetAccount, targetName: 'Konto', confidence: 1, matchType: 'exact', isOverride: false,
  }))
  const sieParams = { file_content: SIE, filename: 'bok.se', mappings: MAPPINGS, import_transactions: true }
  const siePreview = { fiscal_year: YEAR_2026 }
  const smallSale = (date: string) => ({
    entry_date: date,
    lines: [
      { account_number: '1930', debit_amount: 625, credit_amount: 0 },
      { account_number: '3001', debit_amount: 0, credit_amount: 500 },
      { account_number: '2611', debit_amount: 0, credit_amount: 125 },
    ],
  })

  it('an SIE file: the vouchers the job books in a filed period, mapped as it maps them, judged together; an ingående balans never', async () => {
    filed.dates = new Set(['2026-01-01', '2026-09-27', '2026-09-30'])
    leaf.filedPeriodVouchersWarning.mockResolvedValue(q3Warning({ ruta05: 1500, ruta10: 375, ruta49: 375 }))
    const { client, reads } = tables({})

    const note = await stagedFiledVatNote(ctxOf(client), { operation_type: 'import_sie', params: sieParams, preview_data: siePreview })

    expect(note?.text).toBe(ONE_Q3('importen'))
    expect(note?.periods).toEqual([{ ...Q3, rutor_change: { ruta05: 1500, ruta10: 375, ruta49: 375 } }])
    // The filing record is read once, for every day of the year staging resolved.
    expect(filedVatPeriodsOfDates).toHaveBeenCalledTimes(1)
    expect(vi.mocked(filedVatPeriodsOfDates).mock.calls[0][2]).toHaveLength(365)
    expect(leaf.filedPeriodVouchersWarning).toHaveBeenCalledTimes(1)
    const [supabase, companyId] = leaf.filedPeriodVouchersWarning.mock.calls[0]
    expect([supabase, companyId]).toEqual([client, 'c-1'])
    // The ingående balans on a filed day is not among them.
    expect(batchPostings()).toEqual([{ entry_date: '2026-09-27', lines: bare(sale) }, smallSale('2026-09-30')])
    // A first import reads nothing of the books: the file states it all.
    expect(reads()).toEqual([])
  })

  it('an SIE file with rows dated in another month: judged in the month the import books them, an append\'s the vouchers it adds', async () => {
    filed.dates = new Set(['2026-09-27'])
    leaf.filedPeriodVouchersWarning.mockResolvedValue(q3Warning({ ruta05: 500 }))
    const file = [...SIE_HEAD, '#RAR 0 20260101 20261231', ...SIE_ACCOUNTS, '#VER A 9 20261005 "September och oktober"', '{',
      '#TRANS 1930 {} 1250.00', '#TRANS 3010 {} -1000.00', '#TRANS 2611 {} -250.00',
      '#TRANS 1930 {} 625.00 20260927', '#TRANS 3010 {} -500.00 20260927', '#TRANS 2611 {} -125.00 20260927', '}'].join('\n')
    /** `year`: what the year's last import did with such rows. `booked`: the voucher as a whole, or its first part, is in the books. */
    const judged = async (params: Record<string, unknown>, { year, booked }: { year?: boolean; booked?: 'whole' | 'part' } = {}) => {
      leaf.filedPeriodVouchersWarning.mockClear()
      const { client, calls } = tables({
        fiscal_periods: { id: 'fp-2026' },
        sie_imports: year === undefined ? [] : [{ program: 'Fortnox', by_month: year }],
        'rpc:sie_append_plan': () => ({ data: (calls('rpc:sie_append_plan', 'rpc').at(-1)![0] as { p_entries: Array<{ sourceOrdinal: number }> }).p_entries
          .map(({ sourceOrdinal }) => ({ sourceOrdinal, entryId: null, voucher: null,
            verdict: (booked === 'whole' && sourceOrdinal === 0) || (booked === 'part' && sourceOrdinal === -1) ? 'present' : 'new' })) }),
      })
      await stagedNote(client, 'c-1', { operation_type: 'import_sie', params: { ...sieParams, file_content: file, ...params }, preview_data: siePreview }, log)
      return batchPostings()
    }
    // Booked on the voucher's date, in October, none of it is in the filed quarter.
    expect(await judged({})).toEqual([])
    expect(await judged({ split_vouchers_by_month: true })).toEqual([smallSale('2026-09-27')])
    const append = { on_existing_year: 'append' }
    expect(await judged(append)).toEqual([])
    expect(await judged({ ...append, split_vouchers_by_month: true })).toEqual([smallSale('2026-09-27')])
    expect(await judged(append, { year: true })).toEqual([smallSale('2026-09-27')])
    expect(await judged({ ...append, split_vouchers_by_month: false }, { year: true })).toEqual([])
    // Judged whole: a voucher the books hold, whichever way, adds nothing to the quarter.
    for (const booked of ['whole', 'part'] as const) expect(await judged({ ...append, split_vouchers_by_month: true }, { booked })).toEqual([])
  })

  it('an SIE file whose year holds no filed period is not even parsed again; one that imports no vouchers says nothing', async () => {
    filed.dates = new Set()
    const { client } = tables({})
    // No file could be read out of this: the year's days are asked first, and answer nothing.
    const unread = { ...sieParams, file_content: 'not an SIE file' }
    expect(await stagedNote(client, 'c-1', { operation_type: 'import_sie', params: unread, preview_data: siePreview }, log)).toBeNull()
    expect(filedVatPeriodsOfDates).toHaveBeenCalledTimes(1)
    expect(sieParsed.files).toEqual([])
    expect(log.warn).not.toHaveBeenCalled()

    filed.dates = new Set(['2026-09-27'])
    const noVouchers = { ...sieParams, import_transactions: false }
    expect(await stagedNote(client, 'c-1', { operation_type: 'import_sie', params: noVouchers, preview_data: siePreview }, log)).toBeNull()
    expect(leaf.filedPeriodVouchersWarning).not.toHaveBeenCalled()
  })

  it('an SIE file of a year with no filed period: its advances on 242x only, which change the filed period they are delivered in', async () => {
    filed.dates = new Set()
    filed.before = new Set(['2026-10-05'])
    leaf.filedPeriodVouchersWarning.mockResolvedValue(q3Warning({ ruta05: -500 }))
    const { client } = tables({})
    // The file's 3010 is booked on 2420: an advance with its moms. Its 3001 is not used.
    const onAdvances = MAPPINGS.map((m) => (m.sourceAccount === '3010' ? { ...m, targetAccount: '2420' } : m))
    const staged = (mappings: typeof MAPPINGS) =>
      stagedNote(client, 'c-1', { operation_type: 'import_sie', params: { ...sieParams, mappings }, preview_data: siePreview }, log)

    // Without an account for advances the file is not even parsed again.
    expect(await staged(MAPPINGS)).toBeNull()
    expect(sieParsed.files).toEqual([])

    expect(await staged(onAdvances)).toBe(ONE_Q3('importen'))
    expect((batchPostings() as Array<{ entry_date: string }>).map((posting) => posting.entry_date)).toEqual(['2026-09-27', '2026-10-05', '2026-09-30'])
    filed.before = new Set()
  })

  it('an SIE file without #RAR topping up an imported year: the year staging resolved, and only the vouchers the books do not hold', async () => {
    filed.dates = new Set(['2026-09-27', '2026-09-30'])
    leaf.filedPeriodVouchersWarning.mockResolvedValue(q3Warning({ ruta05: 500 }))
    const { client, calls } = tables({
      fiscal_periods: { id: 'fp-2026' },
      // A2 is booked already; A4 is new.
      'rpc:sie_append_plan': [
        { sourceOrdinal: 1, verdict: 'present', entryId: 'e-2', voucher: 'A2' },
        { sourceOrdinal: 3, verdict: 'new', entryId: null, voucher: null },
      ],
    })
    const withoutYear = [...SIE_HEAD, ...SIE_ACCOUNTS, ...SIE_VOUCHERS].join('\n')
    // An append books the file's vouchers whatever import_transactions says (appendJobOptions).
    const params = { ...sieParams, file_content: withoutYear, on_existing_year: 'append', import_transactions: false }

    const note = await stagedNote(client, 'c-1', { operation_type: 'import_sie', params, preview_data: siePreview }, log)

    expect(note).toBe(ONE_Q3('importen'))
    expect(batchPostings()).toEqual([smallSale('2026-09-30')])
    // Every import creates the accounts the kontoplan lacks; an append changes none already there.
    const { kontoplanAfter } = leaf.filedPeriodVouchersWarning.mock.calls[0][4] as { kontoplanAfter: (rows: unknown[]) => Array<Record<string, unknown>> }
    const existing = { account_number: '1930', account_name: 'Bank', account_class: 1, default_vat_rate: null, default_vat_treatment: null, vat_box: null }
    expect(kontoplanAfter([existing])).toEqual(
      expect.arrayContaining([existing, expect.objectContaining({ account_number: '3001', account_class: 3 })]),
    )
    // The verdicts are asked in the year staging resolved, for the vouchers dated in a filed period only.
    expect(calls('fiscal_periods', 'lte')).toEqual([['period_start', '2026-01-01']])
    const [{ p_period_id, p_source_program, p_entries }] = calls('rpc:sie_append_plan', 'rpc')[0] as Array<Record<string, unknown>>
    expect([p_period_id, p_source_program]).toEqual(['fp-2026', 'Fortnox'])
    expect((p_entries as Array<{ sourceOrdinal: number }>).map((entry) => entry.sourceOrdinal)).toEqual([1, 3])
  })

  it('a first import is judged by the kontoplan it leaves: the accounts it creates and the momskoder it was reviewed with', async () => {
    filed.dates = new Set(['2026-09-27'])
    leaf.filedPeriodVouchersWarning.mockResolvedValue(q3Warning({ ruta36: 800 }))
    const reviewed = [
      ...MAPPINGS.filter((mapping) => mapping.sourceAccount !== '3001'),
      // A custom export account the import creates, with the momskod the person reviewed.
      { sourceAccount: '3050', sourceName: 'Export', targetAccount: '3050', targetName: 'Export', confidence: 1, matchType: 'exact', isOverride: false,
        vatTreatmentReviewed: true, defaultVatTreatment: 'export_goods', defaultVatRate: null },
      // An account already there, reviewed as momsfri, under the file's own name.
      { sourceAccount: '3001', sourceName: 'Momsfria tjänster', targetAccount: '3001', targetName: 'Försäljning', confidence: 1, matchType: 'exact', isOverride: false,
        vatTreatmentReviewed: true, defaultVatTreatment: 'exempt', defaultVatRate: null },
    ]
    const { client } = tables({})

    expect(await stagedNote(client, 'c-1', { operation_type: 'import_sie', params: { ...sieParams, mappings: reviewed }, preview_data: siePreview }, log)).toBe(
      ONE_Q3('importen'),
    )
    const { kontoplanAfter } = leaf.filedPeriodVouchersWarning.mock.calls[0][4] as { kontoplanAfter: (rows: unknown[]) => Array<Record<string, unknown>> }
    const after = kontoplanAfter([{ account_number: '3001', account_name: 'Försäljning', account_class: 3, default_vat_rate: 0.25, default_vat_treatment: 'standard_25', vat_box: null }])
    expect(after).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ account_number: '3001', account_name: 'Momsfria tjänster', default_vat_treatment: 'exempt' }),
        expect.objectContaining({ account_number: '3050', account_class: 3, default_vat_treatment: 'export_goods' }),
      ]),
    )

    // Without the file's names the accounts keep theirs.
    leaf.filedPeriodVouchersWarning.mockClear()
    await stagedNote(client, 'c-1', { operation_type: 'import_sie', params: { ...sieParams, mappings: reviewed, update_account_names: false }, preview_data: siePreview }, log)
    const unnamed = leaf.filedPeriodVouchersWarning.mock.calls[0][4] as { kontoplanAfter: (rows: unknown[]) => Array<Record<string, unknown>> }
    expect(unnamed.kontoplanAfter([{ account_number: '3001', account_name: 'Försäljning', account_class: 3, default_vat_rate: 0.25, default_vat_treatment: 'standard_25', vat_box: null }]))
      .toEqual(expect.arrayContaining([expect.objectContaining({ account_number: '3001', account_name: 'Försäljning', default_vat_treatment: 'exempt' })]))
  })

  it('an SIE file with a voucher the job leaves out: the omföringsverifikation it books on the year\'s last day is judged too', async () => {
    filed.dates = new Set(['2026-09-27', '2026-12-31'])
    leaf.filedPeriodVouchersWarning.mockResolvedValue(q3Warning({ ruta05: 2000 }))
    const file = [
      ...SIE_HEAD, '#RAR 0 20260101 20261231', '#KONTO 1930 "Bank"', '#KONTO 2611 "Utgående moms"', '#KONTO 3001 "Försäljning"',
      '#UB 0 1930 2500.00', '#UB 0 2611 -500.00', '#RES 0 3001 -2000.00',
      '#VER A 1 20260927 "Faktura 1"', '{', '#TRANS 1930 {} 1250.00', '#TRANS 3001 {} -1000.00', '#TRANS 2611 {} -250.00', '}',
      // Ten kronor off: the job leaves it out and books the difference to #UB and #RES on the year's last day.
      '#VER A 2 20261215 "Faktura 2"', '{', '#TRANS 1930 {} 1250.00', '#TRANS 3001 {} -1000.00', '#TRANS 2611 {} -240.00', '}',
    ].join('\n')
    const { client } = tables({})

    expect(await stagedNote(client, 'c-1', { operation_type: 'import_sie', params: { ...sieParams, file_content: file }, preview_data: siePreview }, log)).toBe(
      ONE_Q3('importen'),
    )
    const postings = batchPostings() as Array<{ entry_date: string; lines: unknown[] }>
    expect(postings[0]).toEqual({ entry_date: '2026-09-27', lines: bare(sale) })
    expect(postings[1].entry_date).toBe('2026-12-31')
    expect(postings[1].lines).toEqual(
      expect.arrayContaining([
        { account_number: '1930', debit_amount: 1250, credit_amount: 0 },
        { account_number: '2611', debit_amount: 0, credit_amount: 250 },
        { account_number: '3001', debit_amount: 0, credit_amount: 1000 },
      ]),
    )
  })

  it('a year its system closed with class 9, which goes to 2999: the omföringsverifikation is judged as the job books it, without the year\'s sales again', async () => {
    filed.dates = new Set(['2026-12-31'])
    leaf.filedPeriodVouchersWarning.mockResolvedValue(q3Warning({ ruta05: 0 }))
    const mapped = (account: string, target: string) => ({ ...MAPPINGS[0], sourceAccount: account, targetAccount: target })
    const file = [
      ...SIE_HEAD, '#RAR 0 20260101 20261231', '#UB 0 1930 2000.00', '#UB 0 2099 -2000.00', '#RES 0 3001 -2050.00', '#RES 0 9010 50.00',
      '#VER A 1 20260201 "Bidrag"', '{', '#TRANS 1930 {} 1100.00', '#TRANS 3001 {} -1000.00', '#TRANS 9010 {} -100.00', '}',
      // 0099 has no target account: the job leaves this one out and makes up for it on the year's last day.
      '#VER A 2 20260301 "Bidrag 2"', '{', '#TRANS 1930 {} 900.00', '#TRANS 3001 {} -1000.00', '#TRANS 9010 {} 100.00', '#TRANS 0099 {} 1.00', '#TRANS 0099 {} -1.00', '}',
      '#VER A 3 20260401 "Maskintid"', '{', '#TRANS 9010 {} 50.00', '#TRANS 3001 {} -50.00', '}',
      '#VER A 4 20261231 "Årets resultat"', '{', '#TRANS 3001 {} 2050.00', '#TRANS 9010 {} -50.00', '#TRANS 2099 {} -2000.00', '}',
    ].join('\n')
    const { client } = tables({})

    await stagedNote(client, 'c-1', { operation_type: 'import_sie', params: { ...sieParams, mappings: [...MAPPINGS, mapped('2099', '2099'), mapped('9010', '2999')], file_content: file }, preview_data: siePreview }, log)
    const [, omforing] = batchPostings() as Array<{ entry_date: string; lines: unknown[] }>
    expect(omforing).toEqual({ entry_date: '2026-12-31', lines: expect.arrayContaining([
      { account_number: '1930', debit_amount: 900, credit_amount: 0 },
      { account_number: '3001', debit_amount: 0, credit_amount: 1000 },
      { account_number: '2999', debit_amount: 100, credit_amount: 0 },
    ]) })
    expect(omforing.lines).toHaveLength(3)
  })

  it('an SIE import undone: the storno of each verifikat it posted in a filed period, on its own date, with all its lines; its ingående balans never', async () => {
    leaf.filedPeriodVouchersWarning.mockResolvedValue(q3Warning({ ruta05: -1000, ruta10: -250, ruta49: -250 }))
    // A payroll voucher of more than one page of lines: its embed is cut short, so its lines are read again.
    const many = Array.from({ length: 1001 }, (_, i) => ({ id: `l-${String(i).padStart(4, '0')}`, account_number: '7010', debit_amount: 1, credit_amount: 0 }))
    const wholeLines = [...many, { id: 'l-9999', account_number: '1930', debit_amount: 0, credit_amount: 1001 }]
    const { client, calls } = tables({
      sie_imports: { fiscal_year_start: '2026-01-01', fiscal_year_end: '2026-12-31' },
      journal_entries: [
        { id: 'e-1', entry_date: '2026-09-27', source_type: 'import', lines: sale },
        { id: 'e-0', entry_date: '2026-09-27', source_type: 'opening_balance', lines: sale },
        { id: 'e-2', entry_date: '2026-09-27', source_type: 'import', lines: many.slice(0, 1000) },
      ],
      journal_entry_lines: (chain: Array<{ method: string; args: unknown[] }>) => {
        const range = chain.find((call) => call.method === 'range')?.args as [number, number] | undefined
        return { data: range ? wholeLines.slice(range[0], range[1] + 1) : wholeLines }
      },
    })

    const note = await stagedNote(client, 'c-1', { operation_type: 'undo_sie_import', params: { import_id: 'imp-1' }, preview_data: { import_id: 'imp-1' } }, log)

    expect(note).toBe(ONE_Q3('ångrandet av importen'))
    const [first, second] = batchPostings() as Array<{ entry_date: string; lines: unknown[]; storno: boolean }>
    expect(first).toEqual({ entry_date: '2026-09-27', lines: swapped(sale), storno: true, reverses_id: 'e-1' })
    expect(second.lines).toHaveLength(1002)
    // The import's own verifikat, posted, in the filed periods only.
    expect(calls('journal_entries', 'eq')).toEqual(
      expect.arrayContaining([['company_id', 'c-1'], ['import_batch_id', 'imp-1'], ['status', 'posted']]),
    )
    // Counted first, then read: both in the filed span only.
    expect(calls('journal_entries', 'gte')).toEqual([['entry_date', '2026-09-27'], ['entry_date', '2026-09-27']])
    expect(calls('journal_entries', 'lte')).toEqual([['entry_date', '2026-09-27'], ['entry_date', '2026-09-27']])
  })

  it('an SIE import undone: an advance on 242x dated before a filed period too, which was delivered in it; another import\'s never', async () => {
    filed.dates = new Set()
    filed.before = new Set(['2026-06-20'])
    leaf.filedPeriodVouchersWarning.mockResolvedValue(q3Warning({ ruta05: 8000 }))
    const paid = [{ account_number: '1930', debit_amount: 10000, credit_amount: 0 }, { account_number: '2420', debit_amount: 0, credit_amount: 8000 }, { account_number: '2611', debit_amount: 0, credit_amount: 2000 }]
    const advance = (id: string, more: Record<string, unknown> = {}) => ({ id, entry_date: '2026-06-20', source_type: 'import', status: 'posted', reverses_id: null, correction_of_id: null, lines: paid, ...more })
    const { client, calls } = tables({
      sie_imports: { fiscal_year_start: '2026-01-01', fiscal_year_end: '2026-12-31' },
      'rpc:get_entries_with_account_lines': [advance('a-1'), advance('a-2'), advance('a-3', { entry_date: '2026-06-21' }), advance('a-4', { status: 'reversed' })],
      'rpc:vat_declaration_special_entries': [],
      journal_entries: [{ id: 'a-1' }],
    })

    expect(await stagedNote(client, 'c-1', { operation_type: 'undo_sie_import', params: { import_id: 'imp-1' }, preview_data: {} }, log)).toBe(ONE_Q3('ångrandet av importen'))
    expect(batchPostings()).toEqual([{ entry_date: '2026-06-20', lines: swapped(paid), storno: true, reverses_id: 'a-1' }])
    expect(calls('journal_entries', 'eq')).toEqual([['company_id', 'c-1'], ['import_batch_id', 'imp-1']])
    expect(calls('journal_entries', 'in')).toEqual([['id', ['a-1', 'a-2']]])
    filed.before = new Set()
  })

  it('an SIE import undone: a year with no filed period reads none of its verifikat; too many to read says nothing', async () => {
    filed.dates = new Set()
    const unread = tables({ sie_imports: { fiscal_year_start: '2026-01-01', fiscal_year_end: '2026-12-31' } })
    expect(await stagedNote(unread.client, 'c-1', { operation_type: 'undo_sie_import', params: { import_id: 'imp-1' }, preview_data: {} }, log)).toBeNull()
    expect(unread.reads()).toEqual(['sie_imports'])

    // Past the bound, counted before any is read: nothing is read and nothing said.
    filed.dates = new Set(['2026-09-27'])
    const big = tables({
      sie_imports: { fiscal_year_start: '2026-01-01', fiscal_year_end: '2026-12-31' },
      journal_entries: (chain: Array<{ method: string; args: unknown[] }>) =>
        chain.some((call) => call.method === 'range') ? { data: [{ id: 'e-1', entry_date: '2026-09-27', source_type: 'import', lines: sale }] } : { data: null, count: 5001 },
    })
    expect(await stagedNote(big.client, 'c-1', { operation_type: 'undo_sie_import', params: { import_id: 'imp-1' }, preview_data: {} }, log)).toBeNull()
    expect(big.calls('journal_entries', 'range')).toEqual([])
    expect(leaf.filedPeriodVouchersWarning).not.toHaveBeenCalled()
  })

  it('a manual periodisering: the months due at approval, each on its posting day after the lock date, judged together', async () => {
    filed.dates = new Set(['2026-08-01', '2026-09-01'])
    leaf.filedPeriodVouchersWarning.mockResolvedValue(q3Warning({ ruta05: 3000 }))
    // The day after the lock date is the earliest a month posts on.
    const { client } = tables({ company_settings: { bookkeeping_locked_through: '2026-07-31' }, fiscal_periods: [OPEN_2026] })
    const preview = {
      direction: 'revenue',
      sourceKind: 'manual',
      balanceAccount: '2970',
      targetAccount: '3001',
      posting_floor_date: '2026-07-01',
      installments: [
        { period_month: '2026-07-01', amount: 1000 },
        { period_month: '2026-08-01', amount: 1000 },
        { period_month: '2026-09-01', amount: 1000 },
        { period_month: '2099-01-01', amount: 1000 },
      ],
    }

    const note = await stagedNote(client, 'c-1', { operation_type: 'create_accrual_schedule', params: {}, preview_data: preview }, log)

    expect(note).toBe(ONE_Q3('periodiseringen'))
    // July and August post on the day after the lock date; the month of 2099 is not due.
    expect(leaf.filedPeriodVouchersWarning).toHaveBeenCalledTimes(1)
    expect(batchPostings()).toEqual([
      { entry_date: '2026-08-01', lines: month(1000) },
      { entry_date: '2026-08-01', lines: month(1000) },
      { entry_date: '2026-09-01', lines: month(1000) },
    ])
  })

  it('a manual periodisering with a chosen day: each month on that day, and a month whose day is ahead not at all', async () => {
    filed.dates = new Set(['2026-08-31', '2026-09-30'])
    leaf.filedPeriodVouchersWarning.mockResolvedValue(q3Warning({ ruta05: 1000 }))
    const { client } = tables({ company_settings: { bookkeeping_locked_through: null }, fiscal_periods: [OPEN_2026] })
    const preview = {
      direction: 'revenue', balanceAccount: '2970', targetAccount: '3001', posting_floor_date: '2026-07-01', releaseDay: 31,
      installments: [
        { period_month: '2026-08-01', amount: 1000 },
        { period_month: '2026-09-01', amount: 1000 },
        { period_month: '2099-01-01', amount: 1000 },
      ],
    }

    expect(await stagedNote(client, 'c-1', { operation_type: 'create_accrual_schedule', params: {}, preview_data: preview }, log)).toBe(ONE_Q3('periodiseringen'))
    expect(batchPostings()).toEqual([
      { entry_date: '2026-08-31', lines: month(1000) },
      { entry_date: '2026-09-30', lines: month(1000) },
    ])
  })

  it('a manual periodisering: a month of a closed year lands on the next open year\'s first day, one in a locked year nowhere', async () => {
    filed.dates = new Set(['2026-01-01'])
    leaf.filedPeriodVouchersWarning.mockResolvedValue(q3Warning({ ruta05: 1000 }))
    const closed2025 = { period_start: '2025-01-01', period_end: '2025-12-31', is_closed: true, locked_at: null }
    const preview = {
      direction: 'revenue', balanceAccount: '2970', targetAccount: '3001', posting_floor_date: '2025-06-01',
      installments: [{ period_month: '2025-12-01', amount: 1000 }],
    }

    const open = tables({ company_settings: { bookkeeping_locked_through: null }, fiscal_periods: [closed2025, OPEN_2026] })
    expect(await stagedNote(open.client, 'c-1', { operation_type: 'create_accrual_schedule', params: {}, preview_data: preview }, log)).toBe(
      ONE_Q3('periodiseringen'),
    )
    expect(batchPostings()).toEqual([{ entry_date: '2026-01-01', lines: month(1000) }])

    leaf.filedPeriodVouchersWarning.mockClear()
    const locked = tables({
      company_settings: { bookkeeping_locked_through: null },
      fiscal_periods: [closed2025, { ...OPEN_2026, locked_at: '2026-12-01T10:00:00Z' }],
    })
    expect(await stagedNote(locked.client, 'c-1', { operation_type: 'create_accrual_schedule', params: {}, preview_data: preview }, log)).toBeNull()
    expect(leaf.filedPeriodVouchersWarning).not.toHaveBeenCalled()
  })

  it('a manual upplupen intäkt: each month on its own last day, and a month behind the lock date, which is refused, not at all', async () => {
    filed.dates = new Set(['2026-06-30', '2026-08-31'])
    leaf.filedPeriodVouchersWarning.mockResolvedValue(q3Warning({ ruta05: 400 }))
    const { client } = tables({ company_settings: { bookkeeping_locked_through: '2026-07-31' }, fiscal_periods: [OPEN_2026] })
    const preview = {
      direction: 'revenue', balanceAccount: '1790', targetAccount: '3001', posting_floor_date: '2026-12-01',
      installments: [{ period_month: '2026-06-01', amount: 400 }, { period_month: '2026-08-01', amount: 400 }],
    }

    expect(await stagedNote(client, 'c-1', { operation_type: 'create_accrual_schedule', params: {}, preview_data: preview }, log)).toBe(ONE_Q3('periodiseringen'))
    expect(batchPostings()).toEqual([{ entry_date: '2026-08-31', lines: month(400, '3001', '1790') }])
  })

  it('a manual periodisering whose due months lie in no filed period, or none of whose months is due, says nothing', async () => {
    filed.dates = new Set()
    const preview = (period_month: string) => ({
      direction: 'expense', balanceAccount: '1790', targetAccount: '5010', posting_floor_date: '2026-01-01',
      installments: [{ period_month, amount: 1000 }],
    })
    const due = tables({ company_settings: { bookkeeping_locked_through: null }, fiscal_periods: [OPEN_2026] })
    expect(await stagedNote(due.client, 'c-1', { operation_type: 'create_accrual_schedule', params: {}, preview_data: preview('2026-09-01') }, log)).toBeNull()

    const later = tables({})
    expect(await stagedNote(later.client, 'c-1', { operation_type: 'create_accrual_schedule', params: {}, preview_data: preview('2099-01-01') }, log)).toBeNull()
    expect(later.reads()).toEqual([])
    expect(leaf.filedPeriodVouchersWarning).not.toHaveBeenCalled()
  })

  it('a re-planned periodisering: the months its new plan has reached, on their posting days, by the schedule\'s own accounts', async () => {
    filed.dates = new Set(['2026-09-14'])
    leaf.filedPeriodVouchersWarning.mockResolvedValue(q3Warning({ ruta42: 500 }))
    const schedule = {
      direction: 'revenue', balance_account: '2970', target_account: '3004', posting_floor_date: '2026-01-01',
      dimensions: {}, invoice_id: null,
    }
    const preview = {
      accrual_schedule_id: 's-1',
      release_day_after: 14,
      after: [
        { period_month: '2026-09-01', amount: 500, booking_date: '2026-09-14' },
        { period_month: '2099-01-01', amount: 500, booking_date: '2099-01-14' },
      ],
    }
    const { client } = tables({ accrual_schedules: schedule, company_settings: { bookkeeping_locked_through: null }, fiscal_periods: [OPEN_2026] })

    expect(await stagedNote(client, 'c-1', { operation_type: 'replan_accrual_schedule', params: { accrual_schedule_id: 's-1' }, preview_data: preview }, log)).toBe(
      ONE_Q3('periodiseringen'),
    )
    expect(batchPostings()).toEqual([{ entry_date: '2026-09-14', lines: month(500, '3004') }])

    // A customer invoice's periodisering with moms: the declaration reads it as the sale, its months as nothing.
    leaf.filedPeriodVouchersWarning.mockClear()
    const withMoms = tables({
      accrual_schedules: { ...schedule, target_account: '3001', invoice_id: 'inv-1' },
      'rpc:vat_invoice_deferral_schedules': [{ schedule_id: 's-1', with_moms: true }],
      fiscal_periods: [OPEN_2026],
    })
    expect(await stagedNote(withMoms.client, 'c-1', { operation_type: 'replan_accrual_schedule', params: {}, preview_data: preview }, log)).toBeNull()
    expect(leaf.filedPeriodVouchersWarning).not.toHaveBeenCalled()

    // A new name alone moves no month, so its approval posts nothing.
    const renamed = tables({ accrual_schedules: schedule, fiscal_periods: [OPEN_2026] })
    const nameOnly = { ...preview, period_end_before: '2099-01-31', period_end_after: '2099-01-31', release_day_before: 14 }
    expect(await stagedNote(renamed.client, 'c-1', { operation_type: 'replan_accrual_schedule', params: {}, preview_data: nameOnly }, log)).toBeNull()
    expect(renamed.reads()).toEqual([])

    // No posting day in a filed period: the schedule is not read.
    filed.dates = new Set()
    const unread = tables({ accrual_schedules: schedule, fiscal_periods: [OPEN_2026] })
    expect(await stagedNote(unread.client, 'c-1', { operation_type: 'replan_accrual_schedule', params: {}, preview_data: preview }, log)).toBeNull()
    expect(unread.reads()).not.toContain('accrual_schedules')
  })

  describe('a manual periodisering undone', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] })
      vi.setSystemTime(new Date('2026-12-13T12:00:00+01:00'))
    })
    afterEach(() => {
      vi.useRealTimers()
    })
    const years = [
      { period_start: '2025-01-01', period_end: '2025-12-31', is_closed: false, locked_at: null },
      OPEN_2026,
    ]
    const preview = (...entryIds: string[]) => ({
      accrual_schedule_id: 's-1',
      reverse_months: entryIds.map((journal_entry_id) => ({ period_month: '2025-09-01', amount: 1000, journal_entry_id })),
    })

    it('each posted month stornoed, on its own date in an earlier year, else on the day of the approval', async () => {
      filed.dates = new Set(['2025-09-01', '2026-09-01'])
      leaf.filedPeriodVouchersWarning.mockResolvedValue(q3Warning({ ruta05: -1000 }))
      const months = [
        { id: 'e-1', status: 'posted', entry_date: '2025-09-01', lines: month(1000) },
        { id: 'e-2', status: 'posted', entry_date: '2026-09-01', lines: month(1000) },
      ]
      const { client } = tables({
        // The months by id; no storno stands for either (reverses_id).
        journal_entries: (chain: Array<{ method: string; args: unknown[] }>) => ({
          data: chain.some((call) => call.args[0] === 'reverses_id') ? [] : months,
        }),
        company_settings: { bookkeeping_locked_through: null },
        fiscal_periods: years,
      })

      expect(await stagedNote(client, 'c-1', { operation_type: 'cancel_accrual_schedule', params: {}, preview_data: preview('e-1', 'e-2') }, log)).toBe(
        ONE_Q3('ångrandet av periodiseringen'),
      )
      // The 2026 month is stornoed today, in no filed period: it is handed over and moves nothing filed.
      expect(batchPostings()).toEqual([
        { entry_date: '2025-09-01', lines: swapped(month(1000)), storno: true },
        { entry_date: '2026-12-13', lines: swapped(month(1000)), storno: true },
      ])
    })

    it('a month already stornoed posts nothing again; a storno in a closed year is refused, so not judged', async () => {
      filed.dates = new Set(['2025-09-01'])
      const reversed = tables({
        journal_entries: [{ id: 'e-1', status: 'reversed', entry_date: '2025-09-01', lines: month(1000) }],
        company_settings: { bookkeeping_locked_through: null },
        fiscal_periods: years,
      })
      expect(await stagedNote(reversed.client, 'c-1', { operation_type: 'cancel_accrual_schedule', params: {}, preview_data: preview('e-1') }, log)).toBeNull()
      expect(leaf.filedPeriodVouchersWarning).not.toHaveBeenCalled()

      const closed = tables({
        journal_entries: [{ id: 'e-1', status: 'posted', entry_date: '2025-09-01', lines: month(1000) }],
        company_settings: { bookkeeping_locked_through: null },
        fiscal_periods: [{ ...years[0], is_closed: true }, OPEN_2026],
      })
      expect(await stagedNote(closed.client, 'c-1', { operation_type: 'cancel_accrual_schedule', params: {}, preview_data: preview('e-1') }, log)).toBeNull()
      expect(batchPostings()).toEqual([])
    })

    it('a corrected month is stornoed through its live correction, on that correction\'s date and with its lines', async () => {
      filed.dates = new Set(['2025-09-30'])
      leaf.filedPeriodVouchersWarning.mockResolvedValue(q3Warning({ ruta05: -900 }))
      const original = { id: 'e-1', status: 'reversed', entry_date: '2025-09-01', lines: month(1000) }
      const correction = { id: 'e-1c', status: 'posted', entry_date: '2025-09-30', lines: month(900) }
      const { client } = tables({
        // Each read answers by what it asks: the months by id, the chain by id or correction_of_id.
        journal_entries: (chain: Array<{ method: string; args: unknown[] }>) => {
          const eq = (column: string) => chain.find((call) => call.method === 'eq' && call.args[0] === column)?.args[1]
          if (chain.some((call) => call.method === 'in' && call.args[0] === 'id')) return { data: [original] }
          if (eq('correction_of_id') === 'e-1') return { data: [{ id: 'e-1c' }] }
          const byId = [original, correction].find((entry) => entry.id === eq('id'))
          return { data: byId ?? null }
        },
        company_settings: { bookkeeping_locked_through: null },
        fiscal_periods: years,
      })

      expect(await stagedNote(client, 'c-1', { operation_type: 'cancel_accrual_schedule', params: {}, preview_data: preview('e-1') }, log)).toBe(
        ONE_Q3('ångrandet av periodiseringen'),
      )
      expect(batchPostings()).toEqual([{ entry_date: '2025-09-30', lines: swapped(month(900)), storno: true }])
    })

    it.each([
      ['with moms: the declaration reads its months as the sale, so nothing filed moves', true, null],
      ['without: its months are the revenue, and each storno takes one back', false, 'ångrandet av periodiseringen'],
    ])('a customer invoice\'s periodisering whose credit is finished here, %s', async (_case, withMoms, what) => {
      filed.dates = new Set(['2025-09-01'])
      leaf.filedPeriodVouchersWarning.mockResolvedValue(q3Warning({ ruta05: -1000 }))
      const { client } = tables({
        journal_entries: [{ id: 'e-1', status: 'posted', entry_date: '2025-09-01', lines: month(1000) }],
        accrual_schedules: { direction: 'revenue', invoice_id: 'inv-1' },
        'rpc:vat_invoice_deferral_schedules': [{ schedule_id: 's-1', with_moms: withMoms }],
        company_settings: { bookkeeping_locked_through: null },
        fiscal_periods: years,
      })

      expect(await stagedNote(client, 'c-1', { operation_type: 'cancel_accrual_schedule', params: {}, preview_data: preview('e-1') }, log)).toBe(
        what && ONE_Q3(what),
      )
    })

    it('a lock date or fiscal years that cannot be read: no note, and the staging goes on', async () => {
      filed.dates = new Set(['2025-09-01'])
      const { client } = tables({
        journal_entries: [{ id: 'e-1', status: 'posted', entry_date: '2025-09-01', lines: month(1000) }],
        company_settings: () => ({ data: null, error: { message: 'timeout' } }),
        fiscal_periods: years,
      })

      expect(await stagedNote(client, 'c-1', { operation_type: 'cancel_accrual_schedule', params: {}, preview_data: preview('e-1') }, log)).toBeNull()
      expect(log.warn).toHaveBeenCalledTimes(1)
      expect(leaf.filedPeriodVouchersWarning).not.toHaveBeenCalled()
    })

    it('months dated in no filed period: the lock date and the fiscal years are not read', async () => {
      filed.dates = new Set()
      const { client, reads } = tables({ journal_entries: [{ id: 'e-1', status: 'posted', entry_date: '2025-09-01', lines: month(1000) }] })

      expect(await stagedNote(client, 'c-1', { operation_type: 'cancel_accrual_schedule', params: {}, preview_data: preview('e-1') }, log)).toBeNull()
      // The months, and whether a storno stands for one of them.
      expect(reads()).toEqual(['journal_entries', 'journal_entries'])
    })
  })

  it('a received självfaktura under faktureringsmetoden: its verifikat on the invoice date, built from the staged invoice', async () => {
    built.buildInvoiceJournalEntryInput.mockResolvedValue({ entry_date: '2026-09-27', lines: sale })
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta05: 1000, ruta10: 250 }))
    const items = [{ sort_order: 0, description: 'Konsult', quantity: 10, unit: 'tim', unit_price: 100, line_total: 1000, vat_rate: 25, vat_amount: 250 }]
    const params = {
      customer_id: 'cust-1', external_invoice_number: 'SF-17', invoice_date: '2026-09-27', received_date: '2026-10-02',
      due_date: '2026-10-27', currency: 'SEK', items: [{ description: 'Konsult', quantity: 10, unit: 'tim', unit_price: 100, vat_rate: 25 }],
    }
    const preview = {
      ...params, items, customer_name: 'Kund AB', subtotal: 1000, vat_amount: 250, total: 1250, total_sek: 1250,
      vat_treatment: 'standard_25', posts_on_approval: true,
    }
    const { client } = tables({})

    const note = await stagedNote(client, 'c-1', { operation_type: 'create_self_billed_invoice', params, preview_data: preview }, log)

    expect(note).toBe(ONE_Q3('självfakturans verifikation'))
    expect(built.buildInvoiceJournalEntryInput).toHaveBeenCalledWith(
      client,
      'c-1',
      expect.objectContaining({
        is_self_billed: true, invoice_date: '2026-09-27', currency: 'SEK', items, total: 1250, vat_amount: 250,
        vat_treatment: 'standard_25', total_sek: null, exchange_rate: null,
      }),
      'aktiebolag',
      'Kund AB',
    )
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(client, 'c-1', { entry_date: '2026-09-27', lines: sale })

    // Kontantmetoden posts nothing at approval; a date in no filed period builds nothing.
    built.buildInvoiceJournalEntryInput.mockClear()
    const cash = tables({})
    expect(await stagedNote(cash.client, 'c-1', { operation_type: 'create_self_billed_invoice', params, preview_data: { ...preview, posts_on_approval: false } }, log)).toBeNull()
    expect(cash.reads()).toEqual([])
    filed.dates = new Set()
    expect(await stagedNote(client, 'c-1', { operation_type: 'create_self_billed_invoice', params, preview_data: preview }, log)).toBeNull()
    expect(built.buildInvoiceJournalEntryInput).not.toHaveBeenCalled()
  })

  it('an avyttring: the voucher the preview states, on its date; one that posts nothing says nothing', async () => {
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta10: 2500 }))
    const lines = [
      { account_number: '1930', debit: 12500, credit: 0, description: 'Försäljning' },
      { account_number: '1229', debit: 30000, credit: 0, description: null },
      { account_number: '1220', debit: 0, credit: 40000, description: null },
      { account_number: '2611', debit: 0, credit: 2500, description: null },
    ]
    const { client } = tables({})

    expect(
      await stagedNote(client, 'c-1', { operation_type: 'dispose_asset', params: {}, preview_data: { posts_journal_entry: true, disposed_at: '2026-09-27', lines } }, log),
    ).toBe(ONE_Q3('avyttringen'))
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(client, 'c-1', {
      entry_date: '2026-09-27',
      lines: lines.map((l) => ({ account_number: l.account_number, debit_amount: l.debit, credit_amount: l.credit })),
    })
    leaf.filedPeriodVoucherWarning.mockClear()
    expect(
      await stagedNote(client, 'c-1', { operation_type: 'dispose_asset', params: {}, preview_data: { posts_journal_entry: false, disposed_at: '2026-09-27', lines: [] } }, log),
    ).toBeNull()
    expect(leaf.filedPeriodVoucherWarning).not.toHaveBeenCalled()
  })

  it('a supplier invoice\'s credit undone: the credit verifikat reversed on its own date, its lines read only then', async () => {
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta48: 100 }))
    const credit = swapped(bare(purchase))
    const { client, read } = db({ source_type: 'supplier_invoice_registered', lines: credit })
    const preview = { posts_storno: true, storno_date: '2026-09-27', credit_journal_entry_id: 'e-9' }

    expect(await stagedNote(client, 'c-1', { operation_type: 'uncredit_supplier_invoice', params: {}, preview_data: preview }, log)).toBe(
      ONE_Q3('ångrandet av krediteringen'),
    )
    expect(read).toHaveBeenCalledWith('journal_entries', expect.any(String), { id: 'e-9', company_id: 'c-1' })
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(client, 'c-1', { entry_date: '2026-09-27', lines: bare(purchase), storno: true, reverses_id: 'e-9' })

    read.mockClear()
    filed.dates = new Set()
    expect(await stagedNote(client, 'c-1', { operation_type: 'uncredit_supplier_invoice', params: {}, preview_data: preview }, log)).toBeNull()
    expect(await stagedNote(client, 'c-1', { operation_type: 'uncredit_supplier_invoice', params: {}, preview_data: { ...preview, posts_storno: false } }, log)).toBeNull()
    expect(read).not.toHaveBeenCalled()
  })

  it('an utlägg: the verifikat its dry run states, on the expense date; removed, its storno on the same date', async () => {
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta48: 100 }))
    const verifikat = { description: 'Utlägg: Loopia', lines: purchase, total_debit: 500, total_credit: 500 }

    expect(
      await stagedNote(db().client, 'c-1', { operation_type: 'create_expense_claim', params: {}, preview_data: { expense_date: '2026-09-27', verifikat } }, log),
    ).toBe(ONE_Q3('utlägget'))
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(expect.anything(), 'c-1', { entry_date: '2026-09-27', lines: bare(purchase) })

    leaf.filedPeriodVoucherWarning.mockClear()
    const { client, reads } = tables({ journal_entries: { entry_date: '2026-09-27', lines: purchase } })
    expect(
      await stagedNote(client, 'c-1', { operation_type: 'delete_expense_claim', params: {}, preview_data: { action: 'storno', journal_entry_id: 'e-1' } }, log),
    ).toBe(ONE_Q3('borttagningen av utlägget'))
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(client, 'c-1', { entry_date: '2026-09-27', lines: swapped(bare(purchase)), storno: true, reverses_id: 'e-1' })

    // A removal whose verifikat is gone, or already reversed, posts nothing.
    const none = tables({})
    expect(await stagedNote(none.client, 'c-1', { operation_type: 'delete_expense_claim', params: {}, preview_data: { action: 'row_only', journal_entry_id: null } }, log)).toBeNull()
    expect(await stagedNote(none.client, 'c-1', { operation_type: 'delete_expense_claim', params: {}, preview_data: { action: 'reuse_reversal', journal_entry_id: 'e-1' } }, log)).toBeNull()
    expect(none.reads()).toEqual([])
    expect(reads()).toEqual(['journal_entries'])
  })

  it('an utlägg dated in no filed period says nothing', async () => {
    filed.dates = new Set()
    const verifikat = { lines: purchase }
    expect(await stagedNote(db().client, 'c-1', { operation_type: 'create_expense_claim', params: {}, preview_data: { expense_date: '2026-10-05', verifikat } }, log)).toBeNull()
    expect(leaf.filedPeriodVoucherWarning).not.toHaveBeenCalled()
  })

  it('a draft issued through Peppol: booked as the single send books it, when issuing books it', async () => {
    built.buildInvoiceJournalEntryInput.mockResolvedValue({ entry_date: '2026-09-27', lines: sale })
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta05: 1000 }))
    const invoice = { id: 'inv-1', invoice_date: '2026-09-27', document_type: 'invoice', vat_treatment: 'standard_25', customer: { name: 'Kund AB' }, items: [] }
    const row = { operation_type: 'send_invoice_peppol', params: { invoice_id: 'inv-1' }, preview_data: { will_issue_invoice: true } }

    const accrual = tables({ invoices: invoice, company_settings: { accounting_method: 'accrual', defer_invoice_booking: false } })
    expect(await stagedNote(accrual.client, 'c-1', row, log)).toBe(ONE_Q3('fakturans verifikation'))
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(accrual.client, 'c-1', { entry_date: '2026-09-27', lines: sale })

    // Kontantmetoden books a domestic sale at payment; an invoice already issued is only sent.
    leaf.filedPeriodVoucherWarning.mockClear()
    const cash = tables({ invoices: invoice, company_settings: { accounting_method: 'cash', defer_invoice_booking: false } })
    expect(await stagedNote(cash.client, 'c-1', row, log)).toBeNull()
    const sent = tables({})
    expect(await stagedNote(sent.client, 'c-1', { ...row, preview_data: { will_issue_invoice: false } }, log)).toBeNull()
    expect(sent.reads()).toEqual([])
    expect(leaf.filedPeriodVoucherWarning).not.toHaveBeenCalled()
  })

  it('a payout from the collections provider: the voucher the preview states, on its payment date', async () => {
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning({ ruta48: 20 }))
    const voucher_lines = [
      { account_number: '1930', debit: 980, credit: 0 },
      { account_number: '6570', debit: 80, credit: 0 },
      { account_number: '2641', debit: 20, credit: 0 },
      { account_number: '1689', debit: 0, credit: 1080 },
    ]
    const preview = { payment_date: '2026-09-27', already_booked: false, voucher_lines }

    expect(await stagedNote(db().client, 'c-1', { operation_type: 'book_collection_settlement', params: {}, preview_data: preview }, log)).toBe(
      ONE_Q3('avräkningen'),
    )
    expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(expect.anything(), 'c-1', {
      entry_date: '2026-09-27',
      lines: voucher_lines.map((l) => ({ account_number: l.account_number, debit_amount: l.debit, credit_amount: l.credit })),
    })
    leaf.filedPeriodVoucherWarning.mockClear()
    expect(await stagedNote(db().client, 'c-1', { operation_type: 'book_collection_settlement', params: {}, preview_data: { ...preview, already_booked: true } }, log)).toBeNull()
    expect(leaf.filedPeriodVoucherWarning).not.toHaveBeenCalled()
  })

  it('an avyttring, a removed utlägg, a Peppol draft or a payout dated in no filed period: nothing judged, nothing built', async () => {
    filed.dates = new Set()
    const rows = [
      { operation_type: 'dispose_asset', params: {}, preview_data: { posts_journal_entry: true, disposed_at: '2026-10-05', lines: [{ account_number: '2611', debit: 0, credit: 250 }, { account_number: '1930', debit: 250, credit: 0 }] } },
      { operation_type: 'delete_expense_claim', params: {}, preview_data: { action: 'storno', journal_entry_id: 'e-1' } },
      { operation_type: 'send_invoice_peppol', params: { invoice_id: 'inv-1' }, preview_data: { will_issue_invoice: true } },
      { operation_type: 'book_collection_settlement', params: {}, preview_data: { payment_date: '2026-10-05', voucher_lines: [{ account_number: '2641', debit: 20, credit: 0 }, { account_number: '1930', debit: 0, credit: 20 }] } },
    ]
    for (const row of rows) {
      const { client } = tables({
        journal_entries: { entry_date: '2026-10-05', lines: purchase },
        invoices: { id: 'inv-1', invoice_date: '2026-10-05', document_type: 'invoice', items: [] },
        company_settings: { accounting_method: 'accrual', defer_invoice_booking: false },
      })
      expect(await stagedNote(client, 'c-1', row, log)).toBeNull()
    }
    expect(leaf.filedPeriodVoucherWarning).not.toHaveBeenCalled()
    expect(built.buildInvoiceJournalEntryInput).not.toHaveBeenCalled()
  })

  it('types read to the posting and left out: nothing asked, nothing read', async () => {
    for (const operation_type of [
      'approve_supplier_invoice',
      'record_expense_payout',
      'match_expense_payout',
      'link_expense_payout',
      'reconciliation_residual',
      'undo_bank_import',
      'link_credit_note_to_invoice',
      'post_kontantmetod_cutoff',
      'book_counterparty_setoff',
      'set_off_supplier_credit',
      'book_collected_payment',
      'match_ready_supplier_payments',
    ]) {
      const { client, reads } = tables({})
      const preview = { entry_date: '2026-09-27', date: '2026-09-27', lines: purchase, verifikat: { lines: purchase } }
      expect(await stagedNote(client, 'c-1', { operation_type, params: { supplier_invoice_id: 'si-1' }, preview_data: preview }, log)).toBeNull()
      expect(reads()).toEqual([])
    }
    expect(filedVatPeriodsOfDates).not.toHaveBeenCalled()
  })
})
