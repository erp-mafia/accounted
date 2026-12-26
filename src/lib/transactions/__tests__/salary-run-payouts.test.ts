import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createQueuedMockSupabase, makeTransaction } from '@/tests/helpers'
import { listPaymentsPaidTwice } from '@/lib/worklist/paid-twice'
import {
  findSalaryRunPayouts,
  mergeSalaryRunPayouts,
  salaryPayoutLinkProposal,
  salaryRunHref,
  SALARY_RUN_MISSING_HINT,
  type SalaryRunPayout,
} from '../salary-run-payouts'

/**
 * A net-pay bank row a booked salary run already books is offered the link
 * to the run's verifikat (crm#1462); a row with no run near it is flagged so
 * a net-salary proposal can say to create the run first.
 */

vi.mock('@/lib/worklist/paid-twice', () => ({ listPaymentsPaidTwice: vi.fn(async () => []) }))
const paidTwice = (id: string) =>
  vi.mocked(listPaymentsPaidTwice).mockResolvedValueOnce([
    { transaction_id: id, purpose: 'salary', payee_name: null, amount: 59696, currency: 'SEK', date: '2026-10-25' },
  ])

const COMPANY = 'company-1'

const payout = (over: Parameters<typeof makeTransaction>[0] = {}) =>
  makeTransaction({
    id: 'tx-pay',
    amount: -59696,
    currency: 'SEK',
    date: '2026-10-24',
    journal_entry_id: null,
    is_ignored: false,
    cash_account_id: 'ca-1930',
    ...over,
  })

const run = { id: 'run-10', period_year: 2026, period_month: 10, payment_date: '2026-10-25', salary_entry_id: 'je-run' }
const entry = { id: 'je-run', voucher_series: 'L', voucher_number: 12, entry_date: '2026-10-25' }
const netLeg = { journal_entry_id: 'je-run', account_number: '1930', credit_amount: 59696 }

function bookedRunReads(
  mock: ReturnType<typeof createQueuedMockSupabase>,
  over: { lines?: unknown[]; linked?: unknown[]; voucherLinks?: unknown[]; cash?: unknown[] } = {},
) {
  mock.enqueueMany([
    { data: [run] }, // salary_runs
    { data: [entry] }, // journal_entries
    { data: over.lines ?? [netLeg] }, // journal_entry_lines
    { data: over.linked ?? [] }, // transactions already on the verifikat
    { data: over.voucherLinks ?? [] }, // transaction_voucher_links
    { data: over.cash ?? [{ id: 'ca-1930', ledger_account: '1930' }] }, // cash_accounts
  ])
}

describe('findSalaryRunPayouts', () => {
  let mock: ReturnType<typeof createQueuedMockSupabase>
  let supabase: SupabaseClient

  beforeEach(() => {
    vi.clearAllMocks()
    mock = createQueuedMockSupabase()
    supabase = mock.supabase as unknown as SupabaseClient
  })

  it('links the open net-pay row to the booked run verifikat', async () => {
    bookedRunReads(mock)
    const { links, without_run } = await findSalaryRunPayouts(supabase, COMPANY, [payout()])
    expect(links.get('tx-pay')).toEqual({
      journal_entry_id: 'je-run',
      salary_run_id: 'run-10',
      voucher: 'L12',
      entry_date: '2026-10-25',
      period: '2026-10',
    })
    expect(without_run.size).toBe(0)
  })

  it('reads nothing for rows that cannot be a payout (money in, booked, ignored, foreign currency)', async () => {
    const { links } = await findSalaryRunPayouts(supabase, COMPANY, [
      payout({ id: 'in', amount: 59696 }),
      payout({ id: 'booked', journal_entry_id: 'je-x' }),
      payout({ id: 'ignored', is_ignored: true }),
      payout({ id: 'eur', currency: 'EUR' }),
    ])
    expect(links.size).toBe(0)
    expect(mock.supabase.from).not.toHaveBeenCalled()
  })

  it('does not offer a verifikat another bank row already books', async () => {
    bookedRunReads(mock, { linked: [{ journal_entry_id: 'je-run' }] })
    expect((await findSalaryRunPayouts(supabase, COMPANY, [payout()])).links.size).toBe(0)
  })

  it('does not offer a verifikat bulk-linked to a bank row', async () => {
    bookedRunReads(mock, { voucherLinks: [{ journal_entry_id: 'je-run' }] })
    expect((await findSalaryRunPayouts(supabase, COMPANY, [payout()])).links.size).toBe(0)
  })

  it('needs the same öre on the same bank account inside the window', async () => {
    bookedRunReads(mock)
    expect((await findSalaryRunPayouts(supabase, COMPANY, [payout({ amount: -59695.99 })])).links.size).toBe(0)

    bookedRunReads(mock, { cash: [{ id: 'ca-1930', ledger_account: '1931' }] })
    expect((await findSalaryRunPayouts(supabase, COMPANY, [payout()])).links.size).toBe(0)

    bookedRunReads(mock)
    expect((await findSalaryRunPayouts(supabase, COMPANY, [payout({ date: '2026-10-10' })])).links.size).toBe(0)
  })

  it('gives one payout to one row: the closest date', async () => {
    bookedRunReads(mock)
    const { links } = await findSalaryRunPayouts(supabase, COMPANY, [
      payout({ id: 'far', date: '2026-10-20' }),
      payout({ id: 'near', date: '2026-10-25' }),
    ])
    expect([...links.keys()]).toEqual(['near'])
  })

  it('is not the row Att göra tells of as the salary leaving the account twice', async () => {
    const offered = async (...rows: ReturnType<typeof payout>[]) => {
      const reads = createQueuedMockSupabase()
      bookedRunReads(reads)
      return [...(await findSalaryRunPayouts(reads.supabase as unknown as SupabaseClient, COMPANY, rows)).links.keys()]
    }
    const [extra, own] = [payout({ id: 'extra', date: '2026-10-25' }), payout({ id: 'own', date: '2026-10-28' })]

    paidTwice('extra')
    expect(await offered(extra, own)).toEqual(['own'])
    expect(listPaymentsPaidTwice).toHaveBeenCalledWith(expect.anything(), COMPANY)
    // Nor when it is asked about alone, in another batch.
    paidTwice('extra')
    expect(await offered(extra)).toEqual([])
    // The closest row stands when that cannot be read.
    vi.mocked(listPaymentsPaidTwice).mockRejectedValueOnce(new Error('timeout'))
    expect(await offered(extra, own)).toEqual(['extra'])
  })

  it('flags a net-salary row with no run paid nearby when the company has employees', async () => {
    mock.enqueueMany([{ data: [] }, { count: 2 }])
    const { links, without_run } = await findSalaryRunPayouts(supabase, COMPANY, [payout()], new Set(['tx-pay']))
    expect(links.size).toBe(0)
    expect([...without_run]).toEqual(['tx-pay'])
    expect(listPaymentsPaidTwice).not.toHaveBeenCalled()
  })

  it('does not flag it in a company with no employees (salary run elsewhere)', async () => {
    mock.enqueueMany([{ data: [] }, { count: 0 }])
    const { without_run } = await findSalaryRunPayouts(supabase, COMPANY, [payout()], new Set(['tx-pay']))
    expect(without_run.size).toBe(0)
  })

  it('does not flag a row when an unbooked run is paid nearby', async () => {
    mock.enqueueMany([{ data: [{ ...run, salary_entry_id: null }] }])
    const { links, without_run } = await findSalaryRunPayouts(supabase, COMPANY, [payout()], new Set(['tx-pay']))
    expect(links.size).toBe(0)
    expect(without_run.size).toBe(0)
  })

  describe('a run the bank has paid and nobody has booked', () => {
    const paidRun = { ...run, status: 'paid', salary_entry_id: null }
    const payment = {
      id: 'po-1',
      amount: 59696,
      cash_account_id: 'ca-1930',
      requested_execution_date: '2026-10-23',
      matched_transaction_id: null,
      salary_run_id: 'run-10',
    }
    const reads = (payments: unknown[], runs: unknown[] = [paidRun]) =>
      mock.enqueueMany([{ data: runs }, { data: payments }])

    it('leads the row of its bank payment to the run, whatever the text says', async () => {
      reads([payment])
      const { links, to_book } = await findSalaryRunPayouts(supabase, COMPANY, [payout({ description: 'Okänd transaktion' })])
      expect(links.size).toBe(0)
      expect(Object.fromEntries(to_book)).toEqual({ 'tx-pay': { salary_run_id: 'run-10', period: '2026-10' } })
      expect(mock.supabase.from).toHaveBeenCalledWith('payment_orders')
      expect(salaryRunHref(to_book.get('tx-pay')!)).toBe('/salary/runs/run-10')
    })

    it('needs the same öre, from the account it was paid from, on a day its debit may land', async () => {
      for (const other of [{ amount: -59695.99 }, { cash_account_id: 'ca-other' }, { cash_account_id: null }, { date: '2026-10-27' }, { date: '2026-10-21' }]) {
        reads([payment])
        expect((await findSalaryRunPayouts(supabase, COMPANY, [payout(other)])).to_book.size).toBe(0)
      }
    })

    it('names the run on one row per payment, the closest day first', async () => {
      reads([payment, { ...payment, id: 'po-2', amount: 20000 }])
      const { to_book } = await findSalaryRunPayouts(supabase, COMPANY, [
        payout({ id: 'late', date: '2026-10-26' }),
        payout({ id: 'near', date: '2026-10-23' }),
        payout({ id: 'colleague', date: '2026-10-23', amount: -20000 }),
      ])
      expect([...to_book.keys()].sort()).toEqual(['colleague', 'near'])
    })

    it('is not the row Att göra tells of as the payment leaving the account twice', async () => {
      paidTwice('near')
      reads([payment])
      const { to_book } = await findSalaryRunPayouts(supabase, COMPANY, [
        payout({ id: 'near', date: '2026-10-23' }),
        payout({ id: 'late', date: '2026-10-26' }),
      ])
      expect([...to_book.keys()]).toEqual(['late'])
    })

    it('keeps a payment the bank feed already linked on its own row', async () => {
      reads([{ ...payment, matched_transaction_id: 'linked' }])
      const { to_book } = await findSalaryRunPayouts(supabase, COMPANY, [payout({ id: 'other' }), payout({ id: 'linked' })])
      expect([...to_book.keys()]).toEqual(['linked'])
    })

    it('reads no payments when no run in the window is paid and unbooked', async () => {
      for (const status of ['draft', 'review', 'approved']) {
        mock.enqueueMany([{ data: [{ ...paidRun, status }] }])
        expect((await findSalaryRunPayouts(supabase, COMPANY, [payout()])).to_book.size).toBe(0)
      }
      expect(mock.supabase.from).not.toHaveBeenCalledWith('payment_orders')
    })

    it("keeps a booked run's link when the payments cannot be read", async () => {
      const september = { ...paidRun, id: 'run-09', period_month: 9 }
      mock.enqueueMany([
        { data: [run, september] },
        { data: [entry] },
        { data: [netLeg] },
        { data: [] },
        { data: [] },
        { data: [{ id: 'ca-1930', ledger_account: '1930' }] },
        { error: { message: 'boom' } }, // payment_orders
      ])
      const { links, to_book } = await findSalaryRunPayouts(supabase, COMPANY, [payout(), payout({ id: 'other', amount: -100 })])
      expect(mock.supabase.from).toHaveBeenCalledWith('payment_orders')
      expect([...links.keys()]).toEqual(['tx-pay'])
      expect(to_book.size).toBe(0)
    })

    it('is offered the link instead once the run is booked', async () => {
      bookedRunReads(mock)
      const { links, to_book } = await findSalaryRunPayouts(supabase, COMPANY, [payout()])
      expect(links.has('tx-pay')).toBe(true)
      expect(to_book.size).toBe(0)
    })
  })

  it('throws on a read error (the caller treats it as no suggestion)', async () => {
    mock.enqueueMany([{ error: { message: 'boom' } }])
    await expect(findSalaryRunPayouts(supabase, COMPANY, [payout()])).rejects.toBeTruthy()
  })
})

describe('salaryPayoutLinkProposal', () => {
  const link = { journal_entry_id: 'je-run', salary_run_id: 'run-10', voucher: 'L12', entry_date: '2026-10-25', period: '2026-10' }

  it('links with gnubok_reconcile_match arguments and never books from the row', () => {
    expect(salaryPayoutLinkProposal({ id: 'tx-pay', cash_account_id: 'ca-1930' }, link)).toMatchObject({
      source: 'ledger_link',
      books_without_review: false,
      link_args: { account_key: 'bank:ca-1930', pairs: [{ external_ids: ['tx-pay'], journal_entry_ids: ['je-run'] }] },
    })
  })

  it('offers nothing for a row with no cash account', () => {
    expect(salaryPayoutLinkProposal({ id: 'tx-pay', cash_account_id: null }, link)).toBeNull()
  })

  it('the missing-run hint names the tool that creates the run', () => {
    expect(SALARY_RUN_MISSING_HINT).toContain('gnubok_create_salary_run')
  })
})

// Bankrader asks a batch of rows at a time: two rows with the same öre on the
// same account in different batches were each given the run's verifikat.
describe('mergeSalaryRunPayouts', () => {
  const hint: SalaryRunPayout = {
    journal_entry_id: 'je-run',
    salary_run_id: 'run-10',
    voucher: 'L12',
    entry_date: '2026-10-25',
    period: '2026-10',
  }
  const rows = new Map([
    ['tx-near', payout({ id: 'tx-near', date: '2026-10-24' })],
    ['tx-far', payout({ id: 'tx-far', date: '2026-10-30' })],
    ['tx-other-account', payout({ id: 'tx-other-account', date: '2026-10-30', cash_account_id: 'ca-1940' })],
    ['tx-tie-b', payout({ id: 'tx-tie-b', date: '2026-10-26' })],
    ['tx-tie-a', payout({ id: 'tx-tie-a', date: '2026-10-24' })],
  ])
  const rowOf = (id: string) => rows.get(id)

  it('keeps the hint on the row closest to the verifikat, whichever batch came first', () => {
    expect(Object.keys(mergeSalaryRunPayouts({ 'tx-far': hint }, { 'tx-near': hint }, rowOf))).toEqual(['tx-near'])
    expect(Object.keys(mergeSalaryRunPayouts({ 'tx-near': hint }, { 'tx-far': hint }, rowOf))).toEqual(['tx-near'])
  })

  it('breaks a tie by id, as one read does', () => {
    expect(Object.keys(mergeSalaryRunPayouts({ 'tx-tie-b': hint }, { 'tx-tie-a': hint }, rowOf))).toEqual(['tx-tie-a'])
  })

  it('keeps a row on another bank account: another leg', () => {
    const merged = mergeSalaryRunPayouts({ 'tx-near': hint }, { 'tx-other-account': hint }, rowOf)
    expect(Object.keys(merged).sort()).toEqual(['tx-near', 'tx-other-account'])
  })

  it('keeps hints for other verifikat, and a row the list no longer holds', () => {
    const other = { ...hint, journal_entry_id: 'je-other' }
    const merged = mergeSalaryRunPayouts({ 'tx-gone': hint, 'tx-far': other }, { 'tx-near': hint }, rowOf)
    expect(Object.keys(merged).sort()).toEqual(['tx-far', 'tx-gone', 'tx-near'])
  })
})
