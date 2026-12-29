/**
 * Self-billing drafts (#4105): saved through the registration's dry run,
 * issued through the registration itself, at most once, and deleted without
 * touching the series. The registration (createSupplierInvoice) is mocked:
 * its own rules are tested in ../../__tests__/self-billing-create.test.ts.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase } from '@/tests/helpers'

const { mockCreate, mockRender } = vi.hoisted(() => ({ mockCreate: vi.fn(), mockRender: vi.fn() }))
vi.mock('@/lib/supplier-invoices/create', () => ({ createSupplierInvoice: mockCreate }))
vi.mock('@/lib/supplier-invoices/self-billing/render', async () => {
  const actual = await vi.importActual<typeof import('@/lib/supplier-invoices/self-billing/render')>(
    '@/lib/supplier-invoices/self-billing/render',
  )
  return { ...actual, renderSelfBillingPdfBuffer: mockRender }
})

import {
  createSelfBillingDraft,
  deleteSelfBillingDraft,
  issueSelfBillingDraft,
  renderSelfBillingDraftPdf,
  SELF_BILLING_DRAFT_STALE_CLAIM_MS,
} from '../drafts'

const SUPPLIER_ID = '11111111-1111-4111-8111-111111111111'
const DRAFT_ID = '22222222-2222-4222-8222-222222222222'

const BODY = {
  supplier_id: SUPPLIER_ID,
  is_self_billed: true,
  invoice_date: '2026-12-04',
  items: [{ description: 'Energi november', amount: 1000, account_number: '4010', vat_rate: 0.25 }],
}

const PREVIEW = {
  supplier_id: SUPPLIER_ID,
  supplier_invoice_number: null,
  is_self_billed: true,
  self_billing_number: null,
  self_billing_agreement_ref: 'Flexavtal 2026',
  invoice_date: '2026-12-04',
  due_date: '2027-01-03',
  delivery_date: null,
  currency: 'SEK',
  subtotal: 1000,
  vat_amount: 250,
  total: 1250,
  items: [
    { sort_order: 0, description: 'Energi november', quantity: 1, unit: 'st', unit_price: 1000, line_total: 1000, vat_rate: 0.25, vat_amount: 250 },
  ],
}

const SNAPSHOT = {
  v: 1,
  seller: { name: 'Exempel Energi AB', org_number: null, vat_number: 'SE559988776601', address_line1: 'Bruksvägen 2', address_line2: null, postal_code: '662 30', city: 'Åmål', country: 'SE' },
  buyer: { name: 'Exempelbolaget AB', org_number: '5566778899', vat_number: null, address_line1: 'Storgatan 1', address_line2: null, postal_code: '111 22', city: 'Stockholm', country: 'SE' },
  pay_to: { bankgiro: '5050-1055', plusgiro: null, iban: null, bic: null, clearing_number: null, account_number: null },
  agreement_ref: 'Flexavtal 2026',
  acceptance_text: 'Godkänd enligt avtalet.',
  credits: null,
}

function draftRow(overrides: Record<string, unknown> = {}) {
  return {
    id: DRAFT_ID,
    supplier_id: SUPPLIER_ID,
    payload: BODY,
    invoice_date: '2026-12-04',
    due_date: '2027-01-03',
    currency: 'SEK',
    subtotal: '1000.00',
    vat_amount: '250.00',
    total: '1250.00',
    self_billing_agreement_ref: 'Flexavtal 2026',
    created_by: 'user-1',
    issuing_since: null,
    created_at: '2026-12-04T09:00:00Z',
    supplier: { name: 'Exempel Energi AB' },
    ...overrides,
  }
}

type Chain = { method: string; args: unknown[] }[]
const did = (chain: Chain, method: string) => chain.some((call) => call.method === method)

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }

function ctxWith(tables: Parameters<typeof createTableMockSupabase>[0]) {
  const mock = createTableMockSupabase(tables)
  return { mock, ctx: { supabase: mock.supabase as never, companyId: 'company-1', userId: 'user-1', log: log as never } }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('createSelfBillingDraft', () => {
  it('refuses a body that is not a self-billing registration, before any check runs', async () => {
    const { ctx, mock } = ctxWith({})
    const outcome = await createSelfBillingDraft(ctx, { ...BODY, is_self_billed: undefined } as never)
    expect(outcome).toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
    expect(mockCreate).not.toHaveBeenCalled()
    expect(mock.tables()).toEqual([])
  })

  it('answers the registration\'s own refusal and saves nothing', async () => {
    mockCreate.mockResolvedValue({ ok: false, code: 'SI_SELF_BILL_AGREEMENT_MISSING', details: { supplier_id: SUPPLIER_ID } })
    const { ctx, mock } = ctxWith({})
    const outcome = await createSelfBillingDraft(ctx, BODY as never)
    expect(outcome).toMatchObject({ ok: false, code: 'SI_SELF_BILL_AGREEMENT_MISSING' })
    expect(mockCreate).toHaveBeenCalledWith(expect.anything(), BODY, { dryRun: true })
    expect(mock.tables()).not.toContain('self_billing_drafts')
  })

  it('saves the body with what the registration came to, numbering nothing', async () => {
    mockCreate.mockResolvedValue({ ok: true, dryRun: true, preview: PREVIEW, selfBillingSnapshot: SNAPSHOT })
    const { ctx, mock } = ctxWith({ self_billing_drafts: { data: draftRow() } })
    const outcome = await createSelfBillingDraft(ctx, BODY as never)

    expect(outcome).toMatchObject({
      ok: true,
      created: true,
      data: { id: DRAFT_ID, supplier_name: 'Exempel Energi AB', total: 1250, issuing: false },
    })
    expect(mock.payloads('self_billing_drafts', 'insert')).toEqual([
      expect.objectContaining({
        company_id: 'company-1',
        supplier_id: SUPPLIER_ID,
        payload: BODY,
        invoice_date: '2026-12-04',
        due_date: '2027-01-03',
        total: 1250,
        self_billing_agreement_ref: 'Flexavtal 2026',
        created_by: 'user-1',
      }),
    ])
    // Only ever the dry run: the number is drawn on issue.
    expect(mockCreate).toHaveBeenCalledTimes(1)
    expect(mockCreate.mock.calls[0][2]).toEqual({ dryRun: true })
  })

  it('writes nothing on a dry run', async () => {
    mockCreate.mockResolvedValue({ ok: true, dryRun: true, preview: PREVIEW, selfBillingSnapshot: SNAPSHOT })
    const { ctx, mock } = ctxWith({})
    const outcome = await createSelfBillingDraft(ctx, BODY as never, { dryRun: true })
    expect(outcome).toMatchObject({ ok: true, dryRun: true, preview: { draft: { total: 1250 }, registration: PREVIEW } })
    expect(mock.tables()).not.toContain('self_billing_drafts')
  })
})

describe('issueSelfBillingDraft', () => {
  const CREATED = {
    ok: true,
    dryRun: false,
    invoice: { id: 'si-7', supplier_invoice_number: 'SF-007', self_billing_number: 7, status: 'registered', document_id: 'doc-7' },
    items: [],
    registrationJournalEntryId: 'je-7',
    paymentJournalEntryId: null,
    expenseClaim: null,
    warnings: [],
  }

  it('answers 404 for a draft that is not there', async () => {
    const { ctx } = ctxWith({ self_billing_drafts: { data: null } })
    expect(await issueSelfBillingDraft(ctx, DRAFT_ID)).toMatchObject({ ok: false, code: 'SI_SELF_BILL_DRAFT_NOT_FOUND' })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it('refuses a second issue while the first runs, without registering anything', async () => {
    const { ctx } = ctxWith({
      self_billing_drafts: { data: draftRow({ issuing_since: new Date().toISOString() }) },
      supplier_invoices: { data: null },
    })
    expect(await issueSelfBillingDraft(ctx, DRAFT_ID)).toMatchObject({ ok: false, code: 'SI_SELF_BILL_DRAFT_BUSY' })
    expect(mockCreate).not.toHaveBeenCalled()
  })

  it('claims the draft, registers it with its id, and removes it', async () => {
    mockCreate.mockResolvedValue(CREATED)
    const { ctx, mock } = ctxWith({
      self_billing_drafts: (chain: Chain) => {
        if (did(chain, 'update')) return { data: [{ id: DRAFT_ID }] }
        if (did(chain, 'delete')) return { data: null }
        return { data: draftRow() }
      },
      supplier_invoices: { data: null },
    })
    const outcome = await issueSelfBillingDraft(ctx, DRAFT_ID)

    expect(outcome).toMatchObject({
      ok: true,
      data: {
        draft_id: DRAFT_ID,
        supplier_invoice_id: 'si-7',
        supplier_invoice_number: 'SF-007',
        self_billing_number: 7,
        registration_journal_entry_id: 'je-7',
        already_issued: false,
      },
    })
    expect(mockCreate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ supplier_id: SUPPLIER_ID, is_self_billed: true }), {
      selfBillingDraftId: DRAFT_ID,
    })
    // The claim is a compare-and-set on a free (or crashed) claim.
    expect(mock.payloads('self_billing_drafts', 'update')[0]).toEqual({ issuing_since: expect.any(String) })
    expect(mock.findCall('self_billing_drafts', 'is')).toEqual(['issuing_since', null])
    expect(mock.findCalls('self_billing_drafts', 'delete')).toHaveLength(1)
  })

  it('answers busy when another issue took the claim first', async () => {
    const { ctx, mock } = ctxWith({
      self_billing_drafts: (chain: Chain) => (did(chain, 'update') ? { data: [] } : { data: draftRow() }),
      supplier_invoices: { data: null },
    })
    expect(await issueSelfBillingDraft(ctx, DRAFT_ID)).toMatchObject({ ok: false, code: 'SI_SELF_BILL_DRAFT_BUSY' })
    expect(mockCreate).not.toHaveBeenCalled()
    // A free draft first, then one whose claim is a crashed issue's.
    expect(mock.findCall('self_billing_drafts', 'is')).toEqual(['issuing_since', null])
    expect(mock.findCall('self_billing_drafts', 'lt')?.[0]).toBe('issuing_since')
  })

  it('lets go of the claim when the registration refuses, so the draft can be issued once fixed', async () => {
    mockCreate.mockResolvedValue({ ok: false, code: 'SI_SELF_BILL_PARTY_INCOMPLETE', details: { missing: ['seller.address'] } })
    const { ctx, mock } = ctxWith({
      self_billing_drafts: (chain: Chain) => (did(chain, 'update') ? { data: [{ id: DRAFT_ID }] } : { data: draftRow() }),
      supplier_invoices: { data: null },
    })
    const outcome = await issueSelfBillingDraft(ctx, DRAFT_ID)

    expect(outcome).toMatchObject({ ok: false, code: 'SI_SELF_BILL_PARTY_INCOMPLETE' })
    const updates = mock.payloads('self_billing_drafts', 'update')
    expect(updates).toEqual([{ issuing_since: expect.any(String) }, { issuing_since: null }])
    expect(mock.findCalls('self_billing_drafts', 'delete')).toHaveLength(0)
  })

  it('answers the invoice of a draft issued already, and makes no second one', async () => {
    const { ctx, mock } = ctxWith({
      self_billing_drafts: { data: draftRow({ issuing_since: new Date(Date.now() - SELF_BILLING_DRAFT_STALE_CLAIM_MS - 1000).toISOString() }) },
      supplier_invoices: { data: { id: 'si-7', supplier_invoice_number: 'SF-007', self_billing_number: 7, status: 'registered', document_id: 'doc-7', registration_journal_entry_id: 'je-7' } },
    })
    const outcome = await issueSelfBillingDraft(ctx, DRAFT_ID)

    expect(outcome).toMatchObject({ ok: true, data: { supplier_invoice_number: 'SF-007', already_issued: true } })
    expect(mockCreate).not.toHaveBeenCalled()
    expect(mock.findCalls('self_billing_drafts', 'delete')).toHaveLength(1)
  })

  it.each([
    ['with its rows', [{ id: 'line-1' }], /^Självfakturan SF-007 .*väljer du Bokför/],
    ['without rows', [], /^Självfakturan SF-007 .*varken att bokföra eller ta bort/],
  ])('does not call a draft issued when its invoice was kept %s, without a verifikat and a document', async (_which, items, says) => {
    const { ctx, mock } = ctxWith({
      self_billing_drafts: { data: draftRow() },
      supplier_invoices: { data: { id: 'si-7', supplier_invoice_number: 'SF-007', self_billing_number: 7, status: 'registered', document_id: null, registration_journal_entry_id: null, items } },
    })
    expect(await issueSelfBillingDraft(ctx, DRAFT_ID)).toMatchObject({
      ok: false, code: 'SI_CREATE_KEPT_UNBOOKED', details: { supplier_invoice_id: 'si-7' }, messageSv: expect.stringMatching(says),
    })
    expect(mock.findCalls('supplier_invoices', 'select')[0]?.[0]).toContain('items:supplier_invoice_items(id)')
    expect(mockCreate).not.toHaveBeenCalled()
    expect(mock.findCalls('self_billing_drafts', 'delete')).toHaveLength(0)
  })

  it('maps a lost race on the draft index to the invoice that won it', async () => {
    mockCreate.mockResolvedValue({ ok: false, code: 'SI_SELF_BILL_DRAFT_ALREADY_ISSUED' })
    const issued = { id: 'si-7', supplier_invoice_number: 'SF-007', self_billing_number: 7, status: 'registered', document_id: null, registration_journal_entry_id: 'je-7' }
    const { ctx } = ctxWith({
      self_billing_drafts: (chain: Chain) => (did(chain, 'update') ? { data: [{ id: DRAFT_ID }] } : { data: draftRow() }),
      supplier_invoices: [{ data: null }, { data: issued }],
    })
    expect(await issueSelfBillingDraft(ctx, DRAFT_ID)).toMatchObject({ ok: true, data: { supplier_invoice_id: 'si-7', already_issued: true } })
  })

  it('refuses a stored draft that no longer reads as a self-billing registration', async () => {
    const { ctx } = ctxWith({
      self_billing_drafts: { data: draftRow({ payload: { ...BODY, is_self_billed: false, supplier_invoice_number: 'X' } }) },
      supplier_invoices: { data: null },
    })
    expect(await issueSelfBillingDraft(ctx, DRAFT_ID)).toMatchObject({
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { reason: 'self_billing_draft_unreadable' },
    })
    expect(mockCreate).not.toHaveBeenCalled()
  })
})

describe('deleteSelfBillingDraft', () => {
  it('deletes a draft nobody is issuing', async () => {
    const { ctx, mock } = ctxWith({
      self_billing_drafts: (chain: Chain) => (did(chain, 'delete') ? { data: [{ id: DRAFT_ID }] } : { data: draftRow() }),
    })
    expect(await deleteSelfBillingDraft(ctx, DRAFT_ID)).toEqual({ ok: true, data: { id: DRAFT_ID, deleted: true } })
    expect(mock.findCalls('self_billing_drafts', 'delete')).toHaveLength(1)
    // The series is not touched: no supplier invoice, no settings counter.
    expect(mock.tables()).not.toContain('company_settings')
    expect(mock.tables()).not.toContain('supplier_invoices')
  })

  it('waits for an issue in progress', async () => {
    const { ctx, mock } = ctxWith({ self_billing_drafts: { data: draftRow({ issuing_since: new Date().toISOString() }) } })
    expect(await deleteSelfBillingDraft(ctx, DRAFT_ID)).toMatchObject({ ok: false, code: 'SI_SELF_BILL_DRAFT_BUSY' })
    expect(mock.findCalls('self_billing_drafts', 'delete')).toHaveLength(0)
  })

  it('answers 404 for a draft that is gone', async () => {
    const { ctx } = ctxWith({ self_billing_drafts: { data: null } })
    expect(await deleteSelfBillingDraft(ctx, DRAFT_ID)).toMatchObject({ ok: false, code: 'SI_SELF_BILL_DRAFT_NOT_FOUND' })
  })
})

describe('renderSelfBillingDraftPdf', () => {
  it('renders the registration as it would be issued now, stamped as a draft without a number', async () => {
    mockCreate.mockResolvedValue({ ok: true, dryRun: true, preview: PREVIEW, selfBillingSnapshot: SNAPSHOT })
    mockRender.mockResolvedValue(Buffer.from('%PDF-1.3 draft'))
    const { ctx } = ctxWith({ self_billing_drafts: { data: draftRow() }, company_settings: { data: null } })
    const outcome = await renderSelfBillingDraftPdf(ctx, DRAFT_ID)

    expect(outcome).toMatchObject({ ok: true, filename: 'Utkast Självfaktura Exempel Energi AB.pdf' })
    expect(mockCreate).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({ supplier_id: SUPPLIER_ID }), { dryRun: true })
    expect(mockRender).toHaveBeenCalledWith(
      expect.objectContaining({
        draft: true,
        snapshot: SNAPSHOT,
        invoice: expect.objectContaining({ supplier_invoice_number: null, total: 1250, is_credit_note: false }),
      }),
    )
  })

  it('answers the registration\'s refusal instead of a document it could not issue', async () => {
    mockCreate.mockResolvedValue({ ok: false, code: 'PERIOD_LOCKED' })
    const { ctx } = ctxWith({ self_billing_drafts: { data: draftRow() } })
    expect(await renderSelfBillingDraftPdf(ctx, DRAFT_ID)).toMatchObject({ ok: false, code: 'PERIOD_LOCKED' })
    expect(mockRender).not.toHaveBeenCalled()
  })
})
