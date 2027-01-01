/**
 * The approval of a staged conversion: what staging priced goes into the one
 * conversion as it stands (stagedConversion), and the service keeps what the
 * approver saw honest (approvedTotal). The whole door runs on real Postgres in
 * tests/pg/inbox-convert-doors.pg.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { createTableMockSupabase, makeCompanySettings, makeInvoiceInboxItem, makeSupplier } from '@/tests/helpers'

vi.mock('@/lib/bookkeeping/supplier-invoice-entries', () => ({ createSupplierInvoiceRegistrationEntry: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))
vi.mock('../inbox-pair-guard', () => ({ refuseWhenPairBooked: vi.fn(async () => null) }))
vi.mock('@/lib/supplier-invoices/credit-target', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/supplier-invoices/credit-target')>()),
  resolveInboxCreditTarget: vi.fn(async () => null),
}))

import { CreateSupplierInvoiceSchema } from '@/lib/api/schemas'
import { createSupplierInvoiceRegistrationEntry } from '@/lib/bookkeeping/supplier-invoice-entries'
import { resolveInboxCreditTarget } from '@/lib/supplier-invoices/credit-target'
import { refuseWhenPairBooked } from '../inbox-pair-guard'
import { convertInboxItemToSupplierInvoice, stagedConversion, stagedConversionParams } from '../inbox-convert'

const staged = (overrides: Record<string, unknown> = {}) => ({
  inbox_item_id: 'item-1',
  supplier_id: 'supplier-1',
  supplier_invoice_number: 'F-1',
  invoice_date: '2026-05-15',
  due_date: '2026-06-14',
  currency: 'SEK',
  exchange_rate: null,
  vat_treatment: 'standard_25',
  subtotal: 1000,
  vat_amount: 250,
  total: 1250,
  notes: null,
  items: [{ line_number: 1, description: 'Rad', quantity: 2, unit: 'tim', unit_price: 500, line_total: 1000, account_number: '6530', vat_rate: 0.25, vat_amount: 250 }],
  ...overrides,
})

function body(params: Record<string, unknown>) {
  const result = stagedConversion(params)
  if (!result.ok) throw new Error(JSON.stringify(result))
  return result.body
}

describe('stagedConversion', () => {
  it('keeps a line as it was staged: quantity and price when they make its amount, its own VAT', () => {
    expect(body(staged()).items[0]).toMatchObject({ quantity: 2, unit: 'tim', unit_price: 500, vat_rate: 0.25, vat_amount: 250 })
    expect(body(staged()).items[0]).not.toHaveProperty('amount')
  })

  it('takes the amount when quantity and price do not make it', () => {
    const [line] = body(staged({ items: [{ description: 'Rad', quantity: 1, unit_price: 0, line_total: 1000, account_number: '6530', vat_rate: 0.25, vat_amount: 250 }] })).items
    expect(line).toMatchObject({ amount: 1000 })
    expect(line).not.toHaveProperty('unit_price')
  })

  it('carries the header total for the approval to hold the lines to', () => {
    expect(stagedConversion(staged())).toMatchObject({ ok: true, inboxItemId: 'item-1', approvedTotal: 1250 })
  })

  it('a credit note staged on its own says so to the conversion, and no other proposal does', () => {
    expect(stagedConversion(staged({ own_credit: true }))).toMatchObject({ ok: true, ownCredit: true })
    expect(stagedConversion(staged())).toMatchObject({ ok: true, ownCredit: false })
  })

  it('no notes staged is no notes given: the item\'s channel context goes in, as on every door', () => {
    expect(body(staged({ notes: null })).notes).toBeUndefined()
    expect(body(staged({ notes: '' })).notes).toBe('')
    expect(body(staged({ notes: 'Avtal 12' })).notes).toBe('Avtal 12')
  })

  it('no dimensions staged stays none: an omitted bag would take the supplier\'s default the approver never saw', () => {
    expect(body(staged()).default_dimensions).toEqual({})
    expect(body(staged({ default_dimensions: { '1': 'KS01' } })).default_dimensions).toEqual({ '1': 'KS01' })
  })

  it('snaps a percent-shaped rate from an old op', () => {
    expect(body(staged({ items: [{ description: 'Rad', line_total: 1000, account_number: '6530', vat_rate: 25, vat_amount: 250 }] })).items[0]).toMatchObject({ vat_rate: 0.25 })
  })

  it.each(['reverse_charge', 'exempt', 'export'])('%s carries no seller VAT, whatever an old op still says', (treatment) => {
    expect(body(staged({ vat_treatment: treatment })).items[0]).toMatchObject({ vat_rate: 0, vat_amount: 0 })
  })

  it('the flag follows the staged treatment; an op without one gets the supplier\'s default', () => {
    expect(body(staged({ vat_treatment: 'reverse_charge' })).reverse_charge).toBe(true)
    expect(body(staged()).reverse_charge).toBe(false)
    expect(body(staged({ vat_treatment: undefined }))).not.toHaveProperty('reverse_charge')
  })

  it.each([
    ['a missing number', { supplier_invoice_number: '  ' }, 'SI_CREATE_INVALID_INPUT'],
    ['no lines', { items: [] }, 'SI_CREATE_INVALID_INPUT'],
    ['no due date', { due_date: null }, 'SI_CREATE_INVALID_INPUT'],
    ['a line with no account', { items: [{ description: 'Rad', line_total: 1000 }] }, 'SI_CREATE_ITEM_ACCOUNT_MISSING'],
    ['a kind no supplier has', { reverse_charge_kind: 'eu_nonsense' }, 'SI_CREATE_INVALID_INPUT'],
  ])('refuses %s', (_label, overrides, code) => {
    expect(stagedConversion(staged(overrides))).toMatchObject({ ok: false, code })
  })

  it.each([
    ['an amount that is no number', { total: 'x' }, /finite/],
    ['a rate that is no number', { exchange_rate: 'x' }, /exchange_rate/],
  ])('refuses %s', (_label, overrides, message) => {
    expect(stagedConversion(staged(overrides))).toMatchObject({ ok: false, error: expect.stringMatching(message) })
  })
})

describe('stagedConversionParams: the v1 door stages what its dry run priced', () => {
  // A dry run's preview as convertInboxItemToSupplierInvoice answers it: the
  // stated VAT spread on the lines, a periodisering, a line's own tags, the
  // supplier's default tags resolved, the notes cleared.
  const INPUT = { inbox_item_id: 'item-1', supplier_invoice_number: 'F-7', delivery_date: '2026-05-10', payment_reference: ' 4455667788 ', notes: '', exchange_rate: 11.42 }
  const PREVIEW = {
    inbox_item_id: 'item-1',
    supplier_id: 'supplier-1',
    supplier_name: 'Leverantören AB',
    supplier_invoice_number: 'F-7',
    invoice_date: '2026-05-15',
    due_date: '2026-06-14',
    currency: 'EUR',
    exchange_rate: 11.42,
    vat_treatment: 'standard_25',
    reverse_charge: false,
    reverse_charge_kind: null,
    subtotal: 1166.66,
    vat_amount: 226.66,
    total: 1393.32,
    notes: null,
    default_dimensions: { '1': 'KS01' },
    items: [
      { sort_order: 0, description: 'Konsult', quantity: 1, unit: 'st', unit_price: 666.66, line_total: 666.66, account_number: '6530', vat_code: 'MP1', vat_rate: 0.25, vat_amount: 166.66, reverse_charge_rate: null, reverse_charge_deduction_share: null, accrual_period_start: null, accrual_period_end: null, accrual_balance_account: null, dimensions: { '6': 'P001' }, apply_slp: false },
      { sort_order: 1, description: 'Licens', quantity: 2, unit: 'st', unit_price: 250, line_total: 500, account_number: '5420', vat_code: null, vat_rate: 0.12, vat_amount: 60, reverse_charge_rate: null, reverse_charge_deduction_share: null, accrual_period_start: '2026-05-01', accrual_period_end: '2026-10-31', accrual_balance_account: '1790', dimensions: {}, apply_slp: false },
    ],
    would_create_registration_journal_entry: true,
  }

  it('the approval reads back the lines, the header and the total the dry run priced', () => {
    const result = stagedConversion(stagedConversionParams(INPUT, PREVIEW))
    if (!result.ok) throw new Error(JSON.stringify(result))
    expect(result).toMatchObject({ inboxItemId: 'item-1', approvedTotal: 1393.32 })
    expect(result.body).toMatchObject({
      supplier_id: 'supplier-1',
      supplier_invoice_number: 'F-7',
      invoice_date: '2026-05-15',
      due_date: '2026-06-14',
      delivery_date: '2026-05-10',
      currency: 'EUR',
      exchange_rate: 11.42,
      vat_treatment: 'standard_25',
      reverse_charge: false,
      payment_reference: '4455667788',
      // Cleared stays cleared: no channel context is added at approval.
      notes: '',
      default_dimensions: { '1': 'KS01' },
    })
    expect(result.body.items).toEqual([
      expect.objectContaining({ description: 'Konsult', quantity: 1, unit_price: 666.66, account_number: '6530', vat_rate: 0.25, vat_amount: 166.66, vat_code: 'MP1', dimensions: { '6': 'P001' } }),
      expect.objectContaining({
        description: 'Licens',
        quantity: 2,
        unit_price: 250,
        account_number: '5420',
        vat_amount: 60,
        accrual_period_start: '2026-05-01',
        accrual_period_end: '2026-10-31',
        accrual_balance_account: '1790',
      }),
    ])
    expect(result.body.items[0]).not.toHaveProperty('accrual_period_start')
  })

  it('stages no rate the caller did not send: the approval takes Riksbanken\'s for the date, as the direct call does', () => {
    const params = stagedConversionParams({ inbox_item_id: 'item-1' }, PREVIEW)
    expect(params).toMatchObject({ currency: 'EUR', exchange_rate: null })
    const result = stagedConversion(params)
    expect(result.ok && result.body.exchange_rate).toBeUndefined()
  })

  it('leaves out what says nothing, as the MCP tool does: no payment reference, delivery date, kind, VAT code or periodisering', () => {
    const params = stagedConversionParams({ inbox_item_id: 'item-1' }, PREVIEW)
    for (const key of ['payment_reference', 'delivery_date', 'reverse_charge_kind']) expect(params, key).not.toHaveProperty(key)
    const [, licens] = params.items as Array<Record<string, unknown>>
    const konsult = stagedConversionParams({ inbox_item_id: 'item-1' }, { ...PREVIEW, items: [{ ...PREVIEW.items[0], vat_code: null }] }).items as Array<Record<string, unknown>>
    expect(Object.keys(konsult[0]!).sort()).toEqual(
      ['account_number', 'apply_slp', 'description', 'dimensions', 'line_total', 'quantity', 'unit', 'unit_price', 'vat_amount', 'vat_rate'],
    )
    expect(licens).toMatchObject({ accrual_period_start: '2026-05-01', accrual_balance_account: '1790' })
  })

  it('a reverse-charge line keeps its rate and its deducted share', () => {
    const preview = {
      ...PREVIEW,
      vat_treatment: 'reverse_charge',
      reverse_charge: true,
      reverse_charge_kind: 'eu_services',
      items: [{ ...PREVIEW.items[0], vat_rate: 0, vat_amount: 0, reverse_charge_rate: 0.25, reverse_charge_deduction_share: 0.5 }],
    }
    const result = stagedConversion(stagedConversionParams(INPUT, preview))
    if (!result.ok) throw new Error(JSON.stringify(result))
    expect(result.body).toMatchObject({ reverse_charge: true, reverse_charge_kind: 'eu_services' })
    expect(result.body.items[0]).toMatchObject({ vat_rate: 0, vat_amount: 0, reverse_charge_rate: 0.25, reverse_charge_deduction_share: 0.5 })
  })
})

describe('convertInboxItemToSupplierInvoice: an approval and a booked item', () => {
  const BODY = CreateSupplierInvoiceSchema.parse({
    supplier_id: '00000000-0000-4000-8000-000000000001',
    supplier_invoice_number: 'F-1',
    invoice_date: '2026-05-15',
    due_date: '2026-06-14',
    items: [{ description: 'Rad', amount: 1000, account_number: '6530', vat_rate: 0.25 }],
  })
  let db: ReturnType<typeof createTableMockSupabase>

  function setUp(
    item: Record<string, unknown>,
    settings: Record<string, unknown> = { accounting_method: 'accrual' },
    /** The supplier's registered invoices, as a lookup lists them. */
    registered: Array<Record<string, unknown>> = [],
  ) {
    db = createTableMockSupabase({
      invoice_inbox_items: { data: makeInvoiceInboxItem({ id: 'item-1', ...item }) },
      suppliers: { data: makeSupplier({ supplier_type: 'swedish_business' }) },
      company_settings: { data: makeCompanySettings(settings) },
      journal_entries: { data: { status: 'posted' } },
      'rpc:get_next_arrival_number': { data: 42 },
      supplier_invoices: (calls) =>
        calls.some(({ method }) => method === 'limit' || method === 'range')
          ? { data: registered }
          : { data: { id: 'invoice-1', status: 'registered', registration_journal_entry_id: null } },
      supplier_invoice_items: { data: [{ id: 'line-1', sort_order: 0 }] },
    })
  }

  const convert = (options: { approvedTotal?: number; dryRun?: boolean } = {}) =>
    convertInboxItemToSupplierInvoice(
      { supabase: db.supabase as unknown as SupabaseClient, companyId: 'company-1', userId: 'user-1', log: createLogger('inbox-convert-staged-test') },
      'item-1',
      BODY,
      { emit: vi.fn().mockResolvedValue(undefined), ...options },
    )

  beforeEach(() => {
    vi.clearAllMocks()
    vi.mocked(createSupplierInvoiceRegistrationEntry).mockResolvedValue(null as never)
  })

  it('an approved total the lines do not reach stops before an ankomstnummer is drawn', async () => {
    setUp({})
    expect(await convert({ approvedTotal: 2000 })).toMatchObject({ ok: false, code: 'SI_CREATE_TOTALS_MISMATCH' })
    expect(db.payloads('supplier_invoices', 'insert')).toEqual([])
    expect(db.supabase.rpc).not.toHaveBeenCalled()
  })

  it.each([
    ['an approved total', { approvedTotal: -1250 }, undefined],
    ['lines', {}, [{ description: 'Rad', amount: -1000, account_number: '6530', vat_rate: 0.25 }]],
  ])('%s below zero is a credit note, never a payable of its own', async (_label, options, items) => {
    setUp({}, { accounting_method: 'cash' })
    const outcome = await convertInboxItemToSupplierInvoice(
      { supabase: db.supabase as unknown as SupabaseClient, companyId: 'company-1', userId: 'user-1', log: createLogger('inbox-convert-staged-test') },
      'item-1',
      items ? { ...BODY, items: items as typeof BODY.items } : BODY,
      options,
    )
    expect(outcome).toMatchObject({ ok: false, code: 'INBOX_ITEM_IS_CREDIT_NOTE' })
    expect(db.payloads('supplier_invoices', 'insert')).toEqual([])
  })

  describe('a credit note registered on its own', () => {
    const CREDIT = { ...BODY, items: [{ description: 'Returbackar', amount: -1000, account_number: '4010', vat_rate: 0.25 }] as typeof BODY.items }
    const register = (body = CREDIT, options: { approvedTotal?: number; dryRun?: boolean; stagedAt?: string } = { approvedTotal: -1250 }) =>
      convertInboxItemToSupplierInvoice(
        { supabase: db.supabase as unknown as SupabaseClient, companyId: 'company-1', userId: 'user-1', log: createLogger('inbox-convert-staged-test') },
        'item-1',
        body,
        { emit: vi.fn().mockResolvedValue(undefined), ownCredit: true, ...options },
      )
    const target = (status: string, matched_on: string | null = null) =>
      vi.mocked(resolveInboxCreditTarget).mockResolvedValueOnce({ status, matched_on, invoice: null, candidates: [] } as never)
    const READ = { extracted_data: { documentKind: 'credit_note' } }

    it.each([
      ['none', null],
      ['partial', 'invoice_number'],
      ['ambiguous', null],
      ['amount_differs', 'invoice_number'],
      // The same amount is a guess a person has said no to.
      ['matched', 'supplier_amount'],
    ])('%s: registered below zero', async (status, matchedOn) => {
      setUp(READ, { accounting_method: 'accrual', defer_invoice_booking: true })
      target(status, matchedOn)
      expect(await register()).toMatchObject({ ok: true })
      expect(db.payloads('supplier_invoices', 'insert')[0]).toMatchObject({ subtotal: -1000, vat_amount: -250, total: -1250, remaining_amount: -1250 })
    })

    it.each([
      ['credited meanwhile', 'already_credited', 'SI_CREDIT_ALREADY_CREDITED'],
      // Kreditera takes a whole invoice, with its own accounts.
      ['registered meanwhile, and whole', 'matched', 'INBOX_ITEM_IS_CREDIT_NOTE'],
    ])('the invoice it references was %s: nothing is registered', async (_label, status, code) => {
      for (const options of [{ approvedTotal: -1250 }, { dryRun: true }]) {
        setUp(READ)
        target(status, 'invoice_number')
        expect(await register(CREDIT, options)).toMatchObject({ ok: false, code, details: { credit_target: { status } } })
        expect(db.payloads('supplier_invoices', 'insert')).toEqual([])
      }
    })

    it('the company went over to kontantmetoden meanwhile, or it is in another currency: nothing is registered', async () => {
      setUp(READ, { accounting_method: 'cash' })
      target('none')
      expect(await register()).toMatchObject({ ok: false, code: 'SI_OWN_CREDIT_UNSUPPORTED' })
      setUp(READ)
      target('none')
      expect(await register({ ...CREDIT, currency: 'EUR' })).toMatchObject({ ok: false, code: 'SI_OWN_CREDIT_UNSUPPORTED' })
      expect(db.payloads('supplier_invoices', 'insert')).toEqual([])
    })

    it('under kontantmetoden a person registers it to wait for the refund', async () => {
      setUp(READ, { accounting_method: 'cash' })
      target('none')
      expect(await register(CREDIT, {})).toMatchObject({ ok: true })
      expect(db.payloads('supplier_invoices', 'insert')[0]).toMatchObject({ total: -1250, remaining_amount: -1250 })
      expect(createSupplierInvoiceRegistrationEntry).not.toHaveBeenCalled()
    })

    it.each([
      ['the kreditfaktura of an invoice', { total: 1250, status: 'credited', is_credit_note: true }],
      ['a credit registered on its own', { total: -1250, status: 'registered', is_credit_note: false }],
      ['a live invoice', { total: 900, status: 'registered', is_credit_note: false }],
    ])('its number is %s already: nothing is registered', async (_label, row) => {
      setUp(READ, undefined, [{ id: 'taken', supplier_invoice_number: 'F-1', invoice_date: '2026-05-10', ...row }])
      target('none')
      expect(await register()).toMatchObject({ ok: false, code: 'SI_CREATE_DUPLICATE_INVOICE_NUMBER', details: { existing: { id: 'taken' } } })
      expect(db.payloads('supplier_invoices', 'insert')).toEqual([])
      expect(db.supabase.rpc).not.toHaveBeenCalled()
    })

    it('a credit of the same amount registered after the proposal stops it: its card could not name it', async () => {
      const since = { id: 'since', supplier_invoice_number: 'KREDIT-10234', invoice_date: '2026-05-10', total: 1250, currency: 'SEK', status: 'credited', is_credit_note: true, created_at: '2026-05-16T09:00:00+00:00' }
      const approve = async (row: Record<string, unknown>, { stagedAt = '2026-05-16T08:00:00.123+00:00', number = 'F-1', partOf = false } = {}) => {
        setUp(READ, { accounting_method: 'accrual', defer_invoice_booking: true }, [{ ...since, ...row }])
        if (partOf) target('partial', 'invoice_number')
        else target('none')
        return register({ ...CREDIT, supplier_invoice_number: number }, { approvedTotal: -1250, stagedAt })
      }
      const refused = await approve({})
      expect(refused).toMatchObject({ ok: false, code: 'SI_CREDIT_ALREADY_CREDITED', details: { existing: { id: 'since' } } })
      expect((refused as { messageSv?: string }).messageSv).toMatch(/registrerats efter förslaget: KREDIT-10234, 2026-05-10/)
      expect(db.payloads('supplier_invoices', 'insert')).toEqual([])

      // Numbered here by an invoice that is not registered: it may still be for the one that was credited.
      expect(await approve({}, { number: 'KREDIT-1001' })).toMatchObject({ ok: false, code: 'SI_CREDIT_ALREADY_CREDITED' })

      // Named on the card already, of another amount, or plainly another credit
      // note: both with a printed number, or this one a part of another registered invoice.
      expect(await approve({}, { stagedAt: '2026-05-17T08:00:00+00:00' })).toMatchObject({ ok: true })
      expect(await approve({ total: 900 })).toMatchObject({ ok: true })
      expect(await approve({ supplier_invoice_number: 'K-779' })).toMatchObject({ ok: true })
      expect(await approve({}, { number: 'KREDIT-10300', partOf: true })).toMatchObject({ ok: true })
    })

    it('a verifikat books it already: nothing is registered, also when the company books its invoices later', async () => {
      for (const settings of [{ accounting_method: 'accrual' }, { accounting_method: 'accrual', defer_invoice_booking: true }]) {
        setUp({ ...READ, created_journal_entry_id: 'je-1' }, settings)
        target('none')
        expect(await register()).toMatchObject({ ok: false, code: 'INBOX_ITEM_ALREADY_BOOKED', details: { journal_entry_id: 'je-1' } })
        expect(db.payloads('supplier_invoices', 'insert')).toEqual([])
      }
    })

    it('the supplier\'s invoices cannot be read: nothing is registered, and the approval stays pending', async () => {
      setUp(READ)
      vi.mocked(resolveInboxCreditTarget).mockRejectedValueOnce(new Error('statement timeout'))
      expect(await register()).toMatchObject({ ok: false, returnToPending: true })
      expect(db.payloads('supplier_invoices', 'insert')).toEqual([])
    })

    it('lines above zero are a payable, never a credit', async () => {
      setUp(READ)
      target('none')
      expect(await register(BODY, {})).toMatchObject({ ok: false, code: 'SI_OWN_CREDIT_NOT_NEGATIVE' })
      expect(db.payloads('supplier_invoices', 'insert')).toEqual([])
    })

    it('a total the lines do not reach stops here too', async () => {
      setUp(READ)
      target('none')
      expect(await register(CREDIT, { approvedTotal: -2000 })).toMatchObject({ ok: false, code: 'SI_CREATE_TOTALS_MISMATCH' })
      expect(db.payloads('supplier_invoices', 'insert')).toEqual([])
    })
  })

  it('rounding passes, and the payable stays what 2440 is credited', async () => {
    setUp({}, { accounting_method: 'cash' })
    expect(await convert({ approvedTotal: 1250.4 })).toMatchObject({ ok: true })
    expect(db.payloads('supplier_invoices', 'insert')[0]).toMatchObject({ total: 1250 })
  })

  it.each([
    ['a stamp on a live verifikat', { created_journal_entry_id: 'je-1' }],
    ['a live verifikat on its document', { document_hold: { journal_entry_id: 'je-1', entry: { status: 'posted' } } }],
  ])('%s: refuses a registration verifikat, on a dry run too', async (_label, item) => {
    setUp(item)
    expect(await convert()).toMatchObject({ ok: false, code: 'INBOX_ITEM_ALREADY_BOOKED', details: { journal_entry_id: 'je-1' } })
    expect(await convert({ dryRun: true })).toMatchObject({ ok: false, code: 'INBOX_ITEM_ALREADY_BOOKED' })
    expect(db.payloads('supplier_invoices', 'insert')).toEqual([])
  })

  it.each([
    ['kontantmetoden', { accounting_method: 'cash' }],
    ['a company that defers booking', { accounting_method: 'accrual', defer_invoice_booking: true }],
  ])('%s: registers with no verifikat, which books nothing twice', async (_label, settings) => {
    setUp({ document_hold: { journal_entry_id: 'je-1', entry: { status: 'posted' } } }, settings)
    expect(await convert()).toMatchObject({ ok: true })
    expect(db.payloads('supplier_invoices', 'insert')).toHaveLength(1)
  })

  it('a pair guard that cannot read the books registers nothing, and the approval stays pending', async () => {
    setUp({})
    vi.mocked(refuseWhenPairBooked).mockRejectedValueOnce(new Error('statement timeout'))
    expect(await convert()).toMatchObject({ ok: false, returnToPending: true })
    expect(db.payloads('supplier_invoices', 'insert')).toEqual([])
  })

  it('a reversed verifikat on its document books nothing: the conversion goes through', async () => {
    setUp({ document_hold: { journal_entry_id: 'je-1', entry: { status: 'reversed' } } }, { accounting_method: 'cash' })
    expect(await convert()).toMatchObject({ ok: true })
  })
})
