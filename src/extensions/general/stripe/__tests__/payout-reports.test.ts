import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import StripeClient from 'stripe'
import type Stripe from 'stripe'
import type { SupabaseClient } from '@supabase/supabase-js'

vi.mock('@/lib/core/documents/document-service', () => ({ deleteDocument: vi.fn(), uploadDocument: vi.fn() }))
vi.mock('@/lib/entitlements/has-capability', () => ({ hasCapability: vi.fn() }))
vi.mock('@/lib/transactions/inbox-underlag', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/transactions/inbox-underlag')>()
  return { ...actual, propagateUnderlagForBookedTransaction: vi.fn() }
})
// The PDF itself is payout-report.test.ts's.
vi.mock('@/lib/webshop-orders/payout-report-underlag', () => ({ renderPayoutReportPdf: vi.fn() }))

import { deleteDocument, uploadDocument } from '@/lib/core/documents/document-service'
import { hasCapability } from '@/lib/entitlements/has-capability'
import { propagateUnderlagForBookedTransaction } from '@/lib/transactions/inbox-underlag'
import { createLogger } from '@/lib/logger'
import { renderPayoutReportPdf } from '@/lib/webshop-orders/payout-report-underlag'
import { createRowsMockSupabase } from '@/tests/helpers'
import { archiveStripePayoutReports } from '../lib/payout-reports'

type Row = Record<string, unknown>

// 2026-12-08T11:00:00Z
const CREATED = 1_796_727_600
const recently = () => new Date(Date.now() - 86_400_000).toISOString()

const CONNECTION = {
  id: 'conn-1',
  company_id: 'company-1',
  user_id: 'user-1',
  stripe_account_id: 'acct_1',
  display_name: 'Butiken',
  status: 'active',
  transaction_sync_enabled: true,
}

/** The feed's row of payout `n`. */
function payoutRow(n: number, overrides: Row = {}): Row {
  return {
    id: `row-${n}`,
    company_id: 'company-1',
    import_source: 'stripe',
    transaction_method: 'transfer',
    external_id: `stripe_acct_1_txn_po_${n}`,
    date: '2026-12-08',
    amount: -491,
    currency: 'SEK',
    reconciliation_method: null,
    is_ignored: false,
    document_id: null,
    journal_entry_id: null,
    created_at: recently(),
    ...overrides,
  }
}

function payout(n: number, overrides: Partial<Stripe.Payout> = {}): Stripe.Payout {
  return {
    id: `po_${n}`,
    amount: 49_100,
    currency: 'sek',
    created: CREATED,
    arrival_date: CREATED + 86_400,
    automatic: true,
    reconciliation_status: 'completed',
    status: 'paid',
    balance_transaction: `txn_po_${n}`,
    ...overrides,
  } as Stripe.Payout
}

const payoutsList = vi.fn()
const balanceTransactionsList = vi.fn()
const stripe = {
  payouts: { list: payoutsList },
  balanceTransactions: { list: balanceTransactionsList },
} as unknown as Pick<Stripe, 'payouts' | 'balanceTransactions'>

const log = createLogger('test')
const warn = vi.spyOn(log, 'warn')
const error = vi.spyOn(log, 'error')

/** Runs the pass over the given rows; the writes it made to them, each with its filters. */
async function run(rows: Row[], tables: Record<string, Row[]> = {}, deadlineMs = Date.now() + 60_000): Promise<unknown[][][]> {
  const { supabase, calls } = createRowsMockSupabase(
    {
      stripe_connections: [CONNECTION],
      transactions: rows,
      transaction_voucher_links: [],
      document_attachments: [],
      journal_entries: [entry('je-1')],
      company_settings: [{ company_id: 'company-1', company_name: 'Testbolaget AB', org_number: '556000-0000' }],
      ...tables,
    },
    [],
    { answerWrite: () => pinAnswer },
  )
  await archiveStripePayoutReports(supabase as unknown as SupabaseClient, stripe, deadlineMs, log)
  const onRows = calls.filter((call) => call.table === 'transactions').map(({ method, args }) => [method, ...args])
  return onRows.flatMap(([method], i) =>
    method === 'update' ? [onRows.slice(i, onRows.findIndex((call, j) => j > i && call[0] === 'select'))] : [],
  )
}

/** What the database answers a pin with: no row when the row holds a document by then. */
let pinAnswer: { data: Row[] | null; error?: { message: string } }

/** A posted verifikat in an open period. */
function entry(id: string, overrides: Row = {}): Row {
  return { id, company_id: 'company-1', status: 'posted', fiscal_period: { is_closed: false, locked_at: null }, ...overrides }
}

function pin(rowId: string): unknown[][] {
  return [
    ['update', { document_id: 'doc-1' }],
    ['eq', 'id', rowId],
    ['eq', 'company_id', 'company-1'],
    ['is', 'document_id', null],
  ]
}

beforeEach(() => {
  vi.clearAllMocks()
  pinAnswer = { data: [{ id: 'row-1' }] }
  vi.mocked(hasCapability).mockResolvedValue(true)
  vi.mocked(uploadDocument).mockResolvedValue({ id: 'doc-1' } as Awaited<ReturnType<typeof uploadDocument>>)
  vi.mocked(renderPayoutReportPdf).mockResolvedValue(new ArrayBuffer(8))
  payoutsList.mockResolvedValue({ data: [payout(1)], has_more: false })
  // Each payout's own balance transaction and one charge.
  balanceTransactionsList.mockImplementation(async (params: { payout: string }) => ({
    data: [
      { id: `txn_${params.payout}`, type: 'payout', amount: -49_100, fee: 0, currency: 'sek', created: CREATED },
      { id: 'txn_1', type: 'charge', amount: 50_000, fee: 900, currency: 'sek', created: CREATED - 86_400 },
    ],
    has_more: false,
  }))
})

afterEach(() => {
  vi.useRealTimers()
})

describe('archiveStripePayoutReports', () => {
  it('archives the payout\'s report and pins it to the payout\'s row', async () => {
    const pins = await run([payoutRow(1)])

    expect(balanceTransactionsList).toHaveBeenCalledWith(
      expect.objectContaining({ payout: 'po_1', expand: ['data.source'] }),
      expect.objectContaining({ stripeAccount: 'acct_1' }),
    )
    expect(uploadDocument).toHaveBeenCalledTimes(1)
    expect(vi.mocked(uploadDocument).mock.calls[0].slice(1)).toEqual([
      'user-1',
      'company-1',
      { name: 'Stripe-utbetalning_2026-12-08_po_1.pdf', buffer: expect.any(ArrayBuffer), type: 'application/pdf' },
      { upload_source: 'system', extractionOwner: 'none' },
    ])
    expect(pins).toEqual([pin('row-1')])
    expect(renderPayoutReportPdf).toHaveBeenCalledWith(
      expect.objectContaining({ model: expect.objectContaining({ net: 491, count: 1, accountLabel: 'Butiken' }) }),
    )
  })

  it('also archives the report of a row that was booked first', async () => {
    expect(await run([payoutRow(1, { journal_entry_id: 'je-1' })])).toEqual([pin('row-1')])
  })

  it('reads every page of the payout\'s transactions', async () => {
    balanceTransactionsList
      .mockResolvedValueOnce({
        data: [{ id: 'txn_1', type: 'charge', amount: 30_000, fee: 500, currency: 'sek', created: CREATED }],
        has_more: true,
      })
      .mockResolvedValueOnce({
        data: [{ id: 'txn_2', type: 'charge', amount: 20_000, fee: 400, currency: 'sek', created: CREATED }],
        has_more: false,
      })

    await run([payoutRow(1)])

    expect(balanceTransactionsList.mock.calls[1][0]).toMatchObject({ payout: 'po_1', starting_after: 'txn_1' })
    expect(uploadDocument).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['the company made itself', { automatic: false, reconciliation_status: 'not_applicable' }],
    ['Stripe has not reconciled yet', { reconciliation_status: 'in_progress' }],
    ['still on its way to the bank', { status: 'in_transit' }],
    ['that failed', { status: 'failed' }],
    ['that was cancelled', { status: 'canceled' }],
    ['in a currency not stated in hundredths', { currency: 'jpy' }],
  ] as Array<[string, Partial<Stripe.Payout>]>)('leaves a payout %s without a report', async (_name, overrides) => {
    payoutsList.mockResolvedValue({ data: [payout(1, overrides)], has_more: false })
    await run([payoutRow(1)])
    expect(balanceTransactionsList).not.toHaveBeenCalled()
    expect(uploadDocument).not.toHaveBeenCalled()
  })

  it.each([
    ['holds a document', { document_id: 'doc-0' }],
    ['is ignored', { is_ignored: true }],
    ['is no payout', { transaction_method: 'card' }],
    ['is another Stripe account\'s', { external_id: 'stripe_acct_2_txn_po_1' }],
    ['is another company\'s', { company_id: 'company-2' }],
    ['came in more than 30 days ago', { created_at: new Date(Date.now() - 31 * 86_400_000).toISOString() }],
  ] as Array<[string, Row]>)('asks Stripe nothing for a row that %s', async (_name, overrides) => {
    await run([payoutRow(1, overrides)])
    expect(payoutsList).not.toHaveBeenCalled()
    expect(uploadDocument).not.toHaveBeenCalled()
  })

  it('leaves a verifikat that already has underlag alone, also one the row is linked to', async () => {
    const documented = {
      document_attachments: [{ id: 'doc-0', company_id: 'company-1', journal_entry_id: 'je-1', file_name: 'kvitto.pdf' }],
    }

    await run([payoutRow(1, { journal_entry_id: 'je-1' })], documented)
    await run([payoutRow(1)], {
      ...documented,
      transaction_voucher_links: [{ company_id: 'company-1', transaction_id: 'row-1', journal_entry_id: 'je-1' }],
    })

    expect(payoutsList).not.toHaveBeenCalled()
  })

  it('archives a second payout\'s report though the verifikat holds the first one\'s', async () => {
    const pins = await run([payoutRow(1, { journal_entry_id: 'je-1' })], {
      document_attachments: [
        { id: 'doc-0', company_id: 'company-1', journal_entry_id: 'je-1', file_name: 'Stripe-utbetalning_2026-12-08_po_0.pdf' },
      ],
    })
    expect(pins).toEqual([pin('row-1')])
  })

  it.each([
    ['in a locked period', { fiscal_period: { is_closed: false, locked_at: '2026-12-09' } }],
    ['in a closed period', { fiscal_period: { is_closed: true, locked_at: null } }],
    ['that is reversed', { status: 'reversed' }],
  ] as Array<[string, Row]>)('leaves a verifikat %s alone', async (_name, overrides) => {
    await run([payoutRow(1, { journal_entry_id: 'je-1' })], { journal_entries: [entry('je-1', overrides)] })
    expect(payoutsList).not.toHaveBeenCalled()
  })

  it('never brings back a report that a person took off its row', async () => {
    await run([payoutRow(1)], {
      document_attachments: [
        { id: 'doc-0', company_id: 'company-1', journal_entry_id: null, file_name: 'Stripe-utbetalning_2026-12-08_po_1.pdf' },
      ],
    })
    expect(balanceTransactionsList).not.toHaveBeenCalled()
    expect(uploadDocument).not.toHaveBeenCalled()
  })

  it('archives no report that does not add up to the payout', async () => {
    payoutsList.mockResolvedValue({ data: [payout(1, { amount: 12_300 })], has_more: false })
    await run([payoutRow(1)])
    expect(uploadDocument).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledTimes(1)
  })

  it('goes on to the next payout when one fails', async () => {
    payoutsList.mockResolvedValue({ data: [payout(1), payout(2)], has_more: false })
    balanceTransactionsList.mockRejectedValueOnce(new Error('stripe boom'))

    const pins = await run([payoutRow(1), payoutRow(2)])

    expect(error).toHaveBeenCalledWith(
      'stripe payout report could not be archived',
      expect.any(Error),
      expect.objectContaining({ payoutId: 'po_1' }),
    )
    expect(vi.mocked(uploadDocument).mock.calls.map((call) => call[3].name)).toEqual(['Stripe-utbetalning_2026-12-08_po_2.pdf'])
    expect(pins).toEqual([pin('row-2')])
  })

  it('asks Stripe nothing for a company without the capability', async () => {
    vi.mocked(hasCapability).mockResolvedValue(false)
    await run([payoutRow(1)])
    expect(payoutsList).not.toHaveBeenCalled()
  })

  it('reads only connections that are active and synced at night', async () => {
    await run([payoutRow(1)], { stripe_connections: [{ ...CONNECTION, transaction_sync_enabled: false }] })
    await run([payoutRow(1)], { stripe_connections: [{ ...CONNECTION, status: 'revoked' }] })
    expect(payoutsList).not.toHaveBeenCalled()
  })

  it('leaves a row that got a document of its own meanwhile', async () => {
    pinAnswer = { data: [] }
    await run([payoutRow(1)])
    expect(uploadDocument).toHaveBeenCalledTimes(1)
    expect(deleteDocument).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
  })

  it('takes a report it could not pin out of the archive again, so that the next night tries it', async () => {
    pinAnswer = { data: null, error: { message: 'db boom' } }
    await run([payoutRow(1)])
    expect(vi.mocked(deleteDocument).mock.calls.map((call) => call.slice(1))).toEqual([['company-1', 'doc-1']])
    expect(error).toHaveBeenCalledTimes(1)
  })

  /** A payout whose transactions take `seconds` a page, `pages` pages of them: its report needs them all. */
  function slowPayout(n: number, pages: number, seconds: number) {
    const txns = Array.from({ length: pages }, (_, i) => ({
      id: `txn_${n}_${i}`, type: 'charge', amount: 49_100 / pages, fee: 0, currency: 'sek', created: CREATED,
    }))
    return (startingAfter: string | undefined) => {
      vi.setSystemTime(Date.now() + seconds * 1000)
      const at = startingAfter ? txns.findIndex((txn) => txn.id === startingAfter) + 1 : 0
      return { data: txns.slice(at, at + 1), has_more: at + 1 < pages }
    }
  }
  function answerPerPayout(answers: Record<string, ReturnType<typeof slowPayout>>) {
    balanceTransactionsList.mockImplementation(async (params: { payout: string; starting_after?: string }) =>
      answers[params.payout](params.starting_after))
  }
  const readsOf = (payoutId: string) =>
    balanceTransactionsList.mock.calls.filter(([params]) => params.payout === payoutId).map(([params]) => params.starting_after)

  it('finishes a payout that needs longer than its share after the others, from where it stopped', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    payoutsList.mockResolvedValue({ data: [payout(1), payout(2)], has_more: false })
    answerPerPayout({ po_1: slowPayout(1, 4, 6), po_2: slowPayout(2, 1, 1) })

    const pins = await run([payoutRow(1), payoutRow(2)])

    expect(pins).toEqual([pin('row-2'), pin('row-1')])
    expect(readsOf('po_1')).toEqual([undefined, 'txn_1_0', 'txn_1_1', 'txn_1_2'])
    // The share, what is left of it, and then no page the whole run.
    expect(balanceTransactionsList.mock.calls.filter(([params]) => params.payout === 'po_1').map(([, bounds]) => bounds.timeout))
      .toEqual([10_000, 4_000, 20_000, 20_000])
    expect(warn).not.toHaveBeenCalled()
    expect(error).not.toHaveBeenCalled()
  })

  it('gives every connection its turn before a payout that needs longer, and keeps that one to its own company', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    payoutsList.mockResolvedValue({ data: [payout(1), payout(2)], has_more: false })
    answerPerPayout({ po_1: slowPayout(1, 4, 6), po_2: slowPayout(2, 1, 1) })

    await run([payoutRow(1), payoutRow(2, { company_id: 'company-2', external_id: 'stripe_acct_2_txn_po_2' })], {
      stripe_connections: [CONNECTION, { ...CONNECTION, id: 'conn-2', company_id: 'company-2', user_id: 'user-2', stripe_account_id: 'acct_2' }],
    })

    expect(vi.mocked(uploadDocument).mock.calls.map(([, userId, companyId, file]) => [userId, companyId, file.name])).toEqual([
      ['user-2', 'company-2', 'Stripe-utbetalning_2026-12-08_po_2.pdf'],
      ['user-1', 'company-1', 'Stripe-utbetalning_2026-12-08_po_1.pdf'],
    ])
    expect(balanceTransactionsList.mock.calls.at(-1)).toMatchObject([{ payout: 'po_1' }, { stripeAccount: 'acct_1' }])
  })

  it('goes on to the next waiting payout when Stripe refuses one', async () => {
    // Of two waiting, the first goes first on this day.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date('2026-12-21T03:30:00Z') })
    payoutsList.mockResolvedValue({ data: [payout(1), payout(2)], has_more: false })
    const first = slowPayout(1, 4, 6)
    answerPerPayout({
      po_1: (startingAfter) => {
        if (startingAfter === 'txn_1_1') throw new Error('stripe boom')
        return first(startingAfter)
      },
      po_2: slowPayout(2, 4, 6),
    })

    expect(await run([payoutRow(1), payoutRow(2)])).toEqual([pin('row-2')])
    expect(error).toHaveBeenCalledExactlyOnceWith(
      'stripe payout report could not be archived', expect.any(Error), expect.objectContaining({ payoutId: 'po_1' }),
    )
  })

  it('leaves a payout too large for a whole run without a report, and lets another go first the next night', async () => {
    payoutsList.mockResolvedValue({ data: [payout(1), payout(2)], has_more: false })
    const night = async (date: string) => {
      vi.useFakeTimers({ toFake: ['Date'], now: new Date(`${date}T03:30:00Z`) })
      answerPerPayout({ po_1: slowPayout(1, 1000, 3), po_2: slowPayout(2, 4, 4) })
      const deadlineMs = Date.now() + 60_000
      const pins = await run([payoutRow(1), payoutRow(2)], {}, deadlineMs)
      // The page being read at the deadline is the last one asked for (here it takes its whole three seconds).
      expect(Date.now()).toBeLessThan(deadlineMs + 3_000)
      return pins
    }

    const nights = [await night('2026-12-20'), await night('2026-12-21')]

    expect(nights.filter((pins) => pins.length > 0)).toEqual([[pin('row-2')]])
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('could not be listed in time'), expect.objectContaining({ payoutId: 'po_1' }))
    expect(error).not.toHaveBeenCalled()
  })

  it('goes on after the Stripe client itself ended a page for lack of time', async () => {
    // The real client against a server that answers the second page too late the first time it is asked.
    const asked: Array<string | null> = []
    const server = createServer((request, response) => {
      const after = new URL(request.url!, 'http://stripe').searchParams.get('starting_after')
      const late = after !== null && !asked.includes(after)
      asked.push(after)
      const page = after === null
        ? { data: [{ id: 'txn_1', type: 'charge', amount: 30_000, fee: 500, currency: 'sek', created: CREATED }], has_more: true }
        : { data: [{ id: 'txn_2', type: 'charge', amount: 20_000, fee: 400, currency: 'sek', created: CREATED }], has_more: false }
      // The first page leaves 100 ms of the payout's ten seconds.
      if (after === null) vi.setSystemTime(Date.now() + 9_900)
      setTimeout(() => {
        response.setHeader('content-type', 'application/json')
        response.end(JSON.stringify({ object: 'list', ...page }))
      }, late ? 1_000 : 0)
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    vi.useFakeTimers({ toFake: ['Date'] })
    const client = new StripeClient('sk_test_local', {
      host: '127.0.0.1', port: (server.address() as AddressInfo).port, protocol: 'http', telemetry: false,
    })
    balanceTransactionsList.mockImplementation((...args: Parameters<Stripe['balanceTransactions']['list']>) =>
      client.balanceTransactions.list(...args))
    try {
      expect(await run([payoutRow(1)])).toEqual([pin('row-1')])
    } finally {
      server.closeAllConnections()
      server.close()
    }
    expect(asked).toEqual([null, 'txn_1', 'txn_1'])
    expect(error).not.toHaveBeenCalled()
  })

  it('gives a slow answer from Stripe no longer than the payout has', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    await run([payoutRow(1)])
    expect(balanceTransactionsList.mock.calls[0][1]).toEqual({ stripeAccount: 'acct_1', timeout: 10_000, maxNetworkRetries: 0 })
  })

  it('stops at the deadline', async () => {
    await run([payoutRow(1)], {}, Date.now() - 1)
    expect(payoutsList).not.toHaveBeenCalled()
  })

  it('never throws: a failing connection is logged', async () => {
    payoutsList.mockRejectedValue(new Error('stripe boom'))
    await run([payoutRow(1)])
    expect(error).toHaveBeenCalledWith('stripe payout reports failed for connection', expect.any(Error), {
      connectionId: 'conn-1',
      companyId: 'company-1',
    })
  })
})

describe('a report that waits for its verifikat', () => {
  /** A row whose report is archived, linked to je-1 by the bank matcher. */
  const reported = (n: number, overrides: Row = {}) =>
    payoutRow(n, { document_id: `doc-${n}`, journal_entry_id: 'je-1', reconciliation_method: 'auto_exact', ...overrides })
  const report = (n: number, overrides: Row = {}) => ({
    id: `doc-${n}`,
    company_id: 'company-1',
    upload_source: 'system',
    is_current_version: true,
    journal_entry_id: null,
    file_name: `Stripe-utbetalning_2026-12-08_po_${n}.pdf`,
    ...overrides,
  })

  it('goes onto the verifikat the matcher linked the row to', async () => {
    await run([reported(1)], { document_attachments: [report(1)] })
    expect(vi.mocked(propagateUnderlagForBookedTransaction).mock.calls.map((call) => call.slice(1))).toEqual([
      ['company-1', 'row-1', 'je-1'],
    ])
  })

  it('waits for the next night when the time is up', async () => {
    vi.useFakeTimers({ toFake: ['Date'] })
    payoutsList.mockImplementation(async () => {
      vi.setSystemTime(Date.now() + 61_000)
      return { data: [], has_more: false }
    })
    await run([reported(1), payoutRow(2, { amount: -492 })], { document_attachments: [report(1)] })
    expect(payoutsList).toHaveBeenCalledTimes(1)
    expect(propagateUnderlagForBookedTransaction).not.toHaveBeenCalled()
  })

  it('goes onto the verifikat a bulk booking linked the row to', async () => {
    await run([reported(1, { journal_entry_id: null, reconciliation_method: null })], {
      document_attachments: [report(1)],
      transaction_voucher_links: [{ company_id: 'company-1', transaction_id: 'row-1', journal_entry_id: 'je-1' }],
    })
    expect(vi.mocked(propagateUnderlagForBookedTransaction).mock.calls.map((call) => call[3])).toEqual(['je-1'])
  })

  const other = (overrides: Row = {}) => payoutRow(2, { document_id: 'doc-9', date: '2026-12-10', ...overrides })

  it('stays on the row when the matcher could have taken another payout for it', async () => {
    await run([reported(1), other()], { document_attachments: [report(1)] })
    expect(propagateUnderlagForBookedTransaction).not.toHaveBeenCalled()
  })

  it.each([
    ['of another amount', reported(1), other({ amount: -492 })],
    ['in another currency', reported(1), other({ currency: 'EUR' })],
    ['weeks away', reported(1), other({ date: '2026-12-23' })],
    ['that is the same, when the verifikat was booked from the row', reported(1, { reconciliation_method: null }), other()],
  ])('goes onto the verifikat past a payout %s', async (_name, row, next) => {
    await run([row, next], { document_attachments: [report(1)] })
    expect(propagateUnderlagForBookedTransaction).toHaveBeenCalledTimes(1)
  })

  it.each([
    ['is not booked', reported(1, { journal_entry_id: null }), {}],
    ['is on a verifikat with underlag of its own', reported(1), {
      document_attachments: [report(1), report(7, { journal_entry_id: 'je-1', file_name: 'kvitto.pdf', upload_source: 'file_upload' })],
    }],
    ['is on a verifikat in a locked period', reported(1), {
      journal_entries: [entry('je-1', { fiscal_period: { is_closed: false, locked_at: '2026-12-09' } })],
    }],
    ['is on a reversed verifikat', reported(1), { journal_entries: [entry('je-1', { status: 'reversed' })] }],
    ['is on a verifikat that holds the report', reported(1), { document_attachments: [report(1, { journal_entry_id: 'je-1' })] }],
  ] as Array<[string, Row, Record<string, Row[]>]>)('is left where it is when the row %s', async (_name, row, tables) => {
    await run([row], { document_attachments: [report(1)], ...tables })
    expect(propagateUnderlagForBookedTransaction).not.toHaveBeenCalled()
  })
})
