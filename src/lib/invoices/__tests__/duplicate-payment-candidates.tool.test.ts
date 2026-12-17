/**
 * The duplicate-payment sweep against a REAL PostgREST.
 *
 * What only this file can prove: that the ONE logic expression a currency
 * sweep sends, `or=(and(or(<currency>),or(merchant_name.ilike.*x*,
 * description.ilike.*x*)))`, is parsed by PostgREST as "currency AND name",
 * so a row of the wrong currency is excluded by the SQL, not merely by the
 * per-row re-check in JS. A recording stub answers whatever it is queued
 * with; the grammar and the semantics live in PostgREST.
 *
 * Seeds, for one company, three outbound rows and three inbound rows of the
 * same shape:
 *   right currency + name hit   -> the only row a sweep may return
 *   wrong currency + name hit   -> must be excluded by the currency clause.
 *                                  Its amount_sek equals the payment, so if
 *                                  the SQL leaked it every JS check would pass
 *                                  and the detector would offer it.
 *   right currency + no name hit -> must be excluded by the name clause
 *
 * Both detectors run twice: a SEK invoice (one kronor sweep) and a EUR invoice
 * with a stored rate (a EUR sweep and a kronor sweep), and the ids PostgREST
 * actually returned are read at the transport as well.
 *
 * The last block proves the two reads behind "a booked row that is another
 * invoice's recorded payment": each embeds the payment's invoice and that
 * invoice's counterparty (invoice_payments -> invoices -> customers,
 * supplier_invoice_payments -> supplier_invoices -> suppliers). A relationship
 * PostgREST cannot resolve is an error the detector answers by keeping the
 * row, so only a real PostgREST can tell a working read from a dead one.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest'
import { randomUUID } from 'node:crypto'
import { insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import {
  insertCustomerInvoice,
  insertSupplierInvoice,
  seedCashCompany,
  type CashCompany,
} from '@/tests/pg/kontantmetod-carry-fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient, TOOL_PG_REST_URL } from '@/tests/tool-pg/client'
import {
  findDuplicatePaymentCandidatesForInvoice,
  findDuplicatePaymentCandidatesForSupplierInvoice,
} from '@/lib/invoices/duplicate-payment-candidates'

const REST_HOST = TOOL_PG_REST_URL.replace(/^https?:\/\//, '')

interface CapturedSweep {
  url: URL
  ids: string[]
}

const captured: CapturedSweep[] = []
const originalFetch = globalThis.fetch

beforeAll(() => {
  globalThis.fetch = (async (...args: Parameters<typeof fetch>) => {
    const response = await originalFetch(...args)
    const url = String(args[0])
    if (url.includes(REST_HOST) && url.includes('/transactions?')) {
      let ids: string[] = []
      try {
        const body = (await response.clone().json()) as Array<{ id?: string }>
        ids = Array.isArray(body) ? body.map((r) => String(r.id)) : []
      } catch {
        ids = []
      }
      captured.push({ url: new URL(url), ids })
    }
    return response
  }) as typeof fetch
})

afterAll(() => {
  globalThis.fetch = originalFetch
})

let companyId: string
let userId: string
let client: ReturnType<typeof createToolPgClient>

/** Ids of the seeded rows, keyed by what they are meant to prove. */
const rows: Record<string, string> = {}

async function insertRow(params: {
  amount: number
  currency: 'SEK' | 'EUR'
  amountSek: number | null
  description: string
  merchantName: string | null
}): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.transactions
       (id, company_id, user_id, currency, amount, amount_sek, date, description,
        merchant_name, is_business, category)
     VALUES ($1, $2, $3, $4, $5, $6, '2026-09-01', $7, $8, true, 'uncategorized')`,
    [
      id,
      companyId,
      userId,
      params.currency,
      params.amount,
      params.amountSek,
      params.description,
      params.merchantName,
    ],
  )
  return id
}

beforeAll(async () => {
  client = createToolPgClient()
  const seeded = await seedCompany()
  companyId = seeded.companyId
  userId = seeded.userId

  // Outbound (supplier side). The SEK invoice pays 12 500 kr; the EUR invoice
  // pays 1 000 EUR at 11,50 (11 500 kr).
  rows.outSekHit = await insertRow({ amount: -12500, currency: 'SEK', amountSek: null, description: 'HI3G', merchantName: null })
  rows.outEurHitWrongCurrency = await insertRow({ amount: -12500, currency: 'EUR', amountSek: -12500, description: 'HI3G', merchantName: null })
  rows.outSekMiss = await insertRow({ amount: -12500, currency: 'SEK', amountSek: null, description: 'Telia', merchantName: 'TELIA' })
  rows.outEurHit = await insertRow({ amount: -1000, currency: 'EUR', amountSek: -11500, description: 'HI3G', merchantName: null })
  rows.outSekHitWrongCurrencyForEur = await insertRow({ amount: -1000, currency: 'SEK', amountSek: null, description: 'HI3G', merchantName: null })
  rows.outEurMiss = await insertRow({ amount: -1000, currency: 'EUR', amountSek: -11500, description: 'Telia', merchantName: null })

  // Inbound (customer side), same shapes with the sign flipped.
  rows.inSekHit = await insertRow({ amount: 12500, currency: 'SEK', amountSek: null, description: 'HI3G', merchantName: null })
  rows.inEurHitWrongCurrency = await insertRow({ amount: 12500, currency: 'EUR', amountSek: 12500, description: 'HI3G', merchantName: null })
  rows.inSekMiss = await insertRow({ amount: 12500, currency: 'SEK', amountSek: null, description: 'Telia', merchantName: 'TELIA' })
  rows.inEurHit = await insertRow({ amount: 1000, currency: 'EUR', amountSek: 11500, description: 'HI3G', merchantName: null })
  rows.inSekHitWrongCurrencyForEur = await insertRow({ amount: 1000, currency: 'SEK', amountSek: null, description: 'HI3G', merchantName: null })
  rows.inEurMiss = await insertRow({ amount: 1000, currency: 'EUR', amountSek: 11500, description: 'Telia', merchantName: null })
}, 30_000)

afterAll(async () => {
  // Best-effort cleanup: the harness database is shared across files.
  try {
    await getPool().query('DELETE FROM public.transactions WHERE company_id = $1', [companyId])
    await getPool().query('DELETE FROM public.company_members WHERE company_id = $1', [companyId])
    await getPool().query('DELETE FROM public.fiscal_periods WHERE company_id = $1', [companyId])
    await getPool().query('DELETE FROM public.companies WHERE id = $1', [companyId])
  } catch {
    // Leftover seed rows are harmless: every query here filters by company_id.
  }
})

/** The sweeps PostgREST answered since `from`, with the ids it returned. */
function sweepsSince(from: number): CapturedSweep[] {
  return captured.slice(from)
}

describe('duplicate-payment sweep against real PostgREST', () => {
  it('parses the nested single-or expression at all (self-test: a malformed one is a 400)', async () => {
    const good = await client
      .from('transactions')
      .select('id')
      .eq('company_id', companyId)
      .or('and(or(currency.is.null,currency.eq.SEK),or(merchant_name.ilike.*hi3g*,description.ilike.*hi3g*))')
    expect(good.error).toBeNull()

    const bad = await client
      .from('transactions')
      .select('id')
      .eq('company_id', companyId)
      .or('and(or(currency.is.null,currency.eq.SEK),or(merchant_name.ilike.*hi3g*,description.ilike.*hi3g*)')
    expect(bad.error).not.toBeNull()
    expect(bad.error?.code).toBe('PGRST100')
  })

  it('supplier side, SEK invoice: only the kronor row with the name hit', async () => {
    const from = captured.length
    const candidates = await findDuplicatePaymentCandidatesForSupplierInvoice(client, {
      companyId,
      invoice: {
        supplier_invoice_number: '4471023987',
        invoice_date: '2026-08-01',
        supplier_name: 'Hi3G Access AB',
        currency: 'SEK',
        total: 12500,
        total_sek: 12500,
        exchange_rate: null,
      },
      paymentAmount: 12500,
      paymentDate: '2026-09-01',
    })

    expect(candidates.map((c) => c.id)).toEqual([rows.outSekHit])
    expect(candidates[0].match_reason).toBe('name_amount_fuzzy')

    // What PostgREST itself returned for the one kronor sweep: the wrong-currency
    // row is absent HERE, so the currency clause did its work in SQL.
    const sweeps = sweepsSince(from)
    expect(sweeps).toHaveLength(1)
    expect(sweeps[0].url.searchParams.getAll('or')).toHaveLength(1)
    expect(sweeps[0].ids).toEqual([rows.outSekHit])
  })

  it('supplier side, EUR invoice with a rate: the EUR sweep returns only the EUR name hit', async () => {
    const from = captured.length
    const candidates = await findDuplicatePaymentCandidatesForSupplierInvoice(client, {
      companyId,
      invoice: {
        supplier_invoice_number: '4471023987',
        invoice_date: '2026-08-01',
        supplier_name: 'Hi3G Access AB',
        currency: 'EUR',
        total: 1000,
        total_sek: 11500,
        exchange_rate: 11.5,
      },
      paymentAmount: 1000,
      paymentDate: '2026-09-01',
    })

    expect(candidates.map((c) => c.id)).toEqual([rows.outEurHit])

    const sweeps = sweepsSince(from)
    expect(sweeps).toHaveLength(2)
    const eurSweep = sweeps.find((s) => s.url.searchParams.getAll('or')[0]?.includes('currency.eq.EUR'))
    const sekSweep = sweeps.find((s) => s.url.searchParams.getAll('or')[0]?.includes('currency.eq.SEK'))
    expect(eurSweep).toBeDefined()
    expect(sekSweep).toBeDefined()
    // The kronor row of the same raw magnitude with the name hit sits inside the
    // EUR band; only the currency clause keeps it out of the EUR sweep.
    expect(eurSweep!.ids).toEqual([rows.outEurHit])
    // Nothing in kronor is within 2 % of 11 500 kr.
    expect(sekSweep!.ids).toEqual([])
  })

  it('customer side, SEK invoice: only the kronor row with the name hit', async () => {
    const from = captured.length
    const candidates = await findDuplicatePaymentCandidatesForInvoice(client, {
      companyId,
      invoice: {
        invoice_number: '2026-0042',
        invoice_date: '2026-08-01',
        customer_name: 'Hi3G Access AB',
        currency: 'SEK',
        total: 12500,
        total_sek: 12500,
        exchange_rate: null,
      },
      paymentAmount: 12500,
      paymentDate: '2026-09-01',
    })

    expect(candidates.map((c) => c.id)).toEqual([rows.inSekHit])

    const sweeps = sweepsSince(from)
    // One name sweep; a hit means the aggregate sweep never runs.
    expect(sweeps).toHaveLength(1)
    expect(sweeps[0].url.searchParams.getAll('or')).toHaveLength(1)
    expect(sweeps[0].ids).toEqual([rows.inSekHit])
  })

  it('customer side, EUR invoice with a rate: the EUR sweep returns only the EUR name hit', async () => {
    const from = captured.length
    const candidates = await findDuplicatePaymentCandidatesForInvoice(client, {
      companyId,
      invoice: {
        invoice_number: '2026-0043',
        invoice_date: '2026-08-01',
        customer_name: 'Hi3G Access AB',
        currency: 'EUR',
        total: 1000,
        total_sek: 11500,
        exchange_rate: 11.5,
      },
      paymentAmount: 1000,
      paymentDate: '2026-09-01',
    })

    expect(candidates.map((c) => c.id)).toEqual([rows.inEurHit])

    const sweeps = sweepsSince(from)
    expect(sweeps).toHaveLength(2)
    const eurSweep = sweeps.find((s) => s.url.searchParams.getAll('or')[0]?.includes('currency.eq.EUR'))
    const sekSweep = sweeps.find((s) => s.url.searchParams.getAll('or')[0]?.includes('currency.eq.SEK'))
    expect(eurSweep!.ids).toEqual([rows.inEurHit])
    expect(sekSweep!.ids).toEqual([])
  })
})

describe('a booked row held by a recorded invoice payment, against real PostgREST', () => {
  let company: CashCompany
  const held: Record<string, string> = {}
  const PAID_ON = '2026-11-20'

  /** A posted verifikat on the bank account: + money in, - money out. */
  function bankVerifikat(amount: number, counterAccount: string): Promise<string> {
    const lines =
      amount > 0
        ? [
            { accountNumber: '1930', debitAmount: amount, creditAmount: 0 },
            { accountNumber: counterAccount, debitAmount: 0, creditAmount: amount },
          ]
        : [
            { accountNumber: counterAccount, debitAmount: -amount, creditAmount: 0 },
            { accountNumber: '1930', debitAmount: 0, creditAmount: -amount },
          ]
    return insertPostedJournalEntry({
      userId: company.userId,
      companyId: company.companyId,
      fiscalPeriodId: company.fiscalPeriodId,
      entryDate: PAID_ON,
      lines,
    })
  }

  /** A bank row a verifikat already holds, as a link by the matcher or a person leaves it. */
  async function bookedRow(amount: number, description: string, journalEntryId: string): Promise<string> {
    const id = randomUUID()
    await getPool().query(
      `INSERT INTO public.transactions
         (id, company_id, user_id, currency, amount, date, description, is_business, category, journal_entry_id)
       VALUES ($1, $2, $3, 'SEK', $4, $5, $6, true, 'uncategorized', $7)`,
      [id, company.companyId, company.userId, amount, PAID_ON, description, journalEntryId],
    )
    return id
  }

  beforeAll(async () => {
    company = await seedCashCompany('accrual')

    // Two paid invoices of the customer "Kund AB", 1 250 kr each, each with
    // its payment verifikat named by a payment row.
    for (const key of ['ownRow', 'otherCustomersRow'] as const) {
      const invoiceId = await insertCustomerInvoice(company)
      const payment = await bankVerifikat(1250, '1510')
      await getPool().query(
        `INSERT INTO public.invoice_payments
           (user_id, company_id, invoice_id, payment_date, amount, currency, journal_entry_id)
         VALUES ($1, $2, $3, $4, 1250, 'SEK', $5)`,
        [company.userId, company.companyId, invoiceId, PAID_ON, payment],
      )
      // One holds the row that names its own customer, the other a row that
      // names someone else: the matcher links on amount and date alone.
      held[key] = await bookedRow(1250, key === 'ownRow' ? 'Kund AB' : 'Beta Måleri AB', payment)
    }
    // Booked straight from the bank side: the verifikat is no invoice payment.
    held.bookedFromBank = await bookedRow(1250, 'Kund AB', await bankVerifikat(1250, '3001'))

    // A paid invoice of the supplier "Leverantör AB", 500 kr, the same way.
    const supplierInvoiceId = await insertSupplierInvoice(company)
    const supplierPayment = await bankVerifikat(-500, '2440')
    await getPool().query(
      `INSERT INTO public.supplier_invoice_payments
         (user_id, company_id, supplier_invoice_id, payment_date, amount, currency, journal_entry_id)
       VALUES ($1, $2, $3, $4, 500, 'SEK', $5)`,
      [company.userId, company.companyId, supplierInvoiceId, PAID_ON, supplierPayment],
    )
    held.supplierOwnRow = await bookedRow(-500, 'Leverantör AB', supplierPayment)
    // Rows and posted verifikat are left in place: every read here is by company.
  }, 30_000)

  const customerGuard = (customerName: string) =>
    findDuplicatePaymentCandidatesForInvoice(client, {
      companyId: company.companyId,
      invoice: { invoice_number: 'F-next', invoice_date: '2026-11-01', customer_name: customerName, currency: 'SEK', total: 1250, total_sek: 1250, exchange_rate: null },
      paymentAmount: 1250,
      paymentDate: '2026-11-25',
    })

  it('the embeds resolve (self-test: an unresolved relationship is an error, not an empty answer)', async () => {
    const customerSide = await client
      .from('invoice_payments')
      .select('journal_entry_id, invoice:invoices(customer:customers(name))')
      .eq('company_id', company.companyId)
    expect(customerSide.error).toBeNull()
    expect(customerSide.data).toHaveLength(2)
    expect(customerSide.data?.[0]).toMatchObject({ invoice: { customer: { name: 'Kund AB' } } })

    const supplierSide = await client
      .from('supplier_invoice_payments')
      .select('journal_entry_id, supplier_invoice:supplier_invoices(supplier:suppliers(name))')
      .eq('company_id', company.companyId)
    expect(supplierSide.error).toBeNull()
    expect(supplierSide.data).toMatchObject([{ supplier_invoice: { supplier: { name: 'Leverantör AB' } } }])
  })

  it('customer side: the row its own customer\'s payment holds is dropped, the one booked from the bank side is the warning', async () => {
    const candidates = await customerGuard('Kund AB')

    expect(candidates.map((c) => [c.id, c.match_reason])).toEqual([[held.bookedFromBank, 'already_booked']])
  })

  it('customer side: a row that names another customer than the one whose payment holds it stays the warning', async () => {
    const candidates = await customerGuard('Beta Måleri AB')

    expect(candidates.map((c) => [c.id, c.match_reason])).toEqual([[held.otherCustomersRow, 'already_booked']])
  })

  it('supplier side: the row its own supplier\'s payment holds is dropped', async () => {
    const candidates = await findDuplicatePaymentCandidatesForSupplierInvoice(client, {
      companyId: company.companyId,
      invoice: {
        supplier_invoice_number: 'LF-next',
        invoice_date: '2026-08-01',
        supplier_name: 'Leverantör AB',
        currency: 'SEK',
        total: 500,
        total_sek: 500,
        exchange_rate: null,
      },
      paymentAmount: 500,
      paymentDate: '2026-11-25',
    })

    expect(candidates).toEqual([])
  })
})

/**
 * A payment from the previous system's books with another invoice between it
 * and the one being paid. Each read answers the detector an error by keeping
 * the row, so a dead relationship (the view's lines, the invoice's counterparty
 * or its payments) would show as the warning coming back.
 */
describe('an imported payment with an invoice between it and this one, against real PostgREST', () => {
  let company: CashCompany

  async function importedPayment(amount: number, description: string): Promise<string> {
    const size = Math.abs(amount)
    const bank = { accountNumber: '1930', debitAmount: amount > 0 ? size : 0, creditAmount: amount > 0 ? 0 : size }
    const ledger = { accountNumber: amount > 0 ? '1510' : '2440', debitAmount: bank.creditAmount, creditAmount: bank.debitAmount }
    const entry = await insertPostedJournalEntry({
      userId: company.userId,
      companyId: company.companyId,
      fiscalPeriodId: company.fiscalPeriodId,
      entryDate: '2026-10-30',
      description: 'Betalning',
      sourceType: 'import',
      lines: [bank, ledger],
    })
    const id = randomUUID()
    await getPool().query(
      `INSERT INTO public.transactions
         (id, company_id, user_id, currency, amount, date, description, is_business, category, journal_entry_id)
       VALUES ($1, $2, $3, 'SEK', $4, '2026-10-30', $5, true, 'uncategorized', $6)`,
      [id, company.companyId, company.userId, amount, description, entry],
    )
    return id
  }

  const customerGuard = async () =>
    (
      await findDuplicatePaymentCandidatesForInvoice(client, {
        companyId: company.companyId,
        invoice: { invoice_number: 'F-next', invoice_date: '2026-12-01', customer_name: 'Kund AB', currency: 'SEK', total: 1250, total_sek: 1250, exchange_rate: null },
        paymentAmount: 1250,
        paymentDate: '2026-12-17',
      })
    ).map((c) => c.id)
  const supplierGuard = async () =>
    (
      await findDuplicatePaymentCandidatesForSupplierInvoice(client, {
        companyId: company.companyId,
        invoice: { supplier_invoice_number: 'LF-next', invoice_date: '2026-12-01', supplier_name: 'Leverantör AB', currency: 'SEK', total: 500, total_sek: 500, exchange_rate: null },
        paymentAmount: 500,
        paymentDate: '2026-12-17',
      })
    ).map((c) => c.id)

  beforeAll(async () => {
    company = await seedCashCompany('accrual')
  }, 30_000)

  it('customer side: the warning with no invoice between, none once November\'s is there', async () => {
    const row = await importedPayment(1250, 'Kund AB')
    expect(await customerGuard()).toEqual([row])

    await insertCustomerInvoice(company, { invoiceDate: '2026-11-02' })
    expect(await customerGuard()).toEqual([])
  })

  it('supplier side: the same, and an early payment on November\'s invoice brings the warning back', async () => {
    const row = await importedPayment(-500, 'Leverantör AB')
    expect(await supplierGuard()).toEqual([row])

    const november = await insertSupplierInvoice(company, { invoiceDate: '2026-11-02' })
    expect(await supplierGuard()).toEqual([])

    await getPool().query(
      `INSERT INTO public.supplier_invoice_payments (user_id, company_id, supplier_invoice_id, payment_date, amount, currency)
       VALUES ($1, $2, $3, '2026-10-29', 500, 'SEK')`,
      [company.userId, company.companyId, november],
    )
    expect(await supplierGuard()).toEqual([row])
  })
})
