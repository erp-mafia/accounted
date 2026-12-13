/**
 * The year's own currency revaluation is posted once per fiscal year, also
 * when two requests run it at once: two year-end closes from a double click
 * on Verkställ or from two tabs, or the close beside the v1 currency
 * revaluation door. executeCurrencyRevaluation
 * (lib/bookkeeping/currency-revaluation.ts) reads whether the year has its
 * revaluation and then posts it, so two requests that both read before
 * either posted each posted one, and the year's foreign-currency items were
 * valued twice on the balansdag (ÅRL 4 kap. 13 §; BFNAR 2012:1 punkt 30.3;
 * BFNAR 2016:10 punkterna 13.5 and 17.8: once, at the balansdag rate).
 *
 * Over a real PostgREST and Postgres. Riksbanken is the one thing faked: the
 * balansdag's rate is set here.
 */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/currency/riksbanken', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/currency/riksbanken')>()),
  // EUR at 11,80 on the balansdag of 2025.
  fetchExchangeRate: vi.fn(async (currency: string, date: Date) => {
    const iso = date.toISOString().slice(0, 10)
    return currency === 'EUR' && iso === '2025-12-31' ? { currency: 'EUR', rate: 11.8, date: iso } : null
  }),
}))

import { executeCurrencyRevaluation } from '@/lib/bookkeeping/currency-revaluation'
import { reverseEntry } from '@/lib/bookkeeping/engine'
import { CurrencyRevaluationAlreadyExistsError } from '@/lib/bookkeeping/errors'
import { executeYearEndClosing } from '@/lib/core/bookkeeping/year-end-service'
import { whenInitialized } from '@/lib/initialized'
import { linkBasisColumns } from '@/lib/links/stamp'
import { insertFiscalPeriod, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const BALANSDAG = '2025-12-31'

const previousPostingEvents = process.env.POSTING_EVENTS

beforeAll(async () => {
  // As production posts: every verifikat linked to the business event it books.
  process.env.POSTING_EVENTS = 'strict'
  await whenInitialized()
}, 180_000)

afterAll(() => {
  if (previousPostingEvents === undefined) delete process.env.POSTING_EVENTS
  else process.env.POSTING_EVENTS = previousPostingEvents
})

interface Company {
  userId: string
  companyId: string
  /** 2025, ended: the year closed here. */
  year: string
  /** 2026, the next year, open. */
  nextYear: string
}

/**
 * An aktiebolag whose 2025 has ended, with one open invoice of 1 250 EUR
 * booked at 11,00. At 11,80 on the balansdag it is worth 1 000 kr more:
 * 1510 debit and 3960 credit 1 000 kr.
 */
async function companyWithEuroInvoice(): Promise<Company> {
  const seed = await seedCompany()
  const pool = getPool()
  const year = await insertFiscalPeriod({
    userId: seed.userId,
    companyId: seed.companyId,
    periodStart: '2025-01-01',
    periodEnd: BALANSDAG,
    name: '2025',
  })
  await pool.query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, accounting_method)
     VALUES ($1, $2, 'Valuta AB', 'accrual')`,
    [seed.userId, seed.companyId],
  )
  // The accounts the valuation posts to are in the chart, as for a company
  // that has invoiced in euro and been valued before. Missing, both requests
  // would add them to the chart at once (backfillStandardBASAccounts), and
  // one could be refused there before it reached the posting judged here.
  await pool.query(
    `INSERT INTO public.chart_of_accounts
       (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
     VALUES ($1, $2, '1510', 'Kundfordringar', 1, 'asset', 'debit'),
            ($1, $2, '3960', 'Valutakursvinster på fordringar och skulder av rörelsekaraktär', 3, 'revenue', 'credit')`,
    [seed.userId, seed.companyId],
  )
  const customerId = randomUUID()
  await pool.query(
    `INSERT INTO public.customers (id, user_id, company_id, name, customer_type, country)
     VALUES ($1, $2, $3, 'Kund AB', 'swedish_business', 'SE')`,
    [customerId, seed.userId, seed.companyId],
  )
  await pool.query(
    `INSERT INTO public.invoices
       (id, user_id, company_id, customer_id, invoice_number, invoice_date, due_date, status, document_type,
        currency, exchange_rate, subtotal, vat_amount, total, paid_amount, remaining_amount, vat_treatment)
     VALUES ($1, $2, $3, $4, $5, '2025-06-10', '2025-07-10', 'sent', 'invoice',
             'EUR', 11, 1000, 250, 1250, 0, 1250, 'standard_25')`,
    [randomUUID(), seed.userId, seed.companyId, customerId, `F-${randomUUID().slice(0, 8)}`],
  )
  return { userId: seed.userId, companyId: seed.companyId, year, nextYear: seed.fiscalPeriodId }
}

interface EntryRow {
  year: string
  entry_date: string
  status: string
  source_type: string
  named: boolean
  voucher_series: string
  voucher_number: number
}

/** Every verifikat of the company but the cancelled drafts, by year, series and number. */
async function ledger(company: Company): Promise<EntryRow[]> {
  const { rows } = await getPool().query<EntryRow>(
    `SELECT fp.name AS year, je.entry_date::text AS entry_date, je.status, je.source_type,
            je.source_id IS NOT NULL AS named, je.voucher_series, je.voucher_number
       FROM public.journal_entries je
       JOIN public.fiscal_periods fp ON fp.id = je.fiscal_period_id
      WHERE je.company_id = $1 AND je.status <> 'cancelled'
      ORDER BY fp.period_start, je.voucher_series, je.voucher_number, je.created_at`,
    [company.companyId],
  )
  return rows
}

/** The posted currency revaluations of `year` that are its own (no source_id), with the 1510 amount each posts. */
async function yearRevaluations(company: Company, year: string): Promise<Array<{ entry_date: string; debit_1510: number }>> {
  const { rows } = await getPool().query<{ entry_date: string; debit_1510: number }>(
    `SELECT je.entry_date::text AS entry_date,
            (SELECT coalesce(sum(l.debit_amount - l.credit_amount), 0)::float8
               FROM public.journal_entry_lines l
              WHERE l.journal_entry_id = je.id AND l.account_number = '1510') AS debit_1510
       FROM public.journal_entries je
      WHERE je.company_id = $1 AND je.fiscal_period_id = $2
        AND je.source_type = 'currency_revaluation' AND je.source_id IS NULL AND je.status = 'posted'
      ORDER BY je.voucher_number`,
    [company.companyId, year],
  )
  return rows
}

/** The voucher numbers drawn in each series of `year`, in order. */
async function numbersDrawn(company: Company, year: string): Promise<Record<string, number>> {
  const { rows } = await getPool().query<{ voucher_series: string; last_number: number }>(
    `SELECT voucher_series, last_number FROM public.voucher_sequences
      WHERE company_id = $1 AND fiscal_period_id = $2 ORDER BY voucher_series`,
    [company.companyId, year],
  )
  return Object.fromEntries(rows.map((row) => [row.voucher_series, row.last_number]))
}

/** A point where a request waits, the first time it comes there, until released. */
function stop() {
  let reach!: () => void
  const reached = new Promise<void>((resolve) => {
    reach = resolve
  })
  let release!: () => void
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  let passed = false
  return {
    reached,
    release,
    wait: async () => {
      if (passed) return
      passed = true
      reach()
      await released
    },
  }
}

/**
 * A client that waits at two points. At its first draft insert: a request
 * that has read the year and stopped before its first write, as two requests
 * are when they run side by side. At its first change of a fiscal year: a
 * close on its way to lock the year.
 */
function heldWriter() {
  const write = stop()
  const yearChange = stop()
  const client = createToolPgClient({
    beforeRequest: async (method, url) => {
      const { pathname } = new URL(url)
      if (method === 'POST' && pathname === '/journal_entries') await write.wait()
      if (method === 'PATCH' && pathname === '/fiscal_periods') await yearChange.wait()
    },
  })
  return { client, write, yearChange }
}

type Outcome<T> = { ok: true; value: T } | { ok: false; error: unknown }

function settle<T>(promise: Promise<T>): Promise<Outcome<T>> {
  return promise.then(
    (value) => ({ ok: true as const, value }),
    (error: unknown) => ({ ok: false as const, error }),
  )
}

/**
 * Run `count` requests side by side, each on a held client: wait until every
 * one has read the year and reached its first write, then let them all go.
 * A request that settles before its first write fails the test with what it
 * settled with, rather than leave the wait hanging.
 *
 * A close goes on to lock the year once every other request is answered, or
 * has come as far itself. A locked year takes no write at all, so a request
 * refused after the lock could not cancel its own draft there, and which of
 * the two came first was left to the clock.
 */
async function sideBySide<T>(count: number, run: (client: ReturnType<typeof createToolPgClient>) => Promise<T>) {
  const held = Array.from({ length: count }, () => heldWriter())
  const runs = held.map((writer) => settle(run(writer.client)))
  await Promise.all(
    held.map((writer, i) =>
      Promise.race([
        writer.write.reached,
        runs[i]!.then((outcome) => {
          throw new Error(`request ${i} settled before its first write: ${JSON.stringify(outcome, ['ok', 'name', 'message', 'error'])}`)
        }),
      ]),
    ),
  )
  for (const writer of held) writer.write.release()
  held.forEach((writer, i) => {
    const others = held.map((other, j) => (j === i ? null : Promise.race([runs[j]!, other.yearChange.reached])))
    void Promise.all(others).then(writer.yearChange.release)
  })
  return Promise.all(runs)
}

describe("the year's own currency revaluation, posted once", () => {
  it('two year-end closes at once (a double click, two tabs): one revaluation and one close; the other is refused and posts nothing', async () => {
    const company = await companyWithEuroInvoice()

    // Both have checked the year and read that it has no revaluation before either writes.
    const outcomes = await sideBySide(2, (client) =>
      executeYearEndClosing(client, company.companyId, company.userId, company.year, () => ({
        linkBasis: linkBasisColumns('user_created'),
      })),
    )

    // The year valued once: 1 250 EUR at 11,80 against 11,00.
    expect(await yearRevaluations(company, company.year)).toEqual([{ entry_date: BALANSDAG, debit_1510: 1000 }])
    // One close went through, whole; the other was refused before it posted anything.
    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1)
    const refused = outcomes.find((outcome) => !outcome.ok)
    expect(refused?.ok === false && refused.error).toBeInstanceOf(CurrencyRevaluationAlreadyExistsError)
    expect(await ledger(company)).toEqual([
      expect.objectContaining({ year: '2025', status: 'posted', source_type: 'currency_revaluation', named: false, voucher_number: 1 }),
      expect.objectContaining({ year: '2025', status: 'posted', source_type: 'year_end', voucher_number: 1 }),
      expect.objectContaining({ year: '2026', status: 'posted', source_type: 'currency_revaluation', named: true, entry_date: '2026-01-01' }),
      expect.objectContaining({ year: '2026', status: 'posted', source_type: 'opening_balance' }),
      expect.objectContaining({ year: '2026', status: 'posted', source_type: 'result_appropriation' }),
    ])
    const { rows: closed } = await getPool().query<{ is_closed: boolean }>(
      `SELECT is_closed FROM public.fiscal_periods WHERE id = $1`,
      [company.year],
    )
    expect(closed[0]?.is_closed).toBe(true)
  })

  it('two revaluation runs on the balansdag at once (the close beside the v1 door): one posts, the other is refused, no number drawn, no draft left', async () => {
    const company = await companyWithEuroInvoice()

    const outcomes = await sideBySide(2, (client) =>
      executeCurrencyRevaluation(client, company.companyId, BALANSDAG, company.year, company.userId),
    )

    expect(outcomes.filter((outcome) => outcome.ok)).toHaveLength(1)
    const refused = outcomes.find((outcome) => !outcome.ok)
    expect(refused?.ok === false && refused.error).toBeInstanceOf(CurrencyRevaluationAlreadyExistsError)
    expect(await yearRevaluations(company, company.year)).toEqual([{ entry_date: BALANSDAG, debit_1510: 1000 }])
    // The refused request drew no voucher number and left no draft.
    expect(await numbersDrawn(company, company.year)).toEqual({ A: 1 })
    expect((await ledger(company)).map((entry) => entry.status)).toEqual(['posted'])
  })

  it('a revaluation stornoed, as a reopened year does, is valued again: only a posted one counts', async () => {
    const company = await companyWithEuroInvoice()
    const client = createToolPgClient()
    const valued = await executeCurrencyRevaluation(client, company.companyId, BALANSDAG, company.year, company.userId)
    await expect(
      executeCurrencyRevaluation(client, company.companyId, BALANSDAG, company.year, company.userId),
    ).rejects.toBeInstanceOf(CurrencyRevaluationAlreadyExistsError)
    await reverseEntry(client, company.companyId, company.userId, valued!.entry.id)

    const again = await executeCurrencyRevaluation(client, company.companyId, BALANSDAG, company.year, company.userId)

    expect(again?.entry.status).toBe('posted')
    expect(await yearRevaluations(company, company.year)).toEqual([{ entry_date: BALANSDAG, debit_1510: 1000 }])
  })
})
