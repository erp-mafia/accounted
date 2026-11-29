/**
 * The filed-momsperiod note on a staged operation (../filed-vat-note.ts):
 * which dates each judged type is asked about, what it hands the VAT block's
 * check, read off the staged row, and the note it becomes. The filed periods
 * and the check are stubbed here; the real chain is
 * lib/vat/__tests__/filed-period-chain.test.ts, and the check's own test is
 * lib/vat/__tests__/voucher-filed-period-warning.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'

const filed = vi.hoisted(() => ({ dates: new Set<string>() }))
vi.mock('@/lib/vat/filed-period-for-date', () => ({
  filedVatPeriodsOfDates: vi.fn(async (_s: unknown, _c: unknown, dates: readonly string[]) => {
    const q3 = { tax_period: '2026-Q3', period_start: '2026-07-01', period_end: '2026-09-30', filed_on: '2026-11-11' }
    return new Map(dates.filter((d) => filed.dates.has(d)).map((d) => [d, q3]))
  }),
}))
const leaf = vi.hoisted(() => ({ filedPeriodVoucherWarning: vi.fn() }))
vi.mock('@/lib/vat/voucher-filed-period-warning', async (importOriginal) => ({
  describeFiledPeriods: (await importOriginal<typeof import('@/lib/vat/voucher-filed-period-warning')>()).describeFiledPeriods,
  filedPeriodVoucherWarning: leaf.filedPeriodVoucherWarning,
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

import type { Logger } from '@/lib/logger'
import { createTableMockSupabase } from '@/tests/helpers'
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

  it('a makulering: the storno\'s mirrored lines on the storno\'s date, as an ingående balans when the original is one', async () => {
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

/** A database that answers each table's reads with its rows, and records the tables read. */
function tables(rows: Record<string, unknown>) {
  const { supabase, tables: read } = createTableMockSupabase(
    Object.fromEntries(Object.entries(rows).map(([table, data]) => [table, { data }])),
  )
  return { client: supabase as unknown as SupabaseClient, reads: read }
}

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
    const payment = [
      { account_number: '1930', debit_amount: 1250, credit_amount: 0 },
      { account_number: '1510', debit_amount: 0, credit_amount: 1250 },
    ]

    const note = await stagedFiledVatNote(
      { supabase: db().client, companyId: 'c-1', userId: 'u-1', log: log as unknown as Logger },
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

  it('the deferred Bokför of a customer or a supplier invoice, and the bulk Bokför: the verifikat each preview states', async () => {
    leaf.filedPeriodVoucherWarning.mockResolvedValue(q3Warning())
    const entry = { entry_date: '2026-09-27', lines: sale }
    const cases: Array<[string, Record<string, unknown>, string]> = [
      ['book_invoice', { journal_entry: entry }, 'fakturans verifikation'],
      ['book_supplier_invoice', { journal_entry: entry }, 'leverantörsfakturans verifikation'],
      [
        'bulk_book_invoices',
        { results: [{ id: 'inv-1', status: 'would_book', journal_entry: entry }, { id: 'inv-2', status: 'failed' }] },
        'fakturornas verifikationer',
      ],
    ]
    for (const [operation_type, preview_data, what] of cases) {
      leaf.filedPeriodVoucherWarning.mockClear()
      expect(await stagedNote(db().client, 'c-1', { operation_type, params: {}, preview_data }, log)).toBe(ONE_Q3(what))
      expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledTimes(1)
      expect(leaf.filedPeriodVoucherWarning).toHaveBeenCalledWith(expect.anything(), 'c-1', { entry_date: '2026-09-27', lines: bare(sale) })
    }
  })
})
