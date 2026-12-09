import { describe, expect, it, vi, beforeEach } from 'vitest'
import { comparePurchases, isPurchaseAccount, matchesPurchaseSearch, monthSpans, pagePurchases, purchaseOf, type PurchaseEntry, type PurchaseRow } from '../purchase-list'

type Line = [account: string, debit: number, credit: number]

function entry(source_type: string, lines: Line[], over: Partial<PurchaseEntry> = {}): PurchaseEntry {
  return {
    id: 'je-1',
    voucher_series: 'A',
    voucher_number: 12,
    entry_date: '2026-03-14',
    description: 'Köp',
    status: 'posted',
    source_type,
    lines: lines.map(([account_number, debit_amount, credit_amount]) => ({ account_number, debit_amount, credit_amount })),
    ...over,
  }
}

describe('isPurchaseAccount', () => {
  it('takes classes 4-6, 76xx and the 12xx acquisition accounts', () => {
    for (const a of ['4010', '4600', '5410', '6110', '6570', '6991', '7610', '7699', '1220', '1250', '1280']) {
      expect(isPurchaseAccount(a)).toBe(true)
    }
  })

  it('leaves out förändring av lager, salaries, depreciation, the personalstiftelse, accumulated contras and the rest', () => {
    for (const a of ['4960', '4990', '7010', '7510', '7832', '7670', '7960', '1229', '1219', '1259', '1930', '2440', '2641', '3001', '8410', 'abcd', '']) {
      expect(isPurchaseAccount(a)).toBe(false)
    }
  })

  it("reads a company's sub-account by its BAS head", () => {
    expect(isPurchaseAccount('54101')).toBe(true)
    expect(isPurchaseAccount('12291')).toBe(false)
  })
})

describe('purchaseOf', () => {
  it('lists a registered leverantörsfaktura at its total', () => {
    const row = purchaseOf(entry('supplier_invoice_registered', [['5410', 800, 0], ['2641', 200, 0], ['2440', 0, 1000]]))
    expect(row).toMatchObject({ kind: 'supplier_invoice', account: '5410', amount: 1000, otherAccounts: 0, missingUnderlag: false })
  })

  it('does not list the payment of a leverantörsfaktura: it touches no purchase account', () => {
    expect(purchaseOf(entry('supplier_invoice_paid', [['2440', 1000, 0], ['1930', 0, 1000]]))).toBeNull()
    expect(purchaseOf(entry('bank_transaction', [['2440', 1000, 0], ['1930', 0, 1000]]))).toBeNull()
  })

  it('lists a card purchase booked from its bank row at what left the account', () => {
    const row = purchaseOf(entry('bank_transaction', [['6540', 400, 0], ['2641', 100, 0], ['1930', 0, 500]]))
    expect(row).toMatchObject({ kind: 'bank', account: '6540', amount: 500 })
  })

  it('lists a refund or a kreditfaktura as negative', () => {
    expect(purchaseOf(entry('bank_transaction', [['1930', 500, 0], ['6540', 0, 400], ['2641', 0, 100]]))?.amount).toBe(-500)
    expect(purchaseOf(entry('supplier_credit_note', [['2440', 250, 0], ['5410', 0, 200], ['2641', 0, 50]]))).toMatchObject({
      kind: 'supplier_invoice',
      amount: -250,
    })
  })

  it('does not list moving a cost between accounts or into an asset', () => {
    expect(purchaseOf(entry('manual', [['6110', 300, 0], ['5410', 0, 300]]))).toBeNull()
    expect(purchaseOf(entry('manual', [['1220', 10000, 0], ['5410', 0, 10000]]))).toBeNull()
  })

  it('lists a computer or a machine bought as an inventarie', () => {
    expect(purchaseOf(entry('bank_transaction', [['1220', 8000, 0], ['2641', 2000, 0], ['1930', 0, 10000]]))).toMatchObject({
      account: '1220',
      amount: 10000,
    })
  })

  it('does not list depreciation, a sale with a fee taken from it, or lagerförändring', () => {
    expect(purchaseOf(entry('manual', [['7832', 1500, 0], ['1229', 0, 1500]]))).toBeNull()
    expect(purchaseOf(entry('bank_transaction', [['1930', 970, 0], ['6570', 30, 0], ['3001', 0, 1000]]))).toBeNull()
    expect(purchaseOf(entry('manual', [['4960', 2000, 0], ['1460', 0, 2000]]))).toBeNull()
  })

  it('keeps a purchase that carries an öresavrundning', () => {
    const row = purchaseOf(entry('supplier_invoice_registered', [['5410', 100.4, 0], ['2440', 0, 100], ['3740', 0, 0.4]]))
    expect(row?.amount).toBe(100.4)
  })

  it('leaves out the paths that do not book purchases, and anything not posted', () => {
    const lines: Line[] = [['5410', 100, 0], ['1930', 0, 100]]
    for (const source of ['salary_payment', 'accrual', 'year_end', 'storno', 'tax_account', 'invoice_paid', 'webshop_order', 'opening_balance', null]) {
      expect(purchaseOf(entry(source as string, lines))).toBeNull()
    }
    expect(purchaseOf(entry('bank_transaction', lines, { status: 'reversed' }))).toBeNull()
    expect(purchaseOf(entry('bank_transaction', lines, { status: 'draft' }))).toBeNull()
  })

  it('names the kind by the path: utlägg, imported and hand-booked verifikat', () => {
    expect(purchaseOf(entry('expense_claim', [['7699', 450, 0], ['2890', 0, 450]]))?.kind).toBe('expense')
    expect(purchaseOf(entry('import', [['5410', 100, 0], ['1930', 0, 100]]))?.kind).toBe('other')
    expect(purchaseOf(entry('manual', [['5410', 100, 0], ['1930', 0, 100]]))?.kind).toBe('other')
    expect(purchaseOf(entry('correction', [['5410', 100, 0], ['1930', 0, 100]]))?.kind).toBe('other')
  })

  it('names the account carrying the most, counts the others, and reads the name and the underlag', () => {
    const row = purchaseOf(entry('bank_transaction', [['5410', 600, 0], ['6110', 300, 0], ['2641', 225, 0], ['1930', 0, 1125]]), {
      accountNames: new Map([['5410', 'Förbrukningsinventarier']]),
      missingUnderlag: new Set(['je-1']),
    })
    expect(row).toMatchObject({ account: '5410', accountName: 'Förbrukningsinventarier', otherAccounts: 1, amount: 1125, missingUnderlag: true })
  })

  it("counts a ledger the company keeps a cash account on as money, like the Verifikationer list's Belopp", () => {
    const lines: Line[] = [['6540', 80, 0], ['2641', 20, 0], ['1686', 0, 100]]
    expect(purchaseOf(entry('bank_transaction', lines), { moneyAccounts: new Set(['1686']) })?.amount).toBe(100)
  })
})

describe('comparePurchases', () => {
  it('sorts newest first, then by voucher', () => {
    const row = (date: string, n: number) => ({ date, voucherSeries: 'A', voucherNumber: n }) as PurchaseRow
    const sorted = [row('2026-01-02', 1), row('2026-03-01', 5), row('2026-03-01', 7)].sort(comparePurchases)
    expect(sorted.map((r) => r.voucherNumber)).toEqual([7, 5, 1])
  })
})

describe('monthSpans', () => {
  it('splits a calendar year into its twelve months', () => {
    const spans = monthSpans('2026-01-01', '2026-12-31')
    expect(spans).toHaveLength(12)
    expect(spans[0]).toEqual({ start: '2026-01-01', end: '2026-01-31' })
    expect(spans[1]).toEqual({ start: '2026-02-01', end: '2026-02-28' })
    expect(spans[11]).toEqual({ start: '2026-12-01', end: '2026-12-31' })
  })

  it('crosses the turn of the year, keeps a leap day, and starts and ends where the period does', () => {
    const spans = monthSpans('2027-07-15', '2028-03-10')
    expect(spans[0]).toEqual({ start: '2027-07-15', end: '2027-07-31' })
    expect(spans.find((s) => s.start === '2028-01-01')).toEqual({ start: '2028-01-01', end: '2028-01-31' })
    expect(spans.find((s) => s.start === '2028-02-01')).toEqual({ start: '2028-02-01', end: '2028-02-29' })
    expect(spans.at(-1)).toEqual({ start: '2028-03-01', end: '2028-03-10' })
    expect(spans).toHaveLength(9)
  })
})

describe('pagePurchases', () => {
  const row = (id: string, kind: PurchaseRow['kind'], amount: number, description = 'Köp', n = 1) =>
    ({ id, kind, amount, description, account: '5410', accountName: 'Förbrukningsinventarier', voucherSeries: 'A', voucherNumber: n, date: '2026-03-01', otherAccounts: 0, missingUnderlag: false }) as PurchaseRow
  const all = [row('a', 'bank', 100, 'Clas Ohlson', 7), row('b', 'supplier_invoice', 1000, 'Telia', 8), row('c', 'bank', -50, 'Återbetalning Clas Ohlson', 9), row('d', 'expense', 300, 'Tåg', 10)]

  it('narrows to one kind and sums the whole filtered set, not only the page', () => {
    const page = pagePurchases(all, { kind: 'bank', limit: 1 })
    expect(page.rows.map((r) => r.id)).toEqual(['a'])
    expect(page.total).toEqual({ count: 2, amount: 50 })
    expect(page.counts).toEqual({ all: 4, supplier_invoice: 1, bank: 2, expense: 1, other: 0 })
  })

  it('counts the kinds under the search, and pages from the offset', () => {
    const page = pagePurchases(all, { q: 'clas', offset: 1 })
    expect(page.rows.map((r) => r.id)).toEqual(['c'])
    expect(page.total).toEqual({ count: 2, amount: 50 })
    expect(page.counts.all).toBe(2)
    expect(page.counts.supplier_invoice).toBe(0)
  })

  it('keeps a page within the ceiling', () => {
    const many = Array.from({ length: 1200 }, (_, i) => row(`r${i}`, 'bank', 1))
    expect(pagePurchases(many, { limit: 5000 }).rows).toHaveLength(1000)
    expect(pagePurchases(many).rows).toHaveLength(300)
  })

  it('finds a row by description, account name, account number or its verifikat', () => {
    const r = row('x', 'bank', 1, 'Kortköp Adobe', 412)
    expect(matchesPurchaseSearch(r, 'adobe')).toBe(true)
    expect(matchesPurchaseSearch(r, 'förbruknings')).toBe(true)
    expect(matchesPurchaseSearch(r, '541')).toBe(true)
    expect(matchesPurchaseSearch(r, 'a412')).toBe(true)
    expect(matchesPurchaseSearch(r, 'a41')).toBe(false)
    expect(matchesPurchaseSearch(r, '  ')).toBe(true)
  })
})

// ── listPurchases: the reads ──────────────────────────────────────────────

const fetchEntriesWithAccountLines = vi.fn()
const fetchEntryLines = vi.fn()
const listAllMissingUnderlagIds = vi.fn()
const fetchAllRows = vi.fn()

vi.mock('@/lib/bookkeeping/entry-lines', () => ({
  fetchEntriesWithAccountLines: (...a: unknown[]) => fetchEntriesWithAccountLines(...a),
  fetchEntryLines: (...a: unknown[]) => fetchEntryLines(...a),
}))
vi.mock('@/lib/bookkeeping/missing-underlag', () => ({
  listAllMissingUnderlagIds: (...a: unknown[]) => listAllMissingUnderlagIds(...a),
}))
vi.mock('@/lib/supabase/fetch-all', () => ({
  fetchAllRows: (build: (range: { from: number; to: number }) => unknown) => fetchAllRows(build),
}))

const { listPurchases } = await import('../purchase-list')

/** A query builder whose table name answers fetchAllRows. */
function supabaseFor() {
  const from = (table: string) => {
    const chain: Record<string, unknown> = { table }
    for (const m of ['select', 'eq', 'order', 'range', 'in']) chain[m] = () => chain
    return chain
  }
  return { from } as never
}

const PERIOD = { id: 'fp-1', start: '2026-01-01', end: '2026-12-31' }

describe('listPurchases', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    fetchAllRows.mockImplementation(async (build: (r: { from: number; to: number }) => { table: string }) => {
      const { table } = build({ from: 0, to: 999 })
      if (table === 'chart_of_accounts')
        return [
          { account_number: '1930', account_name: 'Företagskonto' },
          { account_number: '2440', account_name: 'Leverantörsskulder' },
          { account_number: '5410', account_name: 'Förbrukningsinventarier' },
          { account_number: '6540', account_name: 'IT-tjänster' },
        ]
      if (table === 'cash_accounts') return [{ ledger_account: '1930' }]
      return []
    })
    listAllMissingUnderlagIds.mockResolvedValue(['je-card'])
  })

  it("reads the period's verifikat on the purchase accounts a month at a time, with all their lines, and lists the purchases newest first", async () => {
    fetchEntriesWithAccountLines.mockResolvedValue([])
    fetchEntriesWithAccountLines.mockResolvedValueOnce([
      entry('supplier_invoice_registered', [['5410', 800, 0], ['2641', 200, 0], ['2440', 0, 1000]], { id: 'je-si', entry_date: '2026-02-01' }),
      entry('bank_transaction', [['6540', 400, 0], ['2641', 100, 0], ['1930', 0, 500]], { id: 'je-card', entry_date: '2026-03-01' }),
      entry('manual', [['6540', 100, 0], ['5410', 0, 100]], { id: 'je-move', entry_date: '2026-04-01' }),
    ])

    const { rows, total, counts } = await listPurchases(supabaseFor(), 'company-1', PERIOD)

    expect(fetchEntriesWithAccountLines).toHaveBeenCalledTimes(12)
    expect(fetchEntriesWithAccountLines).toHaveBeenCalledWith(expect.anything(), 'company-1', {
      start: '2026-01-01',
      end: '2026-01-31',
      accounts: ['5410', '6540'],
      statuses: ['posted'],
      allLines: true,
    })
    expect(fetchEntriesWithAccountLines).toHaveBeenCalledWith(expect.anything(), 'company-1', expect.objectContaining({ start: '2026-12-01', end: '2026-12-31' }))
    expect(total).toEqual({ count: 2, amount: 1500 })
    expect(counts).toMatchObject({ all: 2, bank: 1, supplier_invoice: 1 })
    expect(listAllMissingUnderlagIds).toHaveBeenCalledWith(expect.anything(), 'company-1', { periodId: 'fp-1' })
    expect(rows.map((r) => [r.id, r.amount, r.accountName, r.missingUnderlag])).toEqual([
      ['je-card', 500, 'IT-tjänster', true],
      ['je-si', 1000, 'Förbrukningsinventarier', false],
    ])
    expect(fetchEntryLines).not.toHaveBeenCalled()
  })

  it('reads the paged way when the database has no get_entries_with_account_lines', async () => {
    fetchEntriesWithAccountLines.mockResolvedValue(null)
    fetchEntryLines.mockResolvedValue(
      [['6540', 400, 0], ['2641', 100, 0], ['1930', 0, 500]].map(([account_number, debit_amount, credit_amount]) => ({
        journal_entry_id: 'je-card',
        account_number,
        debit_amount,
        credit_amount,
        journal_entries: { id: 'je-card', voucher_series: 'A', voucher_number: 3, entry_date: '2026-03-01', description: 'Kort', status: 'posted', source_type: 'bank_transaction' },
      })),
    )

    const { rows } = await listPurchases(supabaseFor(), 'company-1', PERIOD)

    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ id: 'je-card', amount: 500, kind: 'bank' })
  })

  it('answers an empty list without reading the ledger when the chart has no purchase account', async () => {
    fetchAllRows.mockResolvedValue([{ account_number: '1930', account_name: 'Företagskonto' }])
    expect(await listPurchases(supabaseFor(), 'company-1', PERIOD)).toEqual({
      rows: [],
      total: { count: 0, amount: 0 },
      counts: { all: 0, supplier_invoice: 0, bank: 0, expense: 0, other: 0 },
    })
    expect(fetchEntriesWithAccountLines).not.toHaveBeenCalled()
  })

  it('fails the list when a read fails, rather than answering it empty', async () => {
    fetchEntriesWithAccountLines.mockRejectedValue(new Error('get_entries_with_account_lines failed: boom'))
    await expect(listPurchases(supabaseFor(), 'company-1', PERIOD)).rejects.toThrow('boom')
  })
})
