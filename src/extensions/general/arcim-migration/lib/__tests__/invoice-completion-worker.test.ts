import { randomUUID } from 'node:crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { SalesInvoiceDto } from '@/lib/providers/dto'
import { executionBudgetSignal } from '@/lib/http/execution-budget'
vi.mock('@/lib/supabase/server', () => ({ createServiceClient: vi.fn() }))
const logError = vi.hoisted(() => vi.fn())
vi.mock('@/lib/logger', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/logger')>()
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: logError, child: (): unknown => logger }
  return { ...actual, createLogger: () => logger }
})
vi.mock('@/lib/providers/resolve-consent', () => ({ resolveConsent: vi.fn() }))
vi.mock('@/lib/providers/provider-data-fetcher', () => ({
  fetchInvoiceCompletionDetail: vi.fn(), fetchInvoiceCompletionPage: vi.fn(),
  fetchSalesInvoicesDirect: vi.fn(), hydrateSalesInvoices: vi.fn(), fetchCompanyInfoDirect: vi.fn(),
}))
import { FortnoxApiError } from '@/lib/providers/fortnox/client'
import { VismaApiError } from '@/lib/providers/visma/client'
import { BokioApiError } from '@/lib/providers/bokio/client'
import { ProviderCallError } from '@/lib/providers/with-provider-call'
import { resolveConsent } from '@/lib/providers/resolve-consent'
import { fetchCompanyInfoDirect, fetchInvoiceCompletionDetail, fetchInvoiceCompletionPage } from '@/lib/providers/provider-data-fetcher'
import { mapBLToSalesInvoice } from '@/lib/providers/bjornlunden/mapper'
import { completeInvoiceCompletionWork, runInvoiceCompletion, type InvoiceCompletionWork } from '../invoice-completion-worker'
const detail = vi.mocked(fetchInvoiceCompletionDetail)
const page = vi.mocked(fetchInvoiceCompletionPage)
const resolve = vi.mocked(resolveConsent)
const companyInfo = vi.mocked(fetchCompanyInfoDirect)

function fixture() {
  const work: InvoiceCompletionWork = { company_id: randomUUID(), consent_id: randomUUID(), provider: 'fortnox',
    account_key: 'synthetic-account', scan_id: randomUUID(), worker_id: randomUUID(), next_page: null, part: 'invoices' }
  const rows = [1, 2].map(n => ({ id: randomUUID(), user_id: randomUUID(), customer_id: randomUUID(),
    invoice_number: String(n), invoice_date: '2026-09-01', total: 1250, subtotal: 1250, vat_amount: 0,
    vat_rate: null, vat_treatment: 'standard_25', currency: 'SEK', exchange_rate: null, ambiguous: false,
    source_ref: { id: String(n), detailId: String(n), invoiceNumber: String(n), issueDate: '2026-09-01', creditNote: false },
  }))
  return { work, rows }
}
function invoice(id: string): SalesInvoiceDto {
  const amount = (value: number) => ({ value, currencyCode: 'SEK' })
  return { id, invoiceNumber: id, issueDate: '2026-09-01', currencyCode: 'SEK', status: 'paid',
    supplier: { name: 'Synthetic supplier', identifications: [] }, customer: { name: 'Synthetic customer', identifications: [] },
    lines: [{ id: '1', description: 'Synthetic line', quantity: 1, unitCode: 'st', unitPrice: amount(1000),
      lineExtensionAmount: amount(1000), taxPercent: 25 }],
    taxTotal: { taxAmount: amount(250) }, legalMonetaryTotal: { lineExtensionAmount: amount(1000), taxInclusiveAmount: amount(1250), payableAmount: amount(1250) },
    paymentStatus: { paid: true, balance: amount(0) },
  }
}
/** Simulates transport that actually rejects when its signal is aborted. */
function untilAborted<T>(): Promise<T> {
  const signal = executionBudgetSignal()!
  return new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }))
}
function database(rows: ReturnType<typeof fixture>['rows'], work: InvoiceCompletionWork) {
  const receipts = new Map<string, { status: string; headerUpdated: boolean; eventId: string | null }>()
  const state = { blockWins: true, loseReply: false, concurrent: false, discoveryMs: 0, slowCandidates: false, gaveUp: false,
    // What the database answers instead: discovery (enqueue) or the candidate query fails with this error, or
    // discovery is never answered until aborted.
    discoveryError: null as { code: string; message: string } | null, discoveryHangs: false, claimHangs: false,
    candidatesError: null as { code: string; message: string } | null,
    // The company's chart, account number to name; unreadable with `chartError`, unanswered until aborted with `slowChart`.
    chart: {} as Record<string, string>, chartError: null as string | null, slowChart: false }
  /** Each read of the chart, as asked: the company and the accounts. */
  const chartReads: { companyId: unknown; accounts: string[] }[] = []
  const rpc = vi.fn((name: string, args: Record<string, unknown>) => {
    let signal: AbortSignal | undefined
    const builder = {
      abortSignal(s: AbortSignal) { signal = s; return builder },
      async then(onFulfilled: (v: unknown) => unknown, onRejected: (e: unknown) => unknown) {
        try {
          let data: unknown
          let error: unknown = null
          if (name === 'block_invoice_completion_work') data = state.blockWins
          else if (name === 'enqueue_invoice_completion_work') {
            if (state.discoveryHangs) data = await new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }))
            else if (state.discoveryError) error = state.discoveryError
            else { vi.setSystemTime(Date.now() + state.discoveryMs); data = 1 }
          }
          else if (name === 'claim_invoice_completion_work') {
            if (state.claimHangs) data = await new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }))
            else data = (args.p_exclude as string[]).length ? null : work
          }
          else if (name === 'load_invoice_completion_candidates') {
            if (state.candidatesError) error = state.candidatesError
            else if (state.slowCandidates) data = await new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }))
            else data = args.p_mapped_only ? [] : rows.filter(r => !receipts.has(r.id))
          } else if (name === 'save_invoice_completion_page') {
            work.next_page = args.p_next_page as number | null
            work.part = args.p_next_part as 'invoices' | 'creditNotes'
            data = null
          } else if (name === 'finish_invoice_completion') {
            const id = args.p_invoice_id as string
            const receipt = { status: state.concurrent ? 'already_filled' : args.p_outcome as string,
              headerUpdated: !!args.p_header, eventId: args.p_rows && !state.concurrent ? randomUUID() : null,
              ...(state.gaveUp && !args.p_rows ? { gaveUp: true } : {}) }
            receipts.set(id, receipt)
            if (state.loseReply) {
              state.loseReply = false
              data = await new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true }))
            } else data = receipt
          }
          return onFulfilled({ data, error })
        } catch (error) { return onRejected(error) }
      },
    }
    return builder
  })
  const from = vi.fn((table: string) => {
    const builder: Record<string, unknown> = {}
    const filters: Record<string, unknown> = {}
    let signal: AbortSignal | undefined
    builder.select = () => builder
    builder.eq = (column: string, value: unknown) => { filters[column] = value; return builder }
    builder.in = (column: string, values: unknown) => { filters[column] = values; return builder }
    builder.abortSignal = (s: AbortSignal) => { signal = s; return builder }
    builder.then = (resolve: (v: unknown) => unknown, reject: (e: unknown) => unknown) => {
      if (table !== 'chart_of_accounts') return resolve({ data: [...receipts].map(([invoice_id, receipt]) => ({ invoice_id, receipt })), error: null })
      const accounts = filters.account_number as string[]
      chartReads.push({ companyId: filters.company_id, accounts })
      if (state.slowChart) return new Promise((_resolve, fail) => signal!.addEventListener('abort', () => fail(signal!.reason), { once: true })).then(resolve, reject)
      if (state.chartError) return resolve({ data: null, error: { message: state.chartError } })
      return resolve({ data: accounts.filter(account => account in state.chart)
        .map(account => ({ account_number: account, account_name: state.chart[account] })), error: null })
    }
    return builder
  })
  return { supabase: { rpc, from } as unknown as SupabaseClient, receipts, state, rpc, chartReads }
}
beforeEach(() => {
  vi.resetAllMocks(); vi.useFakeTimers()
  resolve.mockResolvedValue({ consent: { provider: 'fortnox' }, accessToken: 'synthetic-token', providerCompanyId: 'synthetic-account', credentialRevision: 'request-revision' })
  detail.mockImplementation(async (_provider, _token, _company, source) => invoice(source.id))
  page.mockResolvedValue({ sources: [], nextPage: null, nextPart: 'invoices' })
})
afterEach(() => vi.useRealTimers())

describe('resumable invoice completion', () => {
  it('includes initial company discovery in the invocation budget', async () => {
    const { work, rows } = fixture(); const db = database(rows, work)
    db.state.discoveryMs = 240_000
    const result = await runInvoiceCompletion(db.supabase, Date.now() + 240_000)
    expect(db.rpc.mock.calls.map(c => c[0])).toEqual(['enqueue_invoice_completion_work'])
    expect(resolve).not.toHaveBeenCalled()
    expect(result.budgetReachedAt).not.toBeNull()
  })
  it('aborts a slow candidate query before contacting a provider', async () => {
    const { work, rows } = fixture(); const db = database(rows, work); db.state.slowCandidates = true
    const run = completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)
    await vi.advanceTimersByTimeAsync(10_000)
    expect((await run).budgetReachedAt).toBe('candidate-selection')
    expect(resolve).not.toHaveBeenCalled()
  })
  it('preserves the first completion when the next detail request exhausts the budget', async () => {
    const { work, rows } = fixture(); const db = database(rows, work)
    detail.mockResolvedValueOnce(invoice('1')).mockImplementationOnce(() => untilAborted())
    const run = completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)
    await vi.advanceTimersByTimeAsync(105_000)
    const result = await run
    expect(result).toMatchObject({ completed: 1, historyAppended: 1, deferred: 1, failed: 0, budgetReachedAt: 'invoice-detail' })
    expect(db.receipts.size).toBe(1)
    const resumed = await completeInvoiceCompletionWork(db.supabase, { ...work, worker_id: randomUUID() }, Date.now() + 120_000)
    expect(resumed.completed).toBe(1)
    expect(db.receipts.size).toBe(2)
  })
  it('recovers a committed receipt when the persistence response is lost', async () => {
    const { work, rows } = fixture(); const db = database(rows.slice(0, 1), work); db.state.loseReply = true
    const run = completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await run).toMatchObject({ completed: 1, historyAppended: 1, uncertain: 0, failed: 0 })
    expect(db.rpc.mock.calls.filter(c => c[0] === 'finish_invoice_completion')).toHaveLength(1)
  })
  it('resumes at the saved provider page and never matches an unfinished scan', async () => {
    const { work, rows } = fixture(); work.next_page = 1
    const db = database(rows.slice(0, 1), work)
    page.mockResolvedValueOnce({ sources: [rows[0].source_ref], nextPage: 2, nextPart: 'invoices' })
      .mockImplementationOnce(() => untilAborted())
    const run = completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)
    await vi.advanceTimersByTimeAsync(105_000)
    expect(await run).toMatchObject({ pages: 1, completed: 0, budgetReachedAt: 'provider-listing' })
    expect(work.next_page).toBe(2)
    expect(detail).not.toHaveBeenCalled()
    await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)
    expect(page.mock.calls.map(c => c[4])).toEqual([1, 2, 2])
    expect(db.receipts.size).toBe(1)
  })
  it('records empty provider lines with a retry outcome and proceeds to another invoice', async () => {
    const { work, rows } = fixture(); const db = database(rows, work)
    detail.mockResolvedValueOnce({ ...invoice('1'), lines: [] })
    expect(await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000))
      .toMatchObject({ providerEmpty: 1, completed: 1, failed: 0 })
    expect(db.receipts.get(rows[0].id)?.status).toBe('provider_empty')
  })
  it('counts an invoice the database parked for good after its last try (20261028042247)', async () => {
    const { work, rows } = fixture(); const db = database(rows, work); db.state.gaveUp = true
    detail.mockResolvedValueOnce({ ...invoice('1'), lines: [] })
    expect(await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000))
      .toMatchObject({ providerEmpty: 1, gaveUp: 1, completed: 1 })
  })
  it('reports a parked invoice as an error, once, with its reason: the count alone reached nobody', async () => {
    const { work, rows } = fixture(); const db = database(rows, work); db.state.gaveUp = true
    detail.mockResolvedValueOnce({ ...invoice('1'), lines: [] })
    logError.mockClear()
    await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)
    expect(logError).toHaveBeenCalledTimes(1)
    expect(logError).toHaveBeenCalledWith('invoice lines given up on: the invoices stay without rows', expect.objectContaining({
      companyId: work.company_id, provider: 'fortnox', count: 1, byReason: { provider_empty: 1 }, invoiceIds: [rows[0].id],
    }))
  })
  it('parks a 0 kr invoice the provider holds no rows for without reporting it: no row is missing', async () => {
    const { work, rows } = fixture(); const db = database(rows, work); db.state.gaveUp = true
    rows[0].total = 0; rows[0].subtotal = 0
    detail.mockResolvedValueOnce({ ...invoice('1'), lines: [] })
    logError.mockClear()
    expect(await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000))
      .toMatchObject({ providerEmpty: 1, gaveUp: 0, completed: 1 })
    expect(db.receipts.get(rows[0].id)).toMatchObject({ status: 'provider_empty', gaveUp: true })
    expect(logError).not.toHaveBeenCalled()
  })
  it('still reports a 0 kr invoice parked for another reason: the provider says it is not 0 kr', async () => {
    const { work, rows } = fixture(); const db = database(rows, work); db.state.gaveUp = true
    rows[0].total = 0; rows[0].subtotal = 0
    logError.mockClear()
    expect(await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000))
      .toMatchObject({ totalMismatch: 1, gaveUp: 1, completed: 1 })
    expect(logError).toHaveBeenCalledWith('invoice lines given up on: the invoices stay without rows', expect.objectContaining({
      count: 1, byReason: { total_mismatch: 1 }, invoiceIds: [rows[0].id],
    }))
  })
  it('reports nothing for a run that parked no invoice', async () => {
    const { work, rows } = fixture(); const db = database(rows, work)
    logError.mockClear()
    await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)
    expect(logError).not.toHaveBeenCalled()
  })
  it('reports a concurrent winner without counting it as this run\'s completion', async () => {
    const { work, rows } = fixture(); const db = database(rows.slice(0, 1), work); db.state.concurrent = true
    expect(await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000))
      .toMatchObject({ completed: 0, alreadyCompleted: 1, historyAppended: 0 })
  })
  it('rejects a source identity whose detail no longer matches number and date', async () => {
    const { work, rows } = fixture(); const db = database(rows.slice(0, 1), work)
    detail.mockResolvedValueOnce({ ...invoice('1'), issueDate: '2025-09-01' })
    expect(await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000))
      .toMatchObject({ completed: 0, unmatched: 1 })
    expect(db.rpc.mock.calls.find(c => c[0] === 'finish_invoice_completion')?.[1].p_rows).toBeUndefined()
  })
})


describe('a statement the database cancels is its error, never the run out of time', () => {
  const timeout = { code: '57014', message: 'canceling statement due to statement timeout' }
  it('still works the companies already due when discovery fails, and logs the code', async () => {
    const { work, rows } = fixture(); const db = database(rows, work)
    db.state.discoveryError = timeout
    logError.mockClear()
    const result = await runInvoiceCompletion(db.supabase, Date.now() + 240_000)
    expect(result).toMatchObject({ discoveryFailed: '57014', budgetReachedAt: null, companies: 1, completed: 2 })
    expect(db.rpc.mock.calls.map(c => c[0])).toContain('claim_invoice_completion_work')
    expect(logError).toHaveBeenCalledWith('invoice completion discovery failed; the companies already due are still worked',
      expect.objectContaining({ code: '57014', message: expect.stringContaining('statement timeout') }), { code: '57014' })
  })
  it('keeps the database\'s own code when discovery fails for another reason', async () => {
    const { work, rows } = fixture(); const db = database(rows, work)
    db.state.discoveryError = { code: '42501', message: 'permission denied for function enqueue_invoice_completion_work' }
    expect(await runInvoiceCompletion(db.supabase, Date.now() + 240_000)).toMatchObject({ discoveryFailed: '42501', companies: 1 })
  })
  it.each([['with most of the run left', 240_000], ['started just before the last claim', 25_000]])(
    'fails the run when a claim gets no answer within its query budget, %s', async (_when, budget) => {
      const { work, rows } = fixture(); const db = database(rows, work)
      db.state.claimHangs = true
      const run = runInvoiceCompletion(db.supabase, Date.now() + budget)
      const failed = expect(run).rejects.toMatchObject({ name: 'ExecutionBudgetExceeded', stage: 'claim_invoice_completion_work' })
      await vi.advanceTimersByTimeAsync(10_000)
      await failed
    })
  it('works them too when discovery gets no answer within its query budget while the run has time', async () => {
    const { work, rows } = fixture(); const db = database(rows, work)
    db.state.discoveryHangs = true
    const run = runInvoiceCompletion(db.supabase, Date.now() + 240_000)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await run).toMatchObject({ discoveryFailed: 'ExecutionBudgetExceeded', budgetReachedAt: null, companies: 1, completed: 2 })
  })
  it('fails a company whose query the database cancels, loudly and for an hour, instead of yielding it to the next run', async () => {
    const { work, rows } = fixture(); const db = database(rows, work)
    db.state.candidatesError = timeout
    logError.mockClear()
    expect(await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000))
      .toMatchObject({ companiesFailed: 1, budgetReachedAt: null, completed: 0 })
    expect(logError).toHaveBeenCalledWith('invoice completion company interrupted', expect.objectContaining({
      companyId: work.company_id, stage: 'candidate-selection', error: expect.stringContaining('statement timeout'),
    }))
    expect(db.rpc.mock.calls.find(([name]) => name === 'release_invoice_completion_work')?.[1]?.p_retry_seconds).toBe(3600)
    expect(resolve).not.toHaveBeenCalled()
  })
})

describe('a row read off the invoice\'s own voucher (Björn Lundén)', () => {
  /**
   * BL's detail form as it answers in production: each leg of the invoice's
   * verifikat with its account and its amount, and neither `accountName` nor
   * `text`. The first invoice the pass filled got a row with an empty
   * description, and complete_invoice_rows writes an invoice's rows once.
   */
  const blDetail = (legs: Record<string, unknown>[]) => mapBLToSalesInvoice({
    entityId: 1, invoiceNumber: 1, invoiceDate: '2026-09-01', dueDate: '2026-10-01', currency: 'SEK',
    amount: 1250, amountInLocalCurrency: 1250, amountPaidInLocalCurrency: 1250, paid: true, preliminary: false, status: [2],
    ledgerEntries: legs,
  })
  const unnamed = () => blDetail([
    { entityId: 1, accountId: '1510', amount: 1250 },
    { entityId: 2, accountId: '3011', amount: -1000 },
    { entityId: 3, accountId: '2610', amount: -250 },
  ])
  function blWork() {
    const { work, rows } = fixture()
    work.provider = 'bjornlunden'
    resolve.mockResolvedValue({ consent: { provider: 'bjornlunden' }, accessToken: 'synthetic-token', providerCompanyId: 'synthetic-account', credentialRevision: 'request-revision' })
    return { work, db: database(rows.slice(0, 1), work) }
  }
  /** The rows each finish_invoice_completion call was asked to write; an outcome without rows shows as undefined. */
  const written = (db: ReturnType<typeof database>) =>
    db.rpc.mock.calls.filter(([name]) => name === 'finish_invoice_completion').map(([, args]) => args.p_rows as Record<string, unknown>[])
  const retrySeconds = (db: ReturnType<typeof database>) =>
    db.rpc.mock.calls.find(([name]) => name === 'release_invoice_completion_work')?.[1]?.p_retry_seconds

  it('names the row by the company\'s own name for the account before the one write', async () => {
    const { work, db } = blWork()
    db.state.chart = { '3011': 'Arvoden, löpande uppdrag' }
    detail.mockResolvedValueOnce(unnamed())

    expect(await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000))
      .toMatchObject({ completed: 1, historyAppended: 1, companiesFailed: 0 })
    // Exactly the columns complete_invoice_rows takes: no account, no marker.
    expect(written(db)).toEqual([[{
      sort_order: 1, description: 'Arvoden, löpande uppdrag', quantity: 1, unit: 'st',
      unit_price: 1000, line_total: 1000, vat_rate: 25, vat_amount: 250, line_type: 'product',
    }]])
    expect(db.chartReads).toEqual([{ companyId: work.company_id, accounts: ['3011'] }])
  })

  it('keeps the name BL sent when it sends one, and reads no chart for it', async () => {
    const { work, db } = blWork()
    db.state.chart = { '3011': 'Arvoden, löpande uppdrag' }
    detail.mockResolvedValueOnce(blDetail([
      { entityId: 1, accountId: '1510', accountName: 'Kundfordringar', amount: 1250, text: '' },
      { entityId: 2, accountId: '3011', accountName: 'Försäljning tjänster', amount: -1000, text: '' },
      { entityId: 3, accountId: '2610', accountName: 'Utgående moms 25 %', amount: -250, text: '' },
    ]))

    expect(await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)).toMatchObject({ completed: 1 })
    expect(written(db)).toMatchObject([[{ description: 'Försäljning tjänster' }]])
    expect(db.chartReads).toEqual([])
  })

  it('never writes the row blank: an account the chart has no name for says its number', async () => {
    const { work, db } = blWork()
    detail.mockResolvedValueOnce(unnamed())

    expect(await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)).toMatchObject({ completed: 1 })
    expect(written(db)).toMatchObject([[{ description: '3011', line_total: 1000 }]])
  })

  it('writes nothing when the chart cannot be read: the company fails for an hour and the invoice is tried again', async () => {
    const { work, db } = blWork()
    db.state.chart = { '3011': 'Arvoden, löpande uppdrag' }
    db.state.chartError = 'connection refused'
    detail.mockResolvedValue(unnamed())
    logError.mockClear()

    expect(await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000))
      .toMatchObject({ completed: 0, failed: 0, companiesFailed: 1, deferred: 1 })
    // Neither rows nor an outcome: the invoice keeps its place in the queue.
    expect(written(db)).toEqual([])
    expect(db.receipts.size).toBe(0)
    expect(retrySeconds(db)).toBe(3600)
    expect(logError).toHaveBeenCalledWith('invoice completion company interrupted', expect.objectContaining({
      companyId: work.company_id, stage: 'account-names', error: expect.stringContaining('connection refused'),
    }))

    db.state.chartError = null
    expect(await completeInvoiceCompletionWork(db.supabase, { ...work, worker_id: randomUUID() }, Date.now() + 120_000))
      .toMatchObject({ completed: 1, companiesFailed: 0 })
    expect(written(db)).toMatchObject([[{ description: 'Arvoden, löpande uppdrag' }]])
  })

  it('yields, with nothing written, when the chart does not answer within the query budget', async () => {
    const { work, db } = blWork()
    db.state.slowChart = true
    detail.mockResolvedValueOnce(unnamed())

    const run = completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)
    await vi.advanceTimersByTimeAsync(10_000)
    expect(await run).toMatchObject({ completed: 0, companiesFailed: 0, deferred: 1, budgetReachedAt: 'account-names' })
    expect(written(db)).toEqual([])
    // A yield, as for any query out of time: released with no delay, for the next run.
    expect(retrySeconds(db)).toBe(0)
  })

  it('leaves a row another provider sent as its own as it is, an empty description included, and reads no chart', async () => {
    const { work, rows } = fixture(); const db = database(rows.slice(0, 1), work)
    db.state.chart = { '3001': 'Försäljning verkstad' }
    const sent = invoice('1')
    detail.mockResolvedValueOnce({ ...sent, lines: [{ ...sent.lines[0], description: undefined, accountNumber: '3001' }] })

    expect(await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)).toMatchObject({ completed: 1 })
    expect(written(db)).toMatchObject([[{ description: '', line_total: 1000 }]])
    expect(db.chartReads).toEqual([])
  })
})

describe('Fortnox completion recovery', () => {
  it('records one definitive failure for the revision that failed', async () => {
    const { work, rows } = fixture(); const db = database(rows, work)
    resolve.mockRejectedValueOnce(new ProviderCallError('PROVIDER_AUTH_EXPIRED', 'fortnox', 'expired', {
      providerCode: 'invalid_grant', credentialRevision: 'failed-revision',
    }))
    const result = await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)
    expect(result).toMatchObject({ companiesBlocked: 1, completed: 0 })
    expect(db.rpc).toHaveBeenCalledWith('block_invoice_completion_work', expect.objectContaining({
      p_consent_id: work.consent_id, p_credential_revision: 'failed-revision', p_reason: 'PROVIDER_AUTH_EXPIRED',
    }))
    expect(detail).not.toHaveBeenCalled()
    expect(page).not.toHaveBeenCalled()
  })

  it.each([[2001103, 'PROVIDER_LICENSE_MISSING'], [2001101, 'PROVIDER_RESOURCE_FORBIDDEN'], [2000663, 'PROVIDER_RESOURCE_FORBIDDEN']])(
    'stops at the first resource failure %s', async (code, reason) => {
      const { work, rows } = fixture(); const db = database(rows, work)
      detail.mockRejectedValueOnce(new FortnoxApiError('denied', 400, JSON.stringify({ ErrorInformation: { code } })))
      expect(await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)).toMatchObject({ companiesBlocked: 1, failed: 0 })
      expect(detail).toHaveBeenCalledOnce()
      expect(db.rpc).toHaveBeenCalledWith('block_invoice_completion_work', expect.objectContaining({
        p_credential_revision: 'request-revision', p_reason: reason,
      }))
    },
  )

  it('keeps a temporary error retryable and preserves a longer provider delay', async () => {
    const { work, rows } = fixture(); const db = database(rows, work)
    resolve.mockRejectedValueOnce(new ProviderCallError('PROVIDER_RATE_LIMITED', 'fortnox', 'limited', { retryAfterSeconds: 7200 }))
    expect(await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)).toMatchObject({ companiesBlocked: 0 })
    expect(db.rpc).toHaveBeenCalledWith('release_invoice_completion_work', expect.objectContaining({ p_retry_seconds: 7200 }))
    expect(db.rpc.mock.calls.some(([name]) => name === 'block_invoice_completion_work')).toBe(false)
  })

  it('does not impose an obsolete delay when newer credentials won', async () => {
    const { work, rows } = fixture(); const db = database(rows, work); db.state.blockWins = false
    resolve.mockRejectedValueOnce(new ProviderCallError('PROVIDER_AUTH_EXPIRED', 'fortnox', 'expired', {
      providerCode: 'invalid_grant', credentialRevision: 'old-revision',
    }))
    expect(await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)).toMatchObject({ companiesBlocked: 0 })
    expect(db.rpc).toHaveBeenCalledWith('release_invoice_completion_work', expect.objectContaining({ p_retry_seconds: 0 }))
  })
})

describe('a provider that refuses the connection outside Fortnox (B11)', () => {
  /** A company whose remaining invoices need the provider listing first. */
  function listingWork(provider: 'visma' | 'bokio' | 'fortnox') {
    const { work, rows } = fixture()
    work.provider = provider
    work.next_page = 1
    rows.forEach(row => { row.source_ref = null as never })
    resolve.mockResolvedValue({ consent: { provider }, accessToken: 'synthetic-token', providerCompanyId: 'synthetic-account', credentialRevision: 'request-revision' })
    return { work, db: database(rows, work) }
  }
  const retrySeconds = (db: ReturnType<typeof database>) =>
    db.rpc.mock.calls.find(([name]) => name === 'release_invoice_completion_work')?.[1]?.p_retry_seconds

  it.each([
    ['visma', new VismaApiError('Visma API error: 403 Forbidden', 403)],
    ['bokio', new BokioApiError('Bokio API error: 403 Forbidden', 403)],
  ] as const)('asks %s again after a day, not every hour, after a 403 refusal', async (provider, refusal) => {
    const { work, db } = listingWork(provider)
    page.mockRejectedValueOnce(refusal)

    expect(await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)).toMatchObject({ companiesFailed: 1, companiesBlocked: 0 })
    expect(retrySeconds(db)).toBe(86_400)
    expect(db.rpc.mock.calls.some(([name]) => name === 'block_invoice_completion_work')).toBe(false)
  })

  it('asks Bokio again after a day when the plan has no API access, whichever door read it', async () => {
    const { work, db } = listingWork('bokio')
    page.mockRejectedValueOnce(new BokioApiError('Bokio API error: 403 Forbidden', 403, '{"error":"price_plan_feature_required"}'))

    await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)
    expect(retrySeconds(db)).toBe(86_400)
  })

  it('waits a day on a grant the refresh was refused, too', async () => {
    const { work, db } = listingWork('visma')
    resolve.mockRejectedValueOnce(new ProviderCallError('PROVIDER_AUTH_EXPIRED', 'visma', 'refresh refused'))

    await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)
    expect(retrySeconds(db)).toBe(86_400)
  })

  it('keeps the hour for a token that aged out mid-run, which the next run refreshes', async () => {
    const { work, db } = listingWork('visma')
    page.mockRejectedValueOnce(new VismaApiError('Visma API error: 401 Unauthorized', 401))

    await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)
    expect(retrySeconds(db)).toBe(3600)
  })

  it('keeps the hour for a Fortnox token that aged out mid-run, and blocks nothing', async () => {
    const { work, db } = listingWork('fortnox')
    page.mockRejectedValueOnce(new FortnoxApiError('Fortnox API error: 401 Unauthorized', 401))

    await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)
    expect(retrySeconds(db)).toBe(3600)
    expect(companyInfo).not.toHaveBeenCalled()
    expect(db.rpc.mock.calls.some(([name]) => name === 'block_invoice_completion_work')).toBe(false)
  })
})

describe('an opaque Fortnox 403 is read against the token (#51)', () => {
  /** Fortnox's answer with no documented code, as the reporting company gets it. */
  const opaque = () => new FortnoxApiError('Fortnox API error: 403 Forbidden', 403, 'Du saknar behörighet för GET-anrop mot /3/invoices')
  const retrySeconds = (db: ReturnType<typeof database>) =>
    db.rpc.mock.calls.find(([name]) => name === 'release_invoice_completion_work')?.[1]?.p_retry_seconds

  it('records the block when the token still answers, so the recovery card names the missing permission', async () => {
    const { work, rows } = fixture(); const db = database(rows, work)
    detail.mockRejectedValueOnce(opaque())
    companyInfo.mockResolvedValueOnce({ name: 'Synthetic company' } as never)

    expect(await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)).toMatchObject({ companiesBlocked: 1, companiesFailed: 1 })
    expect(companyInfo).toHaveBeenCalledWith('fortnox', 'synthetic-token', 'synthetic-account')
    expect(db.rpc).toHaveBeenCalledWith('block_invoice_completion_work', expect.objectContaining({
      p_consent_id: work.consent_id, p_credential_revision: 'request-revision', p_reason: 'PROVIDER_RESOURCE_FORBIDDEN',
    }))
    expect(retrySeconds(db)).toBeUndefined()
  })

  it.each([
    ['no longer answers', () => companyInfo.mockRejectedValueOnce(new FortnoxApiError('Fortnox API error: 401 Unauthorized', 401))],
    ['answers nothing', () => companyInfo.mockResolvedValueOnce(null)],
  ])('waits a day, blocking nothing, when the token %s', async (_case, arrange) => {
    const { work, rows } = fixture(); const db = database(rows, work)
    detail.mockRejectedValueOnce(opaque())
    arrange()

    await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)
    expect(retrySeconds(db)).toBe(86_400)
    expect(db.rpc.mock.calls.some(([name]) => name === 'block_invoice_completion_work')).toBe(false)
  })

  it('asks nothing of the token when no block could be recorded (no credential revision)', async () => {
    const { work, rows } = fixture(); const db = database(rows, work)
    resolve.mockResolvedValue({ consent: { provider: 'fortnox' }, accessToken: 'synthetic-token', providerCompanyId: 'synthetic-account' } as never)
    detail.mockRejectedValueOnce(opaque())

    await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)
    expect(companyInfo).not.toHaveBeenCalled()
    expect(retrySeconds(db)).toBe(86_400)
  })

  it('blocks a documented refusal without asking the token', async () => {
    const { work, rows } = fixture(); const db = database(rows, work)
    detail.mockRejectedValueOnce(new FortnoxApiError('denied', 403, JSON.stringify({ ErrorInformation: { code: 2000663 } })))

    expect(await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)).toMatchObject({ companiesBlocked: 1 })
    expect(companyInfo).not.toHaveBeenCalled()
    expect(db.rpc).toHaveBeenCalledWith('block_invoice_completion_work', expect.objectContaining({ p_reason: 'PROVIDER_RESOURCE_FORBIDDEN' }))
  })

  // The same refusal under Fortnox's other status: fortnoxRefusal reads both.
  const under400 = () => new FortnoxApiError('Fortnox API error: 400 Bad Request', 400,
    JSON.stringify({ ErrorInformation: { error: 1, message: 'Saknar behörighet för kundregister.', code: 2001538 } }))

  it('waits a day on a register refused under a 400 too, not an hour, and blocks nothing on undocumented evidence', async () => {
    const { work, rows } = fixture(); const db = database(rows, work)
    work.next_page = 1
    rows.forEach(row => { row.source_ref = null as never })
    page.mockRejectedValueOnce(under400())

    await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)
    expect(retrySeconds(db)).toBe(86_400)
    expect(db.rpc.mock.calls.some(([name]) => name === 'block_invoice_completion_work')).toBe(false)
  })

  it('stops the company on a detail refused under a 400, instead of failing it invoice by invoice', async () => {
    const { work, rows } = fixture(); const db = database(rows, work)
    detail.mockRejectedValue(under400())

    const result = await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)
    expect(result).toMatchObject({ companiesFailed: 1, failed: 0 })
    expect(detail).toHaveBeenCalledTimes(1)
    expect(retrySeconds(db)).toBe(86_400)
    detail.mockReset()
  })

  it('keeps a rate limit retryable with its Retry-After, asking nothing of the token', async () => {
    const { work, rows } = fixture(); const db = database(rows, work)
    detail.mockRejectedValueOnce(new FortnoxApiError('Fortnox API error: 429 Too Many Requests', 429, undefined, 7_200_000))

    await completeInvoiceCompletionWork(db.supabase, work, Date.now() + 120_000)
    expect(retrySeconds(db)).toBe(7200)
    expect(companyInfo).not.toHaveBeenCalled()
    expect(db.rpc.mock.calls.some(([name]) => name === 'block_invoice_completion_work')).toBe(false)
  })
})
