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
import type { HemOffers } from '../hem-blocks'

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
  sieImports: vi.fn(),
  ownEntry: vi.fn(),
  month: vi.fn(),
  memberships: [] as unknown[],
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
  getDashboardCompanyMemberships: async () => ({ data: reads.memberships, error: null }),
}))
vi.mock('../hem-reads', () => ({
  countCompletedSieImports: reads.sieImports,
  readLeftAfterKnownPayments: reads.left,
  readNextDeadlines: reads.deadlines,
  readNextVatDeadline: reads.vatDeadline,
  readSkattekontoPaymentDue: reads.paymentDue,
}))
vi.mock('@/lib/bookkeeping/own-entries', () => ({ hasOwnEntry: reads.ownEntry }))
vi.mock('@/lib/hem/month', () => ({ readHemMonth: reads.month }))
vi.mock('@/components/ui/help-popover', () => ({ HelpPopover: ({ children }: { children: never }) => createElement('div', null, '[help]', children) }))
// What the offers look like is tested beside them (hem-connect.test.ts): here, that each is made and with what.
vi.mock('@/components/dashboard/HemConnectLazy', () => {
  const offer = (name: string) =>
    function Offer({ children, figure, ...props }: Record<string, unknown>) {
      return createElement('div', null, `[${name} ${JSON.stringify(props)}]`, figure as never, children as never)
    }
  return {
    HemConnectBank: offer('bank'),
    HemConnectBankButton: offer('bank button'),
    HemBringBooks: offer('books'),
    HemConnectSkatteverket: offer('skatteverket'),
  }
})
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
const CLAUDE = { actorType: 'mcp_oauth', actorLabel: 'Claude (Anthropic)' }
const MONTH = {
  from: '2026-12-01',
  to: '2026-12-31',
  booked: 19,
  prepared: { agent: 14, person: 4, automatic: 1, imported: 0 },
  agents: [CLAUDE],
  latest: [
    { id: 'je-1', date: '2026-12-23', text: 'Telia', amount: 498.75, voucher_series: 'A', voucher_number: 12, by: 'agent', agent: CLAUDE },
    { id: 'je-2', date: '2026-12-04', text: 'Lokalhyra', amount: 4375, voucher_series: 'A', voucher_number: 11, by: 'person', agent: null },
  ],
  left: 7,
  hasBankRows: true,
  before: null,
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
async function render(ids: HemBlockId[], offers: Partial<HemOffers> = {}) {
  vi.resetModules()
  const { hemBlockNodes } = await import('../hem-blocks')
  const nodes = hemBlockNodes(ids, { companyId: 'company-1', userId: 'user-1', now: NOW, offers: { bank: null, books: null, skatteverket: null, ...offers } })
  const stream = await renderToReadableStream(createElement(Fragment, null, ...ids.map((id) => nodes[id])))
  await stream.allReady
  const html = await new Response(stream).text()
  // What stands after each tag: the text, and the stream's own scripts, which say nothing a test looks for.
  const words = html.replaceAll('&quot;', '"').split('<').map((part) => part.slice(part.indexOf('>') + 1))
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
  reads.memberships = [{ company_id: 'company-1', companies: { entity_type: 'aktiebolag' } }]
  reads.sieImports.mockResolvedValue({ count: 0, error: null })
  reads.ownEntry.mockResolvedValue(false)
  reads.month.mockResolvedValue(MONTH)
  reads.left.mockResolvedValue(LEFT)
  reads.deadlines.mockResolvedValue({ data: [{ id: 'd1', title: 'Arbetsgivardeklaration december 2026', due_date: '2027-01-18', tax_deadline_type: 'arbetsgivardeklaration', tax_period: '2026-12' }], error: null })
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

  it('shows the balance without its course when the payments could not be read, and says when there is none', async () => {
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
    expect(none.html).not.toContain('/import')
  })

  it('is the way to connect the bank where there is no balance, and keeps the button under a figure from the books', async () => {
    const offers = { bank: { state: { kind: 'none' as const } } }
    reads.left.mockResolvedValue({ ...LEFT, bank: { ...LEFT.bank, source: 'booked', account_ids: [] } })
    const booked = (await render(['bank'], offers)).text
    expect(booked).toContain('412 300 kr')
    expect(booked).toContain('[bank button {"bankState":{"kind":"none"}}]')

    reads.left.mockResolvedValue(null)
    reads.opening.mockResolvedValue({ opening: { amount: 0, source: 'unknown', accounts: [] } })
    const none = (await render(['bank'], offers)).text
    expect(none).toContain('[bank {"title":"På banken"')
    expect(none).not.toContain('Inget banksaldo ännu.')
  })

  describe('a year with nothing booked', () => {
    const offers = { books: { setupCompleted: true } }
    beforeEach(() => {
      reads.kpi.mockResolvedValue({ ok: true, data: { ...KPI, netResult: 0, months: KPI.months.map((month) => ({ ...month, income: 0, expenses: 0, net: 0 })) } })
    })

    it('asks for the old books of a company with none, by an import or booked here', async () => {
      const { text } = await render(['result'], offers)
      expect(text).toContain('[books {"title":"Resultat 2026","href":"/kpi","setupCompleted":true}]')
      expect(text).not.toMatch(/\b0 kr/)
    })

    it.each([
      ['has imported books', () => reads.sieImports.mockResolvedValue({ count: 1, error: null })],
      ['has booked here another year', () => reads.ownEntry.mockResolvedValue(true)],
      ['could not be asked about its imports', () => reads.sieImports.mockResolvedValue({ count: null, error: { message: 'timeout' } })],
      ['could not be asked about its verifikat', () => reads.ownEntry.mockRejectedValue(new Error('timeout'))],
    ])('says so and asks for nothing when the company %s', async (_, given) => {
      given()
      const { text } = await render(['result'], offers)
      expect(text).toContain('Resultat 2026 Inget bokfört ännu.')
      expect(text).not.toContain('[books')
    })

    it('says so without asking where nothing is offered, and reads nothing for it', async () => {
      const { text, html } = await render(['result'])
      expect(text).toContain('Inget bokfört ännu.')
      expect(html).not.toContain('<figure')
      expect(reads.sieImports).not.toHaveBeenCalled()
      expect(reads.ownEntry).not.toHaveBeenCalled()
    })
  })

  it('shows a result with something booked whatever is offered', async () => {
    const { text } = await render(['result'], { books: { setupCompleted: false } })
    expect(text).toContain('473 000 kr')
    expect(text).not.toContain('[books')
    expect(reads.ownEntry).not.toHaveBeenCalled()
  })

  it('is the way to connect Skatteverket, with the balance from before and what is known to be paid in', async () => {
    const offers = { skatteverket: { ombudEnabled: true, ombudWaiting: false } }
    const before = (await render(['tax_account'], offers)).text
    expect(before).toContain('"ombudEnabled":true,"ombudWaiting":false}]')
    expect(before).toContain('12 480 kr')

    reads.skattekonto.mockResolvedValue(null)
    const none = (await render(['tax_account'], offers)).text
    expect(none).toContain('[skatteverket {"title":"Skattekonto"')
    expect(none).toContain('Betala in 48 720 kr senast 18 jan. 2027')
    expect(none).not.toMatch(/\b0 kr/)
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

  it('lists the deadlines, each a link to where it is dealt with, and says when there are none', async () => {
    const { text, html } = await render(['deadlines'])
    expect(text).toContain('18 jan. Arbetsgivardeklaration december 2026')
    expect(html).toMatch(/<a [^>]*href="\/salary"/)

    // Its year-end document opens on the year it names.
    reads.deadlines.mockResolvedValue({ data: [{ id: 'd2', title: 'Årsredovisning 2026', due_date: '2027-07-31', tax_deadline_type: 'arsredovisning', tax_period: '2026' }], error: null })
    expect((await render(['deadlines'])).html).toContain('href="/bookkeeping/year-end/arsredovisning?period=fy-2026"')
    // A form that cannot be read leaves the list to go to.
    reads.memberships = []
    expect((await render(['deadlines'])).html.match(/href="\/deadlines"/g)).toHaveLength(2)

    reads.deadlines.mockResolvedValue({ data: [], error: null })
    expect((await render(['deadlines'])).text).toContain('Inga kommande frister.')
  })

  describe('the month', () => {
    it('says what is booked, who prepared it and what is left, and leads to its verifikat', async () => {
      const { text, html } = await render(['month'])
      expect(text).toContain('Bokfört i december')
      expect(text).toContain('19 verifikat Claude förberedde 14 För hand 4 Automatiskt 1 7 bankrader kvar att bokföra')
      expect(text).toContain('Claude 23 dec. Telia 499 A12')
      expect(text).toContain('För hand 4 dec. Lokalhyra 4 375 A11')
      expect(html).toContain('href="/bookkeeping?from=2026-12-01&amp;to=2026-12-31&amp;scope=all"')
      expect(html).toContain('href="/bookkeeping/je-1"')
      expect(html).toContain('href="/att-gora"')
      // How a month goes is behind the question mark.
      expect(text).toContain('[help] Så går en månad')
    })

    it('says AI where more than one agent prepared', async () => {
      reads.month.mockResolvedValue({ ...MONTH, agents: [CLAUDE, { actorType: 'mcp_oauth', actorLabel: 'ChatGPT (OpenAI)' }] })
      expect((await render(['month'])).text).toContain('AI förberedde 14')
      // The same agent through two connections is one.
      reads.month.mockResolvedValue({ ...MONTH, agents: [CLAUDE, { actorType: 'api_key', actorLabel: 'Claude' }] })
      expect((await render(['month'])).text).toContain('Claude förberedde 14')
    })

    it('counts what is left in the month before, on its own and beside this one', async () => {
      const before = { from: '2026-11-01', to: '2026-11-30', left: 1 }
      reads.month.mockResolvedValue({ ...MONTH, before })
      expect((await render(['month'])).text).toContain('7 bankrader kvar, och 1 från november')
      reads.month.mockResolvedValue({ ...MONTH, left: 0, before })
      const { text } = await render(['month'])
      expect(text).toContain('1 bankrad från november kvar att bokföra')
      expect(text).not.toContain('Inga bankrader kvar')
    })

    it('says that nothing is left only where the bank has rows', async () => {
      reads.month.mockResolvedValue({ ...MONTH, left: 0 })
      expect((await render(['month'])).text).toContain('Inga bankrader kvar att bokföra')
      reads.month.mockResolvedValue({ ...MONTH, left: 0, hasBankRows: false })
      expect((await render(['month'])).text).not.toContain('kvar')
    })

    it('gives a very large month its number without the shares', async () => {
      reads.month.mockResolvedValue({ ...MONTH, booked: 2064, prepared: null, agents: [] })
      const { text } = await render(['month'])
      expect(text).toContain('2 064 verifikat 7 bankrader kvar')
      expect(text).not.toContain('förberedde')
    })

    it('says that nothing is booked, never a zero', async () => {
      reads.month.mockResolvedValue({ ...MONTH, booked: 0, prepared: { agent: 0, person: 0, automatic: 0, imported: 0 }, agents: [], latest: [] })
      const { text } = await render(['month'])
      expect(text).toContain('Inget bokfört ännu. 7 bankrader kvar att bokföra')
      expect(text).not.toMatch(/\b0 verifikat|förberedde/)
    })
  })

  it('says a failed read in every block, never a zero', async () => {
    const failed = new Error('statement timeout')
    reads.month.mockRejectedValue(failed)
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
    for (const read of [reads.month, reads.left, reads.kpi, reads.skattekonto, reads.paymentDue, reads.opening, reads.bankCheck]) expect(read).not.toHaveBeenCalled()
  })
})
