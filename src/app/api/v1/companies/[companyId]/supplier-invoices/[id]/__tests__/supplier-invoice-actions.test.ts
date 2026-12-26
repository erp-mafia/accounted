/**
 * Supplier-invoice actions through the v1 door of the operation registry
 * (src/lib/operations/supplier-invoice-actions.ts via lib/operations/v1.ts),
 * and the published shape of GET /supplier-invoices/:id:
 *   DELETE /api/v1/companies/:companyId/supplier-invoices/:id
 *   POST   /api/v1/companies/:companyId/supplier-invoices/:id/uncredit
 *   PATCH  /api/v1/companies/:companyId/supplier-invoices/:id/items/:itemId
 *   POST   /api/v1/companies/:companyId/supplier-invoices/:id/bank-entered
 *   POST   /api/v1/companies/:companyId/supplier-invoices/:id/change-supplier
 *
 * The rules under test are the services' (lib/supplier-invoices/manage.ts,
 * item-account.ts): a booked invoice is never deleted, the credit note's
 * verifikat is cancelled with a storno (never edited), a posted registration
 * verifikat is corrected only through the inline rättelse RPC, and a dry run
 * writes nothing.
 */
import { beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

beforeAll(() => {
  if (process.env.NODE_ENV !== 'test') throw new Error('NODE_ENV=test required')
  process.env.NEXT_PUBLIC_SUPABASE_URL ||= 'http://localhost:54321'
  process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||= 'test-anon-key'
})

// Read in lib/payments/provider-handoffs.ts; no invoice here is with a payment provider unless a test says so.
const handoffs = vi.hoisted(() => ({
  loadOpenProviderHandoffs: vi.fn(async () => new Map<string, unknown>()),
  wasHandedToProvider: vi.fn(async () => false),
}))
vi.mock('@/lib/payments/provider-handoffs', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/payments/provider-handoffs')>()),
  ...handoffs,
}))

vi.mock('@/lib/auth/api-keys', async () => {
  const actual = await vi.importActual<typeof import('@/lib/auth/api-keys')>('@/lib/auth/api-keys')
  return { ...actual, validateApiKey: vi.fn(), createServiceClientNoCookies: vi.fn() }
})
vi.mock('@supabase/supabase-js', async () => {
  const actual = await vi.importActual<typeof import('@supabase/supabase-js')>('@supabase/supabase-js')
  return { ...actual, createClient: vi.fn().mockReturnValue({}) }
})
vi.mock('@/lib/entitlements/multi-user', async () => {
  const actual = await vi.importActual<typeof import('@/lib/entitlements/multi-user')>('@/lib/entitlements/multi-user')
  return { ...actual, getMultiUserState: vi.fn().mockResolvedValue({ state: 'active' }), isMembershipDormant: () => false }
})
vi.mock('@/lib/init', () => ({ ensureInitialized: vi.fn() }))
// Payment orders are written by server code only: the delete removes unsent
// drafts through the service client, the same mocked client here.
vi.mock('@/lib/supabase/server', async () => {
  const actual = await vi.importActual<typeof import('@/lib/supabase/server')>('@/lib/supabase/server')
  const keys = await import('@/lib/auth/api-keys')
  return { ...actual, createServiceClient: () => (keys.createServiceClientNoCookies as unknown as () => unknown)() }
})
const reverseEntryMock = vi.fn()
vi.mock('@/lib/bookkeeping/engine', async () => {
  const actual = await vi.importActual<typeof import('@/lib/bookkeeping/engine')>('@/lib/bookkeeping/engine')
  return { ...actual, reverseEntry: (...args: unknown[]) => reverseEntryMock(...args) }
})
const backfillMock = vi.fn()
vi.mock('@/lib/bookkeeping/account-backfill', () => ({
  backfillStandardBASAccounts: (...args: unknown[]) => backfillMock(...args),
}))

import { validateApiKey, createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { DELETE as deleteInvoice, GET as getInvoice } from '../route'
import { generateOpenApiSpec } from '@/lib/api/v1/registry'
import { POST as uncredit } from '../uncredit/route'
import { PATCH as moveItem } from '../items/[itemId]/route'
import { POST as bankEntered } from '../bank-entered/route'
import { POST as changeSupplier } from '../change-supplier/route'
import { isIdempotencyClaim, routeRpcCalls } from '@/tests/helpers'

const mockValidate = validateApiKey as ReturnType<typeof vi.fn>
const mockServiceClient = createServiceClientNoCookies as ReturnType<typeof vi.fn>

interface TableResp {
  data?: unknown
  error?: unknown
}

/** Per-table queue mock that also records every (table, method, args). */
function makeClient(byTable: Record<string, TableResp | TableResp[]>) {
  const queues = new Map<string, TableResp[]>()
  for (const [t, val] of Object.entries(byTable)) queues.set(t, Array.isArray(val) ? [...val] : [val])
  const calls: Array<{ table: string; method: string; args: unknown[] }> = []
  const buildChain = (key: string): unknown =>
    new Proxy(
      {},
      {
        get(_target, prop) {
          if (prop === 'then') {
            return (resolve: (v: unknown) => void) => {
              const q = queues.get(key)
              resolve(q && q.length > 1 ? q.shift()! : (q?.[0] ?? { data: null, error: null }))
            }
          }
          return (...args: unknown[]) => {
            calls.push({ table: key, method: String(prop), args })
            return buildChain(key)
          }
        },
      },
    )
  const rpc = vi.fn((...args: unknown[]) => {
    calls.push({ table: 'rpc', method: 'rpc', args })
    return buildChain('rpc')
  })
  return { calls, from: vi.fn((table: string) => buildChain(table)), rpc }
}

const WRITES = new Set(['insert', 'update', 'upsert', 'delete'])
const BOOKS = new Set(['supplier_invoices', 'supplier_invoice_items', 'journal_entries', 'journal_entry_lines', 'chart_of_accounts'])
const wrote = (client: ReturnType<typeof makeClient>) =>
  client.calls.some((c) => (BOOKS.has(c.table) && WRITES.has(c.method)) || (c.method === 'rpc' && !isIdempotencyClaim(c)))

const COMPANY_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const SI_ID = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
const CREDIT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const ITEM_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const JE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'
const LINE_ID = 'ffffffff-ffff-4fff-8fff-ffffffffffff'
const OWNER = { data: { company_id: COMPANY_ID, role: 'owner' }, error: null }
const BASE = `https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${SI_ID}`

function request(url: string, init: RequestInit = {}): Request {
  return new Request(url, {
    ...init,
    headers: {
      Authorization: 'Bearer test-fixture-not-a-real-key',
      'Idempotency-Key': crypto.randomUUID(),
      'Content-Type': 'application/json',
      ...((init.headers as Record<string, string>) ?? {}),
    },
  })
}

const params = (id = SI_ID) => ({ params: Promise.resolve({ companyId: COMPANY_ID, id }) })
const itemParams = { params: Promise.resolve({ companyId: COMPANY_ID, id: SI_ID, itemId: ITEM_ID }) }

function invoice(overrides: Record<string, unknown> = {}) {
  return {
    id: SI_ID,
    company_id: COMPANY_ID,
    arrival_number: 118,
    supplier_invoice_number: '55012',
    status: 'registered',
    invoice_date: '2026-09-03',
    due_date: '2099-10-03',
    currency: 'SEK',
    total: 6250,
    remaining_amount: 6250,
    is_credit_note: false,
    registration_journal_entry_id: null,
    bank_entered_at: null,
    payments: [],
    ...overrides,
  }
}

beforeEach(() => {
  vi.clearAllMocks()
  backfillMock.mockResolvedValue(undefined)
  mockValidate.mockResolvedValue({
    userId: 'user-1',
    companyId: COMPANY_ID,
    apiKeyId: 'ak_1',
    apiKeyName: 'CI key',
    scopes: ['suppliers:write'],
    mode: 'live',
  })
})

describe('DELETE /api/v1/companies/:companyId/supplier-invoices/:id', () => {
  const del = (query = '', id = SI_ID) => deleteInvoice(request(`${BASE}${query}`, { method: 'DELETE' }), params(id))

  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(makeClient({}))
    expect((await del()).status).toBe(401)
  })

  it('403 without suppliers:write', async () => {
    mockValidate.mockResolvedValue({ userId: 'user-1', companyId: COMPANY_ID, scopes: ['suppliers:read'], mode: 'live' })
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER }))
    expect((await del()).status).toBe(403)
  })

  it('400 VALIDATION_ERROR for an id that is not a uuid', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER }))
    const res = await del('', 'not-a-uuid')
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
  })

  it('404 SI_NOT_FOUND for an invoice outside the company', async () => {
    const client = makeClient({ company_members: OWNER, supplier_invoices: { data: null, error: null } })
    mockServiceClient.mockReturnValue(client)
    const res = await del()
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('SI_NOT_FOUND')
    expect(client.calls).toContainEqual({ table: 'supplier_invoices', method: 'eq', args: ['company_id', COMPANY_ID] })
  })

  it('refuses a credit note (400 SI_DELETE_CREDIT_NOTE) and writes nothing', async () => {
    const client = makeClient({ company_members: OWNER, supplier_invoices: { data: invoice({ is_credit_note: true }) } })
    mockServiceClient.mockReturnValue(client)
    const res = await del()
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('SI_DELETE_CREDIT_NOTE')
    expect(wrote(client)).toBe(false)
  })

  it('refuses a booked invoice: a posted verifikat is never deleted', async () => {
    const client = makeClient({
      company_members: OWNER,
      supplier_invoices: { data: invoice({ status: 'approved', registration_journal_entry_id: JE_ID }) },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await del()
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('SI_DELETE_HAS_BOOKING')
    expect(body.error.details.reason).toBe('registration_journal_entry')
    expect(wrote(client)).toBe(false)
  })

  it('refuses a paid invoice (400 SI_DELETE_INVALID_STATUS)', async () => {
    const client = makeClient({ company_members: OWNER, supplier_invoices: { data: invoice({ status: 'paid' }) } })
    mockServiceClient.mockReturnValue(client)
    const res = await del()
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('SI_DELETE_INVALID_STATUS')
  })

  it('refuses an invoice in a payment batch (409) and writes nothing', async () => {
    const client = makeClient({
      company_members: OWNER,
      supplier_invoices: { data: invoice() },
      supplier_payment_batch_items: { data: { id: 'x', batch_id: 'batch-1' } },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await del()
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('SI_DELETE_IN_PAYMENT_BATCH')
    expect(wrote(client)).toBe(false)
  })

  it('refuses an invoice whose payment was sent to a bank (409) and writes nothing', async () => {
    const client = makeClient({
      company_members: OWNER,
      supplier_invoices: { data: invoice() },
      // Released back to approved after a cancelled bank payment: still kept.
      payment_orders: { data: [{ id: 'po-1', status: 'approved', submitted_at: '2026-10-01T08:00:00Z', provider_payment_id: null, batch_id: null }] },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await del()
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('SI_DELETE_HAS_BANK_PAYMENT')
    expect(wrote(client)).toBe(false)
    expect(client.calls.some((c) => c.table === 'payment_orders' && c.method === 'delete')).toBe(false)
  })

  it('deletes unsent bank payment drafts first, then the invoice', async () => {
    const client = makeClient({
      company_members: OWNER,
      supplier_invoices: { data: invoice() },
      payment_orders: { data: [{ id: 'po-1', status: 'draft', submitted_at: null, provider_payment_id: null, batch_id: null }] },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await del()
    expect(res.status).toBe(200)
    const order = client.calls.map((c) => `${c.table}.${c.method}`)
    const ordersGone = order.indexOf('payment_orders.delete')
    expect(ordersGone).toBeGreaterThan(-1)
    expect(ordersGone).toBeLessThan(order.indexOf('supplier_invoices.delete'))
  })

  it('refuses an invoice the payment match log names (409) before anything is deleted', async () => {
    // A bank matcher suggestion: the append-only log keeps its reference, so
    // the invoice delete would be refused after its lines and drafts were gone.
    const client = makeClient({
      company_members: OWNER,
      supplier_invoices: { data: invoice({ status: 'overdue' }) },
      payment_orders: { data: [{ id: 'po-1', status: 'draft', submitted_at: null, provider_payment_id: null, batch_id: null }] },
      payment_match_log: { data: { id: 'log-1' } },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await del()
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('SI_DELETE_HAS_MATCH_HISTORY')
    expect(wrote(client)).toBe(false)
    expect(client.calls.some((c) => c.method === 'delete')).toBe(false)
  })

  it.each([
    ['a stornoed year-end carry', { kontantmetod_cutoff_entries: { data: { journal_entry_id: JE_ID } } }, { reason: 'kontantmetod_carry', journalEntryId: JE_ID }],
    ['a reversed set-off', { counterparty_setoffs: { data: { id: 'setoff-1' } } }, { reason: 'setoff', setoffId: 'setoff-1' }],
  ])('refuses an invoice with %s (400) and keeps its unsent drafts', async (_label, refuser, details) => {
    // Their keys refuse the invoice delete, which used to come after the
    // drafts were already deleted.
    const client = makeClient({
      company_members: OWNER,
      supplier_invoices: { data: invoice() },
      payment_orders: { data: [{ id: 'po-1', status: 'draft', submitted_at: null, provider_payment_id: null, batch_id: null }] },
      ...refuser,
    })
    mockServiceClient.mockReturnValue(client)
    const res = await del()
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error.code).toBe('SI_DELETE_HAS_BOOKING')
    expect(body.error.details).toEqual(details)
    expect(wrote(client)).toBe(false)
    expect(client.calls.some((c) => c.method === 'delete')).toBe(false)
  })

  it('a dry run of an invoice with match history answers the same refusal', async () => {
    const client = makeClient({
      company_members: OWNER,
      supplier_invoices: { data: invoice() },
      payment_match_log: { data: { id: 'log-1' } },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await del('?dry_run=true')
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('SI_DELETE_HAS_MATCH_HISTORY')
    expect(wrote(client)).toBe(false)
  })

  it('a dry run previews the delete and writes nothing', async () => {
    const client = makeClient({ company_members: OWNER, supplier_invoices: { data: invoice() } })
    mockServiceClient.mockReturnValue(client)
    const res = await del('?dry_run=true')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.dry_run).toBe(true)
    expect(body.data.preview).toMatchObject({ supplier_invoice_id: SI_ID, arrival_number: 118 })
    expect(wrote(client)).toBe(false)
  })

  it('deletes an unbooked invoice, its lines going with it in the same statement', async () => {
    const client = makeClient({ company_members: OWNER, supplier_invoices: { data: invoice({ status: 'overdue' }) } })
    mockServiceClient.mockReturnValue(client)
    const res = await del()
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ supplier_invoice_id: SI_ID, deleted: true })
    // ON DELETE CASCADE: a separate lines delete would survive a refused invoice delete.
    expect(client.calls.some((c) => c.table === 'supplier_invoice_items' && c.method === 'delete')).toBe(false)
    expect(client.calls.some((c) => c.table === 'supplier_invoices' && c.method === 'delete')).toBe(true)
  })
})

describe('POST /api/v1/companies/:companyId/supplier-invoices/:id/uncredit', () => {
  const post = (query = '') => uncredit(request(`${BASE}/uncredit${query}`, { method: 'POST' }), params())
  /** The chain walk's reads (liveEntryOf) of a verifikat that stands: posted, with no storno. */
  const standing = (id: string) => [{ data: { id, status: 'posted' } }, { data: [] }]

  it('404 SI_NOT_FOUND for an unknown invoice', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER, supplier_invoices: { data: null, error: null } }))
    const res = await post()
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('SI_NOT_FOUND')
  })

  it('is an idempotent no-op on an invoice that is not credited', async () => {
    const client = makeClient({ company_members: OWNER, supplier_invoices: { data: invoice({ status: 'approved' }) } })
    mockServiceClient.mockReturnValue(client)
    const res = await post()
    expect(res.status).toBe(200)
    expect((await res.json()).data).toMatchObject({ changed: false, reversal_entry_id: null })
    expect(reverseEntryMock).not.toHaveBeenCalled()
    expect(wrote(client)).toBe(false)
  })

  it('a dry run names the storno and the restored status, posting nothing', async () => {
    const client = makeClient({
      company_members: OWNER,
      supplier_invoices: [
        { data: invoice({ status: 'credited', registration_journal_entry_id: JE_ID, remaining_amount: 0 }) },
        { data: { id: CREDIT_ID, registration_journal_entry_id: JE_ID } },
      ],
      journal_entries: [
        ...standing(JE_ID),
        { data: { status: 'posted', entry_date: '2026-09-10', voucher_series: 'A', voucher_number: 42 } },
      ],
      company_settings: { data: { bookkeeping_locked_through: null } },
      fiscal_periods: { data: { id: 'fp-1', is_closed: false, locked_at: null } },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post('?dry_run=true')
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data.preview).toMatchObject({
      credit_note_id: CREDIT_ID,
      posts_storno: true,
      credit_voucher: 'A42',
      // Booked but never attested: it goes back to wait for attest (crm#2165).
      restored_status: 'registered',
      remaining_amount: 6250,
    })
    expect(reverseEntryMock).not.toHaveBeenCalled()
    expect(wrote(client)).toBe(false)
  })

  it('a dry run refuses a credit verifikat in a locked period (PERIOD_LOCKED)', async () => {
    const client = makeClient({
      company_members: OWNER,
      supplier_invoices: [
        { data: invoice({ status: 'credited', registration_journal_entry_id: JE_ID }) },
        { data: { id: CREDIT_ID, registration_journal_entry_id: JE_ID } },
      ],
      journal_entries: [
        ...standing(JE_ID),
        { data: { status: 'posted', entry_date: '2026-01-10', voucher_series: 'A', voucher_number: 3 } },
      ],
      company_settings: { data: { bookkeeping_locked_through: '2026-03-31' } },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post('?dry_run=true')
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('PERIOD_LOCKED')
  })

  // A credit note rests at 'credited' like its original. Its own id was taken
  // for the original's: the dry run promised to restore the credit note as an
  // invoice to pay, and the commit tried to write that, which the database
  // refuses (supplier_invoices_credit_note_not_payable).
  it.each([
    ['a dry run', '?dry_run=true'],
    ['a commit', ''],
  ])("refuses a credit note's own id on %s (400 SI_UNCREDIT_CREDIT_NOTE) and writes nothing", async (_door, query) => {
    const client = makeClient({
      company_members: OWNER,
      supplier_invoices: [
        {
          data: invoice({
            id: CREDIT_ID,
            status: 'credited',
            is_credit_note: true,
            credited_invoice_id: SI_ID,
            invoice_date: '2026-09-10',
            due_date: '2026-09-10',
            remaining_amount: 0,
            registration_journal_entry_id: 'credit-je',
          }),
        },
        { data: null },
        {
          data: null,
          error: { code: '23514', message: 'new row for relation "supplier_invoices" violates check constraint "supplier_invoices_credit_note_not_payable"' },
        },
      ],
    })
    mockServiceClient.mockReturnValue(client)
    const res = await uncredit(
      request(`https://x.test/api/v1/companies/${COMPANY_ID}/supplier-invoices/${CREDIT_ID}/uncredit${query}`, { method: 'POST' }),
      params(CREDIT_ID),
    )
    expect(res.status).toBe(400)
    const body = await res.json()
    expect(body.error).toMatchObject({
      code: 'SI_UNCREDIT_CREDIT_NOTE',
      details: { credit_note_id: CREDIT_ID, credited_invoice_id: SI_ID },
    })
    expect(body.error.message).toMatch(/originalfakturan/)
    expect(reverseEntryMock).not.toHaveBeenCalled()
    expect(wrote(client)).toBe(false)
  })

  it('cancels the credit verifikat with a storno, keeps the credit row as reversed, restores the original', async () => {
    reverseEntryMock.mockResolvedValue({ id: 'storno-1' })
    const client = makeClient({
      company_members: OWNER,
      supplier_invoices: [
        // Attested before the credit: it goes back to 'approved'.
        { data: invoice({ status: 'credited', registration_journal_entry_id: JE_ID, remaining_amount: 0, approved_at: '2026-09-04T08:00:00Z' }) },
        { data: { id: CREDIT_ID, registration_journal_entry_id: 'credit-je' } },
        { data: null, error: null },
        { data: invoice({ status: 'approved', registration_journal_entry_id: JE_ID }) },
      ],
      journal_entries: standing('credit-je'),
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post()
    expect(res.status).toBe(200)
    const body = await res.json()
    expect(body.data).toMatchObject({
      changed: true,
      reversal_entry_id: 'storno-1',
      reversed_credit_note_id: CREDIT_ID,
      supplier_invoice: { supplier_invoice_id: SI_ID, status: 'approved' },
    })
    expect(reverseEntryMock).toHaveBeenCalledWith(expect.anything(), COMPANY_ID, 'user-1', 'credit-je')
    const updates = client.calls.filter((c) => c.table === 'supplier_invoices' && c.method === 'update')
    expect(updates[0]!.args[0]).toMatchObject({ status: 'reversed' })
    expect(updates[1]!.args[0]).toEqual({ status: 'approved', remaining_amount: 6250 })
    // Never a delete: the credit row stays for the archive.
    expect(client.calls.some((c) => c.method === 'delete')).toBe(false)
  })
})

describe('PATCH /api/v1/companies/:companyId/supplier-invoices/:id/items/:itemId', () => {
  const patch = (body: unknown, query = '') =>
    moveItem(request(`${BASE}/items/${ITEM_ID}${query}`, { method: 'PATCH', body: JSON.stringify(body) }), itemParams)

  it('400 VALIDATION_ERROR for a malformed account number', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER }))
    const res = await patch({ account_number: '65' })
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
  })

  it('404 SI_ITEM_NOT_FOUND for a line not on the invoice', async () => {
    mockServiceClient.mockReturnValue(
      makeClient({ company_members: OWNER, supplier_invoices: { data: invoice() }, supplier_invoice_items: { data: null } }),
    )
    const res = await patch({ account_number: '6550' })
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('SI_ITEM_NOT_FOUND')
  })

  it('409 SI_ITEM_ACCOUNT_SETTLED on a paid invoice', async () => {
    const client = makeClient({ company_members: OWNER, supplier_invoices: { data: invoice({ status: 'paid' }) } })
    mockServiceClient.mockReturnValue(client)
    const res = await patch({ account_number: '6550' })
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('SI_ITEM_ACCOUNT_SETTLED')
    expect(wrote(client)).toBe(false)
  })

  it('moves the line of an unbooked invoice without touching any verifikat', async () => {
    const client = makeClient({
      company_members: OWNER,
      supplier_invoices: { data: invoice() },
      supplier_invoice_items: [
        { data: { id: ITEM_ID, account_number: '6580', line_total: 500, description: 'Juridik' } },
        { data: [{ id: ITEM_ID }] },
      ],
    })
    mockServiceClient.mockReturnValue(client)
    const res = await patch({ account_number: '6550' })
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ changed: true, corrected: false })
    expect(routeRpcCalls(client.rpc)).toEqual([])
  })

  it('corrects a posted registration verifikat inline through correct_entry_lines_inline', async () => {
    const client = makeClient({
      company_members: OWNER,
      supplier_invoices: { data: invoice({ status: 'approved', registration_journal_entry_id: JE_ID }) },
      supplier_invoice_items: [
        { data: { id: ITEM_ID, account_number: '6580', line_total: 500, description: 'Juridik' } },
        { data: [{ id: ITEM_ID }] },
      ],
      journal_entry_lines: { data: [{ id: LINE_ID, account_number: '6580', debit_amount: 500, credit_amount: 0, line_description: null }] },
      rpc: { data: { ok: true }, error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await patch({ account_number: '6550' })
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ changed: true, corrected: true })
    expect(client.rpc).toHaveBeenCalledWith(
      'correct_entry_lines_inline',
      expect.objectContaining({
        p_company_id: COMPANY_ID,
        p_entry_id: JE_ID,
        p_strike_line_ids: [LINE_ID],
        p_user_id: 'user-1',
      }),
    )
  })

  it('reverts the line when the verifikat holds no matching line (409)', async () => {
    const client = makeClient({
      company_members: OWNER,
      supplier_invoices: { data: invoice({ status: 'approved', registration_journal_entry_id: JE_ID }) },
      supplier_invoice_items: [
        { data: { id: ITEM_ID, account_number: '6580', line_total: 500, description: 'Juridik' } },
        { data: [{ id: ITEM_ID }] },
        { data: null },
      ],
      journal_entry_lines: { data: [{ id: LINE_ID, account_number: '5420', debit_amount: 500, credit_amount: 0, line_description: null }] },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await patch({ account_number: '6550' })
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('SI_ITEM_ACCOUNT_NO_MATCHING_LINE')
    const updates = client.calls.filter((c) => c.table === 'supplier_invoice_items' && c.method === 'update')
    expect(updates.map((u) => u.args[0])).toEqual([{ account_number: '6550' }, { account_number: '6580' }])
    expect(routeRpcCalls(client.rpc)).toEqual([])
  })

  it('a dry run plans the rättelse, calls no RPC and writes nothing (not even the account backfill)', async () => {
    const client = makeClient({
      company_members: OWNER,
      supplier_invoices: { data: invoice({ status: 'approved', registration_journal_entry_id: JE_ID }) },
      supplier_invoice_items: { data: { id: ITEM_ID, account_number: '6580', line_total: 500, description: 'Juridik' } },
      journal_entry_lines: [
        { data: [{ id: LINE_ID, account_number: '6580', debit_amount: 500, credit_amount: 0, line_description: null }] },
        {
          data: [
            { id: LINE_ID, account_number: '6580', debit_amount: 500, credit_amount: 0, line_description: null, currency: 'SEK', dimensions: {}, sort_order: 0 },
            { id: 'l2', account_number: '2440', debit_amount: 0, credit_amount: 500, line_description: null, currency: 'SEK', dimensions: {}, sort_order: 1 },
          ],
        },
      ],
      journal_entries: {
        data: {
          id: JE_ID,
          status: 'posted',
          description: 'Leverantörsfaktura',
          entry_date: '2026-09-03',
          source_type: 'supplier_invoice_registered',
          fiscal_period_id: 'fp-1',
          voucher_series: 'A',
          voucher_number: 7,
        },
      },
      fiscal_periods: { data: { is_closed: false, locked_at: null, period_start: '2026-01-01', period_end: '2026-12-31', opening_balance_entry_id: null } },
      company_settings: { data: { bookkeeping_locked_through: null } },
      chart_of_accounts: { data: [{ account_number: '6550', is_active: true }] },
      document_attachments: { data: [] },
      transactions: { data: [] },
      transaction_voucher_links: { data: [] },
      invoice_payments: { data: [] },
      supplier_invoice_payments: { data: [] },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await patch({ account_number: '6550' }, '?dry_run=true')
    const body = await res.json()
    expect(res.status).toBe(200)
    expect(body.data.preview).toMatchObject({ old_account: '6580', new_account: '6550', corrects_verifikat: true, journal_entry_id: JE_ID })
    expect(routeRpcCalls(client.rpc)).toEqual([])
    expect(backfillMock).not.toHaveBeenCalled()
    expect(wrote(client)).toBe(false)
  })
})

describe('POST /api/v1/companies/:companyId/supplier-invoices/:id/change-supplier', () => {
  const RIGHT = '12121212-1212-4121-8121-121212121212'
  const WRONG = '34343434-3434-4343-8343-343434343434'
  const post = (body: unknown, query = '') =>
    changeSupplier(request(`${BASE}/change-supplier${query}`, { method: 'POST', body: JSON.stringify(body) }), params())
  const supplier = (id: string, name: string) => ({ data: { id, name, supplier_type: 'swedish_business', archived_at: null } })
  const unpaid = () => invoice({ supplier_id: WRONG, approved_at: null, paid_amount: 0 })

  it('401 when the API key is rejected', async () => {
    mockValidate.mockResolvedValue({ error: 'Invalid API key', status: 401 })
    mockServiceClient.mockReturnValue(makeClient({}))
    expect((await post({ supplier_id: RIGHT })).status).toBe(401)
  })

  it('400 VALIDATION_ERROR without a supplier id', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER }))
    const res = await post({ supplier_id: 'not-a-uuid' })
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('VALIDATION_ERROR')
  })

  it('404 SI_NOT_FOUND for an unknown invoice', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER, supplier_invoices: { data: null, error: null } }))
    const res = await post({ supplier_id: RIGHT })
    expect(res.status).toBe(404)
    expect((await res.json()).error.code).toBe('SI_NOT_FOUND')
  })

  it('moves an unbooked invoice to the right supplier in one database call, holding what it read, and books nothing', async () => {
    const client = makeClient({
      company_members: OWNER,
      supplier_invoices: [{ data: unpaid() }, { data: [] }],
      suppliers: [supplier(WRONG, 'Fel AB'), supplier(RIGHT, 'Rätt AB')],
      supplier_invoice_payments: { data: [] },
      supplier_invoice_attestations: { data: [] },
      supplier_payment_batch_items: { data: [] },
      payment_orders: { data: [] },
      rpc: { data: { ok: true, corrected_journal_entry_id: null }, error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post({ supplier_id: RIGHT })
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({
      supplier_invoice_id: SI_ID,
      supplier_id: RIGHT,
      previous_supplier_id: WRONG,
      changed: true,
      corrected_journal_entry_id: null,
    })
    expect(client.rpc).toHaveBeenCalledWith(
      'change_supplier_invoice_supplier',
      expect.objectContaining({
        p_company_id: COMPANY_ID,
        p_supplier_invoice_id: SI_ID,
        p_user_id: 'user-1',
        p_from_supplier_id: WRONG,
        p_to_supplier_id: RIGHT,
        p_new_description: null,
      }),
    )
    // The move is the function's: no write of the invoice from here.
    expect(client.calls.some((c) => c.table === 'supplier_invoices' && WRITES.has(c.method))).toBe(false)
  })

  it('refuses an attested invoice (409 SI_CHANGE_SUPPLIER_ATTESTED) and writes nothing', async () => {
    const client = makeClient({
      company_members: OWNER,
      supplier_invoices: { data: invoice({ supplier_id: WRONG, status: 'approved', approved_at: '2026-09-04T08:00:00Z' }) },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post({ supplier_id: RIGHT })
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('SI_CHANGE_SUPPLIER_ATTESTED')
    expect(wrote(client)).toBe(false)
  })

  it('is published in the OpenAPI document', () => {
    const spec = generateOpenApiSpec('https://x.test') as { paths: Record<string, Record<string, unknown>> }
    expect(spec.paths['/api/v1/companies/{companyId}/supplier-invoices/{id}/change-supplier']).toHaveProperty('post')
  })
})

describe('POST /api/v1/companies/:companyId/supplier-invoices/:id/bank-entered', () => {
  const post = (body: unknown, query = '') =>
    bankEntered(request(`${BASE}/bank-entered${query}`, { method: 'POST', body: JSON.stringify(body) }), params())

  it('400 VALIDATION_ERROR without a boolean', async () => {
    mockServiceClient.mockReturnValue(makeClient({ company_members: OWNER }))
    expect((await post({ entered: 'yes' })).status).toBe(400)
  })

  it('400 SI_BANK_ENTERED_NOT_PAYABLE on a registered invoice still waiting for attest (faktureringsmetoden with the attest policy on)', async () => {
    const client = makeClient({
      company_members: OWNER,
      supplier_invoices: { data: invoice({ status: 'registered' }) },
      company_settings: { data: { accounting_method: 'accrual' }, error: null },
      company_attest_policies: { data: { enabled: true }, error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post({ entered: true })
    expect(res.status).toBe(400)
    expect((await res.json()).error.code).toBe('SI_BANK_ENTERED_NOT_PAYABLE')
    expect(wrote(client)).toBe(false)
  })

  it('marks a registered invoice under faktureringsmetoden without an attest policy on: no attest step', async () => {
    const client = makeClient({
      company_members: OWNER,
      supplier_invoices: [{ data: invoice({ status: 'registered' }) }, { data: { id: SI_ID, bank_entered_at: '2026-10-20T10:00:00.000Z' } }],
      company_settings: { data: { accounting_method: 'accrual' }, error: null },
      company_attest_policies: { data: null, error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post({ entered: true })
    expect(res.status).toBe(200)
    expect(client.calls).toContainEqual({ table: 'company_attest_policies', method: 'eq', args: ['company_id', COMPANY_ID] })
    expect(client.calls).toContainEqual({
      table: 'supplier_invoices',
      method: 'in',
      args: ['status', ['registered', 'approved', 'overdue', 'partially_paid']],
    })
  })

  it('marks a registered invoice under kontantmetoden, which has no attest step (crm#1141)', async () => {
    const client = makeClient({
      company_members: OWNER,
      supplier_invoices: [{ data: invoice({ status: 'registered' }) }, { data: { id: SI_ID, bank_entered_at: '2026-10-20T10:00:00.000Z' } }],
      company_settings: { data: { accounting_method: 'cash' }, error: null },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post({ entered: true })
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ supplier_invoice_id: SI_ID, bank_entered_at: '2026-10-20T10:00:00.000Z' })
    expect(client.calls).toContainEqual({ table: 'company_settings', method: 'eq', args: ['company_id', COMPANY_ID] })
    expect(client.calls).toContainEqual({
      table: 'supplier_invoices',
      method: 'in',
      args: ['status', ['registered', 'approved', 'overdue', 'partially_paid']],
    })
  })

  it('marks an approved invoice, with a compare-and-set on its eligibility', async () => {
    const client = makeClient({
      company_members: OWNER,
      supplier_invoices: [{ data: invoice({ status: 'approved' }) }, { data: { id: SI_ID, bank_entered_at: '2026-09-06T10:00:00.000Z' } }],
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post({ entered: true })
    expect(res.status).toBe(200)
    expect((await res.json()).data).toEqual({ supplier_invoice_id: SI_ID, bank_entered_at: '2026-09-06T10:00:00.000Z' })
    expect(client.calls).toContainEqual({ table: 'supplier_invoices', method: 'in', args: ['status', ['approved', 'overdue', 'partially_paid']] })
  })

  it('409 SI_BANK_PAYMENT_UNDER_WAY while a bank payment signed for the invoice is under way (crm#1243)', async () => {
    const client = makeClient({
      company_members: OWNER,
      supplier_invoices: { data: invoice({ status: 'approved' }) },
      payment_orders: { data: [{ id: 'order-1', status: 'awaiting_second_signer', requested_execution_date: '2026-10-30' }] },
    })
    mockServiceClient.mockReturnValue(client)
    const res = await post({ entered: true })
    expect(res.status).toBe(409)
    expect((await res.json()).error.code).toBe('SI_BANK_PAYMENT_UNDER_WAY')
    expect(client.calls).toContainEqual({ table: 'payment_orders', method: 'eq', args: ['supplier_invoice_id', SI_ID] })
    expect(wrote(client)).toBe(false)
  })

  it('a dry run writes nothing', async () => {
    const client = makeClient({ company_members: OWNER, supplier_invoices: { data: invoice({ status: 'approved' }) } })
    mockServiceClient.mockReturnValue(client)
    const res = await post({ entered: true }, '?dry_run=true')
    expect(res.status).toBe(200)
    expect((await res.json()).data.preview).toMatchObject({ changed: true, entered: true })
    expect(wrote(client)).toBe(false)
  })
})

describe('GET /api/v1/companies/:companyId/supplier-invoices/:id', () => {
  // The handler returns the selected row as it is, so a column it selects but
  // the schema leaves out is in every answer and missing from openapi.json:
  // an integration reading the spec cannot know document_id is there.
  it('declares in the published spec every column it returns (GET and PATCH share the schema)', async () => {
    mockValidate.mockResolvedValue({
      userId: 'user-1',
      companyId: COMPANY_ID,
      apiKeyId: 'ak_1',
      apiKeyName: 'CI key',
      scopes: ['suppliers:read'],
      mode: 'live',
    })
    const client = makeClient({ company_members: OWNER, supplier_invoices: { data: invoice() } })
    mockServiceClient.mockReturnValue(client)
    const res = await getInvoice(request(BASE, { method: 'GET' }), params())
    expect(res.status).toBe(200)

    const select = client.calls.find((c) => c.table === 'supplier_invoices' && c.method === 'select')
    const returned = String(select?.args[0]).split(',').map((c) => c.trim())
    expect(returned).toContain('document_id')

    const path = generateOpenApiSpec('https://x.test').paths['/api/v1/companies/{companyId}/supplier-invoices/{id}'] as Record<
      string,
      { responses: Record<string, { content: Record<string, { schema: { properties: { data: { properties: Record<string, unknown> } } } }> }> }
    >
    for (const method of ['get', 'patch']) {
      const declared = Object.keys(path[method].responses['200'].content['application/json'].schema.properties.data.properties)
      expect(returned.filter((column) => !declared.includes(column)), method).toEqual([])
    }
  })
})
