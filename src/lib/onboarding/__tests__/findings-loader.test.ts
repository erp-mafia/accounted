import { beforeEach, describe, expect, it, vi } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { loadBooksFindings } from '../findings'
import type { SupabaseClient } from '@supabase/supabase-js'

vi.mock('@/lib/onboarding/ai-clients.server', () => ({ loadAiConnection: vi.fn().mockResolvedValue({ connected: false, clients: [] }) }))
const hasOwnEntry = vi.hoisted(() => vi.fn(async () => false))
vi.mock('@/lib/bookkeeping/own-entries', () => ({ hasOwnEntry }))
const { supabase, enqueue, reset } = createQueuedMockSupabase()
const client = supabase as unknown as SupabaseClient

const PERIOD = { id: 'period-1', name: '2026', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false }
const EMPTY_SUMMARY = { period_name: null, revenue: null, result: null, vat_balance: 0, ledger_1630: 0 }

/** The twelve reads in call order; `summary` and `underlag` are the two RPCs, `revenueAccounts` the class 3 accounts without a momskod. */
function enqueueReads(overrides: {
  entries?: number
  skv?: { status: string }[]
  summary?: unknown
  underlag?: unknown
  revenueAccounts?: unknown[]
  bank?: unknown[]
} = {}) {
  enqueue({ data: null, count: overrides.entries ?? 1 })
  enqueue({ data: [PERIOD] })
  enqueue({ count: 0 }); enqueue({ count: 0 }); enqueue({ data: overrides.bank ?? [] }); enqueue({ count: 0 })
  enqueue({ data: overrides.skv ?? [] }); enqueue({ data: [] }); enqueue({ data: [{ entry_date: '2026-06-30' }] })
  enqueue({ data: 'summary' in overrides ? overrides.summary : EMPTY_SUMMARY })
  enqueue({ data: 'underlag' in overrides ? overrides.underlag : { ok: true, total_count: 0 } })
  enqueue({ data: overrides.revenueAccounts ?? [] })
}

describe('findings read integrity', () => {
  beforeEach(() => { vi.clearAllMocks(); reset() })

  it.each(Array.from({ length: 12 }, (_, index) => index))('does not report an empty company when query %s fails', async (failedIndex) => {
    for (let index = 0; index < 12; index++) enqueue({ data: [], count: 0, error: index === failedIndex ? { code: '57014', message: 'timeout' } : null })
    await expect(loadBooksFindings(client, 'company-1', '2026-09-14', 'user-1')).rejects.toMatchObject({ code: '57014' })
  })

  it('fails instead of showing zero balances when the summary has no payload', async () => {
    enqueueReads({ summary: null })
    await expect(loadBooksFindings(client, 'company-1', '2026-09-14', 'user-1')).rejects.toThrow(/get_onboarding_books_summary/)
  })

  it('fails instead of showing zero missing underlag when the count is refused', async () => {
    enqueueReads({ underlag: { ok: false, code: 'VERIFIKAT_WITHOUT_DOCUMENTS_FORBIDDEN' } })
    await expect(loadBooksFindings(client, 'company-1', '2026-09-14', 'user-1')).rejects.toThrow(/FORBIDDEN/)
  })
})

describe('findings figures', () => {
  beforeEach(() => { vi.clearAllMocks(); reset() })

  it('reads the ledger through the company-scoped RPCs, never through journal lines', async () => {
    enqueueReads()
    await loadBooksFindings(client, 'company-1', '2026-09-14', 'user-1')
    expect(supabase.rpc).toHaveBeenCalledWith('get_onboarding_books_summary', { p_company_id: 'company-1' })
    expect(supabase.rpc).toHaveBeenCalledWith('verifikat_without_documents', { p_company_id: 'company-1', p_limit: 1, p_offset: 0 })
    expect(supabase.from).not.toHaveBeenCalledWith('journal_entry_lines')
  })

  it('rounds the exact sums to öre and keeps the signs', async () => {
    enqueueReads({
      summary: { period_name: '2026', revenue: '1000.006', result: -250.4, vat_balance: '2500.00', ledger_1630: -120 },
      underlag: { ok: true, total_count: 7 },
    })
    const findings = await loadBooksFindings(client, 'company-1', '2026-09-14', 'user-1')
    expect(findings.books).toMatchObject({
      revenue: 1000.01, result: -250.4, periodName: '2026', vatBalance: 2500, missingUnderlag: 7, lastEntryDate: '2026-06-30',
    })
    expect(findings.skv.ledgerSkattekonto).toBe(-120)
    expect(findings.skv.skattekontoAccount).toBe('1630')
  })

  it('reads the skattekonto on 2012 for an enskild firma that runs it there', async () => {
    enqueueReads({
      summary: {
        period_name: '2026', revenue: 0, result: 0, vat_balance: 0,
        ledger_1630: 0, skattekonto_account: '2012', ledger_skattekonto: '500.004',
      },
    })
    const findings = await loadBooksFindings(client, 'company-1', '2026-09-14', 'user-1')
    expect(findings.skv.skattekontoAccount).toBe('2012')
    expect(findings.skv.ledgerSkattekonto).toBe(500)
  })

  it('shows zero balances, not null, for books with nothing on 26xx or 1630', async () => {
    enqueueReads({ summary: { period_name: '2026', revenue: 0, result: 0, vat_balance: 0, ledger_1630: 0 } })
    const findings = await loadBooksFindings(client, 'company-1', '2026-09-14', 'user-1')
    expect(findings.books.revenue).toBe(0)
    expect(findings.books.vatBalance).toBe(0)
    expect(findings.skv.ledgerSkattekonto).toBe(0)
  })

  it('leaves period figures null when only empty or future periods exist', async () => {
    enqueueReads({ summary: { ...EMPTY_SUMMARY, vat_balance: 40 } })
    const findings = await loadBooksFindings(client, 'company-1', '2026-09-14', 'user-1')
    expect(findings.books).toMatchObject({ revenue: null, result: null, periodName: null, vatBalance: 40 })
  })

  it('shows no figures at all for a company without books', async () => {
    enqueueReads({ entries: 0 })
    const findings = await loadBooksFindings(client, 'company-1', '2026-09-14', 'user-1')
    expect(findings.books).toMatchObject({ entries: 0, revenue: null, result: null, periodName: null, vatBalance: null, missingUnderlag: 0 })
    expect(findings.skv.ledgerSkattekonto).toBeNull()
    expect(findings.books.periods).toEqual([{ name: '2026', start: '2026-01-01', end: '2026-12-31', isClosed: false, continuityVerified: null }])
  })

  it('names only the revenue accounts the momsdeklaration cannot read without a momskod', async () => {
    const account = (account_number: string, account_name: string, default_vat_rate: number | null = null) =>
      ({ account_number, account_name, account_class: 3, default_vat_rate, default_vat_treatment: null })
    enqueueReads({
      revenueAccounts: [
        account('3001', 'Försäljning inom Sverige, 25 % moms'),
        account('3011', 'Försäljning varor, 25 % moms'),
        account('3040', 'Konsulttjänster'),
        account('3100', 'Momsfri försäljning'),
        account('3540', 'Faktureringsavgifter', 0.25),
        account('3740', 'Öres- och kronutjämning'),
        account('3960', 'Valutakursvinster'),
      ],
    })
    const findings = await loadBooksFindings(client, 'company-1', '2026-09-14', 'user-1')
    expect(findings.books.revenueAccountsNeedingVatCode).toEqual(['3040'])
  })

  it('says whether anything is booked here, apart from how many verifikat the books hold', async () => {
    enqueueReads({ entries: 240 })
    expect((await loadBooksFindings(client, 'company-1', '2026-09-14', 'user-1')).books).toMatchObject({ entries: 240, bookedHere: false })
    expect(hasOwnEntry).toHaveBeenCalledWith(client, 'company-1')

    hasOwnEntry.mockResolvedValueOnce(true)
    enqueueReads({ entries: 241 })
    expect((await loadBooksFindings(client, 'company-1', '2026-09-14', 'user-1')).books.bookedHere).toBe(true)
  })

  it('names the live bank among the connections, and says where one that is not finished stopped', async () => {
    const waiting = { id: 'b-1', status: 'pending_selection', aggregator: 'open_payments', bank_name: 'Nordea' }
    enqueueReads({ bank: [waiting] })
    expect((await loadBooksFindings(client, 'company-1', '2026-09-14', 'user-1')).bank).toMatchObject({
      connected: false,
      bankName: null,
      state: { kind: 'choose_accounts', bankName: 'Nordea', connection: { id: 'b-1', aggregator: 'open_payments' } },
    })

    enqueueReads({ bank: [waiting, { id: 'b-2', status: 'active', bank_name: 'SEB', last_sie_sweep: { auto_linked: 3 } }] })
    expect((await loadBooksFindings(client, 'company-1', '2026-09-14', 'user-1')).bank).toMatchObject({
      connected: true, bankName: 'SEB', state: { kind: 'active' }, sweep: { auto_linked: 3, suggested: 0, unmatched: 0 },
    })
  })

  it('excludes inactive tax connections', async () => {
    enqueueReads({ skv: [{ status: 'needs_reconsent' }] })
    const findings = await loadBooksFindings(client, 'company-1', '2026-09-14', 'user-1')
    expect(findings.skv.connected).toBe(false)
  })
})
