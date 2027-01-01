/**
 * Moving a supplier-invoice line to another account keeps its dimensions.
 *
 * The registration verifikat aggregates the cost per (account, dimensions
 * bag). The move used to add every replacement line untagged and, on an
 * aggregated verifikat, strike every line on the old account whatever its
 * bag: the moved cost lost its projekt, and the costs of OTHER items on the
 * same account were merged into one untagged rest line.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createTableMockSupabase, type TableMockResult } from '@/tests/helpers'

const { strikeLines } = vi.hoisted(() => ({ strikeLines: vi.fn() }))
vi.mock('@/lib/core/bookkeeping/journal-entry-corrections', () => ({
  strikeJournalEntryLines: (...args: unknown[]) => strikeLines(...args),
}))
vi.mock('@/lib/bookkeeping/account-backfill', () => ({
  backfillStandardBASAccounts: vi.fn().mockResolvedValue([]),
}))

import { planAccountMove, bookedItemDimensions, moveSupplierInvoiceItemAccount } from '../item-account'
import { buildSupplierInvoiceRegistrationEntryInput } from '@/lib/bookkeeping/supplier-invoice-entries'
import { headlineAmount } from '@/components/pending-operations/review-model'
import type { SupplierInvoice, SupplierInvoiceItem } from '@/types'

const line = (
  id: string,
  account_number: string,
  debit_amount: number,
  dimensions: Record<string, string> = {},
  line_description: string | null = 'Leverantörsfaktura F-1',
) => ({ id, account_number, debit_amount, credit_amount: 0, line_description, dimensions })

describe('planAccountMove keeps the moved cost tagged and leaves other bags alone', () => {
  it('exact, tagged: of two equal amounts on the account, the line with the item\'s bag is moved, bag and all', () => {
    const plan = planAccountMove(
      [line('l1', '6110', 100, { '6': 'P001' }), line('l2', '6110', 100, { '6': 'P002' }), line('l3', '2641', 50)],
      '6110', '6550', 100, 'Kablar', { '6': 'P002' },
    )

    expect(plan).toEqual({
      strike: ['l2'],
      add: [{ account_number: '6550', debit_amount: 100, credit_amount: 0, line_description: 'Leverantörsfaktura F-1', dimensions: { '6': 'P002' } }],
    })
  })

  it('exact, retagged after posting: the replacement keeps the struck line\'s current bag', () => {
    const plan = planAccountMove(
      [line('l1', '6110', 100, { '6': 'P009' }), line('l2', '2641', 25)],
      '6110', '6550', 100, 'Kablar', { '6': 'P001' },
    )

    expect(plan?.strike).toEqual(['l1'])
    expect(plan?.add).toEqual([expect.objectContaining({ account_number: '6550', debit_amount: 100, dimensions: { '6': 'P009' } })])
  })

  it('aggregate with two bags on the account: only the matching bag\'s line is split, the other stays', () => {
    // Items A (P001, 100) and C (P001, 200) were aggregated on one line; item
    // B (P002, 100) has its own. The old planner took B's line for A, since
    // it carries exactly A's amount.
    const plan = planAccountMove(
      [line('l1', '6110', 300, { '6': 'P001' }), line('l2', '6110', 100, { '6': 'P002' })],
      '6110', '6550', 100, 'Kablar', { '6': 'P001' },
    )

    expect(plan).toEqual({
      strike: ['l1'],
      add: [
        { account_number: '6110', debit_amount: 200, credit_amount: 0, line_description: 'Leverantörsfaktura F-1', dimensions: { '6': 'P001' } },
        { account_number: '6550', debit_amount: 100, credit_amount: 0, line_description: 'Kablar', dimensions: { '6': 'P001' } },
      ],
    })
  })

  it('an untagged item never takes a tagged neighbour\'s cost into its untagged rest line', () => {
    const plan = planAccountMove(
      [line('l1', '6110', 300), line('l2', '6110', 500, { '6': 'P001' })],
      '6110', '6550', 100, 'Kablar',
    )

    expect(plan).toEqual({
      strike: ['l1'],
      add: [
        { account_number: '6110', debit_amount: 200, credit_amount: 0, line_description: 'Leverantörsfaktura F-1' },
        { account_number: '6550', debit_amount: 100, credit_amount: 0, line_description: 'Kablar' },
      ],
    })
  })

  it('keys an account dimension rule added at booking stay on the moved line', () => {
    const plan = planAccountMove(
      [line('l1', '6110', 100, { '1': 'KS01', '6': 'P001' }), line('l2', '6110', 100, { '1': 'KS01', '6': 'P002' })],
      '6110', '6550', 100, 'Kablar', { '6': 'P001' },
    )

    expect(plan?.strike).toEqual(['l1'])
    expect(plan?.add[0]?.dimensions).toEqual({ '1': 'KS01', '6': 'P001' })
  })

  it('refuses rather than guesses when two other bags could each be the item\'s', () => {
    expect(
      planAccountMove(
        [line('l1', '6110', 100, { '6': 'P002' }), line('l2', '6110', 100, { '6': 'P003' })],
        '6110', '6550', 100, 'Kablar', { '6': 'P001' },
      ),
    ).toBeNull()
  })

  it('bookedItemDimensions merges the item\'s bag over the invoice default, as the registration did', () => {
    expect(bookedItemDimensions({ '1': 'KS01', '6': 'P001' }, { '6': 'P002' })).toEqual({ '1': 'KS01', '6': 'P002' })
    expect(bookedItemDimensions(null, null)).toEqual({})
  })
})

describe('moveSupplierInvoiceItemAccount carries the bag into the rättelse', () => {
  const invoiceRow = {
    id: 'inv-1',
    status: 'registered',
    registration_journal_entry_id: 'je-1',
    default_dimensions: { '1': 'KS01' },
  }
  const itemRow = { id: 'item-1', account_number: '6110', line_total: 100, description: 'Kablar', dimensions: { '6': 'P001' } }
  const verifikat = [
    line('l1', '6110', 300, { '1': 'KS01', '6': 'P001' }),
    line('l2', '6110', 100, { '1': 'KS01', '6': 'P002' }),
    line('l3', '2641', 100, { '1': 'KS01' }),
  ]
  const ctx = (supabase: unknown) => ({
    supabase: supabase as never,
    companyId: 'company-1',
    userId: 'user-1',
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
  })

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('carries the warnings of the rättelse in the preview, for the one who approves the move', async () => {
    const warning = { code: 'PERSONBIL_VAT_ABOVE_HALF', message_sv: 'Högst hälften', message_en: 'At most half' }
    const { supabase } = createTableMockSupabase({
      supplier_invoices: { data: invoiceRow },
      supplier_invoice_items: { data: itemRow },
      journal_entry_lines: { data: verifikat },
    })
    strikeLines.mockResolvedValue({ ok: true, dryRun: true, preview: { warnings: [warning] } })
    const outcome = await moveSupplierInvoiceItemAccount(ctx(supabase), 'inv-1', 'item-1', '5615', { dryRun: true })
    if (!outcome.ok || !outcome.dryRun) throw new Error('expected a dry-run preview')
    expect(outcome.preview.warnings).toEqual([warning])
  })

  it('strikes only the item\'s line and adds the split lines with its bag', async () => {
    const { supabase } = createTableMockSupabase({
      supplier_invoices: { data: invoiceRow },
      supplier_invoice_items: [{ data: itemRow }, { data: [{ id: 'item-1' }] }],
      journal_entry_lines: { data: verifikat },
    })
    strikeLines.mockResolvedValue({ ok: true, data: {} })

    const outcome = await moveSupplierInvoiceItemAccount(ctx(supabase), 'inv-1', 'item-1', '6550')

    expect(outcome).toEqual({ ok: true, data: { changed: true, corrected: true } })
    expect(strikeLines).toHaveBeenCalledWith(expect.anything(), 'je-1', {
      strike_line_ids: ['l1'],
      lines: [
        { account_number: '6110', debit_amount: 200, credit_amount: 0, line_description: 'Leverantörsfaktura F-1', dimensions: { '1': 'KS01', '6': 'P001' } },
        { account_number: '6550', debit_amount: 100, credit_amount: 0, line_description: 'Kablar', dimensions: { '1': 'KS01', '6': 'P001' } },
      ],
    })
  })

  it('a failed read of the invoice or the item stops the move as a failure, never "not found", writing nothing', async () => {
    const timeout = { message: 'canceling statement due to statement timeout', code: '57014' }
    const cases: Array<Record<string, TableMockResult>> = [
      { supplier_invoices: { data: null, error: timeout } },
      { supplier_invoices: { data: invoiceRow }, supplier_invoice_items: { data: null, error: timeout } },
    ]
    for (const tables of cases) {
      const { supabase, calls } = createTableMockSupabase(tables)

      const outcome = await moveSupplierInvoiceItemAccount(ctx(supabase), 'inv-1', 'item-1', '6550')

      expect(outcome).toMatchObject({ ok: false, code: 'SI_ITEM_ACCOUNT_UPDATE_FAILED', error: { code: '57014' } })
      expect(calls.filter((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.method))).toEqual([])
      expect(strikeLines).not.toHaveBeenCalled()
    }
  })

  it('refuses to move a row to the payable account, on the dry run too, writing nothing', async () => {
    for (const options of [{}, { dryRun: true }]) {
      const { supabase, calls } = createTableMockSupabase({
        supplier_invoices: { data: invoiceRow },
        supplier_invoice_items: { data: itemRow },
      })
      expect(await moveSupplierInvoiceItemAccount(ctx(supabase), 'inv-1', 'item-1', '2441', options)).toMatchObject({
        ok: false, code: 'SI_ITEM_ACCOUNT_PAYABLE',
        details: { field: 'account_number', account_number: '2441', supplier_invoice_item_id: 'item-1' },
      })
      expect(calls.filter((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.method))).toEqual([])
    }
  })

  it('the dry run shows the bag the moved cost keeps and hands the tagged lines to the rättelse preview', async () => {
    const { supabase } = createTableMockSupabase({
      supplier_invoices: { data: invoiceRow },
      supplier_invoice_items: { data: itemRow },
      journal_entry_lines: { data: verifikat },
    })
    strikeLines.mockImplementation(async (_ctx, _entryId, input) => ({ ok: true, dryRun: true, preview: { added_lines: input.lines } }))

    const outcome = await moveSupplierInvoiceItemAccount(ctx(supabase), 'inv-1', 'item-1', '6550', { dryRun: true })

    if (!outcome.ok || !outcome.dryRun) throw new Error('expected a dry-run preview')
    const preview = outcome.preview as {
      dimensions: Record<string, string>
      rattelse: { added_lines: Array<{ dimensions: Record<string, string> }> }
    }
    expect(preview.dimensions).toEqual({ '1': 'KS01', '6': 'P001' })
    expect(preview.rattelse.added_lines.map((l) => l.dimensions)).toEqual([
      { '1': 'KS01', '6': 'P001' },
      { '1': 'KS01', '6': 'P001' },
    ])
    expect(strikeLines).toHaveBeenCalledWith(expect.anything(), 'je-1', expect.objectContaining({ strike_line_ids: ['l1'] }), { dryRun: true })
  })

  it('reverts the item and answers SI_ITEM_ACCOUNT_NO_MATCHING_LINE when the lines are ambiguous', async () => {
    const { supabase, findCalls } = createTableMockSupabase({
      supplier_invoices: { data: { ...invoiceRow, default_dimensions: {} } },
      supplier_invoice_items: [{ data: itemRow }, { data: [{ id: 'item-1' }] }, { data: null }],
      journal_entry_lines: { data: [line('l1', '6110', 100, { '6': 'P002' }), line('l2', '6110', 100, { '6': 'P003' })] },
    })

    const outcome = await moveSupplierInvoiceItemAccount(ctx(supabase), 'inv-1', 'item-1', '6550')

    expect(outcome).toMatchObject({ ok: false, code: 'SI_ITEM_ACCOUNT_NO_MATCHING_LINE' })
    expect(strikeLines).not.toHaveBeenCalled()
    expect(findCalls('supplier_invoice_items', 'update').map((c) => c[0])).toEqual([
      { account_number: '6550' },
      { account_number: '6110' },
    ])
  })
})

// A foreign-currency invoice: the registration verifikat books each line in
// SEK (toSekOrThrow at the invoice's stored rate, rounded per line), while
// supplier_invoice_items.line_total stays in the invoice currency. The move
// used to compare and move the foreign figure as if it were kronor.
describe('moveSupplierInvoiceItemAccount on a foreign-currency invoice', () => {
  const RATE = 11.45237
  const ctx = (supabase: unknown) => ({
    supabase: supabase as never,
    companyId: 'company-1',
    userId: 'user-1',
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
  })
  const eurInvoice = {
    id: 'inv-1',
    status: 'registered',
    registration_journal_entry_id: 'je-1',
    default_dimensions: {},
    currency: 'EUR',
    exchange_rate: RATE,
  }
  const eurItem = (id: string, account_number: string, line_total: number) => ({
    id,
    account_number,
    line_total,
    description: `Rad ${id}`,
    dimensions: {},
    vat_rate: 0.25,
    vat_amount: Math.round(line_total * 0.25 * 100) / 100,
    sort_order: 0,
  })

  /** The registration verifikat the real generator books for these items. */
  async function registrationLines(items: ReturnType<typeof eurItem>[]) {
    const { supabase } = createTableMockSupabase({ fiscal_periods: { data: [{ id: 'fp-1' }] } })
    const input = await buildSupplierInvoiceRegistrationEntryInput(
      supabase as never,
      'company-1',
      {
        ...eurInvoice,
        supplier_invoice_number: 'F-1',
        arrival_number: 7,
        invoice_date: '2026-09-01',
        reverse_charge: false,
        vat_treatment: 'standard_25',
        total: items.reduce((s, i) => s + i.line_total + i.vat_amount, 0),
      } as unknown as SupplierInvoice,
      items as unknown as SupplierInvoiceItem[],
      'swedish_business',
      'Leverantör AB',
    )
    return input!.lines.map((l, index) => ({ id: `l${index}`, ...l, dimensions: l.dimensions ?? {} }))
  }
  const bookedOn = (lines: Array<{ account_number: string; debit_amount: number }>, account: string) =>
    lines.find((l) => l.account_number === account)!.debit_amount

  beforeEach(() => {
    vi.clearAllMocks()
    strikeLines.mockResolvedValue({ ok: true, data: {} })
  })

  it('exact: strikes and re-adds the kronor the registration booked for the line', async () => {
    const itemA = eurItem('a', '6110', 100.5)
    const verifikat = await registrationLines([itemA, eurItem('b', '6540', 25)])
    const { supabase } = createTableMockSupabase({
      supplier_invoices: { data: eurInvoice },
      supplier_invoice_items: [{ data: itemA }, { data: [{ id: 'a' }] }],
      journal_entry_lines: { data: verifikat },
    })

    const outcome = await moveSupplierInvoiceItemAccount(ctx(supabase), 'inv-1', 'a', '6550')

    expect(outcome).toEqual({ ok: true, data: { changed: true, corrected: true } })
    const booked6110 = bookedOn(verifikat, '6110')
    expect(booked6110).toBe(1150.96) // 100.50 EUR at 11.45237, rounded to the öre
    const { strike_line_ids, lines } = strikeLines.mock.calls[0][2]
    expect(strike_line_ids).toEqual([verifikat.find((l) => l.account_number === '6110')!.id])
    expect(lines).toEqual([expect.objectContaining({ account_number: '6550', debit_amount: booked6110, credit_amount: 0 })])
  })

  it('aggregate: the split moves exactly what the registration books for the line alone', async () => {
    const itemA = eurItem('a', '6110', 100.5)
    const itemC = eurItem('c', '6110', 40)
    const verifikat = await registrationLines([itemA, itemC])
    const { supabase } = createTableMockSupabase({
      supplier_invoices: { data: eurInvoice },
      supplier_invoice_items: [{ data: itemA }, { data: [{ id: 'a' }] }],
      journal_entry_lines: { data: verifikat },
    })

    await moveSupplierInvoiceItemAccount(ctx(supabase), 'inv-1', 'a', '6550')

    // Parity with the generator itself: what it books for A alone moves, what
    // it books for C alone stays.
    const aloneA = bookedOn(await registrationLines([itemA]), '6110')
    const aloneC = bookedOn(await registrationLines([itemC]), '6110')
    const { lines } = strikeLines.mock.calls[0][2]
    expect(lines).toEqual([
      expect.objectContaining({ account_number: '6110', debit_amount: aloneC }),
      expect.objectContaining({ account_number: '6550', debit_amount: aloneA }),
    ])
    expect(Math.round((aloneA + aloneC) * 100) / 100).toBe(bookedOn(verifikat, '6110'))
  })

  it('the dry run states the invoice currency its amount is in, so the review never shows it as kronor', async () => {
    const itemA = eurItem('a', '6110', 100.5)
    const verifikat = await registrationLines([itemA])
    const { supabase } = createTableMockSupabase({
      supplier_invoices: { data: eurInvoice },
      supplier_invoice_items: { data: itemA },
      journal_entry_lines: { data: verifikat },
    })
    strikeLines.mockResolvedValue({ ok: true, dryRun: true, preview: {} })

    const outcome = await moveSupplierInvoiceItemAccount(ctx(supabase), 'inv-1', 'a', '6550', { dryRun: true })

    if (!outcome.ok || !outcome.dryRun) throw new Error('expected a dry-run preview')
    expect(outcome.preview).toMatchObject({ amount: 100.5, currency: 'EUR', amount_sek: bookedOn(verifikat, '6110') })
    expect(headlineAmount({ preview_data: outcome.preview as never })).toEqual({ value: 100.5, currency: 'EUR' })
  })

  it('the dry run of an invoice with no verifikat yet states its currency too', async () => {
    const { supabase } = createTableMockSupabase({
      supplier_invoices: { data: { ...eurInvoice, registration_journal_entry_id: null } },
      supplier_invoice_items: { data: eurItem('a', '6110', 100.5) },
    })

    const outcome = await moveSupplierInvoiceItemAccount(ctx(supabase), 'inv-1', 'a', '6550', { dryRun: true })

    if (!outcome.ok || !outcome.dryRun) throw new Error('expected a dry-run preview')
    expect(outcome.preview).toMatchObject({ amount: 100.5, currency: 'EUR', corrects_verifikat: false })
  })

  it('refuses a verifikat-booked invoice whose rate cannot be determined, writing nothing', async () => {
    const { supabase, findCalls } = createTableMockSupabase({
      supplier_invoices: { data: { ...eurInvoice, exchange_rate: null } },
      supplier_invoice_items: { data: eurItem('a', '6110', 100.5) },
    })

    const outcome = await moveSupplierInvoiceItemAccount(ctx(supabase), 'inv-1', 'a', '6550')
    const preview = await moveSupplierInvoiceItemAccount(ctx(supabase), 'inv-1', 'a', '6550', { dryRun: true })

    expect(outcome).toMatchObject({ ok: false, code: 'SI_ITEM_ACCOUNT_FX_RATE_UNKNOWN' })
    expect(preview).toMatchObject({ ok: false, code: 'SI_ITEM_ACCOUNT_FX_RATE_UNKNOWN' })
    expect(findCalls('supplier_invoice_items', 'update')).toEqual([])
    expect(strikeLines).not.toHaveBeenCalled()
  })

  it('an invoice with no verifikat yet still moves the line (no kronor to match)', async () => {
    const { supabase } = createTableMockSupabase({
      supplier_invoices: { data: { ...eurInvoice, exchange_rate: null, registration_journal_entry_id: null } },
      supplier_invoice_items: [{ data: eurItem('a', '6110', 100.5) }, { data: [{ id: 'a' }] }],
    })

    expect(await moveSupplierInvoiceItemAccount(ctx(supabase), 'inv-1', 'a', '6550')).toEqual({
      ok: true,
      data: { changed: true, corrected: false },
    })
  })

  it('a SEK invoice moves line_total exactly as before, whatever rate is on file', async () => {
    const { supabase } = createTableMockSupabase({
      supplier_invoices: { data: { ...eurInvoice, currency: 'SEK', exchange_rate: 1.5 } },
      supplier_invoice_items: [{ data: eurItem('a', '6110', 499.99) }, { data: [{ id: 'a' }] }],
      journal_entry_lines: { data: [line('l1', '6110', 499.99), line('l2', '2641', 125)] },
    })

    await moveSupplierInvoiceItemAccount(ctx(supabase), 'inv-1', 'a', '6550')

    expect(strikeLines.mock.calls[0][2]).toEqual({
      strike_line_ids: ['l1'],
      lines: [{ account_number: '6550', debit_amount: 499.99, credit_amount: 0, line_description: 'Leverantörsfaktura F-1', dimensions: {} }],
    })
  })
})

// A reverse-charge line moved to an account that declares the purchase in a
// box of its own (import ruta 50, trepartshandel ruta 37, the 4598 offset)
// would keep the basis pair beside it: declared twice. Refused before the
// item or the verifikat is touched, as at registration.
describe('moveSupplierInvoiceItemAccount on a reverse-charge invoice', () => {
  const ctx = (supabase: unknown) => ({
    supabase: supabase as never,
    companyId: 'company-1',
    userId: 'user-1',
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
  })
  const rcInvoice = { id: 'inv-1', status: 'registered', registration_journal_entry_id: 'je-1', currency: 'SEK', reverse_charge: true }
  const rcItem = { id: 'a', account_number: '6540', line_total: 1000, description: 'Tjänst', dimensions: {} }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each([
    ['4545', 'other_box', 'ruta50'],
    ['4512', 'other_box', 'ruta37'],
    ['4598', 'basis_offset', undefined],
  ])('refuses %s (%s) and writes nothing', async (account, reason, box) => {
    const { supabase, calls } = createTableMockSupabase({
      supplier_invoices: { data: rcInvoice },
      supplier_invoice_items: { data: rcItem },
      chart_of_accounts: { data: [] },
    })

    const result = await moveSupplierInvoiceItemAccount(ctx(supabase), 'inv-1', 'a', account)

    expect(result).toEqual({
      ok: false,
      code: 'SI_REVERSE_CHARGE_ACCOUNT',
      details: {
        field: 'account_number',
        account_number: account,
        reason,
        ...(box ? { account_box: box } : {}),
        supplier_invoice_item_id: 'a',
      },
    })
    expect(calls.filter((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.method))).toEqual([])
    expect(strikeLines).not.toHaveBeenCalled()
  })

  it('refuses a cost account whose momskod in the kontoplan is import, in a dry run too', async () => {
    const { supabase } = createTableMockSupabase({
      supplier_invoices: { data: rcInvoice },
      supplier_invoice_items: { data: rcItem },
      chart_of_accounts: { data: [{ account_number: '4010', default_vat_treatment: 'import_goods', default_vat_rate: 0.25 }] },
    })

    const result = await moveSupplierInvoiceItemAccount(ctx(supabase), 'inv-1', 'a', '4010', { dryRun: true })

    expect(result).toMatchObject({ ok: false, code: 'SI_REVERSE_CHARGE_ACCOUNT', details: { reason: 'other_box', account_box: 'ruta50' } })
  })

  it('moves the line to an ordinary cost account as before', async () => {
    const { supabase } = createTableMockSupabase({
      supplier_invoices: { data: { ...rcInvoice, registration_journal_entry_id: null } },
      supplier_invoice_items: [{ data: rcItem }, { data: [{ id: 'a' }] }],
      chart_of_accounts: { data: [] },
    })

    expect(await moveSupplierInvoiceItemAccount(ctx(supabase), 'inv-1', 'a', '6550')).toEqual({
      ok: true,
      data: { changed: true, corrected: false },
    })
  })

  // Begränsat avdrag under omvänd skattskyldighet: the row's cost line also
  // carries the fiktiv moms it does not deduct, so the move takes that along.
  const sharedItem = { ...rcItem, vat_rate: 0, reverse_charge_rate: 0.25, reverse_charge_deduction_share: 0.5 }

  it('moves a row that deducts half its moms with the half it books as cost', async () => {
    strikeLines.mockResolvedValue({ ok: true, dryRun: true, preview: {} })
    const { supabase } = createTableMockSupabase({
      supplier_invoices: { data: rcInvoice },
      supplier_invoice_items: [{ data: sharedItem }, { data: [sharedItem] }],
      chart_of_accounts: { data: [] },
      journal_entry_lines: {
        data: [
          { id: 'l1', account_number: '6540', debit_amount: 1125, credit_amount: 0, line_description: 'LF', dimensions: {} },
          { id: 'l2', account_number: '2645', debit_amount: 125, credit_amount: 0, line_description: 'Fiktiv', dimensions: {} },
        ],
      },
    })

    const result = await moveSupplierInvoiceItemAccount(ctx(supabase), 'inv-1', 'a', '6550', { dryRun: true })

    expect(result).toMatchObject({ ok: true, dryRun: true, preview: { amount_sek: 1125, corrects_verifikat: true } })
    expect(strikeLines.mock.calls[0]?.[2]).toMatchObject({
      strike_line_ids: ['l1'],
      lines: [expect.objectContaining({ account_number: '6550', debit_amount: 1125 })],
    })
  })

  it('refuses to move a row that deducts part of its moms to an account that reports ruta 20-24 itself', async () => {
    const { supabase, calls } = createTableMockSupabase({
      supplier_invoices: { data: rcInvoice },
      supplier_invoice_items: [{ data: sharedItem }, { data: [sharedItem] }],
      chart_of_accounts: { data: [] },
    })

    const result = await moveSupplierInvoiceItemAccount(ctx(supabase), 'inv-1', 'a', '4535')

    expect(result).toMatchObject({
      ok: false,
      code: 'SI_CREATE_INVALID_INPUT',
      details: { reason: 'reverse_charge_deduction_share_row', why: 'box_account', account_number: '4535' },
    })
    expect(calls.filter((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.method))).toEqual([])
  })

  it('leaves an invoice without reverse charge alone: 4545 is then only an account', async () => {
    const { supabase } = createTableMockSupabase({
      supplier_invoices: { data: { ...rcInvoice, reverse_charge: false, registration_journal_entry_id: null } },
      supplier_invoice_items: [{ data: rcItem }, { data: [{ id: 'a' }] }],
    })

    expect(await moveSupplierInvoiceItemAccount(ctx(supabase), 'inv-1', 'a', '4545')).toEqual({
      ok: true,
      data: { changed: true, corrected: false },
    })
  })
})

// Reported under a VAT registration in another country: an account the Swedish
// momsdeklaration reads would declare the purchase in Sweden too.
describe('moveSupplierInvoiceItemAccount on an invoice under a VAT registration in another country', () => {
  const ctx = (supabase: unknown) => ({
    supabase: supabase as never,
    companyId: 'company-1',
    userId: 'user-1',
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
  })
  const nlInvoice = {
    id: 'inv-1', status: 'registered', registration_journal_entry_id: 'je-1', currency: 'EUR', exchange_rate: 11.4523,
    reverse_charge: false, vat_treatment: 'foreign_registration', registration_purchase: 'eu_acquisition',
  }
  const nlItem = {
    id: 'a', account_number: '4010', line_total: 1000, description: 'Varor', dimensions: {}, sort_order: 0,
    vat_rate: 0, vat_amount: 0, reverse_charge_rate: 0.21, reverse_charge_deduction_share: 0.5,
    vat_account: '2682', self_assessed_vat_account: '2681',
  }

  beforeEach(() => {
    vi.clearAllMocks()
  })

  it.each([
    ['4515', '20'],
    ['4531', '22'],
    ['2641', '48'],
  ])('refuses %s (ruta %s), naming the account, and writes nothing', async (account, box) => {
    const { supabase, calls } = createTableMockSupabase({
      supplier_invoices: { data: nlInvoice },
      supplier_invoice_items: { data: nlItem },
      chart_of_accounts: { data: [] },
    })
    const result = await moveSupplierInvoiceItemAccount(ctx(supabase), 'inv-1', 'a', account)
    expect(result).toMatchObject({
      ok: false,
      code: 'SI_VAT_REGISTRATION_SWEDISH_ACCOUNT',
      messageSv: expect.stringContaining(`Konto ${account}`),
      details: { field: 'account_number', account_number: account, box, supplier_invoice_item_id: 'a' },
    })
    expect(calls.filter((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.method))).toEqual([])
    expect(strikeLines).not.toHaveBeenCalled()
  })

  // The öresavrundning is the one row without VAT of its own, and which rows
  // have it was settled at the save: a moved row would be credited otherwise.
  const rounding = {
    ...nlItem, id: 'r', account_number: '3740', line_total: 0.4, reverse_charge_rate: null, reverse_charge_deduction_share: null,
    vat_account: null, self_assessed_vat_account: null,
  }
  const inKronor = { ...nlInvoice, currency: 'SEK', exchange_rate: null }
  it.each([
    ['the öresavrundning off 3740', rounding, '6991', 'från konto 3740'],
    ['a few öre with VAT onto 3740', { ...nlItem, line_total: 0.4, reverse_charge_deduction_share: null }, '3740', 'till konto 3740'],
  ])('refuses to move %s, and writes nothing', async (_what, item, account, said) => {
    const { supabase, calls } = createTableMockSupabase({
      supplier_invoices: { data: inKronor },
      supplier_invoice_items: { data: item },
      chart_of_accounts: { data: [] },
    })
    const result = await moveSupplierInvoiceItemAccount(ctx(supabase), 'inv-1', item.id, account)
    expect(result).toMatchObject({
      ok: false,
      code: 'SI_VAT_REGISTRATION_ROW_VAT',
      messageSv: expect.stringContaining(said),
      details: { field: 'account_number', reason: 'rounding_row' },
    })
    expect(calls.filter((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.method))).toEqual([])
    expect(strikeLines).not.toHaveBeenCalled()
  })

  it('moves the öresavrundning of an invoice where the supplier charged the VAT', async () => {
    const { supabase } = createTableMockSupabase({
      supplier_invoices: { data: { ...inKronor, registration_purchase: 'local_vat', registration_journal_entry_id: null } },
      supplier_invoice_items: { data: rounding },
      chart_of_accounts: { data: [] },
    })
    expect(await moveSupplierInvoiceItemAccount(ctx(supabase), 'inv-1', 'r', '6991', { dryRun: true })).toMatchObject({ ok: true })
  })

  it('moves the cost with the part of the VAT it does not deduct', async () => {
    strikeLines.mockResolvedValue({ ok: true, dryRun: true, preview: {} })
    // 1 000 EUR is 11 452.30; the VAT 2 404.98, of which half (1 202.49) is cost: 12 654.79.
    const { supabase } = createTableMockSupabase({
      supplier_invoices: { data: nlInvoice },
      supplier_invoice_items: [{ data: nlItem }, { data: [nlItem] }],
      chart_of_accounts: { data: [] },
      journal_entry_lines: {
        data: [
          { id: 'l1', account_number: '4010', debit_amount: 12654.79, credit_amount: 0, line_description: 'LF', dimensions: {} },
          { id: 'l2', account_number: '2682', debit_amount: 1202.49, credit_amount: 0, line_description: 'Moms', dimensions: {} },
        ],
      },
    })
    const result = await moveSupplierInvoiceItemAccount(ctx(supabase), 'inv-1', 'a', '1460', { dryRun: true })
    expect(result).toMatchObject({ ok: true, dryRun: true, preview: { amount_sek: 12654.79, corrects_verifikat: true } })
    expect(strikeLines.mock.calls[0]?.[2]).toMatchObject({
      strike_line_ids: ['l1'],
      lines: [expect.objectContaining({ account_number: '1460', debit_amount: 12654.79 })],
    })
  })
})
