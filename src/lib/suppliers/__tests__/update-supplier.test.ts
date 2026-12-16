import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { createLogger } from '@/lib/logger'
import { updateSupplier } from '../update-supplier'

// Read in lib/payments/provider-handoffs.ts; no invoice here is with a payment provider unless a test says so.
const handoffs = vi.hoisted(() => ({
  loadOpenProviderHandoffs: vi.fn(async () => new Map<string, unknown>()),
  loadInvoiceTakingProviders: vi.fn(async () => [] as Array<{ connection_id: string; name: string }>),
  wasHandedToProvider: vi.fn(async () => false),
}))
vi.mock('@/lib/payments/provider-handoffs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/payments/provider-handoffs')>()),
  ...handoffs,
}))

const SUPPLIER_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'

const STORED = {
  id: SUPPLIER_ID,
  name: 'Elnät AB',
  supplier_type: 'swedish_business',
  email: null,
  phone: null,
  address_line1: null,
  address_line2: null,
  postal_code: null,
  city: null,
  country: 'SE',
  org_number: '5560000000',
  vat_number: null,
  bankgiro: '123-4567',
  plusgiro: null,
  bank_account: null,
  clearing_number: null,
  account_number: null,
  iban: null,
  bic: null,
  bank_name: null,
  default_expense_account: null,
  default_payment_terms: 30,
  default_currency: 'SEK',
  auto_debit: false,
  default_dimensions: {},
  notes: null,
  party_id: null,
  archived_at: null,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
}

const { supabase, enqueue, reset, findCall, findCalls } = createQueuedMockSupabase()
const ctx = { supabase: supabase as never, companyId: 'company-1', userId: 'user-1', log: createLogger('test') }

beforeEach(() => reset())

describe('updateSupplier', () => {
  it('answers SUPPLIER_NOT_FOUND for an id that is not a uuid, without a query', async () => {
    const outcome = await updateSupplier(ctx, 'sup-1', { city: 'Lund' })
    expect(outcome).toMatchObject({ ok: false, code: 'SUPPLIER_NOT_FOUND' })
    expect(findCall('suppliers', 'select')).toBeUndefined()
  })

  it('refuses an update that sends no field', async () => {
    const outcome = await updateSupplier(ctx, SUPPLIER_ID, {})
    expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { field: 'body' } })
  })

  it('answers SUPPLIER_NOT_FOUND when the supplier is not in the company', async () => {
    enqueue({ data: null })
    const outcome = await updateSupplier(ctx, SUPPLIER_ID, { city: 'Lund' })
    expect(outcome).toMatchObject({ ok: false, code: 'SUPPLIER_NOT_FOUND' })
    expect(findCall('suppliers', 'eq')).toEqual(['company_id', 'company-1'])
  })

  it('writes the fields sent, the clearing and account number included (crm#1060)', async () => {
    enqueue({ data: STORED })
    enqueue({ data: { ...STORED, address_line1: 'Box 1', postal_code: '111 22', city: 'Stockholm', clearing_number: '8327', account_number: '1234567' } })

    const outcome = await updateSupplier(ctx, SUPPLIER_ID, {
      address_line1: 'Box 1',
      postal_code: '111 22',
      city: 'Stockholm',
      clearing_number: '8327',
      account_number: '1234567',
    })

    expect(outcome.ok).toBe(true)
    expect(findCall('suppliers', 'update')).toEqual([
      { address_line1: 'Box 1', postal_code: '111 22', city: 'Stockholm', clearing_number: '8327', account_number: '1234567' },
    ])
    expect(outcome.ok && !outcome.dryRun && outcome.data.city).toBe('Stockholm')
  })

  it('previews only the fields that change and flags new payment details', async () => {
    enqueue({ data: STORED })

    const outcome = await updateSupplier(
      ctx,
      SUPPLIER_ID,
      { name: 'Elnät AB', city: 'Lund', bankgiro: '765-4321' },
      { dryRun: true },
    )

    expect(outcome.ok && outcome.dryRun).toBe(true)
    if (!outcome.ok || !outcome.dryRun) return
    expect(outcome.preview.changes).toEqual({
      city: { from: null, to: 'Lund' },
      bankgiro: { from: '123-4567', to: '765-4321' },
    })
    expect(outcome.preview.payment_details_changed).toBe(true)
    expect(outcome.preview.city).toBe('Lund')
    expect(findCall('suppliers', 'update')).toBeUndefined()
  })

  it('writes a bank name, and clears it with null', async () => {
    enqueue({ data: STORED })
    enqueue({ data: { ...STORED, bank_name: 'Commerzbank AG' } })
    const outcome = await updateSupplier(ctx, SUPPLIER_ID, { bank_name: 'Commerzbank AG' })
    expect(outcome).toMatchObject({ ok: true, data: { bank_name: 'Commerzbank AG' } })
    expect(findCall('suppliers', 'update')).toEqual([{ bank_name: 'Commerzbank AG' }])

    reset()
    enqueue({ data: { ...STORED, bank_name: 'Commerzbank AG' } })
    enqueue({ data: STORED })
    expect((await updateSupplier(ctx, SUPPLIER_ID, { bank_name: null })).ok).toBe(true)
    expect(findCall('suppliers', 'update')).toEqual([{ bank_name: null }])
  })

  it('previews a new bank name without flagging payment details: the IBAN and BIC route the payment', async () => {
    enqueue({ data: STORED })
    const outcome = await updateSupplier(ctx, SUPPLIER_ID, { bank_name: 'Commerzbank AG' }, { dryRun: true })
    expect(outcome).toMatchObject({
      ok: true,
      dryRun: true,
      preview: { bank_name: 'Commerzbank AG', changes: { bank_name: { from: null, to: 'Commerzbank AG' } }, payment_details_changed: false },
    })
  })

  it('does not flag payment details when only contact fields change', async () => {
    enqueue({ data: STORED })
    const outcome = await updateSupplier(ctx, SUPPLIER_ID, { phone: '08-123 45 67' }, { dryRun: true })
    expect(outcome.ok && outcome.dryRun && outcome.preview.payment_details_changed).toBe(false)
  })

  describe('an archived supplier', () => {
    const archived = { ...STORED, archived_at: '2026-05-01T00:00:00Z' }

    it('refuses a change to an identifying field (BFL 7 kap 1 §)', async () => {
      enqueue({ data: archived })
      const outcome = await updateSupplier(ctx, SUPPLIER_ID, { name: 'Nytt namn AB', notes: 'x' })
      expect(outcome).toMatchObject({
        ok: false,
        code: 'VALIDATION_ERROR',
        details: { field: 'archived_at', archived_at: archived.archived_at, offending_fields: ['name'] },
      })
      expect(findCall('suppliers', 'update')).toBeUndefined()
    })

    it('refuses a new bank name: banking details are identifying', async () => {
      enqueue({ data: archived })
      const outcome = await updateSupplier(ctx, SUPPLIER_ID, { bank_name: 'Commerzbank AG' })
      expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR', details: { offending_fields: ['bank_name'] } })
      expect(findCall('suppliers', 'update')).toBeUndefined()
    })

    it('takes a full form echo whose identifying fields are unchanged ("" equal to null)', async () => {
      enqueue({ data: archived })
      enqueue({ data: { ...archived, notes: 'Avslutad' } })
      const outcome = await updateSupplier(ctx, SUPPLIER_ID, {
        name: 'Elnät AB',
        address_line1: '',
        bankgiro: '123-4567',
        notes: 'Avslutad',
      })
      expect(outcome.ok).toBe(true)
    })

    it('un-archives with archived_at null and sets is_active back', async () => {
      enqueue({ data: archived })
      enqueue({ data: { ...archived, archived_at: null, name: 'Nytt namn AB' } })
      const outcome = await updateSupplier(ctx, SUPPLIER_ID, { archived_at: null, name: 'Nytt namn AB' })
      expect(outcome.ok).toBe(true)
      expect(findCalls('suppliers', 'update')[0]).toEqual([{ archived_at: null, name: 'Nytt namn AB', is_active: true }])
    })
  })

  it('carries a changed auto_debit to the supplier\'s unpaid invoices, and only then (crm#1463)', async () => {
    enqueue({ data: STORED })
    enqueue({ data: [{ id: 'si-1', is_credit_note: false, total: 500, credited_invoice_id: null }] }) // the open invoices
    enqueue({ data: [] }) // their payment files
    enqueue({ data: [] }) // their bank payments
    enqueue({ data: { ...STORED, auto_debit: true } })
    enqueue({ data: null })
    const outcome = await updateSupplier(ctx, SUPPLIER_ID, { auto_debit: true })
    expect(outcome).toMatchObject({ ok: true, data: { auto_debit: true } })
    expect(findCall('suppliers', 'update')).toEqual([{ auto_debit: true }])
    expect(findCall('supplier_invoices', 'update')).toEqual([{ auto_debit: true }])
    expect(findCalls('supplier_invoices', 'eq')).toEqual(
      expect.arrayContaining([['company_id', 'company-1'], ['supplier_id', SUPPLIER_ID], ['is_credit_note', false]]),
    )
    expect(findCalls('supplier_invoices', 'in')).toEqual(
      expect.arrayContaining([['status', ['registered', 'approved', 'partially_paid', 'overdue']], ['id', ['si-1']]]),
    )

    // Unchanged (already false) or another field: the invoices are left alone.
    reset()
    enqueue({ data: STORED })
    enqueue({ data: STORED })
    expect((await updateSupplier(ctx, SUPPLIER_ID, { auto_debit: false, city: 'Lund' })).ok).toBe(true)
    expect(findCall('supplier_invoices', 'update')).toBeUndefined()
  })

  describe('auto_debit turned on: never on an invoice a payment carries', () => {
    const OPEN = [
      { id: 'si-free', is_credit_note: false, total: 500, credited_invoice_id: null },
      { id: 'si-file', is_credit_note: false, total: 700, credited_invoice_id: null },
      { id: 'si-order', is_credit_note: false, total: 900, credited_invoice_id: null },
    ]
    const FILE_ITEM = { supplier_invoice_id: 'si-file', batch: { id: 'batch-1', status: 'created', created_at: '2026-12-01T09:00:00Z' } }
    const ORDER = { id: 'po-1', supplier_invoice_id: 'si-order', status: 'approved', created_at: '2026-12-01T09:00:00Z', supplier_invoice_payment_id: null }
    /** The ids each write of the mark named. */
    const markedIds = () => findCalls('supplier_invoices', 'in').filter(([column]) => column === 'id').map(([, ids]) => ids as string[])

    it('skips the invoices an open payment file or bank payment carries; the others take the mark', async () => {
      enqueue({ data: STORED })
      enqueue({ data: OPEN })
      enqueue({ data: [FILE_ITEM] })
      enqueue({ data: [ORDER] })
      enqueue({ data: { ...STORED, auto_debit: true } })
      enqueue({ data: null })

      const outcome = await updateSupplier(ctx, SUPPLIER_ID, { auto_debit: true })

      expect(outcome).toMatchObject({ ok: true, data: { auto_debit: true } })
      expect(findCall('supplier_invoices', 'update')).toEqual([{ auto_debit: true }])
      expect(markedIds()).toEqual([['si-free']])
    })

    it('marks any number of invoices, at most 100 ids to a request', async () => {
      const many = Array.from({ length: 320 }, (_, i) => ({ ...OPEN[0]!, id: `si-${String(i).padStart(3, '0')}` }))
      enqueue({ data: STORED })
      enqueue({ data: many })
      enqueue({ data: [] })
      enqueue({ data: [] })
      enqueue({ data: [] })
      enqueue({ data: [] })
      enqueue({ data: [] })
      enqueue({ data: [] })
      enqueue({ data: { ...STORED, auto_debit: true } })
      enqueue({ data: null })
      enqueue({ data: null })
      enqueue({ data: null })
      enqueue({ data: null })

      expect((await updateSupplier(ctx, SUPPLIER_ID, { auto_debit: true })).ok).toBe(true)
      expect(markedIds().map((ids) => ids.length)).toEqual([100, 100, 100, 20])
      expect(markedIds().flat()).toEqual(many.map((invoice) => invoice.id))
    })

    it('nothing to mark: the supplier is saved and no invoice is written', async () => {
      enqueue({ data: STORED })
      enqueue({ data: [OPEN[1]] })
      enqueue({ data: [FILE_ITEM] })
      enqueue({ data: [] })
      enqueue({ data: { ...STORED, auto_debit: true } })

      expect((await updateSupplier(ctx, SUPPLIER_ID, { auto_debit: true })).ok).toBe(true)
      expect(findCall('supplier_invoices', 'update')).toBeUndefined()
    })

    it('a failed read of the payments writes nothing: it is never taken for "no payment"', async () => {
      enqueue({ data: STORED })
      enqueue({ data: OPEN })
      enqueue({ data: [] })
      enqueue({ data: null, error: { message: 'boom' } })

      const outcome = await updateSupplier(ctx, SUPPLIER_ID, { auto_debit: true })

      expect(outcome).toMatchObject({ ok: false, code: 'SUPPLIER_UPDATE_FAILED' })
      expect(findCall('suppliers', 'update')).toBeUndefined()
      expect(findCall('supplier_invoices', 'update')).toBeUndefined()
    })

    const REFUSAL = {
      code: '23514',
      message: 'SI_AUTO_DEBIT_PAYMENT_UNDER_WAY',
      details: JSON.stringify({ reason: 'bank_payment', payment_order_id: 'po-2', supplier_invoice_id: 'si-free' }),
    }

    it('a payment made after the read: the payments are read again once, and the rest take the mark', async () => {
      const later = { ...OPEN[0]!, id: 'si-later' }
      enqueue({ data: STORED })
      enqueue({ data: [OPEN[0], later] })
      enqueue({ data: [] })
      enqueue({ data: [] })
      enqueue({ data: { ...STORED, auto_debit: true } })
      enqueue({ data: null, error: REFUSAL })
      enqueue({ data: [OPEN[0], later] })
      enqueue({ data: [] })
      enqueue({ data: [{ ...ORDER, id: 'po-2', supplier_invoice_id: 'si-free' }] })
      enqueue({ data: null })

      const outcome = await updateSupplier(ctx, SUPPLIER_ID, { auto_debit: true })

      expect(outcome).toMatchObject({ ok: true, data: { auto_debit: true } })
      expect(markedIds()).toEqual([['si-free', 'si-later'], ['si-later']])
    })

    it('refused again on the second try, it is said so', async () => {
      enqueue({ data: STORED })
      enqueue({ data: [OPEN[0]] })
      enqueue({ data: [] })
      enqueue({ data: [] })
      enqueue({ data: { ...STORED, auto_debit: true } })
      enqueue({ data: null, error: REFUSAL })
      enqueue({ data: [OPEN[0]] })
      enqueue({ data: [] })
      enqueue({ data: [] })
      enqueue({ data: null, error: REFUSAL })

      const outcome = await updateSupplier(ctx, SUPPLIER_ID, { auto_debit: true })

      expect(outcome).toMatchObject({
        ok: false,
        code: 'SI_AUTO_DEBIT_PAYMENT_UNDER_WAY',
        details: { reason: 'bank_payment', payment_order_id: 'po-2', supplier_invoice_id: 'si-free' },
      })
      expect(findCalls('supplier_invoices', 'update')).toHaveLength(2)
    })

    it('turning it off reads no payment and is carried to every open invoice', async () => {
      enqueue({ data: { ...STORED, auto_debit: true } })
      enqueue({ data: STORED })
      enqueue({ data: null })

      expect((await updateSupplier(ctx, SUPPLIER_ID, { auto_debit: false })).ok).toBe(true)
      expect(findCall('supplier_invoices', 'update')).toEqual([{ auto_debit: false }])
      expect(findCalls('supplier_invoices', 'in')).toEqual([['status', ['registered', 'approved', 'partially_paid', 'overdue']]])
      expect(findCall('payment_orders', 'select')).toBeUndefined()
    })
  })

  describe('default dimensions (accounted#144)', () => {
    const DIMENSIONS_OFF = { data: { dimensions_enabled: false } }

    it('stores a new default, normalized, after the registry check', async () => {
      enqueue({ data: STORED })
      enqueue(DIMENSIONS_OFF)
      enqueue({ data: { ...STORED, default_dimensions: { '1': 'FAST01' } } })
      const outcome = await updateSupplier(ctx, SUPPLIER_ID, { default_dimensions: { '1': ' FAST01 ' } })
      expect(outcome).toMatchObject({ ok: true, data: { default_dimensions: { '1': 'FAST01' } } })
      expect(findCall('suppliers', 'update')).toEqual([{ default_dimensions: { '1': 'FAST01' } }])
      expect(findCall('company_settings', 'select')).toEqual(['dimensions_enabled'])
    })

    it('refuses an archived code with DIMENSION_VALIDATION_FAILED and writes nothing', async () => {
      enqueue({ data: STORED })
      enqueue({ data: { dimensions_enabled: true } })
      enqueue({ data: [{ id: 'dim-1', sie_dim_no: 1, name: 'Fastighet', is_active: true }] })
      enqueue({ data: [{ dimension_id: 'dim-1', code: 'FAST01', is_active: false }] })
      const outcome = await updateSupplier(ctx, SUPPLIER_ID, { default_dimensions: { '1': 'FAST01' } })
      expect(outcome).toMatchObject({ ok: false, code: 'DIMENSION_VALIDATION_FAILED', details: { field: 'default_dimensions' } })
      expect(findCall('suppliers', 'update')).toBeUndefined()
    })

    it('leaves a bag the form re-sends unchanged alone: no registry check for an archived value already stored', async () => {
      const tagged = { ...STORED, default_dimensions: { '1': 'FAST01' } }
      enqueue({ data: tagged })
      enqueue({ data: { ...tagged, phone: '08-123' } })
      const outcome = await updateSupplier(ctx, SUPPLIER_ID, { phone: '08-123', default_dimensions: { '1': 'FAST01' } })
      expect(outcome.ok).toBe(true)
      expect(findCall('company_settings', 'select')).toBeUndefined()
    })

    it('clears the default with {} and previews the change', async () => {
      const tagged = { ...STORED, default_dimensions: { '1': 'FAST01' } }
      enqueue({ data: tagged })
      const outcome = await updateSupplier(ctx, SUPPLIER_ID, { default_dimensions: {} }, { dryRun: true })
      expect(outcome).toMatchObject({
        ok: true,
        dryRun: true,
        preview: { changes: { default_dimensions: { from: { '1': 'FAST01' }, to: {} } } },
      })
    })

    it('stays editable on an archived supplier: a default is not räkenskapsinformation', async () => {
      const archived = { ...STORED, archived_at: '2026-03-01T00:00:00Z' }
      enqueue({ data: archived })
      enqueue(DIMENSIONS_OFF)
      enqueue({ data: { ...archived, default_dimensions: { '6': 'P001' } } })
      expect((await updateSupplier(ctx, SUPPLIER_ID, { default_dimensions: { '6': 'P001' } })).ok).toBe(true)
    })

    describe('before the migration has added the column', () => {
      const MISSING = { data: null, error: { code: '42703', message: 'column suppliers.default_dimensions does not exist' } }
      const { default_dimensions: _none, ...legacy } = STORED

      it('saves the rest of a form that re-sends an empty bag, and answers the record as having no default', async () => {
        enqueue(MISSING)
        enqueue({ data: legacy })
        enqueue(MISSING)
        enqueue({ data: { ...legacy, city: 'Lund' } })
        const outcome = await updateSupplier(ctx, SUPPLIER_ID, { city: 'Lund', default_dimensions: {} })
        expect(outcome).toMatchObject({ ok: true, data: { city: 'Lund', default_dimensions: {} } })
        // The unchanged bag is never written; only the select is retried without the column.
        expect(findCalls('suppliers', 'update')).toEqual([[{ city: 'Lund' }], [{ city: 'Lund' }]])
      })

      it('writes nothing when only the unchanged empty bag is sent', async () => {
        enqueue(MISSING)
        enqueue({ data: legacy })
        const outcome = await updateSupplier(ctx, SUPPLIER_ID, { default_dimensions: {} })
        expect(outcome).toMatchObject({ ok: true, data: { name: 'Elnät AB' } })
        expect(findCall('suppliers', 'update')).toBeUndefined()
      })

      it('refuses a new default instead of dropping it quietly', async () => {
        enqueue(MISSING)
        enqueue({ data: legacy })
        enqueue(DIMENSIONS_OFF)
        enqueue({ data: null, error: { code: 'PGRST204', message: "Could not find the 'default_dimensions' column" } })
        enqueue({ data: null, error: { code: 'PGRST204', message: "Could not find the 'default_dimensions' column" } })
        const outcome = await updateSupplier(ctx, SUPPLIER_ID, { default_dimensions: { '1': 'FAST01' } })
        expect(outcome).toMatchObject({ ok: false, code: 'SUPPLIER_UPDATE_FAILED' })
        expect(findCalls('suppliers', 'update').every(([payload]) => (payload as Record<string, unknown>).default_dimensions)).toBe(true)
      })
    })
  })

  it('answers SUPPLIER_DUPLICATE_ORG_NUMBER when the org number belongs to another supplier', async () => {
    enqueue({ data: STORED })
    enqueue({ data: null, error: { code: '23505', message: 'duplicate key' } })
    const outcome = await updateSupplier(ctx, SUPPLIER_ID, { org_number: '5561111111' })
    expect(outcome).toMatchObject({ ok: false, code: 'SUPPLIER_DUPLICATE_ORG_NUMBER', details: { field: 'org_number' } })
  })
})
