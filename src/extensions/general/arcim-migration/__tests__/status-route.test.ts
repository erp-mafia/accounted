import { describe, it, expect, beforeEach, afterEach, vi, type Mock } from 'vitest'
import { createMockRequest, parseJsonResponse } from '@/tests/helpers'
import type { ExtensionContext } from '@/lib/extensions/types'

/**
 * GET /status: the wizard's "SIE krävs först" gate for Visma/Bokio used to be
 * derived on the client from the 10 NEWEST sie_imports of ANY status, so a
 * company whose completed import was followed by ten failed or replaced rows
 * was gated as if it had never imported. The endpoint now answers the
 * question itself, with a status = 'completed' predicate and limit 1, the
 * same predicate the /migrate guard uses.
 */

vi.mock('../lib/migration-orchestrator', () => ({
  executeMigration: vi.fn(),
}))

vi.mock('../lib/provider-client', () => ({
  createConsent: vi.fn(),
  getConsent: vi.fn(),
  listConsents: vi.fn(),
  generateOtc: vi.fn(),
  consumeOAuthState: vi.fn(),
  getAuthUrl: vi.fn(),
  exchangeAuthToken: vi.fn(),
  submitProviderToken: vi.fn(),
  acceptConsent: vi.fn(),
  deleteConsent: vi.fn(),
  resolveConsent: vi.fn(),
  fetchCompanyInfoDirect: vi.fn(),
  ProviderTokenInvalidError: class ProviderTokenInvalidError extends Error {},
  ConsentNotFoundError: class ConsentNotFoundError extends Error {},
}))

vi.mock('@/lib/invoices/bulk-reconcile-supplier-vouchers', () => ({
  reconcileSupplierInvoiceVouchers: vi.fn(),
}))

vi.mock('../lib/relink-registration-vouchers', () => ({
  relinkRegistrationVouchers: vi.fn(),
}))

vi.mock('@/lib/supabase/server', () => ({
  createClient: vi.fn(),
  createServiceClient: vi.fn(),
}))

vi.mock('../lib/key-use', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../lib/key-use')>()),
  readProviderKeyUseFacts: vi.fn(),
}))

vi.mock('../lib/replaced-copy-underlag', () => ({
  countUnderlagOnReplacedCopies: vi.fn(),
}))

vi.mock('@/lib/invoices/invoice-deliveries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/invoices/invoice-deliveries')>()),
  countImportedCopiesOnInvoiceOnly: vi.fn(async () => 0),
}))

vi.mock('../lib/underlag-not-fetched', () => ({
  countImportedVouchersWithoutUnderlag: vi.fn(),
}))

import { arcimMigrationExtension } from '../index'
import { listConsents } from '../lib/provider-client'
import { readProviderKeyUseFacts } from '../lib/key-use'
import { countUnderlagOnReplacedCopies } from '../lib/replaced-copy-underlag'
import { countImportedVouchersWithoutUnderlag } from '../lib/underlag-not-fetched'
import { DOCUMENT_IMPORT_RUN_KEY, queuedDocumentImportRun, type DocumentImportRunSummary } from '../lib/document-import-run'
import { countImportedCopiesOnInvoiceOnly } from '@/lib/invoices/invoice-deliveries'
import { createServiceClient } from '@/lib/supabase/server'
import { SIE_IMPORT_IN_PLACE_JOB_FILTER } from '@/lib/bookkeeping/sie-import-in-place'

const route = (arcimMigrationExtension.apiRoutes ?? []).find(
  (r) => r.method === 'GET' && r.path === '/status',
)!
type RouteHandler = (request: Request, ctx?: ExtensionContext) => Promise<Response>
const handler = route.handler as RouteHandler

type Row = Record<string, unknown>
type StatusBody = {
  sieImports: Row[]
  hasCompletedSieImport: boolean
  latestCompletedSieImport: Row | null
  unfinishedConnect: { provider: string; startedAt: string } | null
}
type RecordedQuery = { table: string; filters: [string, unknown][]; limit?: number; single: boolean }

/**
 * Table-aware Supabase mock: sie_imports answers the history list from
 * `history` and the completed-only lookup from `latestCompleted`; the count
 * tables answer `counts`, or 0. A lookup or a count named in `unread` fails.
 * Every query is recorded so the predicate can be asserted.
 */
function buildSupabase(opts: {
  history: Row[]
  latestCompleted: Row | null
  user?: { id: string } | null
  counts?: Record<string, number>
  /** The rows of migration_jobs. */
  jobs?: Row[]
  unread?: string
}) {
  const unread = { data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' }, count: null }
  const queries: RecordedQuery[] = []
  const from = vi.fn((table: string) => {
    const q: RecordedQuery = { table, filters: [], single: false }
    queries.push(q)
    const resolve = () => {
      if (table === 'migration_jobs' && opts.unread !== table) return { data: opts.jobs ?? [], error: null }
      if (table !== 'sie_imports') return opts.unread === table ? unread : { data: null, error: null, count: opts.counts?.[table] ?? 0 }
      const completedOnly = q.filters.some(([column, value]) => column === 'status' && value === 'completed')
      if (q.single && opts.unread === 'latestCompleted') return unread
      if (q.single) return { data: completedOnly ? opts.latestCompleted : null, error: null }
      return { data: completedOnly ? opts.history.filter((r) => r.status === 'completed') : opts.history, error: null }
    }
    const chain: Record<string, unknown> = {}
    chain.select = vi.fn(() => chain)
    chain.eq = vi.fn((column: string, value: unknown) => {
      q.filters.push([column, value])
      return chain
    })
    chain.or = vi.fn((filters: string) => {
      q.filters.push(['or', filters])
      return chain
    })
    chain.order = vi.fn(() => chain)
    chain.limit = vi.fn((n: number) => {
      q.limit = n
      return chain
    })
    chain.maybeSingle = vi.fn(() => {
      q.single = true
      return Promise.resolve(resolve())
    })
    chain.then = (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
      Promise.resolve(resolve()).then(onFulfilled, onRejected)
    return chain
  })
  const user = opts.user === undefined ? { id: 'user-1' } : opts.user
  const supabase = { from, auth: { getUser: vi.fn().mockResolvedValue({ data: { user } }) } }
  return { supabase, queries }
}

function buildCtx(supabase: unknown): ExtensionContext {
  return { supabase, companyId: 'company-1', log: { info: vi.fn(), error: vi.fn(), warn: vi.fn() } } as unknown as ExtensionContext
}

function statusRequest() {
  return createMockRequest('http://localhost/api/extensions/ext/arcim-migration/status', { method: 'GET' })
}

function sieRow(id: string, status: string, createdAt: string): Row {
  return {
    id,
    filename: `${id}.se`,
    status,
    accounts_count: status === 'completed' ? 120 : null,
    transactions_count: status === 'completed' ? 840 : null,
    company_name: 'Bolaget AB',
    fiscal_year_start: '2025-01-01',
    fiscal_year_end: '2025-12-31',
    imported_at: status === 'completed' ? createdAt : null,
    created_at: createdAt,
  }
}

/**
 * In-memory service client for the unfinished-connect lookup: each table is
 * a row list, and eq / gt / order / limit filter it the way PostgREST would,
 * so the assertions hold for the predicate rather than for a scripted answer.
 */
function buildService(tables: Record<string, Row[]>) {
  const from = vi.fn((table: string) => {
    let rows = [...(tables[table] ?? [])]
    let limit: number | undefined
    const result = () => (limit === undefined ? rows : rows.slice(0, limit))
    const chain: Record<string, unknown> = {}
    chain.select = vi.fn(() => chain)
    chain.eq = vi.fn((column: string, value: unknown) => {
      rows = rows.filter((r) => r[column] === value)
      return chain
    })
    chain.gt = vi.fn((column: string, value: string) => {
      rows = rows.filter((r) => String(r[column]) > value)
      return chain
    })
    // The one or() the route asks: the job half of whereSieImportInPlace.
    chain.or = vi.fn((filters: string) => {
      if (filters !== SIE_IMPORT_IN_PLACE_JOB_FILTER) throw new Error(`unexpected or(${filters})`)
      rows = rows.filter((r) => r.job_state == null || (r.job_state === 'completed' && (r.job_kind ?? 'import') === 'import'))
      return chain
    })
    chain.order = vi.fn((column: string, opts?: { ascending?: boolean }) => {
      const dir = opts?.ascending === false ? -1 : 1
      rows.sort((a, b) => (String(a[column]) < String(b[column]) ? -dir : dir))
      return chain
    })
    chain.limit = vi.fn((n: number) => {
      limit = n
      return chain
    })
    chain.maybeSingle = vi.fn(() => Promise.resolve({ data: result()[0] ?? null, error: null }))
    chain.then = (onFulfilled: (v: unknown) => unknown, onRejected?: (e: unknown) => unknown) =>
      Promise.resolve({ data: result(), error: null }).then(onFulfilled, onRejected)
    return chain
  })
  return { from }
}

const minutesAgo = (minutes: number) => new Date(Date.now() - minutes * 60_000).toISOString()

describe('GET /status: completed SIE import', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(listConsents as Mock).mockResolvedValue([])
    ;(createServiceClient as Mock).mockReturnValue(buildService({}))
  })

  it('reports a completed import that ten newer failed rows pushed out of the history window', async () => {
    const history = Array.from({ length: 10 }, (_, i) => sieRow(`failed-${i}`, 'failed', `2026-09-1${i % 10}T10:00:00Z`))
    const completed = sieRow('sie-old', 'completed', '2026-08-01T10:00:00Z')
    const { supabase, queries } = buildSupabase({ history, latestCompleted: completed })

    const res = await handler(statusRequest(), buildCtx(supabase))
    const { body } = await parseJsonResponse<StatusBody>(res)

    expect(res.status).toBe(200)
    expect(body.hasCompletedSieImport).toBe(true)
    expect(body.latestCompletedSieImport?.id).toBe('sie-old')
    // The display history is unchanged: still the ten newest rows of any status.
    expect(body.sieImports.map((r) => r.id)).toEqual(history.map((r) => r.id))

    // The question is answered server-side: status = 'completed', company-scoped, limit 1.
    const completedQuery = queries.find(
      (q) => q.table === 'sie_imports' && q.filters.some(([c, v]) => c === 'status' && v === 'completed'),
    )
    expect(completedQuery).toBeDefined()
    expect(completedQuery!.filters).toContainEqual(['company_id', 'company-1'])
    // In place: not an import being undone, not a duplicate repair row.
    expect(completedQuery!.filters).toContainEqual(['or', 'job_state.is.null,and(job_state.eq.completed,job_kind.eq.import)'])
    expect(completedQuery!.limit).toBe(1)
    expect(completedQuery!.single).toBe(true)
  })

  it('does not answer "no import" when the completed import could not be read', async () => {
    // The page then asked a company with an imported ledger for a SIE file.
    const { supabase } = buildSupabase({ history: [], latestCompleted: null, unread: 'latestCompleted' })

    const res = await handler(statusRequest(), buildCtx(supabase))
    const { body } = await parseJsonResponse<{ error: { code: string } }>(res)

    expect(res.status).toBe(500)
    expect(body.error.code).toBe('PROVIDER_STATUS_FAILED')
  })

  it('answers the rest without the register counts when one of them could not be read', async () => {
    const counts = { customers: 12, suppliers: 4, invoices: 30 }
    const entityCounts = async (unread?: string) => {
      const { supabase } = buildSupabase({ history: [], latestCompleted: null, counts, unread })
      const res = await handler(statusRequest(), buildCtx(supabase))
      expect(res.status).toBe(200)
      return (await parseJsonResponse<{ entityCounts: Row }>(res)).body.entityCounts
    }

    expect(await entityCounts()).toEqual(counts)
    // "12 kunder, 4 leverantörer, 0 fakturor" would say that the invoices did
    // not come in; the page leaves the line out at 0 customers.
    expect(await entityCounts('invoices')).toEqual({ customers: 0, suppliers: 0, invoices: 0 })
  })

  it('answers false for a company that never completed an import', async () => {
    const history = [sieRow('failed-1', 'failed', '2026-09-10T10:00:00Z')]
    const { supabase } = buildSupabase({ history, latestCompleted: null })

    const res = await handler(statusRequest(), buildCtx(supabase))
    const { body } = await parseJsonResponse<StatusBody>(res)

    expect(res.status).toBe(200)
    expect(body.hasCompletedSieImport).toBe(false)
    expect(body.latestCompletedSieImport).toBeNull()
  })

})

/**
 * GET /status `unfinishedConnect`: the company's latest connect that never got
 * a token, so the wizard can offer "Försök igen" or a SIE upload to a
 * returning customer. The consent row is the record of the attempt; no table
 * of its own.
 */
describe('GET /status: unfinished connect', () => {
  const attempt = (overrides: Row = {}): Row => ({
    id: 'consent-attempt',
    company_id: 'company-1',
    provider: 'fortnox',
    status: 0,
    created_at: minutesAgo(120),
    ...overrides,
  })

  async function statusWith(tables: Record<string, Row[]>, user?: { id: string } | null) {
    const service = buildService(tables)
    ;(createServiceClient as Mock).mockReturnValue(service)
    const { supabase } = buildSupabase({ history: [], latestCompleted: null, user })
    const res = await handler(statusRequest(), buildCtx(supabase))
    return { res, service }
  }

  beforeEach(() => {
    vi.clearAllMocks()
    ;(listConsents as Mock).mockResolvedValue([])
  })

  it('reports a token-less attempt older than 30 minutes', async () => {
    const own = attempt()
    const { res } = await statusWith({
      provider_consents: [
        own,
        // Another company's newer attempt must never surface here.
        attempt({ id: 'foreign', company_id: 'company-2', provider: 'visma', created_at: minutesAgo(40) }),
      ],
      // A completed import BEFORE the attempt does not mean the customer moved on.
      sie_imports: [{ id: 'sie-old', company_id: 'company-1', status: 'completed', mailed_file: false, created_at: minutesAgo(600) }],
    })
    const { body } = await parseJsonResponse<StatusBody>(res)

    expect(res.status).toBe(200)
    expect(body.unfinishedConnect).toEqual({ provider: 'fortnox', startedAt: own.created_at })
  })

  it('answers null when the attempt has a token row', async () => {
    const { res } = await statusWith({
      provider_consents: [attempt()],
      provider_consent_tokens: [{ consent_id: 'consent-attempt' }],
    })
    const { body } = await parseJsonResponse<StatusBody>(res)

    expect(res.status).toBe(200)
    expect(body.unfinishedConnect).toBeNull()
  })

  it('answers null when a completed SIE import was created after the attempt', async () => {
    const { res } = await statusWith({
      provider_consents: [attempt()],
      sie_imports: [{ id: 'sie-new', company_id: 'company-1', status: 'completed', mailed_file: false, created_at: minutesAgo(60) }],
    })
    const { body } = await parseJsonResponse<StatusBody>(res)

    expect(res.status).toBe(200)
    expect(body.unfinishedConnect).toBeNull()
  })

  it('still reports the attempt when the only later import is a mailed SIE file: no move of the books', async () => {
    // A register's daily file (lib/import/sie-mail-proposal.ts) is no migration.
    const { res } = await statusWith({
      provider_consents: [attempt()],
      sie_imports: [{
        id: 'sie-mailed', company_id: 'company-1', status: 'completed', job_state: 'completed', job_kind: 'import',
        mailed_file: true, created_at: minutesAgo(60),
      }],
    })
    const { body } = await parseJsonResponse<StatusBody>(res)

    expect(res.status).toBe(200)
    expect(body.unfinishedConnect).toMatchObject({ provider: 'fortnox' })
  })

  it('still reports the attempt when the SIE import after it is being undone', async () => {
    // request_sie_import_undo leaves status 'completed': the job is the state.
    const { res } = await statusWith({
      provider_consents: [attempt()],
      sie_imports: [{
        id: 'sie-new', company_id: 'company-1', status: 'completed', job_state: 'undoing', job_kind: 'import', mailed_file: false, created_at: minutesAgo(60),
      }],
    })
    const { body } = await parseJsonResponse<StatusBody>(res)

    expect(res.status).toBe(200)
    expect(body.unfinishedConnect).toMatchObject({ provider: 'fortnox' })
  })

  it('answers null for an attempt younger than 30 minutes', async () => {
    const { res, service } = await statusWith({ provider_consents: [attempt({ created_at: minutesAgo(10) })] })
    const { body } = await parseJsonResponse<StatusBody>(res)

    expect(res.status).toBe(200)
    expect(body.unfinishedConnect).toBeNull()
    // Still in progress: no need to look for a token.
    expect(service.from).not.toHaveBeenCalledWith('provider_consent_tokens')
  })

  it('answers null when the same provider is already connected', async () => {
    const { res } = await statusWith({
      provider_consents: [
        attempt(),
        attempt({ id: 'accepted', status: 1, created_at: minutesAgo(600) }),
      ],
    })
    const { body } = await parseJsonResponse<StatusBody>(res)

    expect(res.status).toBe(200)
    expect(body.unfinishedConnect).toBeNull()
  })
})

/**
 * GET /status `enabledProviders`: the wizard showed a WINT card from its own
 * hard-coded list while WINT_MIGRATION_ENABLED was off, and the card's
 * connect was then refused by the /connect gate. The status names the
 * providers this deployment can connect.
 */
describe('GET /status: enabled providers', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(listConsents as Mock).mockResolvedValue([])
    ;(createServiceClient as Mock).mockReturnValue(buildService({}))
  })

  afterEach(() => {
    vi.unstubAllEnvs()
  })

  async function enabledProviders(): Promise<string[]> {
    const { supabase } = buildSupabase({ history: [], latestCompleted: null })
    const res = await handler(statusRequest(), buildCtx(supabase))
    const { body } = await parseJsonResponse<{ enabledProviders: string[] }>(res)
    expect(res.status).toBe(200)
    return body.enabledProviders
  }

  it('leaves WINT out while the launch switch is off', async () => {
    vi.stubEnv('WINT_MIGRATION_ENABLED', '')
    const providers = await enabledProviders()
    expect(providers).not.toContain('wint')
    expect(providers).toEqual(expect.arrayContaining(['fortnox', 'visma', 'bokio', 'bjornlunden', 'briox']))
  })

  it('names WINT once the switch is on', async () => {
    vi.stubEnv('WINT_MIGRATION_ENABLED', 'true')
    expect(await enabledProviders()).toContain('wint')
  })
})

describe('GET /status: latest underlag run (crm#1410)', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    ;(listConsents as Mock).mockResolvedValue([])
    ;(createServiceClient as Mock).mockReturnValue(buildService({}))
  })

  const STORED_RUN = {
    provider: 'fortnox',
    startedAt: '2026-10-22T08:53:31Z',
    updatedAt: '2026-10-22T09:20:11Z',
    complete: true,
    total: 3003,
    scanned: 3003,
    linked: 0,
    skipped: 2971,
    unmatched: 27,
    failed: 0,
    locked: 5,
    lockedPeriods: ['2020/2021'],
    unmatchedSamples: [],
    unreachableSources: [],
    nextCursor: null,
  }

  async function latestDocumentImport(stored: unknown, latestCompleted: Row | null = null) {
    const { supabase } = buildSupabase({ history: [], latestCompleted })
    const ctx = buildCtx(supabase)
    const get = vi.fn(async (key: string) => (typeof stored === 'function' ? stored(key) : stored))
    ;(ctx as unknown as { settings: unknown }).settings = { get, set: vi.fn(), clear: vi.fn() }
    const res = await handler(statusRequest(), ctx)
    const { body } = await parseJsonResponse<{ latestDocumentImport: unknown }>(res)
    expect(res.status).toBe(200)
    return { body, get }
  }

  it('hands the stored run to the connections list after a reload', async () => {
    const { body, get } = await latestDocumentImport(STORED_RUN)

    expect(get).toHaveBeenCalledWith('document_import_run')
    expect(body.latestDocumentImport).toEqual({ ...STORED_RUN, stalled: false, continuesOnServer: false, invoiceOnly: 0 })
  })

  it('says how many copies of a finished run are on their invoice only, also for a run stored before', async () => {
    ;(countImportedCopiesOnInvoiceOnly as Mock).mockResolvedValueOnce(46)
    const { body } = await latestDocumentImport({ ...STORED_RUN, provider: 'visma', linked: 50, skipped: 0 })

    expect(countImportedCopiesOnInvoiceOnly).toHaveBeenCalledWith('company-1', 'visma')
    expect(body.latestDocumentImport).toMatchObject({ linked: 50, invoiceOnly: 46 })
  })

  it('shows no run whose copies could not be counted, and does not ask while one is unfinished', async () => {
    ;(countImportedCopiesOnInvoiceOnly as Mock).mockRejectedValueOnce(new Error('statement timeout'))
    expect((await latestDocumentImport(STORED_RUN)).body.latestDocumentImport).toBeNull()

    ;(countImportedCopiesOnInvoiceOnly as Mock).mockClear()
    const unfinished = { ...STORED_RUN, complete: false, scanned: 40, nextCursor: 'file-40' }
    expect((await latestDocumentImport(unfinished)).body.latestDocumentImport).toMatchObject({ scanned: 40 })
    expect(countImportedCopiesOnInvoiceOnly).not.toHaveBeenCalled()
  })

  it('says a finished run without the files on the verifikat needs the reconnect, and a missing licence does not', async () => {
    const held = (reason: string) => ({ ...STORED_RUN, unreachableSources: [
      { source: 'voucher_files', scope: 'connectfile', reason, providerMessage: null },
    ] })
    expect((await latestDocumentImport(held('permission'))).body.latestDocumentImport)
      .toMatchObject({ complete: true, voucherFilesNeedReconnect: true })
    expect((await latestDocumentImport(held('license'))).body.latestDocumentImport)
      .not.toHaveProperty('voucherFilesNeedReconnect')
  })

  it('answers null before any run, and for a value that is not a run', async () => {
    expect((await latestDocumentImport(null)).body.latestDocumentImport).toBeNull()
    expect((await latestDocumentImport({ linked: 3 })).body.latestDocumentImport).toBeNull()
  })

  it('tells the invoices the provider will not hand out apart in a run stored before it counted them', async () => {
    const at = '2026-10-22T09:00:00.000Z'
    const refusal = { status: 400, code: '2005057', message: 'Din fakturahantering har flyttat.', at }
    const stored = {
      document_import_run: { ...STORED_RUN, failed: 3 },
      customer_invoice_copy_refusals: { '5560000001': { '1001': refusal, '1002': refusal } },
    }
    const { body } = await latestDocumentImport((key: keyof typeof stored) => stored[key])

    expect(body.latestDocumentImport).toMatchObject({
      failed: 3,
      refused: 2,
      refusedAnswers: [{ status: 400, code: '2005057', message: 'Din fakturahantering har flyttat.', count: 2 }],
    })
  })

  describe('a silent run the server picks up again (crm#1581)', () => {
    const silent = {
      ...STORED_RUN,
      startedAt: minutesAgo(25 * 60),
      updatedAt: minutesAgo(24 * 60),
      complete: false,
      scanned: 2740,
      nextCursor: 'file-2740',
      needsReconnect: false,
    }
    const fortnoxConsent = (createdAt: string) => ({
      id: 'consent-1', provider: 'fortnox', status: 1, companyName: 'Exempelbolaget AB', createdAt,
    })

    // A connection makes the route read the key's use too; it says nothing here.
    beforeEach(() => {
      ;(readProviderKeyUseFacts as Mock).mockRejectedValue(new Error('not under test'))
    })

    it('says so when its connection and the ledger are older than the run', async () => {
      ;(listConsents as Mock).mockResolvedValue([fortnoxConsent(minutesAgo(26 * 60))])

      const { body } = await latestDocumentImport(silent, sieRow('sie-1', 'completed', minutesAgo(25.5 * 60)))

      expect(body.latestDocumentImport).toMatchObject({ stalled: true, continuesOnServer: true })
    })

    it('does not once a ledger import landed after it started, or no connection is known', async () => {
      ;(listConsents as Mock).mockResolvedValue([fortnoxConsent(minutesAgo(26 * 60))])
      const afterLedger = await latestDocumentImport(silent, sieRow('sie-2', 'completed', minutesAgo(60)))
      expect(afterLedger.body.latestDocumentImport).toMatchObject({ stalled: true, continuesOnServer: false })

      ;(listConsents as Mock).mockResolvedValue([])
      const noConnection = await latestDocumentImport(silent)
      expect(noConnection.body.latestDocumentImport).toMatchObject({ continuesOnServer: false })
    })
  })
})

/**
 * GET /status `consents[].keyUse` (crm#1476, PH 219): whether each stored key
 * still has work to do, so a finished migration can say the key is no longer
 * used and offer to remove it.
 */
describe('GET /status: what each stored key is still for', () => {
  const consent = (id: string, createdAt: string) => ({ id, provider: 'bokio', status: 1, companyName: 'Bolaget AB', createdAt })

  beforeEach(() => {
    vi.clearAllMocks()
    ;(createServiceClient as Mock).mockReturnValue(buildService({}))
    // Newest first, as listConsents orders them.
    ;(listConsents as Mock).mockResolvedValue([consent('consent-new', '2026-10-20'), consent('consent-old', '2026-09-01')])
  })

  it('tags the connection the invoice-row pass reads with, and calls the other idle', async () => {
    ;(readProviderKeyUseFacts as Mock).mockResolvedValue({
      jobStates: ['completed'],
      importedWithoutJob: false,
      invoicesAwaitingRows: true,
      supplierCompletionConsentIds: new Set(),
      newestConsentId: 'consent-new',
    })
    const { supabase } = buildSupabase({ history: [], latestCompleted: null })

    const res = await handler(statusRequest(), buildCtx(supabase))
    const { body } = await parseJsonResponse<{ consents: { id: string; keyUse?: string }[] }>(res)

    expect(res.status).toBe(200)
    expect(body.consents.map((c) => [c.id, c.keyUse])).toEqual([
      ['consent-new', 'invoice_rows'],
      ['consent-old', 'idle'],
    ])
    expect(readProviderKeyUseFacts).toHaveBeenCalledWith(expect.anything(), 'company-1', {
      hasCompletedSieImport: false,
      importedRecords: 0,
      newestConsentId: 'consent-new',
    })
  })

  it('says nothing about the key when the read fails, and still answers', async () => {
    ;(readProviderKeyUseFacts as Mock).mockRejectedValue(new Error('PROVIDER_KEY_USE_READ_FAILED'))
    const { supabase } = buildSupabase({ history: [], latestCompleted: null })

    const res = await handler(statusRequest(), buildCtx(supabase))
    const { body } = await parseJsonResponse<{ consents: { id: string; keyUse?: string }[] }>(res)

    expect(res.status).toBe(200)
    expect(body.consents).toHaveLength(2)
    expect(body.consents.every((c) => c.keyUse === undefined)).toBe(true)
  })

  it('does not read for a company with no connection', async () => {
    ;(listConsents as Mock).mockResolvedValue([])
    const { supabase } = buildSupabase({ history: [], latestCompleted: null })

    await handler(statusRequest(), buildCtx(supabase))

    expect(readProviderKeyUseFacts).not.toHaveBeenCalled()
  })
})

/**
 * GET /status `underlagOnReplacedCopies` (#51): live verifikat whose underlag
 * an earlier run left on the copy a re-run migration reversed, so the page
 * can offer "Hämta underlag" again. Asked only where that run can go.
 */
describe('GET /status: underlag left on reversed copies (#51)', () => {
  const consent = (provider: string) => ({ id: `consent-${provider}`, provider, status: 1, companyName: 'Bolaget AB', createdAt: '2026-10-01' })
  const completed = sieRow('sie-1', 'completed', '2026-10-02T10:00:00Z')

  beforeEach(() => {
    vi.clearAllMocks()
    ;(createServiceClient as Mock).mockReturnValue(buildService({}))
    ;(readProviderKeyUseFacts as Mock).mockRejectedValue(new Error('not under test'))
    ;(countUnderlagOnReplacedCopies as Mock).mockResolvedValue(12)
  })

  async function underlagOnReplacedCopies(latestCompleted: Row | null) {
    const { supabase } = buildSupabase({ history: [], latestCompleted })
    const res = await handler(statusRequest(), buildCtx(supabase))
    const { body } = await parseJsonResponse<{ underlagOnReplacedCopies: number }>(res)
    expect(res.status).toBe(200)
    return { count: body.underlagOnReplacedCopies, supabase }
  }

  it('counts them for a company with a ledger import and a connection that serves underlag', async () => {
    ;(listConsents as Mock).mockResolvedValue([consent('fortnox')])

    const { count, supabase } = await underlagOnReplacedCopies(completed)

    expect(count).toBe(12)
    expect(countUnderlagOnReplacedCopies).toHaveBeenCalledWith(supabase, 'company-1')
  })

  it('does not ask before a ledger import', async () => {
    ;(listConsents as Mock).mockResolvedValue([consent('bokio')])

    expect((await underlagOnReplacedCopies(null)).count).toBe(0)
    expect(countUnderlagOnReplacedCopies).not.toHaveBeenCalled()
  })

  it('does not ask when no connection can fetch underlag', async () => {
    ;(listConsents as Mock).mockResolvedValue([consent('briox')])

    expect((await underlagOnReplacedCopies(completed)).count).toBe(0)
    expect(countUnderlagOnReplacedCopies).not.toHaveBeenCalled()
  })
})

/**
 * GET /status `underlagNotFetched`: a ledger import whose underlag no run
 * ever fetched. An owner whose migration brought every verifikat and no file
 * read it as the bookkeeping not having come over, and the connection said
 * nothing; it now carries the count the page says it with.
 */
describe('GET /status: underlag no run fetched', () => {
  const consent = (provider: string) => ({ id: `consent-${provider}`, provider, status: 1, companyName: 'Bolaget AB', createdAt: '2026-10-01' })
  const completed = sieRow('sie-1', 'completed', '2026-10-02T10:00:00Z')

  beforeEach(() => {
    vi.clearAllMocks()
    ;(createServiceClient as Mock).mockReturnValue(buildService({}))
    ;(readProviderKeyUseFacts as Mock).mockRejectedValue(new Error('not under test'))
    ;(countUnderlagOnReplacedCopies as Mock).mockResolvedValue(0)
    ;(countImportedVouchersWithoutUnderlag as Mock).mockResolvedValue(1240)
  })

  async function underlagNotFetched(latestCompleted: Row | null, settings?: ExtensionContext['settings']) {
    const { supabase } = buildSupabase({ history: [], latestCompleted })
    const ctx = { ...buildCtx(supabase), ...(settings ? { settings } : {}) } as ExtensionContext
    const res = await handler(statusRequest(), ctx)
    const { body } = await parseJsonResponse<{ underlagNotFetched: { provider: string; vouchers: number } | null }>(res)
    expect(res.status).toBe(200)
    return { value: body.underlagNotFetched, supabase }
  }

  it('names the provider and the verifikat that came in without underlag', async () => {
    ;(listConsents as Mock).mockResolvedValue([consent('fortnox')])

    const { value, supabase } = await underlagNotFetched(completed)

    expect(value).toEqual({ provider: 'fortnox', vouchers: 1240 })
    expect(countImportedVouchersWithoutUnderlag).toHaveBeenCalledWith(supabase, 'company-1')
  })

  it('says nothing when the books cannot show it (a document on an imported verifikat, a failed read)', async () => {
    ;(listConsents as Mock).mockResolvedValue([consent('fortnox')])
    ;(countImportedVouchersWithoutUnderlag as Mock).mockResolvedValue(null)

    expect((await underlagNotFetched(completed)).value).toBeNull()
  })

  it('does not ask before a ledger import, or for a connection that serves no underlag', async () => {
    ;(listConsents as Mock).mockResolvedValue([consent('fortnox')])
    expect((await underlagNotFetched(null)).value).toBeNull()
    ;(listConsents as Mock).mockResolvedValue([consent('briox')])
    expect((await underlagNotFetched(completed)).value).toBeNull()
    expect(countImportedVouchersWithoutUnderlag).not.toHaveBeenCalled()
  })

  const keptRun = (overrides: Partial<DocumentImportRunSummary>) => {
    const run = { ...queuedDocumentImportRun('fortnox', 'consent-fortnox', new Date().toISOString()), ...overrides }
    return {
      get: vi.fn(async (key: string) => (key === DOCUMENT_IMPORT_RUN_KEY ? run : null)),
      set: vi.fn(),
      delete: vi.fn(),
    } as unknown as ExtensionContext['settings']
  }

  it.each<[string, Partial<DocumentImportRunSummary>]>([
    ['is on its way', {}],
    ['stopped midway', { scanned: 40, total: 100, nextCursor: 'file-40', serverFailures: 5 }],
    ['waits for a reconnect', { needsReconnect: true }],
  ])('does not ask while the run kept for the provider %s: its line says how far it got', async (_label, overrides) => {
    ;(listConsents as Mock).mockResolvedValue([consent('fortnox')])

    expect((await underlagNotFetched(completed, keptRun(overrides))).value).toBeNull()
    expect(countImportedVouchersWithoutUnderlag).not.toHaveBeenCalled()
  })

  // The copies of a finished run can all be on their invoices, so no imported
  // verifikat has a file: only the run says that they were fetched.
  it('does not call the files of a finished run unfetched when its copies could not be counted', async () => {
    ;(listConsents as Mock).mockResolvedValue([consent('fortnox')])
    ;(countImportedCopiesOnInvoiceOnly as Mock).mockRejectedValueOnce(new Error('statement timeout'))

    const finished = keptRun({ complete: true, total: 50, scanned: 50, linked: 50 })
    expect((await underlagNotFetched(completed, finished)).value).toBeNull()
    expect(countImportedVouchersWithoutUnderlag).not.toHaveBeenCalled()
  })

  // Its line said "0 av 0", which reads as nothing to fetch, in place of the
  // count and of the way in for the files without the previous program.
  it('names them when the run that was kept stopped before it had a file to fetch', async () => {
    ;(listConsents as Mock).mockResolvedValue([consent('fortnox')])

    const { value } = await underlagNotFetched(completed, keptRun({ serverFailures: 5, licenseMissing: true }))

    expect(value).toEqual({ provider: 'fortnox', vouchers: 1240 })
  })
})

/**
 * GET /status `paidSupplierInvoicesToFetch`: Fortnox is listed unpaid only
 * unless a job asked for the paid ones, so the Fortnox row offers them.
 */
describe('GET /status: paid supplier invoices left in Fortnox', () => {
  const completed = sieRow('sie-1', 'completed', '2026-12-15T10:00:00Z')
  const job = (overrides: Row = {}): Row => ({
    provider: 'fortnox', resources: ['supplierInvoices'], phase: 'completed', refused_resources: {}, fiscal_year_scope: null, ...overrides,
  })

  beforeEach(() => {
    vi.clearAllMocks()
    ;(listConsents as Mock).mockResolvedValue([{ id: 'consent-1', provider: 'fortnox', status: 1 }])
    ;(createServiceClient as Mock).mockReturnValue(buildService({}))
  })

  async function toFetch(opts: Partial<Parameters<typeof buildSupabase>[0]> = {}) {
    const { supabase, queries } = buildSupabase({ history: [completed], latestCompleted: completed, ...opts })
    const res = await handler(statusRequest(), buildCtx(supabase))
    const { status, body } = await parseJsonResponse<{ paidSupplierInvoicesToFetch: boolean }>(res)
    expect(status).toBe(200)
    return { value: body.paidSupplierInvoicesToFetch, asked: queries.filter((q) => q.table === 'migration_jobs') }
  }

  it('is true when no job fetched them, and asks for the company’s jobs only', async () => {
    const { value, asked } = await toFetch({ jobs: [job()] })
    expect(value).toBe(true)
    expect(asked[0].filters).toEqual([['company_id', 'company-1'], ['provider', 'fortnox']])
  })

  it('is false once a job brought them', async () => {
    expect((await toFetch({ jobs: [job(), job({ fiscal_year_scope: { allSupplierInvoices: true } })] })).value).toBe(false)
  })

  it('stays true when the job that asked for them was refused the register or stopped part-way', async () => {
    const asked = { fiscal_year_scope: { allSupplierInvoices: true } }
    expect((await toFetch({ jobs: [job({ ...asked, refused_resources: { supplierInvoices: 'forbidden' } })] })).value).toBe(true)
    expect((await toFetch({ jobs: [job({ ...asked, phase: 'import' })] })).value).toBe(true)
  })

  it('is false without a Fortnox connection or a ledger import, and when the jobs cannot be read', async () => {
    expect((await toFetch({ latestCompleted: null })).value).toBe(false)
    expect((await toFetch({ unread: 'migration_jobs' })).value).toBe(false)
    ;(listConsents as Mock).mockResolvedValue([{ id: 'consent-2', provider: 'visma', status: 1 }])
    const other = await toFetch()
    expect(other).toEqual({ value: false, asked: [] })
  })
})
