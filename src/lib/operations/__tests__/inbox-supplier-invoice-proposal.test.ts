/**
 * The inbox's ready proposal: a complete supplier invoice reading is staged
 * through the staging tool, as the system labelled as the inbox's reading,
 * once per item and never committed; anything less waits for a person.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createTableMockSupabase, makeInvoiceInboxItem, type TableMockResolver } from '@/tests/helpers'

const COMPANY = 'company-1'
const ITEM = 'item-1'
const SUPPLIER = 'supplier-1'

let db: ReturnType<typeof createTableMockSupabase>
vi.mock('@/lib/auth/api-keys', () => ({ createServiceClientNoCookies: () => db.supabase }))

const execute = vi.fn()
const getTool = vi.fn()
vi.mock('@/lib/agent/tools/registry', () => ({ agentToolRegistry: { get: (name: string) => getTool(name) } }))

const isSandboxCompany = vi.fn()
vi.mock('@/lib/sandbox/guard', () => ({ isSandboxCompany: (...args: unknown[]) => isSandboxCompany(...args) }))
const hasCapability = vi.fn()
vi.mock('@/lib/entitlements/has-capability', () => ({ hasCapability: (...args: unknown[]) => hasCapability(...args) }))
const packageStartRefusal = vi.fn()
vi.mock('@/lib/modules/package-gate', () => ({ packageStartRefusal: (...args: unknown[]) => packageStartRefusal(...args) }))
const findTemplate = vi.fn()
vi.mock('@/lib/bookkeeping/counterparty-templates', () => ({
  findCounterpartyTemplateForName: (...args: unknown[]) => findTemplate(...args),
}))

import { inboxReadingGaps, INBOX_PROPOSAL_ACTOR, proposeSupplierInvoiceForInboxItem } from '../inbox-supplier-invoice-proposal'
import { INBOX_PROPOSAL_ACTOR_LABEL } from '@/lib/pending-operations/inbox-proposal-actor'

function reading(overrides: Record<string, unknown> = {}) {
  return {
    documentKind: 'supplier_invoice',
    legibility: 'good',
    supplier: { name: 'Leverantören AB', orgNumber: '556677-8899', vatNumber: null, address: null, bankgiro: null, plusgiro: null },
    invoice: { invoiceNumber: 'F-1001', invoiceDate: '2026-11-20', dueDate: '2026-12-20', paymentReference: '1001', currency: 'SEK' },
    lineItems: [
      { description: 'Konsulttjänster', quantity: 1, unitPrice: 800, lineTotal: 800, vatRate: 25, accountSuggestion: null },
      { description: 'Resa', quantity: 1, unitPrice: 200, lineTotal: 200, vatRate: 25, accountSuggestion: null },
    ],
    totals: { subtotal: 1000, vatAmount: 250, total: 1250 },
    vatBreakdown: [],
    confidence: 0.9,
    ...overrides,
  }
}

function item(overrides: Record<string, unknown> = {}) {
  return {
    ...makeInvoiceInboxItem({ id: ITEM, matched_supplier_id: SUPPLIER, extracted_data: reading() as never }),
    kind_hint: null,
    routed_to_arkiv_at: null,
    document_hold: null,
    ...overrides,
  }
}

function setUp(options: {
  item?: Record<string, unknown> | null
  staged?: Array<Record<string, unknown>>
  supplier?: Record<string, unknown> | null
} = {}) {
  const pending: TableMockResolver = () => ({ data: options.staged ?? [] })
  db = createTableMockSupabase({
    invoice_inbox_items: { data: options.item === undefined ? item() : options.item },
    pending_operations: pending,
    suppliers: {
      data: options.supplier === undefined ? { id: SUPPLIER, name: 'Leverantören AB', default_expense_account: '6550' } : options.supplier,
    },
  })
}

const dryRunAnswer = (preview: Record<string, unknown> = {}, periodStatus = 'open') => ({
  staged: false,
  dry_run: true,
  risk_level: 'medium',
  preview: { exchange_rate_source: 'not_applicable', will_post_journal_entry: true, ...preview },
  period_status: { status: periodStatus },
})
const stagedAnswer = { staged: true, operation_id: 'op-1', risk_level: 'medium', actor: { type: 'system' }, message: 'Staged', preview: {} }

const log = { info: vi.fn(), warn: vi.fn() }

beforeEach(() => {
  vi.clearAllMocks()
  process.env.INBOX_SUPPLIER_INVOICE_PROPOSALS_COMPANY_IDS = COMPANY
  isSandboxCompany.mockResolvedValue(false)
  hasCapability.mockResolvedValue(true)
  packageStartRefusal.mockResolvedValue(null)
  findTemplate.mockResolvedValue(null)
  getTool.mockResolvedValue({ name: 'gnubok_create_supplier_invoice_from_inbox', execute })
  execute.mockImplementation(async (args: Record<string, unknown>) => (args.dry_run ? dryRunAnswer() : stagedAnswer))
  setUp()
})

afterEach(() => {
  delete process.env.INBOX_SUPPLIER_INVOICE_PROPOSALS_COMPANY_IDS
})

describe('inboxReadingGaps', () => {
  const gaps = (data: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
    inboxReadingGaps({ matched_supplier_id: SUPPLIER, kind_hint: null, extracted_data: data, ...extra })

  it('finds nothing missing in a complete supplier invoice reading, a zero moms included', () => {
    expect(gaps(reading())).toEqual([])
    expect(gaps(reading({ totals: { subtotal: 1000, vatAmount: 0, total: 1000 } }))).toEqual([])
  })

  it('names each field the reading lacks', () => {
    expect(gaps(reading(), { matched_supplier_id: null })).toEqual(['supplier'])
    expect(gaps(reading({ totals: { subtotal: 1000, vatAmount: 250, total: null } }))).toEqual(['total'])
    expect(gaps(reading({ totals: { subtotal: 1000, vatAmount: null, total: 1250 } }))).toEqual(['vat'])
    expect(gaps(reading({ invoice: { ...reading().invoice, currency: '' } }))).toEqual(['currency'])
    expect(gaps(reading({ invoice: { ...reading().invoice, invoiceDate: null } }))).toEqual(['invoice_date'])
    expect(gaps(reading({ invoice: { ...reading().invoice, dueDate: '20 december' } }))).toEqual(['due_date'])
    expect(gaps(reading({ invoice: { ...reading().invoice, invoiceNumber: '  ' } }))).toEqual(['invoice_number'])
    expect(gaps(reading({ lineItems: [] }))).toEqual(['lines'])
  })

  it('takes neither a receipt, a credit note, an illegible reading nor a total promoted from a prominent amount', () => {
    expect(gaps(reading({ documentKind: 'receipt' }))).toEqual(['kind'])
    expect(gaps(reading(), { kind_hint: 'receipt' })).toEqual(['kind'])
    expect(gaps(reading({ totals: { subtotal: -1000, vatAmount: -250, total: -1250 } }))).toContain('kind')
    expect(gaps(reading({ legibility: 'partial' }))).toEqual(['legibility'])
    expect(gaps(reading({ totalSource: 'prominent' }))).toEqual(['total'])
  })
})

describe('an invoice that deducts what was settled before', () => {
  const totals = (prepaidAmount: number | null) => ({ subtotal: 1000, vatAmount: 250, total: 1250, prepaidAmount })

  it.each([250, -250, 1250])('is left to a person, never proposed as owed in full (%d deducted of 1 250)', async (prepaid) => {
    setUp({ item: item({ extracted_data: reading({ totals: totals(prepaid) }) }) })
    expect(await proposeSupplierInvoiceForInboxItem(COMPANY, ITEM, log)).toEqual({ proposed: false, reason: 'incomplete', detail: ['prepaid'] })
    expect(execute).not.toHaveBeenCalled()
  })

  it.each([null, 0])('is proposed when nothing is deducted (%s)', async (prepaid) => {
    setUp({ item: item({ extracted_data: reading({ totals: totals(prepaid) }) }) })
    expect(await proposeSupplierInvoiceForInboxItem(COMPANY, ITEM, log)).toMatchObject({ proposed: true })
  })
})

describe('proposeSupplierInvoiceForInboxItem', () => {
  it('stages a complete reading as the system labelled as the inbox reading, after a dry run, with the supplier default account', async () => {
    const outcome = await proposeSupplierInvoiceForInboxItem(COMPANY, ITEM, log)

    expect(outcome).toEqual({ proposed: true, operationId: 'op-1' })
    expect(getTool).toHaveBeenCalledWith('gnubok_create_supplier_invoice_from_inbox')
    expect(execute).toHaveBeenCalledTimes(2)
    const [dryArgs, dryCompany, dryUser, , dryActor] = execute.mock.calls[0]
    expect(dryArgs).toEqual({ inbox_item_id: ITEM, dry_run: true })
    expect(dryCompany).toBe(COMPANY)
    expect(dryUser).toBe('user-1')
    expect(dryActor).toEqual({ type: 'system', label: INBOX_PROPOSAL_ACTOR_LABEL })
    const [stageArgs, , , , stageActor] = execute.mock.calls[1]
    // The tool fills the lines from the supplier's default account itself.
    expect(stageArgs).toEqual({ inbox_item_id: ITEM, idempotency_key: `inbox-supplier-invoice-proposal:${ITEM}` })
    expect(stageActor).toBe(INBOX_PROPOSAL_ACTOR)
    expect(findTemplate).not.toHaveBeenCalled()
  })

  it('takes the account from the history at the form confidence when the supplier has no default', async () => {
    setUp({ supplier: { id: SUPPLIER, name: 'Leverantören AB', default_expense_account: null } })
    findTemplate.mockResolvedValue({ confidence: 0.5, template: { debit_account: '6540', credit_account: '1930' } })

    const outcome = await proposeSupplierInvoiceForInboxItem(COMPANY, ITEM, log)

    expect(outcome.proposed).toBe(true)
    expect(findTemplate.mock.calls[0][2]).toBe('Leverantören AB')
    const overrides = [
      { line_number: 1, account_number: '6540' },
      { line_number: 2, account_number: '6540' },
    ]
    expect(execute.mock.calls[0][0]).toEqual({ inbox_item_id: ITEM, line_overrides: overrides, dry_run: true })
    expect(execute.mock.calls[1][0]).toMatchObject({ inbox_item_id: ITEM, line_overrides: overrides })
  })

  it('leaves the item for a person when neither the supplier nor the history gives an account', async () => {
    setUp({ supplier: { id: SUPPLIER, name: 'Leverantören AB', default_expense_account: null } })
    findTemplate.mockResolvedValue({ confidence: 0.49, template: { debit_account: '6540', credit_account: '1930' } })
    expect(await proposeSupplierInvoiceForInboxItem(COMPANY, ITEM, log)).toMatchObject({ proposed: false, reason: 'no_account' })

    // A balance-sheet rule never fills a supplier invoice line.
    findTemplate.mockResolvedValue({ confidence: 0.9, template: { debit_account: '2013', credit_account: '1930' } })
    expect(await proposeSupplierInvoiceForInboxItem(COMPANY, ITEM, log)).toMatchObject({ proposed: false, reason: 'no_account' })
    expect(execute).not.toHaveBeenCalled()
  })

  it('leaves a line that carries its own account for a person', async () => {
    const lines = reading().lineItems.map((line, i) => (i === 0 ? { ...line, accountSuggestion: '4010' } : line))
    setUp({ item: item({ extracted_data: reading({ lineItems: lines }) }) })
    expect(await proposeSupplierInvoiceForInboxItem(COMPANY, ITEM, log)).toEqual({
      proposed: false,
      reason: 'no_account',
      detail: 'line_account_given',
    })
    expect(execute).not.toHaveBeenCalled()
  })

  it('does nothing for a company off the switch, without reading anything', async () => {
    delete process.env.INBOX_SUPPLIER_INVOICE_PROPOSALS_COMPANY_IDS
    expect(await proposeSupplierInvoiceForInboxItem(COMPANY, ITEM, log)).toEqual({ proposed: false, reason: 'switched_off' })
    expect(db.calls).toHaveLength(0)
    expect(isSandboxCompany).not.toHaveBeenCalled()
    expect(getTool).not.toHaveBeenCalled()
  })

  it('skips a sandbox company, a company without ai and one whose supplier invoice package is off', async () => {
    isSandboxCompany.mockResolvedValueOnce(true)
    expect(await proposeSupplierInvoiceForInboxItem(COMPANY, ITEM, log)).toEqual({ proposed: false, reason: 'sandbox' })
    hasCapability.mockResolvedValueOnce(false)
    expect(await proposeSupplierInvoiceForInboxItem(COMPANY, ITEM, log)).toEqual({ proposed: false, reason: 'no_ai' })
    expect(hasCapability.mock.calls[0][2]).toBe('ai')
    packageStartRefusal.mockResolvedValueOnce({ code: 'PACKAGE_OFF' })
    expect(await proposeSupplierInvoiceForInboxItem(COMPANY, ITEM, log)).toEqual({ proposed: false, reason: 'package_off' })
    expect(execute).not.toHaveBeenCalled()
  })

  it('skips an incomplete reading and an item no longer waiting', async () => {
    setUp({ item: item({ extracted_data: reading({ invoice: { ...reading().invoice, dueDate: null } }) }) })
    expect(await proposeSupplierInvoiceForInboxItem(COMPANY, ITEM, log)).toEqual({ proposed: false, reason: 'incomplete', detail: ['due_date'] })

    setUp({ item: item({ created_journal_entry_id: 'je-1' }) })
    expect(await proposeSupplierInvoiceForInboxItem(COMPANY, ITEM, log)).toEqual({ proposed: false, reason: 'not_open' })

    setUp({ item: item({ matched_transaction_id: 'tx-1' }) })
    expect(await proposeSupplierInvoiceForInboxItem(COMPANY, ITEM, log)).toEqual({ proposed: false, reason: 'not_open' })

    setUp({ item: item({ status: 'processing' }) })
    expect(await proposeSupplierInvoiceForInboxItem(COMPANY, ITEM, log)).toEqual({ proposed: false, reason: 'not_open' })
    expect(execute).not.toHaveBeenCalled()
  })

  it('stages nothing for an invoice addressed to another company: the Inkorg asks whose it is first', async () => {
    const elsewhere = { buyer: { name: 'Solgläntan Bygg AB', orgNumber: null, vatNumber: null }, buyerIsOtherCompany: true }
    setUp({ item: item({ extracted_data: reading(elsewhere) }) })
    expect(await proposeSupplierInvoiceForInboxItem(COMPANY, ITEM, log)).toEqual({ proposed: false, reason: 'addressed_elsewhere' })
    expect(execute).not.toHaveBeenCalled()
  })

  it('stages one proposal per item: never beside a pending registration, never again after its own', async () => {
    setUp({ staged: [{ id: 'op-agent', status: 'pending', actor_type: 'mcp_oauth', actor_label: 'Claude' }] })
    expect(await proposeSupplierInvoiceForInboxItem(COMPANY, ITEM, log)).toEqual({
      proposed: false,
      reason: 'already_proposed',
      detail: 'op-agent',
    })

    // A person rejected the inbox's own proposal: it is not made again.
    setUp({ staged: [{ id: 'op-inbox', status: 'rejected', actor_type: 'system', actor_label: INBOX_PROPOSAL_ACTOR_LABEL }] })
    expect(await proposeSupplierInvoiceForInboxItem(COMPANY, ITEM, log)).toMatchObject({ reason: 'already_proposed' })

    // An agent's rejected proposal does not stand in the way.
    setUp({ staged: [{ id: 'op-agent', status: 'rejected', actor_type: 'mcp_oauth', actor_label: 'Claude' }] })
    expect(await proposeSupplierInvoiceForInboxItem(COMPANY, ITEM, log)).toEqual({ proposed: true, operationId: 'op-1' })

    const filter = db.calls.find((c) => c.table === 'pending_operations' && c.method === 'contains')
    expect(filter?.args).toEqual(['params', { inbox_item_id: ITEM }])
  })

  it('does not stage what the approval could not register: no rate, or a verifikat in a locked period', async () => {
    execute.mockResolvedValueOnce(dryRunAnswer({ exchange_rate_source: 'lookup_failed' }))
    expect(await proposeSupplierInvoiceForInboxItem(COMPANY, ITEM, log)).toEqual({ proposed: false, reason: 'no_rate' })

    execute.mockResolvedValueOnce(dryRunAnswer({ will_post_journal_entry: true }, 'locked'))
    expect(await proposeSupplierInvoiceForInboxItem(COMPANY, ITEM, log)).toEqual({ proposed: false, reason: 'period_closed', detail: 'locked' })
    expect(execute).toHaveBeenCalledTimes(2)
    expect(execute.mock.calls.every(([args]) => (args as { dry_run?: boolean }).dry_run === true)).toBe(true)
  })

  it.each([
    ['points to a VAT registration in another country', { vat_registration_id: 'reg-nl', country: 'NL', registration_purchase: 'local_vat', note: 'n' }],
    ['might, but the registrations could not be read', { vat_registration_id: null, country: null, registration_purchase: null, note: 'n' }],
  ])('leaves a document that %s for a person: the proposal would be a Swedish purchase', async (_what, vat_registration_suggestion) => {
    execute.mockResolvedValueOnce(dryRunAnswer({ vat_registration_suggestion }))
    expect(await proposeSupplierInvoiceForInboxItem(COMPANY, ITEM, log)).toEqual({ proposed: false, reason: 'vat_registration' })
    expect(execute).toHaveBeenCalledTimes(1)
  })

  it('stages under kontantmetoden in a locked period: the registration posts nothing there', async () => {
    execute.mockResolvedValueOnce(dryRunAnswer({ will_post_journal_entry: false }, 'locked'))
    expect(await proposeSupplierInvoiceForInboxItem(COMPANY, ITEM, log)).toEqual({ proposed: true, operationId: 'op-1' })
  })

  it('leaves the item when the tool does not stage it or refuses, and never throws', async () => {
    // A credit note, an unaccounted line, a totals mismatch: answered without a dry run.
    execute.mockResolvedValueOnce({ staged: false, risk_level: 'medium', message: 'Nothing was staged', preview: {} })
    expect(await proposeSupplierInvoiceForInboxItem(COMPANY, ITEM, log)).toEqual({ proposed: false, reason: 'not_stageable' })

    execute.mockRejectedValueOnce(Object.assign(new Error('treatment unstated'), { code: 'SI_CREATE_INVALID_INPUT' }))
    expect(await proposeSupplierInvoiceForInboxItem(COMPANY, ITEM, log)).toEqual({
      proposed: false,
      reason: 'failed',
      detail: 'SI_CREATE_INVALID_INPUT',
    })

    getTool.mockResolvedValueOnce(undefined)
    expect(await proposeSupplierInvoiceForInboxItem(COMPANY, ITEM, log)).toEqual({ proposed: false, reason: 'tool_unavailable' })
  })
})
