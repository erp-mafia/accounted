/**
 * Registering an inbox item and attaching its document to a registered
 * supplier invoice (lib/supplier-invoices/attach-underlag.ts) take the same
 * item at the same instant: the conversion claims the item for its invoice
 * with the guard the attach uses, before its lines or a verifikat, so one
 * door wins and the other is refused. Both doors run here against one row
 * whose updates land only where their filters hold, as Postgres applies them.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { createTableMockSupabase, makeCompanySettings, makeInvoiceInboxItem, makeSupplier, type TableMockResult } from '@/tests/helpers'

vi.mock('@/lib/bookkeeping/supplier-invoice-entries', () => ({ createSupplierInvoiceRegistrationEntry: vi.fn() }))
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: vi.fn() }))
vi.mock('../inbox-pair-guard', () => ({ refuseWhenPairBooked: vi.fn(async () => null) }))
vi.mock('@/lib/supplier-invoices/credit-target', () => ({ resolveInboxCreditTarget: vi.fn(async () => null) }))
vi.mock('@/lib/core/documents/document-service', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/core/documents/document-service')>()),
  linkToJournalEntry: vi.fn(async () => ({})),
}))

import { CreateSupplierInvoiceSchema } from '@/lib/api/schemas'
import { createSupplierInvoiceRegistrationEntry } from '@/lib/bookkeeping/supplier-invoice-entries'
import { claimInboxItemForUnderlag } from '@/lib/supplier-invoices/attach-underlag'
import { convertInboxItemToSupplierInvoice } from '../inbox-convert'

const BODY = CreateSupplierInvoiceSchema.parse({
  supplier_id: '00000000-0000-4000-8000-000000000001',
  supplier_invoice_number: 'F-1',
  invoice_date: '2026-05-15',
  due_date: '2026-06-14',
  items: [{ description: 'Rad', amount: 1000, account_number: '6530', vat_rate: 0.25 }],
})

type Chain = { method: string; args: unknown[] }[]

let db: ReturnType<typeof createTableMockSupabase>
/** The one inbox item row both doors write. */
let row: Record<string, unknown>
const emit = vi.fn()

/** Whether the chain's filters hold on the row: what an UPDATE's WHERE does. */
const holds = (chain: Chain) => {
  const is = (column: string, value: unknown) => (row[column] ?? null) === value
  return chain.every(({ method, args }) => {
    if (method === 'eq' || method === 'is') return is(args[0] as string, args[1])
    if (method !== 'or') return true
    return (args[0] as string).split(',').some((condition) => {
      const [column, operator, value] = condition.split('.')
      return is(column!, operator === 'is' ? null : value)
    })
  })
}

/** Which claim writes fail: every one, the first, or the first with only its answer lost. */
type ClaimError = 'every' | 'first' | 'first answer'

function setUp(options: { claimError?: ClaimError; rowsError?: boolean; deleteAnswer?: TableMockResult; meanwhile?: () => Promise<void>; whileDeleting?: () => Promise<void> } = {}) {
  row = { ...makeInvoiceInboxItem({ id: 'item-1', document_id: 'doc-1' }) }
  let claims = 0
  db = createTableMockSupabase({
    invoice_inbox_items: (chain) => {
      const update = chain.find((call) => call.method === 'update')
      if (!update) return { data: { ...row } }
      const payload = update.args[0] as Record<string, unknown>
      if (options.claimError && payload.created_supplier_invoice_id === 'invoice-1') {
        claims += 1
        if (claims === 1 && options.claimError === 'first answer') Object.assign(row, payload)
        if (claims === 1 || options.claimError === 'every') return { error: { message: 'connection reset' } }
      }
      if (!holds(chain)) return { data: [] }
      Object.assign(row, payload)
      return { data: [{ id: row.id }] }
    },
    suppliers: { data: makeSupplier({ supplier_type: 'swedish_business' }) },
    company_settings: { data: makeCompanySettings({ accounting_method: 'accrual', vat_registered: true }) },
    // The other door's write lands between this conversion's read and its claim.
    'rpc:get_next_arrival_number': async () => {
      await options.meanwhile?.()
      return { data: 42 }
    },
    supplier_invoices: async (chain) => {
      const calls = (method: string) => chain.some((call) => call.method === method)
      if (calls('insert')) return { data: { id: 'invoice-1', supplier_invoice_number: 'F-1', status: 'registered', registration_journal_entry_id: null } }
      if (!calls('delete')) return { data: null }
      await options.whileDeleting?.()
      if (options.deleteAnswer) return options.deleteAnswer
      // ON DELETE SET NULL on the item's pointer.
      if (row.created_supplier_invoice_id === 'invoice-1') row.created_supplier_invoice_id = null
      return { data: null }
    },
    supplier_invoice_items: options.rowsError ? { error: { message: 'connection reset' } } : { data: [{ id: 'line-1', sort_order: 0 }] },
  })
}

const supabase = () => db.supabase as unknown as SupabaseClient

const convert = () =>
  convertInboxItemToSupplierInvoice(
    { supabase: supabase(), companyId: 'company-1', userId: 'user-1', log: createLogger('inbox-convert-open-item-race-test') },
    'item-1',
    BODY,
    { emit },
  )

/** The attach of the item's document to the registered invoice si-registered. */
const attach = () => claimInboxItemForUnderlag(supabase(), 'company-1', 'si-registered', 'doc-1', 'item-1')

beforeEach(() => {
  vi.clearAllMocks()
  emit.mockResolvedValue(undefined)
  vi.mocked(createSupplierInvoiceRegistrationEntry).mockResolvedValue({ id: 'je-1' } as never)
})

describe('a conversion that loses the item to an attach of its document', () => {
  it('is refused as already converted, naming the invoice that took it, and takes its own invoice out again', async () => {
    let attached: Awaited<ReturnType<typeof attach>> | undefined
    setUp({
      meanwhile: async () => {
        attached = await attach()
      },
    })
    const outcome = await convert()

    expect(attached).toEqual({ ok: true })

    expect(outcome).toMatchObject({ ok: false, code: 'INBOX_ITEM_ALREADY_CONVERTED', details: { supplier_invoice_id: 'si-registered' } })
    // The attach's invoice keeps the item: the conversion's claim did not overwrite it.
    expect(row.created_supplier_invoice_id).toBe('si-registered')
    // Nothing of the conversion stays: no verifikat, its invoice deleted (its lines with it).
    expect(createSupplierInvoiceRegistrationEntry).not.toHaveBeenCalled()
    expect(db.findCalls('supplier_invoices', 'delete')).toHaveLength(1)
    expect(db.findCalls('supplier_invoices', 'eq')).toContainEqual(['id', 'invoice-1'])
    expect(db.tables()).not.toContain('pending_operations')
    expect(emit).not.toHaveBeenCalled()
  })

})

describe('a conversion that takes the item first', () => {
  it('claims it before its verifikat posts, and the attach that comes after is refused', async () => {
    let claimedAtPosting: unknown
    vi.mocked(createSupplierInvoiceRegistrationEntry).mockImplementation(async () => {
      claimedAtPosting = row.created_supplier_invoice_id
      return { id: 'je-1' } as never
    })
    setUp()

    expect(await convert()).toMatchObject({ ok: true })
    expect(claimedAtPosting).toBe('invoice-1')
    expect(row.created_supplier_invoice_id).toBe('invoice-1')
    // Claimed only while no supplier invoice held the item, and stamped once.
    expect(db.findCalls('invoice_inbox_items', 'is')).toEqual([['created_supplier_invoice_id', null]])
    expect(db.payloads('invoice_inbox_items', 'update')).toEqual([{ created_supplier_invoice_id: 'invoice-1' }])
    expect(await attach()).toMatchObject({ ok: false, code: 'SI_UNDERLAG_NOT_AVAILABLE', details: { reason: 'inbox_item_taken' } })
    expect(row.created_supplier_invoice_id).toBe('invoice-1')
  })

  it('a verifikat that cannot post gives the item back, so the attach can take it', async () => {
    vi.mocked(createSupplierInvoiceRegistrationEntry).mockResolvedValue(null as never)
    setUp()

    expect(await convert()).toMatchObject({ ok: false, code: 'SI_CREATE_NO_FISCAL_PERIOD' })
    expect(row.created_supplier_invoice_id).toBeNull()
    expect(db.findCalls('supplier_invoices', 'delete')).toHaveLength(1)
    expect(await attach()).toEqual({ ok: true })
  })
})

describe('a claim write that fails', () => {
  it('takes the invoice out again, gives back a claim that may have landed, and books nothing', async () => {
    setUp({ claimError: 'every' })
    const outcome = await convert()

    expect(outcome).toMatchObject({ ok: false, code: 'UNKNOWN_ERROR' })
    expect(db.payloads('invoice_inbox_items', 'update')).toEqual([
      { created_supplier_invoice_id: 'invoice-1' },
      { created_supplier_invoice_id: null },
    ])
    expect(db.findCalls('invoice_inbox_items', 'or')).toEqual([['created_supplier_invoice_id.eq.invoice-1,created_supplier_invoice_id.is.null']])
    expect(db.findCalls('supplier_invoices', 'delete')).toHaveLength(1)
    expect(createSupplierInvoiceRegistrationEntry).not.toHaveBeenCalled()
  })
})

describe.each([
  ['was refused', { error: { message: 'connection reset' } }],
  // Row security, once another company was made active in another tab: no error.
  ['took no row', { data: [] }],
])('an unbooked invoice whose delete %s', (_how, deleteAnswer) => {
  const KEPT = { ok: false, code: 'SI_CREATE_KEPT_UNBOOKED', details: { supplier_invoice_id: 'invoice-1' } }
  // Booked too, the same document would be in the books twice.
  const NEVER_BOOK = expect.stringMatching(/^Fakturan F-1 sparades.* Bokför inte fakturan som sparades, utan ta bort den/)

  it.each([
    ['its rows were not written', { rowsError: true }, null, expect.stringMatching(/inte raderna på den.* Ta bort den/)],
    ['the item could not be claimed', { claimError: 'every' as const }, null, NEVER_BOOK],
    ['no fiscal year covers its day', {}, 'invoice-1', undefined],
  ])('is named when %s, and no other door gets the item once claimed', async (_why, fails, named, messageSv) => {
    vi.mocked(createSupplierInvoiceRegistrationEntry).mockResolvedValue(null as never)
    let meanwhile: Awaited<ReturnType<typeof attach>> | undefined
    setUp({ ...fails, deleteAnswer, whileDeleting: async () => { if (named) meanwhile = await attach() } })
    const outcome = await convert()
    expect(outcome).toMatchObject(KEPT)
    expect((outcome as { messageSv?: string }).messageSv).toEqual(messageSv)
    expect(db.findCalls('supplier_invoices', 'delete')).toHaveLength(1)
    expect(row.created_supplier_invoice_id).toBe(named)
    expect(meanwhile?.ok).toBe(named ? false : undefined)
  })

  it.each([
    ['did not land', 'first' as const],
    ['landed and only its answer was lost', 'first answer' as const],
  ])('gets the item with a second claim when the first %s, so the item is not registered beside it', async (_what, claimError) => {
    setUp({ claimError, deleteAnswer })
    expect(await convert()).toEqual(KEPT)
    expect(row.created_supplier_invoice_id).toBe('invoice-1')
    expect(await attach()).toMatchObject({ ok: false, details: { reason: 'inbox_item_taken' } })
    expect(createSupplierInvoiceRegistrationEntry).not.toHaveBeenCalled()
  })

  it.each([
    ['before the claim', { meanwhile: async () => void (await attach()) }],
    ['between a claim that failed and the next', { claimError: 'first' as const, whileDeleting: async () => void (await attach()) }],
  ])('leaves the item to another invoice that took it %s, and is to be deleted, never booked', async (_when, taken) => {
    setUp({ ...taken, deleteAnswer })
    expect(await convert()).toMatchObject({ ...KEPT, messageSv: NEVER_BOOK })
    expect(row.created_supplier_invoice_id).toBe('si-registered')
    expect(createSupplierInvoiceRegistrationEntry).not.toHaveBeenCalled()
  })
})
