/**
 * Hem's blocks rendered with the figures they read: each block says the same
 * as the page it leads to, a block that is off is never read, and a failed
 * read is said in its block instead of standing as a zero.
 */
import { createElement, Fragment } from 'react'
import { renderToReadableStream } from 'react-dom/server.browser'
import { createTranslator } from 'next-intl'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import sv from '@/messages/sv.json'
import { createTableMockSupabase } from '@/tests/helpers'
import { HEM_BLOCK_IDS, type HemBlockId } from '@/lib/hem/blocks'

const reads = vi.hoisted(() => ({
  supabase: null as unknown,
  periods: [] as unknown[],
  left: vi.fn(),
  deadlines: vi.fn(),
  vatDeadline: vi.fn(),
  paymentDue: vi.fn(),
  opening: vi.fn(),
  kpi: vi.fn(),
  bankCheck: vi.fn(),
  skattekonto: vi.fn(),
}))

// React's cache() memoizes only inside a server render: a memo per module stands in for one request.
vi.mock('react', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react')>()),
  cache: <A extends unknown[], R>(fn: (...args: A) => R) => {
    const memo = new Map<string, R>()
    return (...args: A): R => {
      const key = JSON.stringify(args)
      if (!memo.has(key)) memo.set(key, fn(...args))
      return memo.get(key) as R
    }
  },
}))
vi.mock('next-intl/server', () => ({
  getLocale: async () => 'sv',
  getTranslations: async (namespace: 'hem_overview') => createTranslator({ locale: 'sv', messages: sv, namespace }),
}))
vi.mock('../request-context', () => ({
  getDashboardAuthContext: async () => ({ supabase: reads.supabase }),
  getDashboardFiscalPeriods: async () => ({ data: reads.periods, error: null }),
}))
vi.mock('../hem-reads', () => ({
  readLeftAfterKnownPayments: reads.left,
  readNextDeadlines: reads.deadlines,
  readNextVatDeadline: reads.vatDeadline,
  readSkattekontoPaymentDue: reads.paymentDue,
}))
vi.mock('@/lib/forecast/adapters/opening', () => ({ loadOpening: reads.opening }))
vi.mock('@/lib/reports/kpi-report', () => ({ generateKpiReport: reads.kpi }))
vi.mock('@/lib/reconciliation/bank-balance-check', () => ({ checkBankBalance: reads.bankCheck }))
vi.mock('@/lib/reconciliation/skattekonto-reconciliation', () => ({ getSkattekontoReconciliationStatus: reads.skattekonto }))

const NOW = new Date('2026-12-28T11:00:00Z')

const NETS = [18, 42, 37, 55, 61, -12, -34, 48, 73, 66, 81, 38]
const KPI = {
  netResult: 473000,
  months: NETS.map((net, i) => ({ label: `m${i}`, income: 100000, expenses: 100000 - net * 1000, net: net * 1000 })),
  period: { start: '2026-01-01', end: '2026-12-31' },
  outstandingReceivables: 186000,
  overdueReceivables: 32500,
  outstandingPayables: 41200,
  overduePayables: 0,
  vatLiability: -8400,
  topExpenseAccounts: [
    { account_number: '7010', account_name: 'Löner', total: 612000 },
    { account_number: '6540', account_name: 'IT-tjänster', total: 148000 },
  ],
}
const LEFT = {
  through: '2027-01-31',
  bank: { amount: 412300, source: 'bank', reported_on: '2026-12-28', stale: false, account_ids: ['ca-1', 'ca-2'] },
  payments: [],
  steps: [
    { date: '2027-01-10', group: 'supplier_invoices', amount: 24500 },
    { date: '2027-01-18', group: 'tax', amount: 48720 },
    { date: '2027-01-25', group: 'salary', amount: 92000 },
  ],
  left: 247080,
}

/** The text of the blocks shown, as one string, with the no-break spaces of the amounts as plain ones. */
async function render(ids: HemBlockId[]) {
  vi.resetModules()
  const { hemBlockNodes } = await import('../hem-blocks')
  const nodes = hemBlockNodes(ids, { companyId: 'company-1', userId: 'user-1', now: NOW })
  const stream = await renderToReadableStream(createElement(Fragment, null, ...ids.map((id) => nodes[id])))
  await stream.allReady
  const html = await new Response(stream).text()
  // What stands after each tag: the text, and the stream's own scripts, which say nothing a test looks for.
  const words = html.split('<').map((part) => part.slice(part.indexOf('>') + 1))
  return { html, text: words.join(' ').replace(/[\s\u00a0\u202f]+/g, ' ') }
}

beforeEach(() => {
  vi.clearAllMocks()
  reads.supabase = createTableMockSupabase({
    cash_accounts: {
      data: [
        { id: 'ca-1', name: 'Företagskonto', ledger_account: '1930', currency: 'SEK', bank_connection: { bank_name: 'SEB' } },
        { id: 'ca-2', name: 'Sparkonto', ledger_account: '1931', currency: 'SEK', bank_connection: { bank_name: 'SEB' } },
      ],
    },
  }).supabase
  reads.periods = [{ id: 'fy-2026', period_start: '2026-01-01', period_end: '2026-12-31' }]
  reads.left.mockResolvedValue(LEFT)
  reads.deadlines.mockResolvedValue({ data: [{ id: 'd1', title: 'Arbetsgivardeklaration december 2026', due_date: '2027-01-18' }], error: null })
  reads.vatDeadline.mockResolvedValue({ data: { due_date: '2027-02-12' }, error: null })
  reads.paymentDue.mockResolvedValue({ kind: 'charge', due: '2027-01-18', amount: 48720 })
  reads.kpi.mockResolvedValue({ ok: true, data: KPI })
  reads.bankCheck.mockResolvedValue({ check: { difference: 0 }, refusal: null })
  reads.skattekonto.mockResolvedValue({ external_balance: 12480, is_reconciled: true, stale: false })
})

describe("Hem's blocks", () => {
  it('shows the bank balance, that it is right, and every known payment with what is left after it', async () => {
    const { text, html } = await render(['bank'])
    expect(text).toContain('På banken')
    expect(text).toContain('412 300 kr')
    expect(text).toContain('Stämmer')
    expect(text).toContain('10 jan. Leverantörer 24 500 kr, sedan 387 800 kr kvar')
    expect(text).toContain('25 jan. Löner 92 000 kr, sedan 247 080 kr kvar')
    // One logo for the two accounts at the same bank.
    expect(html.match(/<img/g)).toHaveLength(1)
  })

  it('does not say the balance is right while one account differs, or when it is the books that are shown', async () => {
    reads.bankCheck.mockResolvedValueOnce({ check: { difference: 0 }, refusal: null }).mockResolvedValueOnce({ check: { difference: 125 }, refusal: null })
    expect((await render(['bank'])).text).not.toContain('Stämmer')

    // An account in the figure that is no longer there to compare.
    reads.left.mockResolvedValue({ ...LEFT, bank: { ...LEFT.bank, account_ids: ['ca-1', 'ca-2', 'ca-3'] } })
    expect((await render(['bank'])).text).not.toContain('Stämmer')

    reads.left.mockResolvedValue({ ...LEFT, bank: { ...LEFT.bank, source: 'booked', account_ids: [] } })
    const booked = (await render(['bank'])).text
    expect(booked).toContain('Pengar enligt bokföringen')
    expect(booked).not.toContain('Stämmer')
  })

  it('shows the balance without its course when the payments could not be read, and offers the bank when there is none', async () => {
    reads.left.mockResolvedValue(null)
    reads.opening.mockResolvedValue({ opening: { amount: 412300, source: 'bank', as_of: '2026-12-20T08:00:00Z', age_days: 8, accounts: [{ cash_account_id: 'ca-1' }] } })
    const balance = await render(['bank'])
    expect(balance.text).toContain('412 300 kr')
    // An old balance says its day, and is not said to be right.
    expect(balance.text).toContain('20 dec.')
    expect(balance.text).not.toContain('Stämmer')
    expect(balance.html).not.toContain('<figure')

    reads.opening.mockResolvedValue({ opening: { amount: 0, source: 'unknown', accounts: [] } })
    const none = await render(['bank'])
    expect(none.text).toContain('Inget banksaldo ännu.')
    expect(none.html).toContain('href="/import?mode=psd2"')
  })

  it('reads the key figures once for every block that shows one', async () => {
    const { text } = await render(['result', 'receivables', 'payables', 'vat', 'costs'])
    expect(reads.kpi).toHaveBeenCalledTimes(1)
    expect(reads.kpi).toHaveBeenCalledWith(expect.objectContaining({ companyId: 'company-1', userId: 'user-1' }), { period_id: 'fy-2026' })
    expect(text).toContain('Resultat 2026 473 000 kr')
    expect(text).toContain('32 500 kr förfallet')
    expect(text).toContain('Moms att få tillbaka 8 400 kr')
    expect(text).toContain('Nästa deklaration 12 feb. 2027')
    expect(text).toContain('IT-tjänster 148 000')
    // Nothing overdue on the supplier side: only the customers' share is said.
    expect(text.match(/förfallet/g)).toHaveLength(1)
  })

  it('says when the tax account has to be paid, and its balance only when Skatteverket has given one', async () => {
    const { text } = await render(['tax_account'])
    expect(text).toContain('12 480 kr')
    expect(text).toContain('Stämmer')
    expect(text).toContain('Betala in 48 720 kr senast 18 jan. 2027')

    reads.skattekonto.mockResolvedValue(null)
    const none = (await render(['tax_account'])).text
    expect(none).toContain('Inget saldo hämtat ännu.')
    expect(none).not.toMatch(/\b0 kr/)
  })

  it('lists the deadlines, and says when there are none', async () => {
    expect((await render(['deadlines'])).text).toContain('18 jan. Arbetsgivardeklaration december 2026')
    reads.deadlines.mockResolvedValue({ data: [], error: null })
    expect((await render(['deadlines'])).text).toContain('Inga kommande frister.')
  })

  it('says a failed read in every block, never a zero', async () => {
    const failed = new Error('statement timeout')
    reads.left.mockResolvedValue(null)
    reads.opening.mockRejectedValue(failed)
    reads.kpi.mockRejectedValue(failed)
    reads.skattekonto.mockRejectedValue(failed)
    reads.deadlines.mockResolvedValue({ data: null, error: { message: 'statement timeout' } })
    const { text } = await render([...HEM_BLOCK_IDS])
    expect(text.match(/Kunde inte hämtas\./g)).toHaveLength(HEM_BLOCK_IDS.length)
    expect(text).not.toMatch(/\d kr/)
  })

  it('says that there is no fiscal year for today, never a zero', async () => {
    reads.periods = []
    const { text } = await render(['result', 'receivables', 'payables', 'vat', 'costs'])
    expect(text.match(/Det finns inget räkenskapsår för i dag\./g)).toHaveLength(5)
    expect(text).not.toMatch(/\d kr/)
  })

  it('keeps the figure when only its due date could not be read, and says so', async () => {
    reads.vatDeadline.mockRejectedValue(new Error('fetch failed'))
    reads.paymentDue.mockRejectedValue(new Error('fetch failed'))
    const { text } = await render(['vat', 'tax_account'])
    expect(text).toContain('8 400 kr')
    expect(text).toContain('12 480 kr')
    expect(text.match(/Förfallodagen kunde inte hämtas\./g)).toHaveLength(2)
  })

  it('reads nothing for the blocks that are off', async () => {
    await render(['deadlines'])
    for (const read of [reads.left, reads.kpi, reads.skattekonto, reads.paymentDue, reads.opening, reads.bankCheck]) expect(read).not.toHaveBeenCalled()
  })
})
