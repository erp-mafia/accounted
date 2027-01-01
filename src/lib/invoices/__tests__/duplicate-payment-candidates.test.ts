import { describe, it, expect, vi, afterEach } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  findDuplicatePaymentCandidatesForInvoice,
  findDuplicatePaymentCandidatesForSupplierInvoice,
} from '@/lib/invoices/duplicate-payment-candidates'

type QueryRecord = Record<string, unknown[][]>

/**
 * Chainable Supabase stub that RECORDS the filter arguments of each query and
 * serves one queued page per `.from()` call, in call order. The shared
 * `createQueuedMockSupabase` helper drops filter arguments, and the whole point
 * here is which band was applied to which currency, and which needle probed
 * which columns.
 */
function createRecordingSupabase(
  pages: Array<Array<Record<string, unknown>> | { error: { code: string; message: string } }>,
) {
  const queries: QueryRecord[] = []

  const build = (table: string) => {
    const index = queries.length
    const record: QueryRecord = { from: [[table]] }
    queries.push(record)
    const page = pages[index]
    const result = page && !Array.isArray(page) ? { data: null, error: page.error } : { data: page ?? [], error: null }

    const chain: unknown = new Proxy(
      {},
      {
        get(_target, prop: string) {
          if (prop === 'then') {
            return (resolve: (v: unknown) => void) => resolve(result)
          }
          return (...args: unknown[]) => {
            ;(record[prop] ??= []).push(args)
            return chain
          }
        },
      },
    )
    return chain
  }

  const supabase = { from: (table: string) => build(table) } as unknown as SupabaseClient
  return { supabase, queries }
}

const SEK_ROWS = 'currency.is.null,currency.eq.SEK'
/** The ONE logic expression a currency sweep sends: currency AND name probe. */
const sweepLogic = (currency: 'SEK' | 'EUR', needle: string) =>
  `and(or(${currency === 'SEK' ? SEK_ROWS : 'currency.eq.EUR'}),` +
  `or(merchant_name.ilike.*${needle}*,description.ilike.*${needle}*))`

const sekInvoice = {
  invoice_number: '2026-0042',
  invoice_date: '2026-04-01' as string | null,
  customer_name: 'Acme AB',
  currency: 'SEK' as string | null,
  total: 12500 as number | null,
  total_sek: 12500 as number | null,
  exchange_rate: null as number | null,
}

const eurInvoiceWithRate = {
  invoice_number: '2026-0043',
  invoice_date: '2026-04-01' as string | null,
  customer_name: 'Acme AB',
  currency: 'EUR' as string | null,
  total: 1000 as number | null,
  total_sek: 11500 as number | null,
  exchange_rate: 11.5 as number | null,
}

const eurInvoiceNoRate = {
  ...eurInvoiceWithRate,
  total_sek: null,
  exchange_rate: null,
}

function bankRow(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'tx-1',
    date: '2026-05-10',
    amount: 12500,
    description: 'Inbetalning Acme AB',
    merchant_name: 'Acme AB',
    reference: null,
    journal_entry_id: null,
    currency: 'SEK',
    amount_sek: null,
    exchange_rate: null,
    ...over,
  }
}

/**
 * `lib/logger` deliberately suppresses non-error console output when
 * NODE_ENV === 'test', so a warn is unobservable unless the level policy is
 * lifted for the duration of the assertion.
 */
function captureWarnings() {
  vi.stubEnv('NODE_ENV', 'development')
  return vi.spyOn(console, 'warn').mockImplementation(() => {})
}

describe('findDuplicatePaymentCandidatesForInvoice', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  it('SEK invoice: ONE kronor-banded query probing merchant_name OR description on the first token', async () => {
    const { supabase, queries } = createRecordingSupabase([[bankRow()]])

    const candidates = await findDuplicatePaymentCandidatesForInvoice(supabase, {
      companyId: 'company-1',
      invoice: sekInvoice,
      paymentAmount: 12500,
      paymentDate: '2026-05-10',
    })

    // The merchant_name and description probes used to be two queries with the
    // full name as needle; now one query, one alnum needle, both columns.
    expect(queries).toHaveLength(1)
    expect(queries[0].gte).toContainEqual(['amount', 12250])
    expect(queries[0].lte).toContainEqual(['amount', 12750])
    expect(queries[0].gt).toContainEqual(['amount', 0])
    // Band is kronor, so the rows it is applied to must be kronor, and the
    // currency clause rides the SAME .or() as the name probe: one expression,
    // one query parameter, no dependence on repeated-key semantics.
    expect(queries[0].or).toEqual([[sweepLogic('SEK', 'acme')]])
    expect(queries[0].ilike).toBeUndefined()
    expect(queries[0].select?.[0][0]).toContain('currency')
    expect(queries[0].select?.[0][0]).toContain('amount_sek')
    expect(queries[0].select?.[0][0]).toContain('exchange_rate')
    expect(queries[0].select?.[0][0]).toContain('journal_entry_id')

    expect(candidates).toHaveLength(1)
    expect(candidates[0].id).toBe('tx-1')
    expect(candidates[0].match_reason).toBe('name_amount_fuzzy')
    expect(candidates[0].journal_entry_id).toBeNull()
  })

  it('abbreviated bank text: "HI3G" in the description, merchant_name empty, IS a candidate (issue #2299)', async () => {
    const { supabase, queries } = createRecordingSupabase([
      [bankRow({ id: 'tx-hi3g', description: 'HI3G', merchant_name: null })],
    ])

    const candidates = await findDuplicatePaymentCandidatesForInvoice(supabase, {
      companyId: 'company-1',
      invoice: { ...sekInvoice, customer_name: 'Hi3G Access AB' },
      paymentAmount: 12500,
      paymentDate: '2026-05-10',
    })

    expect(queries[0].or).toEqual([[sweepLogic('SEK', 'hi3g')]])
    expect(candidates.map((c) => [c.id, c.match_reason])).toEqual([['tx-hi3g', 'name_amount_fuzzy']])
  })

  it('a row that is already a verifikat comes back as already_booked, ranked first, with its journal_entry_id', async () => {
    const { supabase } = createRecordingSupabase([
      [
        bankRow({ id: 'tx-unlinked', date: '2026-05-11' }),
        bankRow({ id: 'tx-booked', date: '2026-05-10', journal_entry_id: 'je-61' }),
      ],
    ])

    const candidates = await findDuplicatePaymentCandidatesForInvoice(supabase, {
      companyId: 'company-1',
      invoice: sekInvoice,
      paymentAmount: 12500,
      paymentDate: '2026-05-10',
    })

    expect(candidates.map((c) => [c.id, c.match_reason, c.journal_entry_id])).toEqual([
      ['tx-booked', 'already_booked', 'je-61'],
      ['tx-unlinked', 'name_amount_fuzzy', null],
    ])
  })

  // A row linked to the verifikat "Markera som betald" posted carries no
  // invoice tag. When its text names the counterparty of the invoice whose
  // payment holds it, it is that invoice's money: no duplicate of the next one.
  describe('a booked row whose verifikat is a recorded invoice payment', () => {
    const rows = [
      bankRow({ id: 'tx-march', date: '2026-04-10', journal_entry_id: 'je-march-payment' }),
      bankRow({ id: 'tx-booked-direct', date: '2026-05-09', journal_entry_id: 'je-income' }),
      bankRow({ id: 'tx-unlinked', date: '2026-05-11' }),
    ]
    const customerPayment = (journalEntryId: string, customerName: string | null) => ({
      journal_entry_id: journalEntryId,
      invoice: { customer: { name: customerName } },
    })
    const supplierPayment = (journalEntryId: string, supplierName: string | null) => ({
      journal_entry_id: journalEntryId,
      supplier_invoice: { supplier: { name: supplierName } },
    })
    const sweep = (supabase: SupabaseClient) =>
      findDuplicatePaymentCandidatesForInvoice(supabase, {
        companyId: 'company-1',
        invoice: sekInvoice,
        paymentAmount: 12500,
        paymentDate: '2026-05-10',
      })
    const ALL = [
      ['tx-booked-direct', 'already_booked'],
      ['tx-march', 'already_booked'],
      ['tx-unlinked', 'name_amount_fuzzy'],
    ]
    const WITHOUT_MARCH = [
      ['tx-booked-direct', 'already_booked'],
      ['tx-unlinked', 'name_amount_fuzzy'],
    ]

    it('is no candidate when the row names that invoice\'s customer, and a row booked straight from the bank side still is', async () => {
      const { supabase, queries } = createRecordingSupabase([rows, [customerPayment('je-march-payment', 'Acme AB')], []])

      const candidates = await sweep(supabase)

      expect(candidates.map((c) => [c.id, c.match_reason])).toEqual(WITHOUT_MARCH)
      // Both reskontra are asked, for the booked rows' verifikat only, inside the company.
      expect(queries.map((q) => q.from[0][0])).toEqual(['transactions', 'invoice_payments', 'supplier_invoice_payments'])
      expect(queries[1].select).toEqual([['journal_entry_id, invoice:invoices(customer:customers(name))']])
      expect(queries[2].select).toEqual([['journal_entry_id, supplier_invoice:supplier_invoices(supplier:suppliers(name))']])
      for (const q of queries.slice(1)) {
        expect(q.eq).toEqual([['company_id', 'company-1']])
        expect(q.in).toEqual([['journal_entry_id', ['je-march-payment', 'je-income']]])
      }
    })

    it('is no candidate when the supplier reskontra holds it for a supplier the row names', async () => {
      const { supabase } = createRecordingSupabase([rows, [], [supplierPayment('je-march-payment', 'ACME Sverige AB')]])

      expect((await sweep(supabase)).map((c) => [c.id, c.match_reason])).toEqual(WITHOUT_MARCH)
    })

    // The matcher links on amount and date alone, and so can a person: a row
    // that names this customer on another customer's payment is the warning.
    it('stays a candidate when the payment that holds it is another counterparty\'s, one the row does not name', async () => {
      const { supabase } = createRecordingSupabase([rows, [customerPayment('je-march-payment', 'Gamma Rör AB')], []])

      expect((await sweep(supabase)).map((c) => [c.id, c.match_reason])).toEqual(ALL)
    })

    it('is no candidate on a verifikat that pays several invoices when one of their customers is the one it names', async () => {
      const { supabase } = createRecordingSupabase([
        rows,
        [customerPayment('je-march-payment', 'Gamma Rör AB'), customerPayment('je-march-payment', 'Acme AB')],
        [],
      ])

      expect((await sweep(supabase)).map((c) => [c.id, c.match_reason])).toEqual(WITHOUT_MARCH)
    })

    // The probe is a substring of the first word, and first words are shared:
    // the row must name its holder at least as fully as the one now paying.
    describe('when the first word is shared or sits inside other text', () => {
      const guard = (supabase: SupabaseClient, customerName: string) =>
        findDuplicatePaymentCandidatesForInvoice(supabase, {
          companyId: 'company-1',
          invoice: { ...sekInvoice, customer_name: customerName },
          paymentAmount: 12500,
          paymentDate: '2026-05-10',
        })
      const held = (description: string) => [
        bankRow({ id: 'tx-held', description, merchant_name: null, journal_entry_id: 'je-payment' }),
      ]

      it.each([
        // [what, the row's text, the holder's customer, the customer now paying]
        ['a generic first word: the row names the paying housing association, not the one that holds it', 'BRF MÅNEN', 'Brf Solen', 'Brf Månen'],
        ['a short first word inside another word of the text', 'Hyra januari Beta Måleri', 'Jan Ek', 'Beta Måleri AB'],
        ['a two-letter first word inside a name', 'AXEL BETA', 'El & Bygg AB', 'Beta Måleri AB'],
      ])('stays a candidate: %s', async (_label, text, holder, paying) => {
        const { supabase } = createRecordingSupabase([held(text), [customerPayment('je-payment', holder)], []])

        expect((await guard(supabase, paying)).map((c) => [c.id, c.match_reason])).toEqual([['tx-held', 'already_booked']])
      })

      it.each([
        ['the row names its holder more fully than the one now paying', 'Swish från ANNA BERG', 'Anna Berg', 'Anna Andersson'],
        ['the same housing association\'s next invoice', 'BRF MÅNEN', 'Brf Månen', 'Brf Månen'],
        ['the text carries no more of one name than of the other', 'BRF AVGIFT', 'Brf Solen', 'Brf Månen'],
      ])('is no candidate: %s', async (_label, text, holder, paying) => {
        const { supabase } = createRecordingSupabase([held(text), [customerPayment('je-payment', holder)], []])

        expect(await guard(supabase, paying)).toEqual([])
      })
    })

    it.each([
      ['has no name', null],
      ['has a name with nothing to probe for', 'AB'],
    ])('stays a candidate when the counterparty of the payment %s', async (_label, name) => {
      const { supabase } = createRecordingSupabase([rows, [customerPayment('je-march-payment', name)], []])

      expect((await sweep(supabase)).map((c) => [c.id, c.match_reason])).toEqual(ALL)
    })

    it('stays a candidate when the payment rows cannot be read: a warning too many, never a duplicate hidden', async () => {
      const failed = { error: { code: '57014', message: 'canceling statement due to statement timeout' } }
      const { supabase } = createRecordingSupabase([rows, failed, failed])

      expect((await sweep(supabase)).map((c) => [c.id, c.match_reason])).toEqual(ALL)
    })

    describe('dated before the invoice, on a verifikat of the previous system\'s books', () => {
      const guard = (supabase: SupabaseClient) =>
        findDuplicatePaymentCandidatesForInvoice(supabase, {
          companyId: 'company-1',
          invoice: { ...sekInvoice, invoice_date: '2026-05-01' },
          paymentAmount: 12500,
          paymentDate: '2026-05-10',
        })
      const reasons = async (supabase: SupabaseClient) => (await guard(supabase)).map((c) => [c.id, c.match_reason])
      const imported = [{ id: 'je-march-payment', description: 'Inbetalning' }]
      const aprilInvoice = { invoice_date: '2026-04-15', total: 12500, counterparty: { name: 'Acme AB' }, payments: [] }
      const line = (account: string, debit: number, credit: number) => ({
        id: `line-${account}`,
        journal_entry_id: 'je-march-payment',
        account_number: account,
        debit_amount: debit,
        credit_amount: credit,
      })
      const PAID = [line('1930', 12500, 0), line('1510', 0, 12500)]

      it('is no candidate when it paid a kundfordran and the customer was invoiced since', async () => {
        const { supabase, queries } = createRecordingSupabase([rows, [], [], imported, PAID, [aprilInvoice]])
        expect(await reasons(supabase)).toEqual(WITHOUT_MARCH)
        expect(queries[5].from).toEqual([['invoices']])
        expect(queries[5].eq).toEqual([['document_type', 'invoice'], ['company_id', 'company-1'], ['currency', 'SEK']])
        expect(queries[5].not).toEqual([['status', 'in', '(draft,cancelled,credited)']])
        expect(queries[5].is).toEqual([['credited_invoice_id', null]])
      })

      it('stays a candidate when this is the first invoice after it: it may be an advance for it', async () => {
        const { supabase } = createRecordingSupabase([rows, [], [], imported, PAID, []])
        expect(await reasons(supabase)).toEqual(ALL)
      })

      it('stays a candidate when the money was booked straight to a sale: it may be the advance for this invoice', async () => {
        const { supabase } = createRecordingSupabase([
          rows, [], [], imported, [line('1930', 12500, 0), line('3001', 0, 12500)], [aprilInvoice],
        ])
        expect(await reasons(supabase)).toEqual(ALL)
      })

      // Only a verifikat known to have no payment row is asked about its debt.
      it.each([
        ['another counterparty\'s payment holds it', [customerPayment('je-march-payment', 'Gamma Rör AB')]],
        ['the payment that holds it has no counterparty name', [customerPayment('je-march-payment', null)]],
        ['the payment rows cannot be read', { error: { code: '57014', message: 'canceling statement due to statement timeout' } }],
      ])('stays a candidate when %s', async (_label, payments) => {
        const { supabase, queries } = createRecordingSupabase([rows, payments, [], imported, PAID, [aprilInvoice]])
        expect(await reasons(supabase)).toEqual(ALL)
        expect(queries).toHaveLength(3)
      })
    })

    it('asks nothing when no row is booked', async () => {
      const { supabase, queries } = createRecordingSupabase([[bankRow({ id: 'tx-unlinked' })]])

      await sweep(supabase)

      expect(queries.map((q) => q.from[0][0])).toEqual(['transactions'])
    })

    it('recorded payments do not hide the duplicate behind them: the sweep reads far more rows than it returns', async () => {
      const recorded = Array.from({ length: 6 }, (_, i) =>
        bankRow({ id: `tx-paid-${i}`, date: `2026-05-0${i + 3}`, journal_entry_id: `je-paid-${i}` }),
      )
      const { supabase, queries } = createRecordingSupabase([
        [...recorded, bankRow({ id: 'tx-duplicate', date: '2026-04-20', journal_entry_id: 'je-income' })],
        recorded.map((row) => customerPayment(String(row.journal_entry_id), 'Acme AB')),
        [],
      ])

      expect((await sweep(supabase)).map((c) => [c.id, c.match_reason])).toEqual([['tx-duplicate', 'already_booked']])
      expect(queries[0].limit).toEqual([[100]])
    })
  })

  it('EUR invoice with a rate: bands EUR rows in EUR and kronor rows in kronor', async () => {
    const { supabase, queries } = createRecordingSupabase([[], []])

    await findDuplicatePaymentCandidatesForInvoice(supabase, {
      companyId: 'company-1',
      invoice: eurInvoiceWithRate,
      paymentAmount: 1000,
      paymentDate: '2026-05-10',
    })

    // One query per currency sweep (EUR, SEK), one .or() each.
    expect(queries).toHaveLength(2)
    expect(queries[0].or).toEqual([[sweepLogic('EUR', 'acme')]])
    expect(queries[0].gte).toContainEqual(['amount', 980])
    expect(queries[0].lte).toContainEqual(['amount', 1020])
    expect(queries[1].or).toEqual([[sweepLogic('SEK', 'acme')]])
    expect(queries[1].gte).toContainEqual(['amount', 11270])
    expect(queries[1].lte).toContainEqual(['amount', 11730])
  })

  it('EUR invoice: a 1 000 SEK bank row is NOT offered as the payment for 1 000 EUR', async () => {
    // Page 0 is the EUR sweep; a kronor row of the same raw magnitude is what
    // the old EUR-band-on-a-kronor-column query surfaced.
    const { supabase } = createRecordingSupabase([
      [bankRow({ id: 'tx-sek-1000', amount: 1000, currency: 'SEK' })],
      [],
    ])

    const candidates = await findDuplicatePaymentCandidatesForInvoice(supabase, {
      companyId: 'company-1',
      invoice: eurInvoiceWithRate,
      paymentAmount: 1000,
      paymentDate: '2026-05-10',
    })

    expect(candidates).toEqual([])
  })

  it('EUR invoice with a rate: the 11 500 SEK bank row that actually paid it IS offered', async () => {
    const { supabase } = createRecordingSupabase([
      [],
      [bankRow({ id: 'tx-sek-11500', amount: 11500, currency: 'SEK' })],
    ])

    const candidates = await findDuplicatePaymentCandidatesForInvoice(supabase, {
      companyId: 'company-1',
      invoice: eurInvoiceWithRate,
      paymentAmount: 1000,
      paymentDate: '2026-05-10',
    })

    expect(candidates.map((c) => c.id)).toEqual(['tx-sek-11500'])
  })

  it('EUR invoice with a rate: a 1 000 EUR bank row still matches in its own currency', async () => {
    const { supabase } = createRecordingSupabase([
      [bankRow({ id: 'tx-eur-1000', amount: 1000, currency: 'EUR', amount_sek: 11500 })],
      [],
    ])

    const candidates = await findDuplicatePaymentCandidatesForInvoice(supabase, {
      companyId: 'company-1',
      invoice: eurInvoiceWithRate,
      paymentAmount: 1000,
      paymentDate: '2026-05-10',
    })

    expect(candidates.map((c) => c.id)).toEqual(['tx-eur-1000'])
  })

  it('EUR invoice with no stored rate: kronor rows are excluded, not compared raw', async () => {
    const { supabase, queries } = createRecordingSupabase([
      [bankRow({ id: 'tx-sek-1000', amount: 1000, currency: 'SEK' })],
    ])
    // An unevaluated candidate set is not a clean "no duplicate": the blind
    // spot must be visible in behandlingshistorik (BFNAR 2013:2 p. 9.16).
    const warn = captureWarnings()

    const candidates = await findDuplicatePaymentCandidatesForInvoice(supabase, {
      companyId: 'company-1',
      invoice: eurInvoiceNoRate,
      paymentAmount: 1000,
      paymentDate: '2026-05-10',
    })

    // No SEK sweep can be planned without a rate: only the EUR sweep runs.
    expect(queries).toHaveLength(1)
    expect(queries[0].or).toEqual([[sweepLogic('EUR', 'acme')]])
    expect(candidates).toEqual([])
    expect(warn).toHaveBeenCalled()
    expect(JSON.stringify(warn.mock.calls)).toContain('invoice_missing_sek_value')
  })

  it('SEK invoice: no cross-currency warning is logged', async () => {
    const { supabase } = createRecordingSupabase([[], []])
    const warn = captureWarnings()

    await findDuplicatePaymentCandidatesForInvoice(supabase, {
      companyId: 'company-1',
      invoice: sekInvoice,
      paymentAmount: 12500,
      paymentDate: '2026-05-10',
    })

    expect(warn).not.toHaveBeenCalled()
  })

  it('runs the aggregate sweep for a nameless SEK invoice: a Bankgirot row names nobody anyway', async () => {
    const { supabase, queries } = createRecordingSupabase([
      [{ id: 'tx-bg', date: '2026-07-31', amount: 88250, description: 'BGGIRERING 03447786', merchant_name: null, reference: null }],
      [{ id: 'inv-064', invoice_number: '064', remaining_amount: 25750, total: 25750, due_date: '2026-07-31' }],
    ])
    const candidates = await findDuplicatePaymentCandidatesForInvoice(supabase, {
      companyId: 'company-1',
      invoice: { ...sekInvoice, invoice_number: '063', customer_name: null, total: 62500, total_sek: 62500 },
      paymentAmount: 62500,
      paymentDate: '2026-07-31',
    })
    // No name sweep at all: straight to the two aggregate queries.
    expect(queries).toHaveLength(2)
    expect(queries[0].gt).toContainEqual(['amount', 62500])
    expect(candidates.map((c) => c.match_reason)).toEqual(['aggregate_exact'])
  })

  it('skips the name sweep when the invoice has no customer name; only the aggregate row sweep runs', async () => {
    const { supabase, queries } = createRecordingSupabase([[]])
    const candidates = await findDuplicatePaymentCandidatesForInvoice(supabase, {
      companyId: 'company-1',
      invoice: { ...sekInvoice, customer_name: null },
      paymentAmount: 12500,
      paymentDate: '2026-05-10',
    })
    expect(candidates).toEqual([])
    // No name probe without a name; the aggregate row sweep found nothing and stopped.
    expect(queries).toHaveLength(1)
    expect(queries[0].or).not.toContainEqual([expect.stringContaining('ilike')])
  })

  it('treats a name with no usable token ("AB") like no name: aggregate sweep only', async () => {
    const { supabase, queries } = createRecordingSupabase([[]])
    await findDuplicatePaymentCandidatesForInvoice(supabase, {
      companyId: 'company-1',
      invoice: { ...sekInvoice, customer_name: 'AB' },
      paymentAmount: 12500,
      paymentDate: '2026-05-10',
    })
    expect(queries).toHaveLength(1)
    expect(queries[0].or).not.toContainEqual([expect.stringContaining('ilike')])
  })
})

describe('findDuplicatePaymentCandidatesForInvoice: Bankgirot aggregate rows', () => {
  const invoice063 = { ...sekInvoice, invoice_number: '063', customer_name: 'Kundbolaget AB', total: 62500, total_sek: 62500 }

  function aggregateRow(over: Partial<Record<string, unknown>> = {}) {
    return {
      id: 'tx-bg',
      date: '2026-07-31',
      amount: 88250,
      description: 'BGGIRERING 03447786',
      merchant_name: null,
      reference: null,
      ...over,
    }
  }

  it('offers the aggregate row whose excess is exactly another open invoice', async () => {
    // The name sweep finds nothing ("BGGIRERING" carries no payer), then the
    // aggregate sweep: 88 250 - 62 500 = 25 750 = invoice 064's remaining.
    const { supabase, queries } = createRecordingSupabase([
      [],
      [aggregateRow()],
      [
        { id: 'inv-064', invoice_number: '064', remaining_amount: 25750, total: 25750, due_date: '2026-07-31' },
        { id: 'inv-065', invoice_number: '065', remaining_amount: 25750, total: 25750, due_date: '2026-09-30' },
        { id: 'inv-070', invoice_number: '070', remaining_amount: 999, total: 999, due_date: '2026-08-15' },
      ],
    ])

    const candidates = await findDuplicatePaymentCandidatesForInvoice(supabase, {
      companyId: 'company-1',
      invoice: invoice063,
      paymentAmount: 62500,
      paymentDate: '2026-07-31',
    })

    expect(queries).toHaveLength(3)
    // Rows larger than the payment, unbooked, kronor, on the payment day ± 7.
    expect(queries[1].from).toEqual([['open_bank_rows']])
    expect(queries[1].gt).toContainEqual(['amount', 62500])
    expect(queries[1].or).toEqual([[SEK_ROWS]])
    expect(queries[1].gte).toContainEqual(['date', '2026-07-24'])
    expect(queries[1].lte).toContainEqual(['date', '2026-08-07'])
    // Other open invoices only: this one is excluded by number.
    expect(queries[2].neq).toContainEqual(['invoice_number', '063'])
    expect(queries[2].in).toContainEqual(['status', ['sent', 'overdue', 'partially_paid']])

    expect(candidates).toHaveLength(1)
    expect(candidates[0]).toMatchObject({
      id: 'tx-bg',
      amount: 88250,
      match_reason: 'aggregate_exact',
      match_confidence: 0.9,
      journal_entry_id: null,
    })
    // The invoice due on the row's date wins over the identical one due later.
    expect(candidates[0].aggregate_invoice_numbers).toEqual(['064'])
  })

  it('does not run the aggregate sweep when a 1:1 candidate already exists', async () => {
    const { supabase, queries } = createRecordingSupabase([[bankRow()]])
    const candidates = await findDuplicatePaymentCandidatesForInvoice(supabase, {
      companyId: 'company-1',
      invoice: sekInvoice,
      paymentAmount: 12500,
      paymentDate: '2026-05-10',
    })
    expect(queries).toHaveLength(1)
    expect(candidates[0].match_reason).not.toBe('aggregate_exact')
  })

  it('stays silent when the excess is not an exact sum of other open invoices', async () => {
    const { supabase } = createRecordingSupabase([
      [],
      [aggregateRow()],
      [{ id: 'inv-x', invoice_number: '099', remaining_amount: 25000, total: 25000, due_date: '2026-07-31' }],
    ])
    const candidates = await findDuplicatePaymentCandidatesForInvoice(supabase, {
      companyId: 'company-1',
      invoice: invoice063,
      paymentAmount: 62500,
      paymentDate: '2026-07-31',
    })
    expect(candidates).toEqual([])
  })

  it('stops after the row sweep when no larger unbooked row exists', async () => {
    const { supabase, queries } = createRecordingSupabase([[], []])
    const candidates = await findDuplicatePaymentCandidatesForInvoice(supabase, {
      companyId: 'company-1',
      invoice: invoice063,
      paymentAmount: 62500,
      paymentDate: '2026-07-31',
    })
    expect(queries).toHaveLength(2)
    expect(candidates).toEqual([])
  })

  it('never runs for a foreign-currency invoice', async () => {
    const { supabase, queries } = createRecordingSupabase([[], []])
    const candidates = await findDuplicatePaymentCandidatesForInvoice(supabase, {
      companyId: 'company-1',
      invoice: eurInvoiceWithRate,
      paymentAmount: 1000,
      paymentDate: '2026-05-10',
    })
    // The two name sweeps (one per currency) and nothing more.
    expect(queries).toHaveLength(2)
    expect(candidates).toEqual([])
  })
})

describe('findDuplicatePaymentCandidatesForInvoice: throwWhenIncomplete, for a caller that says what was found', () => {
  afterEach(() => {
    vi.restoreAllMocks()
  })
  const failed = { error: { code: '57014', message: 'canceling statement due to statement timeout' } }
  const params = { companyId: 'company-1', invoice: sekInvoice, paymentAmount: 12500, paymentDate: '2026-05-10' }

  it.each([
    ['the name sweep', [failed]],
    ['the aggregate sweep', [[], failed]],
  ])('%s that cannot be read is an error, and none for the guards', async (_label, pages) => {
    expect(await findDuplicatePaymentCandidatesForInvoice(createRecordingSupabase(pages).supabase, params)).toEqual([])
    await expect(
      findDuplicatePaymentCandidatesForInvoice(createRecordingSupabase(pages).supabase, { ...params, throwWhenIncomplete: true }),
    ).rejects.toBeTruthy()
  })

  it('an invoice with no kronor value is not "none found"', async () => {
    const invoice = { ...sekInvoice, currency: 'EUR', total: 1000, total_sek: null, exchange_rate: null }
    const run = (throwWhenIncomplete?: boolean) =>
      findDuplicatePaymentCandidatesForInvoice(createRecordingSupabase([[]]).supabase, { ...params, invoice, paymentAmount: 1000, throwWhenIncomplete })
    expect(await run()).toEqual([])
    await expect(run(true)).rejects.toThrow('could not be compared')
  })

  it('an invoice without a payer name to look for is not "none found"', async () => {
    const run = (throwWhenIncomplete?: boolean) =>
      findDuplicatePaymentCandidatesForInvoice(createRecordingSupabase([]).supabase, { ...params, invoice: { ...sekInvoice, customer_name: null }, throwWhenIncomplete })
    expect(await run()).toEqual([])
    await expect(run(true)).rejects.toThrow('no payer name')
  })

  it('answers none when everything was read', async () => {
    expect(
      await findDuplicatePaymentCandidatesForInvoice(createRecordingSupabase([]).supabase, { ...params, throwWhenIncomplete: true }),
    ).toEqual([])
  })
})

describe('findDuplicatePaymentCandidatesForSupplierInvoice', () => {
  afterEach(() => {
    vi.restoreAllMocks()
    vi.unstubAllEnvs()
  })

  const hi3gInvoice = {
    supplier_invoice_number: '4471023987',
    invoice_date: '2026-08-01' as string | null,
    payment_reference: null as string | null,
    supplier_name: 'Hi3G Access AB' as string | null | undefined,
    currency: 'SEK' as string | null,
    total: 12500 as number | null,
    total_sek: 12500 as number | null,
    exchange_rate: null as number | null,
  }

  function outboundRow(over: Partial<Record<string, unknown>> = {}) {
    return bankRow({ id: 'tx-out', amount: -12500, description: 'HI3G', merchant_name: null, ...over })
  }

  const run = (supabase: SupabaseClient, invoice = hi3gInvoice) =>
    findDuplicatePaymentCandidatesForSupplierInvoice(supabase, {
      companyId: 'company-1',
      invoice,
      paymentAmount: 12500,
      paymentDate: '2026-09-01',
    })

  it('bank rows that cannot be read are none, and an error for a caller that books on that answer', async () => {
    const unread = () => createRecordingSupabase([{ error: { code: '57014', message: 'canceling statement due to statement timeout' } }]).supabase
    const params = { companyId: 'company-1', invoice: hi3gInvoice, paymentAmount: 12500, paymentDate: '2026-09-01' }
    expect(await findDuplicatePaymentCandidatesForSupplierInvoice(unread(), params)).toEqual([])
    await expect(findDuplicatePaymentCandidatesForSupplierInvoice(unread(), { ...params, throwOnReadError: true })).rejects.toMatchObject({ code: '57014' })
  })

  it('the 2026-09-04 case: "HI3G" in the description, merchant_name empty, is flagged', async () => {
    const { supabase, queries } = createRecordingSupabase([[outboundRow()]])

    const candidates = await run(supabase)

    // Outbound, unlinked business rows, kronor-banded around -12 500 ± 2 %,
    // probed on the first distinctive token of the supplier name.
    expect(queries).toHaveLength(1)
    const q = queries[0]
    expect(q.lt).toContainEqual(['amount', 0])
    expect(q.gte).toContainEqual(['amount', -12750])
    expect(q.lte).toContainEqual(['amount', -12250])
    expect(q.gte).toContainEqual(['date', '2026-07-03'])
    expect(q.lte).toContainEqual(['date', '2026-10-31'])
    expect(q.is).toContainEqual(['supplier_invoice_id', null])
    expect(q.is).toContainEqual(['invoice_id', null])
    expect(q.eq).toContainEqual(['is_business', true])
    expect(q.or).toEqual([[sweepLogic('SEK', 'hi3g')]])
    expect(q.ilike).toBeUndefined()

    expect(candidates).toHaveLength(1)
    expect(candidates[0]).toMatchObject({
      id: 'tx-out',
      amount: -12500,
      match_reason: 'name_amount_fuzzy',
      journal_entry_id: null,
    })
  })

  it('a merchant_name hit scores the same as a description hit', async () => {
    const { supabase } = createRecordingSupabase([
      [outboundRow({ description: 'Kortköp', merchant_name: 'HI3G ACCESS' })],
    ])
    const candidates = await run(supabase)
    expect(candidates.map((c) => c.match_reason)).toEqual(['name_amount_fuzzy'])
  })

  it('no hit: an empty sweep yields no candidates and no second query (no aggregate sweep on the supplier side)', async () => {
    const { supabase, queries } = createRecordingSupabase([[]])
    expect(await run(supabase)).toEqual([])
    expect(queries).toHaveLength(1)
  })

  it('amount mismatch: a row the stub returns outside the band is dropped by the per-row re-check', async () => {
    const { supabase } = createRecordingSupabase([[outboundRow({ amount: -9000 })]])
    expect(await run(supabase)).toEqual([])
  })

  it('a row booked straight as an expense from the bank side is already_booked, with its verifikat, ranked first', async () => {
    // A61 in the case: the July bill booked from the bank row (Dr 6212 / Cr
    // 1930), then the invoice registered AND marked paid on top of it.
    const { supabase } = createRecordingSupabase([
      [
        outboundRow({ id: 'tx-unlinked', date: '2026-09-02' }),
        outboundRow({ id: 'tx-a61', date: '2026-08-28', journal_entry_id: 'je-a61' }),
      ],
    ])
    const candidates = await run(supabase)
    expect(candidates.map((c) => [c.id, c.match_reason, c.journal_entry_id])).toEqual([
      ['tx-a61', 'already_booked', 'je-a61'],
      ['tx-unlinked', 'name_amount_fuzzy', null],
    ])
    expect(candidates[0].match_confidence).toBe(0.85)
  })

  // A monthly rent: the payment two months back came in with the previous
  // system's books, on a verifikat no payment row here names.
  describe('a booked row dated before the invoice', () => {
    const decemberRent = {
      ...hi3gInvoice,
      supplier_invoice_number: 'LO-1204',
      payment_reference: '120400210' as string | null,
      supplier_name: 'Lokalen AB' as string | null | undefined,
      invoice_date: '2026-12-01' as string | null,
      total: 18000 as number | null,
      total_sek: 18000 as number | null,
    }
    const octoberRow = (over: Partial<Record<string, unknown>> = {}) =>
      outboundRow({
        id: 'tx-october',
        date: '2026-10-30',
        amount: -18000,
        description: 'LEV LOKALEN',
        journal_entry_id: 'je-october',
        ...over,
      })
    const line = (account: string, debit: number, credit: number) => ({
      id: `line-${account}-${debit}`,
      journal_entry_id: 'je-october',
      account_number: account,
      debit_amount: debit,
      credit_amount: credit,
      line_description: null as string | null,
    })
    const PAID_A_DEBT = [line('1930', 0, 18000), line('2440', 18000, 0)]
    /** The verifikat as imported_entries answers: the previous system's books hold it. */
    const IMPORTED = [{ id: 'je-october', description: 'Betalning Lokalen AB' }]
    /** November's rent, registered here: the invoice between the payment and this one. */
    const NOVEMBER = {
      invoice_date: '2026-11-02',
      total: 18000,
      counterparty: { name: 'Lokalen AB' },
      payments: [{ payment_date: '2026-11-30' }],
    }
    const MID_NOVEMBER = { ...NOVEMBER, invoice_date: '2026-11-15' }
    const UNREAD = { error: { code: '57014', message: 'canceling statement due to statement timeout' } }
    /** A second payment of the same size, on an imported verifikat of its own. */
    const SECOND = { id: 'je-second', description: 'Betalning Lokalen AB' }
    const SECOND_PAID = PAID_A_DEBT.map((l) => ({ ...l, id: `${l.id}-second`, journal_entry_id: 'je-second' }))
    const secondRow = (date: string) => octoberRow({ id: 'tx-second', date, journal_entry_id: 'je-second' })
    const guard = (supabase: SupabaseClient, invoice = decemberRent) =>
      findDuplicatePaymentCandidatesForSupplierInvoice(supabase, {
        companyId: 'company-1',
        invoice,
        paymentAmount: 18000,
        paymentDate: '2026-12-17',
      })
    const reasons = async (found: ReturnType<typeof guard>) => (await found).map((c) => [c.id, c.match_reason])
    const STILL_WARNED = [['tx-october', 'already_booked']]

    it('is no candidate when its verifikat paid a leverantörsskuld and another invoice came since', async () => {
      const { supabase, queries } = createRecordingSupabase([[octoberRow()], [], [], IMPORTED, PAID_A_DEBT, [NOVEMBER]])

      expect(await guard(supabase)).toEqual([])
      expect(queries.map((q) => q.from[0][0])).toEqual([
        'transactions',
        'invoice_payments',
        'supplier_invoice_payments',
        'imported_entries',
        'journal_entry_lines',
        'supplier_invoices',
      ])
      // Posted, in the company, and not brought by a mailed SIE file.
      expect(queries[3].eq).toEqual([['company_id', 'company-1'], ['status', 'posted']])
      expect(queries[3].not).toEqual([['mailed_file', 'is', true]])
      expect(queries[3].in).toEqual([['id', ['je-october']]])
      // A standing invoice of the same size, from the payment's day to the day before this one.
      expect(queries[5].eq).toEqual([
        ['is_credit_note', false],
        ['paid_with_private_funds', false],
        ['company_id', 'company-1'],
        ['currency', 'SEK'],
      ])
      expect(queries[5].not).toEqual([['status', 'in', '(credited,reversed)']])
      expect(queries[5].gte).toEqual([['total', 17640], ['invoice_date', '2026-10-30']])
      expect(queries[5].lte).toEqual([['total', 18360]])
      expect(queries[5].lt).toEqual([['invoice_date', '2026-12-01']])
    })

    // The books look the same for a prepayment and a paid debt: the first invoice after the money is asked about.
    it.each([
      ['this is the first invoice after it', []],
      ['the invoice between is another supplier\'s', [{ ...NOVEMBER, counterparty: { name: 'Lokalen Syd AB' } }]],
      ['the invoice between has no supplier name', [{ ...NOVEMBER, counterparty: null }]],
      ['the invoice between fits the payment worse than this one', [{ ...NOVEMBER, total: 17700 }]],
      ['the invoice between had an early payment of its own', [{ ...NOVEMBER, payments: [{ payment_date: '2026-10-30' }] }]],
      ['the invoices between cannot be read', UNREAD],
    ])('stays a candidate when %s', async (_label, between) => {
      const { supabase } = createRecordingSupabase([[octoberRow()], [], [], IMPORTED, PAID_A_DEBT, between])

      expect(await reasons(guard(supabase))).toEqual(STILL_WARNED)
    })

    it.each([
      ['one invoice between speaks for the oldest of two payments only', '2026-10-31', [NOVEMBER], [['tx-second', 'already_booked']]],
      ['two invoices between speak for two', '2026-10-31', [NOVEMBER, MID_NOVEMBER], []],
      [
        'an invoice from before a payment does not speak for it',
        '2026-11-20',
        [NOVEMBER, MID_NOVEMBER],
        [['tx-second', 'already_booked']],
      ],
    ])('%s', async (_label, date, between, expected) => {
      const { supabase } = createRecordingSupabase([
        [secondRow(date), octoberRow()], [], [], [...IMPORTED, SECOND], [...PAID_A_DEBT, ...SECOND_PAID], between,
      ])

      expect(await reasons(guard(supabase))).toEqual(expected)
    })

    // Registered in the previous system and here again, dated today: the same invoice.
    it.each([
      ['its text', [{ ...IMPORTED[0], description: 'Betalning LO-1204 Lokalen' }], PAID_A_DEBT],
      ['its bank line', IMPORTED, [{ ...PAID_A_DEBT[0], line_description: 'Lokalen 1204' }, PAID_A_DEBT[1]]],
    ])('stays a candidate when its verifikat names this invoice in %s', async (_label, entries, lines) => {
      const { supabase } = createRecordingSupabase([[octoberRow()], [], [], entries, lines, [NOVEMBER]])

      expect(await reasons(guard(supabase))).toEqual(STILL_WARNED)
    })

    it('stays a candidate when two rows share a verifikat that cleared only one of them', async () => {
      const { supabase } = createRecordingSupabase([
        [octoberRow(), octoberRow({ id: 'tx-twin' })], [], [], IMPORTED, PAID_A_DEBT, [NOVEMBER, MID_NOVEMBER],
      ])

      expect((await guard(supabase)).map((c) => c.id)).toEqual(['tx-october', 'tx-twin'])
    })

    it.each([
      ['invoice_payments', UNREAD, []],
      ['supplier_invoice_payments', [], UNREAD],
    ])('stays a candidate when %s cannot be read, and its verifikat is not asked', async (_table, customer, supplier) => {
      const { supabase, queries } = createRecordingSupabase([
        [octoberRow()], customer, supplier, IMPORTED, PAID_A_DEBT, [NOVEMBER],
      ])

      expect(await reasons(guard(supabase))).toEqual(STILL_WARNED)
      expect(queries).toHaveLength(3)
    })

    // Booked here on 2440 with no payment row: the money came before the
    // invoice, and marking the invoice paid would book the bank twice.
    it('stays a candidate when its verifikat was booked here: a prepayment is this invoice\'s money', async () => {
      const { supabase, queries } = createRecordingSupabase([[octoberRow()], [], [], []])

      expect(await reasons(guard(supabase))).toEqual(STILL_WARNED)
      expect(queries).toHaveLength(4)
    })

    it('stays a candidate from the invoice date on, and its verifikat is not read', async () => {
      const { supabase, queries } = createRecordingSupabase([[octoberRow({ date: '2026-12-01' })], [], []])

      expect(await reasons(guard(supabase))).toEqual(STILL_WARNED)
      expect(queries).toHaveLength(3)
    })

    it.each([
      [
        'booked the money straight to a cost: it may be this very purchase, paid before the invoice came',
        [line('1930', 0, 18000), line('5010', 18000, 0)],
      ],
      [
        'booked purchase and payment in one, so no earlier debt was paid',
        [line('1930', 0, 18000), line('2440', 18000, 0), line('2440', 0, 18000), line('5010', 18000, 0)],
      ],
      ['paid a debt of only part of the row', [line('1930', 0, 18000), line('2440', 1000, 0), line('5010', 17000, 0)]],
      [
        'also books a cost: shared by several rows, it does not say which of them paid the debt',
        [line('1930', 0, 36000), line('2440', 18000, 0), line('5010', 18000, 0)],
      ],
      ['paid a debt smaller than the row', [line('1930', 0, 17000), line('2440', 17000, 0)]],
      ['paid one debt and booked another', [line('1930', 0, 18000), line('2440', 36000, 0), line('2440', 0, 18000)]],
    ])('stays a candidate when its verifikat %s', async (_label, lines) => {
      const { supabase } = createRecordingSupabase([[octoberRow()], [], [], IMPORTED, lines, [NOVEMBER]])

      expect(await reasons(guard(supabase))).toEqual(STILL_WARNED)
    })

    it.each([
      ['in its text', { description: 'LEV LOKALEN 120400210' }],
      ['as its reference', { reference: '1204 00210' }],
      ['inside its reference', { reference: 'OCR 120400210 kund 88' }],
      ['after zeros and a date', { reference: '2026-10-30 0000120400210' }],
      ['by the digits of its number', { description: 'LEV LOKALEN 1204' }],
      ['with other separators', { description: 'LOKALEN 120400/210' }],
      ['with a colon in it', { description: 'LOKALEN 120400:210' }],
      ['by its number with a length and a check digit', { reference: '120469' }],
    ])('stays a candidate when the row names this invoice %s, whatever its date', async (_label, over) => {
      const { supabase } = createRecordingSupabase([[octoberRow(over)], [], [], IMPORTED, PAID_A_DEBT, [NOVEMBER]])

      expect(await reasons(guard(supabase))).toEqual(STILL_WARNED)
    })

    it.each([
      ['F-117', { description: 'LOKALEN FAKTURA 117' }],
      ['7', { reference: '7' }],
    ])('stays a candidate when the row names invoice %s, too short for an OCR key', async (number, over) => {
      const short = { ...decemberRent, supplier_invoice_number: number, payment_reference: null }
      const { supabase } = createRecordingSupabase([[octoberRow(over)], [], [], IMPORTED, PAID_A_DEBT, [NOVEMBER]])

      expect(await reasons(guard(supabase, short))).toEqual(STILL_WARNED)
    })

    it.each([
      ['is no candidate when its verifikat paid the row\'s value in kronor', 11400, -11400, []],
      ['stays a candidate when its verifikat paid only the figure in the row\'s currency', 1000, -11400, ['already_booked']],
      ['stays a candidate when it has no value in kronor', 11400, null, ['already_booked']],
    ])('a row in euro %s', async (_label, kronor, amount_sek, expected) => {
      // A foreign invoice is swept twice: rows in its currency, rows in kronor.
      const { supabase } = createRecordingSupabase([
        [octoberRow({ amount: -1000, currency: 'EUR', amount_sek })],
        [],
        [],
        [],
        IMPORTED,
        [line('1930', 0, kronor), line('2440', kronor, 0)],
        [{ ...NOVEMBER, total: 1000 }],
      ])

      const found = await findDuplicatePaymentCandidatesForSupplierInvoice(supabase, {
        companyId: 'company-1',
        invoice: { ...decemberRent, currency: 'EUR', total: 1000, total_sek: 11500, exchange_rate: 11.5 },
        paymentAmount: 1000,
        paymentDate: '2026-12-17',
      })
      expect(found.map((c) => c.match_reason)).toEqual(expected)
    })

    it.each([
      ['is no candidate when the invoice between is of exactly this one\'s amount', 1000, []],
      ['stays a candidate when the invoice between is of another amount: which of them it fits is not known', 990, ['already_booked']],
    ])('a row in kronor for an invoice in euro %s', async (_label, total, expected) => {
      const { supabase } = createRecordingSupabase([
        [],
        [octoberRow({ amount: -11500 })],
        [],
        [],
        IMPORTED,
        [line('1930', 0, 11500), line('2440', 11500, 0)],
        [{ ...NOVEMBER, total }],
      ])

      const found = await findDuplicatePaymentCandidatesForSupplierInvoice(supabase, {
        companyId: 'company-1',
        invoice: { ...decemberRent, currency: 'EUR', total: 1000, total_sek: 11500, exchange_rate: 11.5 },
        paymentAmount: 1000,
        paymentDate: '2026-12-17',
      })
      expect(found.map((c) => c.match_reason)).toEqual(expected)
    })

    it('is no candidate when this invoice\'s number is only digits inside a longer one', async () => {
      const { supabase } = createRecordingSupabase([
        [octoberRow({ description: 'LEV LOKALEN 91204002109' })],
        [],
        [],
        IMPORTED,
        PAID_A_DEBT,
        [NOVEMBER],
      ])

      expect(await guard(supabase)).toEqual([])
    })

    it('stays a candidate when its verifikat cannot be read', async () => {
      const { supabase } = createRecordingSupabase([[octoberRow()], [], [], IMPORTED, UNREAD, [NOVEMBER]])

      expect(await reasons(guard(supabase))).toEqual(STILL_WARNED)
    })

    it('stays a candidate when the invoice has no date', async () => {
      const { supabase } = createRecordingSupabase([[octoberRow()], [], [], IMPORTED, PAID_A_DEBT, [NOVEMBER]])

      expect(await reasons(guard(supabase, { ...decemberRent, invoice_date: null }))).toEqual(STILL_WARNED)
    })
  })

  it('the payment reference typed into the bank transfer is an exact OCR match', async () => {
    const { supabase } = createRecordingSupabase([
      [outboundRow({ description: 'Betalning', reference: '1234 5678 90' })],
    ])
    const candidates = await run(supabase, { ...hi3gInvoice, payment_reference: '1234567890' })
    expect(candidates.map((c) => c.match_reason)).toEqual(['ocr_exact'])
  })

  it('a short supplier invoice number is not an OCR: "7" does not turn every reference with a 7 into an exact match', async () => {
    const { supabase } = createRecordingSupabase([
      [outboundRow({ description: 'HI3G', reference: '7' })],
    ])
    const candidates = await run(supabase, { ...hi3gInvoice, supplier_invoice_number: '7' })
    expect(candidates.map((c) => c.match_reason)).toEqual(['name_amount_fuzzy'])
  })

  it('missing supplier name: no query, empty result, and the skipped guard is logged', async () => {
    const { supabase, queries } = createRecordingSupabase([])
    const warn = captureWarnings()
    expect(await run(supabase, { ...hi3gInvoice, supplier_name: null })).toEqual([])
    expect(queries).toHaveLength(0)
    expect(JSON.stringify(warn.mock.calls)).toContain('missing_supplier_name')
  })

  it('a name with no usable token ("AB") skips the sweep the same way', async () => {
    const { supabase, queries } = createRecordingSupabase([])
    const warn = captureWarnings()
    expect(await run(supabase, { ...hi3gInvoice, supplier_name: 'AB' })).toEqual([])
    expect(queries).toHaveLength(0)
    expect(JSON.stringify(warn.mock.calls)).toContain('unusable_supplier_name')
  })

  it('EUR invoice with a rate: EUR rows banded in EUR, kronor rows in kronor, both outbound', async () => {
    const { supabase, queries } = createRecordingSupabase([[], [outboundRow({ amount: -11500 })]])
    const candidates = await findDuplicatePaymentCandidatesForSupplierInvoice(supabase, {
      companyId: 'company-1',
      invoice: { ...hi3gInvoice, currency: 'EUR', total: 1000, total_sek: 11500, exchange_rate: 11.5 },
      paymentAmount: 1000,
      paymentDate: '2026-09-01',
    })
    expect(queries).toHaveLength(2)
    expect(queries[0].or).toEqual([[sweepLogic('EUR', 'hi3g')]])
    expect(queries[0].gte).toContainEqual(['amount', -1020])
    expect(queries[0].lte).toContainEqual(['amount', -980])
    expect(queries[1].or).toEqual([[sweepLogic('SEK', 'hi3g')]])
    expect(queries[1].gte).toContainEqual(['amount', -11730])
    expect(queries[1].lte).toContainEqual(['amount', -11270])
    expect(candidates.map((c) => c.id)).toEqual(['tx-out'])
  })
})
