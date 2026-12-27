/**
 * The figures of a VAT registration in another country, on real Postgres: the
 * hand-made company of tests/fixtures/vat-registration-company.ts booked
 * through the engine, against the figures worked out for it by hand, and its
 * Swedish return and periodisk sammanställning against those of the same
 * company without a single Dutch verifikat.
 *
 * What is not real: the HTTP hop to PostgREST (tests/pg/postgrest-over-pg.ts)
 * and the ECB, whose answer is written below.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { createJournalEntry } from '@/lib/bookkeeping/engine'
import { resetEcbRatesForTests } from '@/lib/currency/ecb'
import { correctEntry } from '@/lib/core/bookkeeping/storno-service'
import { roundOre, sumOre } from '@/lib/money'
import type { OperationContext } from '@/lib/operations/types'
import { vatRegistrationReport } from '@/lib/vat/registration-report/load'
import { generatePeriodiskSammanstallning } from '@/lib/reports/periodisk-sammanstallning'
import { calculateVatDeclaration } from '@/lib/reports/vat-declaration'
import { EXPECTED_Q2, EXPECTED_Q3, EXPECTED_SWEDISH_Q3, NL_ACCOUNTS, PUBLISHED_SEK_PER_EUR, QUARTER } from '../fixtures/vat-registration-company'
import { bookCompany, type CompanyBooks } from '../fixtures/vat-registration-company-books'
import { seedCompany } from './fixtures'
import { getPool } from './setup'
import type { PgRest } from './postgrest-over-pg'

const shim = vi.hoisted(() => ({ rest: null as PgRest | null }))

class UnusedRealtimeTransport {
  constructor() {
    throw new Error('pg-real: realtime is not used')
  }
}

vi.mock('@/lib/supabase/service-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/supabase/service-client')>()
  const { createPgRest } = await import('./postgrest-over-pg')
  shim.rest ??= createPgRest({ role: 'service_role' })
  return {
    ...actual,
    createServiceRoleClient: (_url: string, _key: string, options?: Parameters<typeof actual.createServiceRoleClient>[2]) =>
      actual.createServiceRoleClient('http://pg-real.invalid', 'pg-real-service-role', {
        ...options,
        global: { ...options?.global, fetch: shim.rest!.fetch },
        realtime: { transport: UnusedRealtimeTransport as never },
      }),
  }
})

const log = { debug: () => {}, info: () => {}, warn: () => {}, error: (...args: unknown[]) => console.error(...args), child: () => log } as never

const ecbRequests: string[] = []
beforeAll(() => {
  vi.stubGlobal('fetch', async (url: string) => {
    ecbRequests.push(url)
    const rows = Object.entries(PUBLISHED_SEK_PER_EUR).map(([date, rate]) => `EXR.D.SEK.EUR.SP00.A,D,SEK,EUR,SP00,A,${date},${rate}`)
    return new Response(['KEY,FREQ,CURRENCY,CURRENCY_DENOM,EXR_TYPE,EXR_SUFFIX,TIME_PERIOD,OBS_VALUE', ...rows].join('\n'))
  })
})
afterAll(() => vi.unstubAllGlobals())
afterEach(() => resetEcbRatesForTests())

async function company(abroad: boolean): Promise<CompanyBooks & { ctx: OperationContext; fiscalPeriodId: string }> {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  const query = (sql: string, values: unknown[]) => getPool().query(sql, values)
  await query(
    `INSERT INTO public.company_settings (user_id, company_id, entity_type, accounting_method, vat_registered)
     VALUES ($1, $2, 'aktiebolag', 'accrual', true)`,
    [userId, companyId],
  )
  await query(`SELECT public.seed_chart_of_accounts($1::uuid, 'aktiebolag')`, [companyId])
  const ctx = { supabase: createServiceClientNoCookies(), companyId, userId, log } as OperationContext
  return { ctx, fiscalPeriodId, ...(await bookCompany({ ctx, query, fiscalPeriodId, abroad })) }
}

interface Bought {
  number: string
  date: string
  delivered?: string
  /** The row's amount, with the VAT that is not deducted in it. */
  net: number
  /** The VAT the supplier charged that is deducted. */
  vat?: number
  /** The rate of the VAT the company owes itself, on goods from another EU country. */
  owed?: number
  /** A credit note of these amounts. */
  credit?: boolean
}

/** A supplier invoice under the registration, as its register holds it, with no verifikat. */
async function buy(
  { ctx, registrationId, supplierId }: { ctx: OperationContext; registrationId: string | null; supplierId: string },
  { number, date, delivered, net, vat = 0, owed, credit = false }: Bought,
): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `WITH bought AS (
       INSERT INTO public.supplier_invoices
         (user_id, company_id, supplier_id, arrival_number, supplier_invoice_number, invoice_date, due_date, delivery_date, status, is_credit_note, currency, exchange_rate,
          subtotal, vat_amount, total, remaining_amount, vat_treatment, vat_registration_id, registration_purchase)
       VALUES ($1, $2, $3, $4, $5, $6, $6, $7, $15, $16, 'EUR', 11.5, $8, $9, $8::numeric + $9::numeric, $8::numeric + $9::numeric, 'foreign_registration', $10, $11)
       RETURNING id)
     INSERT INTO public.supplier_invoice_items
       (supplier_invoice_id, sort_order, description, quantity, unit_price, line_total, account_number, vat_rate, vat_amount, reverse_charge_rate, vat_account, self_assessed_vat_account)
     SELECT id, 0, 'Inköp', 1, $8, $8, '4010', $12, $9, $13, '2682', $14 FROM bought
     RETURNING supplier_invoice_id AS id`,
    [
      ctx.userId, ctx.companyId, supplierId, 990 + Number(number.replace(/\D/g, '')), number, date, delivered ?? null, net, vat, registrationId,
      owed ? 'eu_acquisition' : 'local_vat', owed ? 0 : 0.21, owed ?? null, owed ? '2681' : null, credit ? 'credited' : 'registered', credit,
    ],
  )
  return rows[0]!.id
}

describe('the Dutch registration of the hand-made company', () => {
  let dutch: Awaited<ReturnType<typeof company>>
  let swedish: Awaited<ReturnType<typeof company>>
  beforeAll(async () => {
    dutch = await company(true)
    swedish = await company(false)
  }, 60_000)

  const report = async (period_type: 'monthly' | 'quarterly' | 'yearly' | undefined, period: number) => {
    const outcome = await vatRegistrationReport(dutch.ctx, { vat_registration_id: dutch.registrationId!, period_type, year: 2026, period })
    if (!outcome.ok) throw new Error(JSON.stringify(outcome))
    return outcome.data
  }

  it('is on the accounts the fixture was worked out for', async () => {
    const { rows } = await getPool().query(
      `SELECT account_number, purpose, rate::float8 AS rate FROM public.vat_registration_accounts WHERE vat_registration_id = $1 ORDER BY account_number`,
      [dutch.registrationId],
    )
    expect(rows).toEqual([...NL_ACCOUNTS].sort((a, b) => a.account_number.localeCompare(b.account_number)))
  })

  it('gives the figures worked out by hand, to the öre and the cent', async () => {
    const q3 = await report('quarterly', 3)
    expect(q3.sales).toMatchObject(EXPECTED_Q3.sales)
    expect(q3.purchases).toMatchObject(EXPECTED_Q3.purchases)
    expect(q3.totals).toEqual(EXPECTED_Q3.totals)
    expect(q3.eu_sales).toMatchObject(EXPECTED_Q3.eu_sales)
    expect(Object.fromEntries(q3.return_form!.lines.map((line) => [line.line, { base: line.base, vat: line.vat }]))).toEqual(EXPECTED_Q3.return_lines)
    expect(q3.return_form!.vat_to_pay).toBe(EXPECTED_Q3.return_total)
    expect(q3.settlements.map((settlement) => ({
      key: [...dutch.entryIds].find(([, id]) => id === settlement.journal_entry_id)?.[0],
      output_vat_sek: settlement.output_vat_sek,
      input_vat_sek: settlement.input_vat_sek,
      settled_sek: settlement.settled_sek,
    }))).toEqual(expect.arrayContaining([...EXPECTED_Q3.settlements]))
    expect(q3.settlements).toHaveLength(EXPECTED_Q3.settlements.length)
    expect(q3.exchange).toEqual({ translated_vouchers: EXPECTED_Q3.translated_vouchers, source: 'ecb', missing_vouchers: 0 })
    expect(q3.warnings).toEqual([])
  })

  it('ties to the ledger’s own sums, which are read apart from the verifikat', async () => {
    const q3 = await report('quarterly', 3)
    expect(q3.tie_out.rows).toMatchObject(EXPECTED_Q3.tie_out)
    expect(q3.tie_out.ok).toBe(true)
  })

  it('asks the ECB once, for the days without a rate of their own', async () => {
    ecbRequests.length = 0
    await report('quarterly', 3)
    expect(ecbRequests).toHaveLength(1)
    expect(ecbRequests[0]).toContain('startPeriod=2026-08-10&endPeriod=2026-09-10')
  })

  it('gives June the invoice that was only reversed in July, and is quarterly unless told otherwise', async () => {
    const q2 = await report(undefined, 2)
    expect(q2.period).toMatchObject({ period_type: 'quarterly', start: '2026-04-01', end: '2026-06-30' })
    expect(q2.sales).toMatchObject(EXPECTED_Q2.sales)
    expect(q2.totals).toEqual(EXPECTED_Q2.totals)
  })

  it('is the same report for an archived registration', async () => {
    await getPool().query(`UPDATE public.vat_registrations SET archived_at = now() WHERE id = $1`, [dutch.registrationId])
    try {
      const q3 = await report('quarterly', 3)
      expect(q3.registration.archived).toBe(true)
      expect(q3.totals).toEqual(EXPECTED_Q3.totals)
    } finally {
      await getPool().query(`UPDATE public.vat_registrations SET archived_at = NULL WHERE id = $1`, [dutch.registrationId])
    }
  })

  // The result entry debits 3110 with the whole year's sales on 31 December.
  it.each([
    ['typed, without a link to the year', false],
    ['booked by the bokslut', true],
  ])('is not emptied by the year’s closing: %s', async (_name, linked) => {
    const closed = await company(true)
    const year = async () => {
      const outcome = await vatRegistrationReport(closed.ctx, { vat_registration_id: closed.registrationId!, period_type: 'yearly', year: 2026, period: 1 })
      if (!outcome.ok) throw new Error(JSON.stringify(outcome))
      return outcome.data
    }
    const before = await year()
    expect(before.totals.vat_to_pay_sek).toBe(sumOre([EXPECTED_Q2.totals.vat_to_pay_sek, EXPECTED_Q3.totals.vat_to_pay_sek]))

    const { rows: balances } = await getPool().query<{ account: string; debit: number }>(
      `SELECT l.account_number AS account, sum(l.debit_amount - l.credit_amount)::float8 AS debit
         FROM public.journal_entry_lines l JOIN public.journal_entries e ON e.id = l.journal_entry_id
        WHERE e.company_id = $1 AND l.account_number BETWEEN '3000' AND '8999'
        GROUP BY 1 HAVING sum(l.debit_amount - l.credit_amount) <> 0 ORDER BY 1`,
      [closed.ctx.companyId],
    )
    const result = sumOre(balances.map(({ debit }) => debit))
    const line = (account_number: string, debit: number) => ({ account_number, debit_amount: Math.max(debit, 0), credit_amount: Math.max(-debit, 0) })
    const closing = await createJournalEntry(closed.ctx.supabase, closed.ctx.companyId, closed.ctx.userId, {
      fiscal_period_id: closed.fiscalPeriodId,
      entry_date: '2026-12-31',
      description: 'Årets resultat',
      source_type: linked ? 'year_end' : 'manual',
      lines: [...balances.map(({ account, debit }) => line(account, roundOre(-debit))), line('2099', result)],
    })
    if (linked) await getPool().query(`UPDATE public.fiscal_periods SET closing_entry_id = $2 WHERE id = $1`, [closed.fiscalPeriodId, closing.id])

    const after = await year()
    expect(after.sales).toEqual(before.sales)
    expect(after.totals).toEqual(before.totals)
    expect(after.warnings).toEqual(before.warnings)
    // The accounts really are empty in the ledger: the tie-out says what emptied them.
    expect(after.tie_out.rows[0]).toMatchObject({ ledger_sek: 0, other_sek: -before.tie_out.rows[0]!.figures_sek, difference_sek: 0 })
    expect(after.tie_out.ok).toBe(true)
  })

  // The fourth quarter has no verifikat of its own.
  it('names the invoices it cannot count, and is a nil return only without any', async () => {
    const { ctx, registrationId, fiscalPeriodId, customerIds, supplierIds } = await company(true)
    const q4 = async () => {
      const outcome = await vatRegistrationReport(ctx, { vat_registration_id: registrationId!, period_type: 'quarterly', year: 2026, period: 4 })
      if (!outcome.ok) throw new Error(JSON.stringify(outcome))
      return outcome.data
    }
    expect(await q4()).toMatchObject({ nil_return: true, warnings: [] })

    const invoice = async (number: string, over: { status?: string; net?: number } = {}) => {
      const { status = 'sent', net = 100 } = over
      const { rows } = await getPool().query<{ id: string }>(
        `INSERT INTO public.invoices
           (user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status, currency, exchange_rate,
            subtotal, vat_amount, total, vat_treatment, vat_registration_id, seller_vat_number, creation_complete)
         VALUES ($1, $2, $3, $4, '2026-10-05', '2026-11-04', $5, 'EUR', 11.5, $6, $7, $8, 'foreign_registration', $9, 'NL123456789B01', true)
         RETURNING id`,
        [ctx.userId, ctx.companyId, customerIds.get('dutch'), number, status, net, net * 0.21, net * 1.21, registrationId],
      )
      return rows[0]!.id
    }
    const sale = (vat: string, revenue: string) => [
      { account_number: '1510', debit_amount: 1_391.5, credit_amount: 0 },
      { account_number: revenue, debit_amount: 0, credit_amount: 1_150 },
      { account_number: vat, debit_amount: 0, credit_amount: 241.5 },
    ]
    const book = async (invoiceId: string, lines: ReturnType<typeof sale>, over: { date?: string; type?: 'invoice_created' | 'invoice_cash_payment' } = {}) => {
      const posted = await createJournalEntry(ctx.supabase, ctx.companyId, ctx.userId, {
        fiscal_period_id: fiscalPeriodId, entry_date: over.date ?? '2026-10-05', description: 'Faktura', source_type: over.type ?? 'invoice_created', source_id: invoiceId, lines,
      })
      if (over.type !== 'invoice_cash_payment') await getPool().query(`UPDATE public.invoices SET journal_entry_id = $2 WHERE id = $1`, [invoiceId, posted.id])
      return posted.id
    }

    await invoice('sent-only')
    await invoice('draft', { status: 'draft' })
    await invoice('withdrawn', { status: 'cancelled' })
    await invoice('nothing', { net: 0 })
    await book(await invoice('paid-when-issued'), sale('2680', '3110'), { type: 'invoice_cash_payment' })
    await book(await invoice('on-swedish-accounts'), sale('2611', '3001'))
    await book(await invoice('in-september'), sale('2680', '3110'), { date: '2026-09-30' })
    // Booked on the Swedish accounts, then corrected to the Dutch ones, and the other way round.
    await correctEntry(ctx.supabase, ctx.companyId, ctx.userId, await book(await invoice('corrected-here'), sale('2611', '3001')), sale('2680', '3110'))
    await correctEntry(ctx.supabase, ctx.companyId, ctx.userId, await book(await invoice('corrected-away'), sale('2680', '3110')), sale('2611', '3001'))
    const supplier = { ctx, registrationId, supplierId: supplierIds.get('dutch')! }
    await buy(supplier, { number: 'S-9', date: '2026-10-06', net: 100, vat: 21 })
    // Goods from another EU country belong to the 15th of the month after the delivery: August's to the third quarter.
    await buy(supplier, { number: 'S-10', date: '2026-10-10', delivered: '2026-08-20', net: 100, owed: 0.21 })
    await buy(supplier, { number: 'S-11', date: '2026-10-20', delivered: '2026-09-20', net: 100, owed: 0.21 })

    const report = await q4()
    expect(report.nil_return).toBe(false)
    const named = Object.fromEntries(report.warnings.map(({ code, documents }) => [code, documents.map((document) => document.number)]))
    expect(named.documents_not_booked).toEqual(['sent-only', 'S-9', 'S-11'])
    expect(named.documents_booked_elsewhere).toEqual(['corrected-away', 'on-swedish-accounts'])
    expect(named.documents_booked_in_other_period).toEqual(['in-september'])
    // The two that stand here: the credit of the third verifikat nets its own debit.
    expect(report.sales).toMatchObject([{ kind: 'local', rate: 21, base_sek: 2_300, vat_sek: 483, base: 200, vat: 42 }])
    expect(report.exchange).toMatchObject({ missing_vouchers: 0, translated_vouchers: 0 })
  }, 60_000)

  // 11 472.50 kr at the 11.4725 of 20 August is 1 000.00 euro, and its VAT of 2 409.23 kr is 210.00.
  it('takes a sale in kronor back at the rate it was declared at, and settles the refund in the next year', async () => {
    const { ctx, registrationId, fiscalPeriodId, customerIds, supplierIds } = await company(true)
    const month = async (period: number, year = 2026) => {
      const outcome = await vatRegistrationReport(ctx, { vat_registration_id: registrationId!, period_type: 'monthly', year, period })
      if (!outcome.ok) throw new Error(JSON.stringify(outcome))
      return outcome.data
    }
    const line = (account_number: string, debit: number) => ({ account_number, debit_amount: Math.max(debit, 0), credit_amount: Math.max(-debit, 0) })
    const { rows: [next] } = await getPool().query<{ id: string }>(
      `INSERT INTO public.fiscal_periods (user_id, company_id, name, period_start, period_end) VALUES ($1, $2, '2027', '2027-01-01', '2027-12-31') RETURNING id`,
      [ctx.userId, ctx.companyId],
    )
    type Source = { type: 'invoice_created' | 'credit_note' | 'supplier_invoice_registered' | 'opening_balance' | 'manual'; id?: string }
    const post = async (entry_date: string, source: Source, lines: Array<ReturnType<typeof line>>) =>
      (await createJournalEntry(ctx.supabase, ctx.companyId, ctx.userId, {
        fiscal_period_id: entry_date < '2027' ? fiscalPeriodId : next!.id, entry_date, description: 'Faktura', source_type: source.type, source_id: source.id, lines,
      })).id
    const inKronor = async (number: string, date: string, credits: string | null) => {
      const { rows } = await getPool().query<{ id: string }>(
        `INSERT INTO public.invoices
           (user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status, currency,
            subtotal, vat_amount, total, vat_treatment, vat_registration_id, seller_vat_number, credited_invoice_id, creation_complete)
         VALUES ($1, $2, $3, $4, $5, $5, 'sent', 'SEK', 11472.5, 2409.23, 13881.73, 'foreign_registration', $6, 'NL123456789B01', $7, true) RETURNING id`,
        [ctx.userId, ctx.companyId, customerIds.get('dutch'), number, date, registrationId, credits],
      )
      return rows[0]!.id
    }
    const sale = [line('1510', 13_881.73), line('3110', -11_472.5), line('2680', -2_409.23)]
    const sold = await inKronor('K-1', '2026-08-20', null)
    await post('2026-08-20', { type: 'invoice_created', id: sold }, sale)
    await post('2026-09-30', { type: 'manual' }, [line('2680', 2_409.23), line('2683', -2_409.23)])
    await post('2026-10-05', { type: 'credit_note', id: await inKronor('K-2', '2026-10-05', sold) }, sale.map((each) => line(each.account_number, each.credit_amount - each.debit_amount)))

    // At October's own rate, 11.44, it would take back 1 002.84 and 210.60.
    resetEcbRatesForTests()
    ecbRequests.length = 0
    const october = await month(10)
    expect(october.sales).toMatchObject([{ kind: 'local', rate: 21, base: -1_000, vat: -210, base_sek: -11_472.5, vat_sek: -2_409.23 }])
    expect(october.totals).toMatchObject({ vat_to_pay: -210, vat_to_pay_sek: -2_409.23 })
    expect(october.warnings).toEqual([])
    expect(ecbRequests).toHaveLength(1)
    expect(ecbRequests[0]).toContain('endPeriod=2026-08-20')

    // The new year opens with the refund, which is not twice what October left. It is cleared: the account was below zero.
    await post('2027-01-01', { type: 'opening_balance' }, [line('2680', 2_409.23), line('2099', -2_409.23)])
    await post('2027-02-20', { type: 'manual' }, [line('2683', 2_409.23), line('2680', -2_409.23)])
    expect(await month(2, 2027)).toMatchObject({ settlements: [{ output_vat_sek: 2_409.23, settled_sek: -2_409.23 }], warnings: [], nil_return: true })
    // The same lines again, with nothing on the account: the VAT of a sale typed on the wrong account.
    await post('2027-03-20', { type: 'manual' }, [line('2683', 2_409.23), line('2680', -2_409.23)])
    expect(await month(3, 2027)).toMatchObject({ warnings: [{ code: 'settlement_not_due' }], nil_return: false })
    // Taken back in March. In August nothing is below zero: 2026 is in the opening balance, and counts once.
    await post('2027-03-25', { type: 'manual' }, [line('2680', 2_409.23), line('2683', -2_409.23)])
    await post('2027-08-20', { type: 'manual' }, [line('2680', -2_409.23), line('2683', 2_409.23)])
    expect(await month(8, 2027)).toMatchObject({ settlements: [{ output_vat_sek: 2_409.23 }], warnings: [{ code: 'settlement_not_due' }] })

    // 100.00 and 21.00 of VAT, half of it deducted: the other 10.50 is in the cost.
    const supplier = { ctx, registrationId, supplierId: supplierIds.get('dutch')! }
    const partly = await buy(supplier, { number: 'S-12', date: '2026-05-10', net: 110.5, vat: 10.5 })
    const booked = await post('2026-05-10', { type: 'supplier_invoice_registered', id: partly }, [line('4010', 1_270.75), line('2682', 120.75), line('2440', -1_391.5)])
    await getPool().query(`UPDATE public.supplier_invoices SET registration_journal_entry_id = $2 WHERE id = $1`, [partly, booked])
    expect(await month(5)).toMatchObject({
      purchases: [{ kind: 'local_vat', rate: 21, base: 100, vat_deductible: 10.5, vat_deductible_sek: 120.75 }],
      warnings: [],
    })
  }, 60_000)

  it('gives a corrected verifikat the rate it had, or its right day’s, and knows a refund by what the quarter left', async () => {
    const { ctx, registrationId, fiscalPeriodId } = await company(true)
    const quarter = async (period: number) => {
      const outcome = await vatRegistrationReport(ctx, { vat_registration_id: registrationId!, period_type: 'quarterly', year: 2026, period })
      if (!outcome.ok) throw new Error(JSON.stringify(outcome))
      return outcome.data
    }
    type Line = Parameters<typeof correctEntry>[4][number]
    const line = (account_number: string, debit: number, over: Partial<Line> = {}): Line =>
      ({ account_number, debit_amount: Math.max(debit, 0), credit_amount: Math.max(-debit, 0), ...over })
    const type = async (entry_date: string, lines: Line[]) =>
      (await createJournalEntry(ctx.supabase, ctx.companyId, ctx.userId, { fiscal_period_id: fiscalPeriodId, entry_date, description: 'Eget verifikat', source_type: 'manual', lines })).id
    const euSale = (sek: number, over: Partial<Line> = {}) => [line('1930', sek, over), line('3113', -sek)]

    // The correction dialog sends kronor alone: the rate is the one on the first verifikat.
    const sold = await type('2026-10-05', euSale(11_300, { currency: 'EUR', amount_in_currency: 1_000, exchange_rate: 11.3 }))
    await correctEntry(ctx.supabase, ctx.companyId, ctx.userId, sold, euSale(12_430))
    expect((await quarter(4)).sales).toMatchObject([{ kind: 'eu', base: 1_100, base_sek: 12_430 }])
    // Moved from August, at 11.4725, to September, at 11.44.
    const wrongDay = await type('2026-08-20', euSale(11_472.5))
    await correctEntry(ctx.supabase, ctx.companyId, ctx.userId, wrongDay, euSale(11_440), { newEntryDate: '2026-09-10' })
    const before = EXPECTED_Q3.sales.find((row) => row.kind === 'eu')!
    expect((await quarter(3)).sales.find((row) => row.kind === 'eu')).toMatchObject({ base: before.base + 1_000, base_sek: before.base_sek + 11_440 })

    await type('2026-11-10', [line('4010', 1_000), line('2682', 210), line('1930', -1_210, { currency: 'EUR', amount_in_currency: 110, exchange_rate: 11 })])
    await type('2026-12-31', [line('2440', 210), line('2682', -210)])
    await type('2026-12-31', [line('2440', 100), line('2682', -100)])
    const report = await quarter(4)
    expect(report.totals.input_vat_sek).toBe(210)
    expect(report.settlements).toMatchObject([{ input_vat_sek: -210 }])
    expect(report.unplaced).toMatchObject([{ reason: 'vat_without_purchase', input_vat_sek: -100 }])
    expect(report.warnings.map(({ code }) => code)).toEqual(['vat_without_purchase', 'eu_buyer_missing'])
    expect(report.tie_out.ok).toBe(true)
  }, 60_000)

  // In October a supplier credits 100.00 euro of VAT and nothing else: 1 150.00 kr at its 11.5, corrected to half of it.
  it('knows the payment for a corrected credit note, whatever older VAT is on the account', async () => {
    const { ctx, registrationId, fiscalPeriodId, supplierIds } = await company(true)
    const line = (account_number: string, debit: number) => ({ account_number, debit_amount: Math.max(debit, 0), credit_amount: Math.max(-debit, 0) })
    const post = async (entry_date: string, lines: Array<ReturnType<typeof line>>, creditNote?: string) =>
      (await createJournalEntry(ctx.supabase, ctx.companyId, ctx.userId, {
        fiscal_period_id: fiscalPeriodId, entry_date, description: 'Eget verifikat', source_type: creditNote ? 'supplier_credit_note' : 'manual', source_id: creditNote, lines,
      })).id
    await post('2026-01-15', [line('4010', 25_000), line('2682', 5_000), line('1930', -30_000)])
    const credited = await buy({ ctx, registrationId, supplierId: supplierIds.get('dutch')! }, { number: 'S-13', date: '2026-10-08', net: 0, vat: 100, credit: true })
    const booked = await post('2026-10-08', [line('2440', 1_150), line('2682', -1_150)], credited)
    await getPool().query(`UPDATE public.supplier_invoices SET registration_journal_entry_id = $2 WHERE id = $1`, [credited, booked])
    await correctEntry(ctx.supabase, ctx.companyId, ctx.userId, booked, [line('2440', 575), line('2682', -575)])
    await post('2026-11-10', [line('2682', 575), line('1930', -575)])
    expect(await vatRegistrationReport(ctx, { vat_registration_id: registrationId!, period_type: 'monthly', year: 2026, period: 11 })).toMatchObject({
      ok: true, data: { settlements: [{ input_vat_sek: 575 }], totals: { input_vat_sek: 0 }, warnings: [], nil_return: true },
    })
  }, 60_000)

  it('counts VAT paid to Customs, whatever the quarters before it held, and takes a month for a filing period when read by month', async () => {
    const { ctx, registrationId, fiscalPeriodId } = await company(true)
    const read = async (period_type: 'monthly' | 'quarterly', period: number) => {
      const outcome = await vatRegistrationReport(ctx, { vat_registration_id: registrationId!, period_type, year: 2026, period })
      if (!outcome.ok) throw new Error(JSON.stringify(outcome))
      return outcome.data
    }
    const type = (entry_date: string, lines: Array<[account_number: string, debit: number]>) =>
      createJournalEntry(ctx.supabase, ctx.companyId, ctx.userId, {
        fiscal_period_id: fiscalPeriodId, entry_date, description: 'Eget verifikat', source_type: 'manual',
        lines: lines.map(([account_number, debit]) => ({ account_number, debit_amount: Math.max(debit, 0), credit_amount: Math.max(-debit, 0) })),
      })
    const before = await read('quarterly', 3)
    // The first quarter is settled in April, as every quarter is. The second then holds 1 000 less than the first did.
    const second = (await read('quarterly', 2)).totals.input_vat_sek
    const first = second + 1_000
    await type('2026-01-15', [['4010', 5 * first], ['2682', first], ['1930', -6 * first]])
    await type('2026-04-30', [['2683', first], ['2682', -first]])
    await type('2026-08-12', [['2682', 1_000], ['1930', -1_000]])
    const third = await read('quarterly', 3)
    expect(third.settlements).toEqual(before.settlements)
    expect(third.totals.input_vat_sek).toBe(roundOre(before.totals.input_vat_sek + 1_000))

    // Filed by month: November claims what October added, although no quarter has ended.
    await type('2026-10-05', [['4010', 3_000], ['2682', 630], ['1930', -3_630]])
    await type('2026-11-12', [['2440', 630], ['2682', -630]])
    expect(await read('monthly', 11)).toMatchObject({ settlements: [{ input_vat_sek: -630 }], warnings: [], nil_return: true })
    // By quarter it claims nothing that is over.
    expect((await read('quarterly', 4)).unplaced).toMatchObject([{ reason: 'vat_without_purchase', input_vat_sek: -630 }])

    // August claims the second quarter, whose output VAT was settled in July, whatever nobody claimed of the first.
    await type('2026-03-15', [['4010', 25_000], ['2682', 5_000], ['1930', -30_000]])
    await type('2026-05-10', [['4010', 10_000], ['2682', 2_000], ['1930', -12_000]])
    await type('2026-08-05', [['2440', 2_000], ['2682', -2_000]])
    const [july, september] = before.settlements
    expect((await read('quarterly', 3)).settlements).toMatchObject([july, { input_vat_sek: -2_000 }, september])
    // The third was cleared on its last day, all but the 1 000: October cannot claim all of it again.
    await type('2026-10-20', [['2440', third.totals.input_vat_sek], ['2682', -third.totals.input_vat_sek]])
    expect(await read('quarterly', 4)).toMatchObject({ settlements: [], unplaced: [{ input_vat_sek: -third.totals.input_vat_sek }, { input_vat_sek: -630 }] })
  }, 60_000)

  it('refuses another company’s registration, and a fifth quarter', async () => {
    const input = { vat_registration_id: dutch.registrationId!, year: 2026, period: 3 }
    await expect(vatRegistrationReport(swedish.ctx, input)).resolves.toMatchObject({ ok: false, code: 'VAT_REGISTRATION_NOT_FOUND' })
    await expect(vatRegistrationReport(dutch.ctx, { ...input, period: 5 })).resolves.toMatchObject({ ok: false, code: 'VALIDATION_ERROR' })
  })

  it('leaves the Swedish return as it is without the Dutch verifikat', async () => {
    const swedishReturn = async ({ ctx }: { ctx: OperationContext }) =>
      (await calculateVatDeclaration(ctx.supabase, ctx.companyId, QUARTER.period_type, QUARTER.year, QUARTER.period)).rutor
    const withDutch = await swedishReturn(dutch)
    expect(withDutch).toMatchObject(EXPECTED_SWEDISH_Q3.rutor)
    expect(withDutch).toEqual(await swedishReturn(swedish))
  })

  it('leaves the periodisk sammanställning as it is, for the same German buyer', async () => {
    const list = async ({ ctx }: { ctx: OperationContext }) => {
      const { rows, warnings, totals, reconciliation } =
        await generatePeriodiskSammanstallning(ctx.supabase, ctx.companyId, QUARTER.period_type, QUARTER.year, QUARTER.period)
      // The two companies' customer cards have ids of their own.
      return {
        rows: rows.map((row) => ({ ...row, customerId: null, customers: row.customers.length })),
        warnings: warnings.map((warning) => ({ ...warning, customerId: null })),
        totals,
        reconciliation,
      }
    }
    const withDutch = await list(dutch)
    expect(withDutch.rows).toMatchObject(EXPECTED_SWEDISH_Q3.periodisk_sammanstallning)
    expect(withDutch.totals).toMatchObject({ goods: EXPECTED_SWEDISH_Q3.rutor.ruta35, grand: EXPECTED_SWEDISH_Q3.rutor.ruta35 })
    expect(withDutch).toEqual(await list(swedish))
  })

  it('asked PostgREST for nothing the shim could not answer', () => {
    expect(shim.rest!.unsupported).toEqual([])
  })
})
