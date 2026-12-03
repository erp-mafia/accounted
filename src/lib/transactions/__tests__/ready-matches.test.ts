import { describe, it, expect, vi, beforeEach } from 'vitest'
import type { ToBookBankRow, ToBookSuggestionSources } from '@/lib/bookkeeping/to-book'
import {
  applyReadyMatchChecks,
  CONFIRM_SUGGESTIONS_URL,
  confirmReadyMatches,
  selectReadyMatches,
  type ReadyCounterpartInvoice,
  type ReadyMatch,
  type ReadyMatchAnswer,
  type ReadyMatchChecks,
  type ReadyMatchCounterparts,
  type ReadyVoucherLine,
} from '../ready-matches'
import type { BankLegHolder } from '../voucher-bank-leg'
import { MAX_CONFIRM_SUGGESTION_IDS } from '@/lib/reconciliation/limits'
import { STRONG_MATCH_CONFIDENCE } from '@/lib/reconciliation/match-strength'

const verifyActiveCompany = vi.fn()
vi.mock('@/lib/company/tab-guard', () => ({
  guardStore: {
    get verifyActiveCompany() {
      return verifyActiveCompany
    },
  },
}))

function bankRow(id: string, overrides: Partial<ToBookBankRow> = {}): ToBookBankRow {
  return {
    id,
    date: '2026-11-02',
    description: `Row ${id}`,
    amount: 1250,
    currency: 'SEK',
    cash_account_id: 'cash-1',
    document_id: null,
    journal_entry_id: null,
    is_ignored: false,
    invoice_id: null,
    supplier_invoice_id: null,
    potential_invoice_id: null,
    potential_supplier_invoice_id: null,
    potential_journal_entry_id: null,
    potential_match_confidence: null,
    ...overrides,
  }
}

function invoice(id: string, overrides: Partial<ReadyCounterpartInvoice> = {}): ReadyCounterpartInvoice {
  return { id, number: `10${id.slice(-1)}`, counterparty: 'Customer AB', date: '2026-10-15', remaining: 1250, currency: 'SEK', ...overrides }
}

/**
 * The reads behind the list as the hook builds them: the suggestion a row
 * shows is keyed by row, the counterparts by their own id, and only the
 * counterparts that still take a match are present.
 */
function reads(
  rows: ToBookBankRow[],
  live: {
    invoices?: ReadyCounterpartInvoice[]
    supplierInvoices?: ReadyCounterpartInvoice[]
    vouchers?: Array<{ id: string; voucher: string; date: string }>
    salary?: string[]
  },
): { found: ToBookSuggestionSources; counterparts: ReadyMatchCounterparts } {
  const counterparts: ReadyMatchCounterparts = {
    invoices: new Map((live.invoices ?? []).map((i) => [i.id, i])),
    supplierInvoices: new Map((live.supplierInvoices ?? []).map((i) => [i.id, i])),
    vouchers: new Map((live.vouchers ?? []).map((v) => [v.id, v])),
  }
  const invoices = new Map<string, { number: string | null }>()
  const supplierInvoices = new Map<string, { number: string | null }>()
  const vouchers = new Map<string, { journalEntryId: string; voucher: string }>()
  for (const row of rows) {
    const inv = row.potential_invoice_id ? counterparts.invoices.get(row.potential_invoice_id) : undefined
    if (inv) invoices.set(row.id, { number: inv.number })
    const si = row.potential_supplier_invoice_id ? counterparts.supplierInvoices.get(row.potential_supplier_invoice_id) : undefined
    if (si) supplierInvoices.set(row.id, { number: si.number })
    const je = row.potential_journal_entry_id ? counterparts.vouchers.get(row.potential_journal_entry_id) : undefined
    if (je) vouchers.set(row.id, { journalEntryId: je.id, voucher: je.voucher })
  }
  const salary = new Map((live.salary ?? []).map((id) => [id, { journalEntryId: 'je-salary', period: '2026-10' }]))
  return { found: { invoices, supplierInvoices, vouchers, salary }, counterparts }
}

function select(rows: ToBookBankRow[], live: Parameters<typeof reads>[1]) {
  const { found, counterparts } = reads(rows, live)
  return selectReadyMatches(rows, found, counterparts)
}

describe('selectReadyMatches: which rows qualify', () => {
  it('takes a customer invoice the row pays in full, with what the review shows', () => {
    const rows = [bankRow('tx-1', { potential_invoice_id: 'inv-1' })]
    const { ready, leftOut } = select(rows, { invoices: [invoice('inv-1')] })
    expect(leftOut).toEqual([])
    expect(ready).toEqual([
      {
        transactionId: 'tx-1',
        date: '2026-11-02',
        description: 'Row tx-1',
        amount: 1250,
        currency: 'SEK',
        cashAccountId: 'cash-1',
        kind: 'invoice',
        counterpartId: 'inv-1',
        reference: '101',
        counterparty: 'Customer AB',
        counterpartDate: '2026-10-15',
      },
    ])
  })

  it('takes a supplier invoice an outgoing row pays in full', () => {
    const rows = [bankRow('tx-1', { amount: -980.5, potential_supplier_invoice_id: 'si-1' })]
    const { ready } = select(rows, { supplierInvoices: [invoice('si-1', { remaining: 980.5, counterparty: 'Supplier AB' })] })
    expect(ready.map((m) => [m.kind, m.counterpartId, m.counterparty])).toEqual([['supplier_invoice', 'si-1', 'Supplier AB']])
  })

  it('leaves a part payment, an excess and another currency to the row\'s own dialog', () => {
    const rows = [
      bankRow('tx-short', { amount: 1000, potential_invoice_id: 'inv-1' }),
      bankRow('tx-over', { amount: 1300, potential_invoice_id: 'inv-2' }),
      bankRow('tx-eur', { amount: 1250, currency: 'SEK', potential_invoice_id: 'inv-3' }),
      bankRow('tx-si-short', { amount: -500, potential_supplier_invoice_id: 'si-1' }),
    ]
    const { ready, leftOut } = select(rows, {
      invoices: [invoice('inv-1'), invoice('inv-2'), invoice('inv-3', { currency: 'EUR' })],
      supplierInvoices: [invoice('si-1', { remaining: 980.5 })],
    })
    expect(ready).toEqual([])
    expect(leftOut).toEqual([
      { transactionId: 'tx-short', reason: 'amount_differs' },
      { transactionId: 'tx-over', reason: 'amount_differs' },
      { transactionId: 'tx-eur', reason: 'amount_differs' },
      { transactionId: 'tx-si-short', reason: 'amount_differs' },
    ])
  })

  it('compares the amounts to the öre, not by binary representation', () => {
    const rows = [bankRow('tx-1', { amount: 0.1 + 0.2, potential_invoice_id: 'inv-1' })]
    const { ready } = select(rows, { invoices: [invoice('inv-1', { remaining: 0.3 })] })
    expect(ready.map((m) => m.transactionId)).toEqual(['tx-1'])
  })

  it('takes a verifikat proposal at the single-row matcher\'s bar and leaves a fuzzy one', () => {
    const rows = [
      bankRow('tx-date-range', { potential_journal_entry_id: 'je-1', potential_match_confidence: STRONG_MATCH_CONFIDENCE }),
      bankRow('tx-as-text', { potential_journal_entry_id: 'je-2', potential_match_confidence: '0.95' }),
      bankRow('tx-fuzzy', { potential_journal_entry_id: 'je-3', potential_match_confidence: 0.75 }),
      bankRow('tx-unknown', { potential_journal_entry_id: 'je-4', potential_match_confidence: null }),
    ]
    const { ready, leftOut } = select(rows, {
      vouchers: ['je-1', 'je-2', 'je-3', 'je-4'].map((id, i) => ({ id, voucher: `A-${i + 1}`, date: '2026-11-01' })),
    })
    expect(ready.map((m) => [m.transactionId, m.kind, m.reference, m.counterpartDate])).toEqual([
      ['tx-date-range', 'voucher', 'A-1', '2026-11-01'],
      ['tx-as-text', 'voucher', 'A-2', '2026-11-01'],
    ])
    expect(leftOut).toEqual([
      { transactionId: 'tx-fuzzy', reason: 'weak' },
      { transactionId: 'tx-unknown', reason: 'weak' },
    ])
  })

  it('follows the match the row shows: an invoice before a verifikat, and a salary run is not a ready match', () => {
    const rows = [
      bankRow('tx-both', { potential_invoice_id: 'inv-1', potential_journal_entry_id: 'je-1', potential_match_confidence: 0.95 }),
      bankRow('tx-salary', { amount: -25000, potential_journal_entry_id: 'je-2', potential_match_confidence: 0.95 }),
    ]
    const { ready, leftOut } = select(rows, {
      invoices: [invoice('inv-1')],
      vouchers: [
        { id: 'je-1', voucher: 'A-1', date: '2026-11-01' },
        { id: 'je-2', voucher: 'L-1', date: '2026-10-25' },
      ],
      salary: ['tx-salary'],
    })
    expect(ready.map((m) => [m.transactionId, m.kind])).toEqual([['tx-both', 'invoice']])
    expect(leftOut).toEqual([])
  })

  it('skips a stale pointer: an invoice settled since, a verifikat no longer posted', () => {
    const rows = [
      bankRow('tx-paid', { potential_invoice_id: 'inv-paid' }),
      bankRow('tx-si-paid', { amount: -100, potential_supplier_invoice_id: 'si-paid' }),
      bankRow('tx-reversed', { potential_journal_entry_id: 'je-reversed', potential_match_confidence: 0.95 }),
      bankRow('tx-nothing'),
    ]
    const { ready, leftOut } = select(rows, {})
    expect(ready).toEqual([])
    expect(leftOut).toEqual([
      { transactionId: 'tx-paid', reason: 'stale' },
      { transactionId: 'tx-si-paid', reason: 'stale' },
      { transactionId: 'tx-reversed', reason: 'stale' },
    ])
  })

  it('leaves out both rows when two are proposed the same counterpart', () => {
    const rows = [
      bankRow('tx-1', { potential_invoice_id: 'inv-1' }),
      bankRow('tx-2', { potential_invoice_id: 'inv-1' }),
      bankRow('tx-3', { potential_journal_entry_id: 'je-1', potential_match_confidence: 0.85 }),
      bankRow('tx-4', { potential_journal_entry_id: 'je-1', potential_match_confidence: 0.95 }),
      bankRow('tx-5', { potential_invoice_id: 'inv-2' }),
    ]
    const { ready, leftOut } = select(rows, {
      invoices: [invoice('inv-1'), invoice('inv-2')],
      vouchers: [{ id: 'je-1', voucher: 'A-1', date: '2026-11-01' }],
    })
    expect(ready.map((m) => m.transactionId)).toEqual(['tx-5'])
    expect(leftOut.map((l) => [l.transactionId, l.reason])).toEqual([
      ['tx-1', 'shared'],
      ['tx-2', 'shared'],
      ['tx-3', 'shared'],
      ['tx-4', 'shared'],
    ])
  })

  it('never takes a booked or ignored row, and lists the ready ones newest first', () => {
    const rows = [
      bankRow('tx-old', { date: '2026-09-01', potential_invoice_id: 'inv-1' }),
      bankRow('tx-booked', { journal_entry_id: 'je-x', potential_invoice_id: 'inv-2' }),
      bankRow('tx-ignored', { is_ignored: true, potential_invoice_id: 'inv-3' }),
      bankRow('tx-new', { date: '2026-11-20', potential_invoice_id: 'inv-4' }),
    ]
    const { ready, leftOut } = select(rows, { invoices: ['inv-1', 'inv-2', 'inv-3', 'inv-4'].map((id) => invoice(id)) })
    expect(ready.map((m) => m.transactionId)).toEqual(['tx-new', 'tx-old'])
    expect(leftOut).toEqual([])
  })
})

const CHECKED: ReadyMatchChecks = {
  bankHeldSupplierInvoices: new Set(),
  voucherHolders: new Map(),
  voucherLines: [],
  cashAccounts: [
    { id: 'cash-1', ledger_account: '1930', is_primary: true },
    { id: 'cash-2', ledger_account: '1940', is_primary: false },
  ],
}

/** A verifikat's line on a bank account, signed like the row: debit money in, credit money out. */
function line(journalEntryId: string, accountNumber: string, amount: number): ReadyVoucherLine {
  return {
    journal_entry_id: journalEntryId,
    account_number: accountNumber,
    debit_amount: amount > 0 ? amount : 0,
    credit_amount: amount < 0 ? -amount : 0,
    currency: null,
    amount_in_currency: null,
  }
}

function holder(transactionId: string, amount: number, cashAccountId: string | null = 'cash-1'): BankLegHolder {
  return { transactionId, amount, currency: 'SEK', cashAccountId }
}

describe('applyReadyMatchChecks: the single-row doors\' own questions', () => {
  const selection = (ready: ReadyMatch[]) => ({ ready, leftOut: [] })

  it('keeps a supplier invoice the bank holds no payment for, and leaves out one it holds a payment order for', () => {
    const ready = [match('tx-free', 'supplier_invoice', 'si-free'), match('tx-held', 'supplier_invoice', 'si-held')]
    const result = applyReadyMatchChecks(selection(ready), { ...CHECKED, bankHeldSupplierInvoices: new Set(['si-held']) })
    expect(result.ready.map((m) => m.transactionId)).toEqual(['tx-free'])
    expect(result.leftOut).toEqual([{ transactionId: 'tx-held', reason: 'held_payment' }])
  })

  it('leaves out every supplier invoice when the bank payment check did not run, and keeps the customer invoices', () => {
    const ready = [match('tx-si', 'supplier_invoice'), match('tx-ci', 'invoice')]
    const result = applyReadyMatchChecks(selection(ready), { ...CHECKED, bankHeldSupplierInvoices: null })
    expect(result.ready.map((m) => m.transactionId)).toEqual(['tx-ci'])
    expect(result.leftOut).toEqual([{ transactionId: 'tx-si', reason: 'unchecked' }])
  })

  it('keeps a verifikat whose movement on the row\'s bank account is the row\'s amount and that no other row holds', () => {
    const ready = [match('tx-v', 'voucher', 'je-1')]
    const result = applyReadyMatchChecks(selection(ready), { ...CHECKED, voucherLines: [line('je-1', '1930', 100), line('je-1', '3001', -100)] })
    expect(result.ready.map((m) => m.transactionId)).toEqual(['tx-v'])
    expect(result.leftOut).toEqual([])
  })

  it('leaves out a verifikat another row already holds on this account in this direction (voucher_consumed)', () => {
    const ready = [match('tx-v', 'voucher', 'je-1'), match('tx-w', 'voucher', 'je-2'), match('tx-x', 'voucher', 'je-3')]
    const result = applyReadyMatchChecks(selection(ready), {
      ...CHECKED,
      voucherHolders: new Map([
        ['je-1', [holder('tx-other', 100)]],
        // Held the other way, or on another bank account: room is left.
        ['je-2', [holder('tx-refund', -100)]],
        ['je-3', [holder('tx-elsewhere', 100, 'cash-2')]],
      ]),
      voucherLines: [line('je-1', '1930', 100), line('je-2', '1930', 100), line('je-3', '1930', 100)],
    })
    expect(result.ready.map((m) => m.transactionId)).toEqual(['tx-w', 'tx-x'])
    expect(result.leftOut).toEqual([{ transactionId: 'tx-v', reason: 'voucher_consumed' }])
  })

  it('leaves out a samlingsverifikat whose movement on the account is not the row\'s amount (amount_mismatch)', () => {
    const ready = [match('tx-v', 'voucher', 'je-sum'), match('tx-none', 'voucher', 'je-other-account')]
    const result = applyReadyMatchChecks(selection(ready), {
      ...CHECKED,
      voucherLines: [line('je-sum', '1930', 100), line('je-sum', '1930', 250), line('je-other-account', '1940', 100)],
    })
    expect(result.ready).toEqual([])
    expect(result.leftOut).toEqual([
      { transactionId: 'tx-v', reason: 'amount_mismatch' },
      { transactionId: 'tx-none', reason: 'amount_mismatch' },
    ])
  })

  it('reads a row without a cash account on the primary account, as the confirm does', () => {
    const ready = [{ ...match('tx-v', 'voucher', 'je-1'), cashAccountId: null }]
    const result = applyReadyMatchChecks(selection(ready), {
      ...CHECKED,
      cashAccounts: [
        { id: 'cash-1', ledger_account: '1930', is_primary: false },
        { id: 'cash-2', ledger_account: '1920', is_primary: true },
      ],
      voucherLines: [line('je-1', '1920', 100)],
    })
    expect(result.ready.map((m) => m.transactionId)).toEqual(['tx-v'])
  })

  it('leaves out every verifikat when a read behind the checks failed', () => {
    const ready = [match('tx-v', 'voucher', 'je-1'), match('tx-ci', 'invoice')]
    for (const failed of [{ voucherHolders: null }, { voucherLines: null }, { cashAccounts: null }]) {
      const result = applyReadyMatchChecks(selection(ready), { ...CHECKED, voucherLines: [line('je-1', '1930', 100)], ...failed })
      expect(result.ready.map((m) => m.transactionId)).toEqual(['tx-ci'])
      expect(result.leftOut).toEqual([{ transactionId: 'tx-v', reason: 'unchecked' }])
    }
  })

  it('keeps what the selection left out, with its reasons', () => {
    const result = applyReadyMatchChecks(
      { ready: [match('tx-ci', 'invoice')], leftOut: [{ transactionId: 'tx-old', reason: 'stale' }] },
      CHECKED,
    )
    expect(result.leftOut).toEqual([{ transactionId: 'tx-old', reason: 'stale' }])
  })
})

function match(transactionId: string, kind: ReadyMatch['kind'], counterpartId = `cp-${transactionId}`): ReadyMatch {
  return {
    transactionId,
    date: '2026-11-02',
    description: transactionId,
    amount: kind === 'supplier_invoice' ? -100 : 100,
    currency: 'SEK',
    cashAccountId: 'cash-1',
    kind,
    counterpartId,
    reference: null,
    counterparty: null,
    counterpartDate: null,
  }
}

const ok = (body: unknown = { success: true }): ReadyMatchAnswer => ({ ok: true, status: 200, body })
const refusedWith = (status: number, code: string): ReadyMatchAnswer => ({
  ok: false,
  status,
  body: { error: { code, message: `refused ${code}` } },
})
const describeAnswer = (answer: ReadyMatchAnswer) => `said: ${(answer.body as { error?: { code?: string } })?.error?.code ?? answer.status}`

describe('confirmReadyMatches: the single-row doors', () => {
  beforeEach(() => {
    vi.clearAllMocks()
  })

  it('links the verifikat proposals through the bulk confirm route and books each invoice through its match route', async () => {
    const post = vi.fn(async (url: string, body: Record<string, unknown>) =>
      url === CONFIRM_SUGGESTIONS_URL
        ? ok({ data: { confirmed: body.transaction_ids, rejected: [], skipped: [] } })
        : ok(),
    )
    const matches = [match('tx-v1', 'voucher'), match('tx-i1', 'invoice'), match('tx-v2', 'voucher'), match('tx-s1', 'supplier_invoice')]

    const run = await confirmReadyMatches(matches, post, describeAnswer)

    expect(post.mock.calls).toEqual([
      [
        CONFIRM_SUGGESTIONS_URL,
        {
          transaction_ids: ['tx-v1', 'tx-v2'],
          action: 'confirm',
          // The verifikat each row was reviewed with: one the matcher rewrote since is skipped.
          expected_journal_entry_ids: { 'tx-v1': 'cp-tx-v1', 'tx-v2': 'cp-tx-v2' },
        },
      ],
      ['/api/transactions/tx-i1/match-invoice', { invoice_id: 'cp-tx-i1' }],
      ['/api/transactions/tx-s1/match-supplier-invoice', { supplier_invoice_id: 'cp-tx-s1' }],
    ])
    expect(run).toEqual({
      stopped: false,
      outcomes: matches.map((m) => ({ transactionId: m.transactionId, status: 'matched' })),
    })
  })

  it('sends the verifikat proposals in parts the confirm route takes', async () => {
    const vouchers = Array.from({ length: MAX_CONFIRM_SUGGESTION_IDS + 3 }, (_, i) => match(`tx-${i}`, 'voucher'))
    const post = vi.fn(async (_url: string, body: Record<string, unknown>) =>
      ok({ data: { confirmed: body.transaction_ids, skipped: [] } }),
    )

    const run = await confirmReadyMatches(vouchers, post, describeAnswer)

    expect(post).toHaveBeenCalledTimes(2)
    expect((post.mock.calls[0][1].transaction_ids as string[]).length).toBe(MAX_CONFIRM_SUGGESTION_IDS)
    expect((post.mock.calls[1][1].transaction_ids as string[]).length).toBe(3)
    expect(run.outcomes.every((o) => o.status === 'matched')).toBe(true)
  })

  it('reports a pair that went stale with the reason its route gave, and goes on', async () => {
    const post = vi.fn(async (url: string) => {
      if (url === CONFIRM_SUGGESTIONS_URL) {
        return ok({
          data: {
            confirmed: ['tx-v1'],
            skipped: [{ transaction_id: 'tx-v2', reason: 'voucher_consumed' }],
          },
        })
      }
      if (url.includes('tx-i1')) return refusedWith(409, 'MATCH_INVOICE_ALREADY_PAID')
      return ok()
    })
    const matches = [match('tx-v1', 'voucher'), match('tx-v2', 'voucher'), match('tx-i1', 'invoice'), match('tx-i2', 'invoice')]

    const run = await confirmReadyMatches(matches, post, describeAnswer)

    expect(run.stopped).toBe(false)
    expect(run.outcomes).toEqual([
      { transactionId: 'tx-v1', status: 'matched' },
      { transactionId: 'tx-v2', status: 'skipped', reason: 'voucher_consumed', message: null },
      { transactionId: 'tx-i1', status: 'skipped', reason: 'MATCH_INVOICE_ALREADY_PAID', message: 'said: MATCH_INVOICE_ALREADY_PAID' },
      { transactionId: 'tx-i2', status: 'matched' },
    ])
  })

  it('stops at a company switch: the rows after it are not sent, and the tab guard is asked to check', async () => {
    const post = vi
      .fn<(url: string, body: Record<string, unknown>) => Promise<ReadyMatchAnswer>>()
      .mockResolvedValueOnce(ok())
      .mockResolvedValueOnce(refusedWith(409, 'ACTIVE_COMPANY_CHANGED'))
    const matches = [match('tx-1', 'invoice'), match('tx-2', 'invoice'), match('tx-3', 'supplier_invoice')]

    const run = await confirmReadyMatches(matches, post, describeAnswer)

    expect(post).toHaveBeenCalledTimes(2)
    expect(run).toEqual({
      stopped: true,
      outcomes: [
        { transactionId: 'tx-1', status: 'matched' },
        { transactionId: 'tx-2', status: 'not_sent' },
        { transactionId: 'tx-3', status: 'not_sent' },
      ],
    })
    expect(verifyActiveCompany).toHaveBeenCalledTimes(1)
  })

  it('stops when the confirm route stopped part-way at a switch: the rows it did not reach are not sent', async () => {
    const post = vi.fn(async () =>
      ok({ data: { confirmed: ['tx-v1'], skipped: [], stopped: 'ACTIVE_COMPANY_CHANGED' } }),
    )
    const matches = [match('tx-v1', 'voucher'), match('tx-v2', 'voucher'), match('tx-i', 'invoice')]

    const run = await confirmReadyMatches(matches, post, describeAnswer)

    // The invoice row is never sent: it would be refused the same way.
    expect(post).toHaveBeenCalledTimes(1)
    expect(run).toEqual({
      stopped: true,
      outcomes: [
        { transactionId: 'tx-v1', status: 'matched' },
        { transactionId: 'tx-v2', status: 'not_sent' },
        { transactionId: 'tx-i', status: 'not_sent' },
      ],
    })
    expect(verifyActiveCompany).toHaveBeenCalledTimes(1)
  })

  it('stops before any invoice when the confirm route itself answers the switch', async () => {
    const post = vi.fn(async () => refusedWith(409, 'ACTIVE_COMPANY_CHANGED'))
    const run = await confirmReadyMatches([match('tx-v', 'voucher'), match('tx-i', 'invoice')], post, describeAnswer)
    expect(post).toHaveBeenCalledTimes(1)
    expect(run.outcomes.map((o) => o.status)).toEqual(['not_sent', 'not_sent'])
  })

  it('skips the rows of a request that failed, without throwing, and goes on', async () => {
    const post = vi
      .fn<(url: string, body: Record<string, unknown>) => Promise<ReadyMatchAnswer>>()
      .mockResolvedValueOnce({ ok: false, status: 500, body: null })
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce(ok())
    const matches = [match('tx-v', 'voucher'), match('tx-i1', 'invoice'), match('tx-i2', 'invoice')]

    const run = await confirmReadyMatches(matches, post, describeAnswer)

    expect(run.outcomes).toEqual([
      { transactionId: 'tx-v', status: 'skipped', reason: null, message: 'said: 500' },
      { transactionId: 'tx-i1', status: 'skipped', reason: null, message: null },
      { transactionId: 'tx-i2', status: 'matched' },
    ])
  })
})
