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
  // EUR at 11,80 on the balansdag of 2025, and at 11,40 on the last of November.
  fetchExchangeRate: vi.fn(async (currency: string, date: Date) => {
    const rates: Record<string, number> = { '2025-11-30': 11.4, '2025-12-31': 11.8 }
    const iso = date.toISOString().slice(0, 10)
    return currency === 'EUR' && rates[iso] ? { currency: 'EUR', rate: rates[iso], date: iso } : null
  }),
}))

import { executeCurrencyRevaluation } from '@/lib/bookkeeping/currency-revaluation'
import { createJournalEntry, reverseEntry } from '@/lib/bookkeeping/engine'
import { CurrencyRevaluationAlreadyExistsError, CurrencyRevaluationCorrectionOwnFlowError } from '@/lib/bookkeeping/errors'
import { correctEntry, recordateEntry } from '@/lib/core/bookkeeping/storno-service'
import { executeYearEndClosing } from '@/lib/core/bookkeeping/year-end-service'
import { userFacingCode } from '@/lib/errors/user-facing'
import { whenInitialized } from '@/lib/initialized'
import { linkBasisColumns } from '@/lib/links/stamp'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { validateYearEndReadiness } from '@/lib/core/bookkeeping/year-end-service'
import { insertFiscalPeriod, insertTransaction, seedCompany } from '@/tests/pg/fixtures'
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
  // that has invoiced in euro and been valued before.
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

describe("a rättelse of the year's own currency revaluation", () => {
  // The corrected verifikat has the type correction, so the close read the
  // year as not valued, booked the whole revaluation beside it and closed:
  // 1510 at 1 900 kr, 900 kr of it never turned back in the next year.
  it('by storno and a corrected or a moved copy is refused with nothing written; stornoed, the close values the year once', async () => {
    const company = await companyWithEuroInvoice()
    const client = createToolPgClient()
    const valued = await executeCurrencyRevaluation(client, company.companyId, BALANSDAG, company.year, company.userId)
    const before = await ledger(company)
    const lines = [
      { account_number: '1510', debit_amount: 900, credit_amount: 0 },
      { account_number: '3960', debit_amount: 0, credit_amount: 900 },
    ]
    const lockBooksThrough = async (date: string | null) => {
      const { rowCount } = await getPool().query(
        `UPDATE public.company_settings SET bookkeeping_locked_through = $2 WHERE company_id = $1`,
        [company.companyId, date],
      )
      expect(rowCount).toBe(1)
    }

    const corrected = await settle(correctEntry(client, company.companyId, company.userId, valued!.entry.id, lines))
    const moved = await settle(recordateEntry(client, company.companyId, company.userId, valued!.entry.id, '2025-12-30'))
    // Behind the lock date the pair landed in the next year and the
    // revaluation stayed posted: the close stopped on it, and Återför was
    // refused as done already.
    await lockBooksThrough(BALANSDAG)
    const behindLock = await settle(
      correctEntry(client, company.companyId, company.userId, valued!.entry.id, lines, { inFirstOpenPeriodWhenLocked: true }),
    )
    await lockBooksThrough(null)

    for (const outcome of [corrected, moved, behindLock]) {
      const refusal = outcome.ok ? undefined : outcome.error
      expect(refusal).toBeInstanceOf(CurrencyRevaluationCorrectionOwnFlowError)
      expect(refusal).toMatchObject({ code: 'CURRENCY_REVALUATION_CORRECTION_OWN_FLOW', journalEntryId: valued!.entry.id })
    }
    expect(await ledger(company)).toEqual(before)
    expect(await numbersDrawn(company, company.year)).toEqual({ A: 1 })

    // The way out the refusal names.
    await reverseEntry(client, company.companyId, company.userId, valued!.entry.id)
    const closed = await settle(
      executeYearEndClosing(client, company.companyId, company.userId, company.year, () => ({
        linkBasis: linkBasisColumns('user_created'),
      })),
    )
    expect(closed).toMatchObject({ ok: true })
    expect(await balances(company, company.year)).toMatchObject({ '1510': 1000, '3960': -1000 })
    // The opening balance and the återföring: the next year is back on the booked rate.
    expect((await balances(company, company.nextYear))['1510']).toBeUndefined()
  })
})

/** A verifikat of 250 kr on class 9 against the bank, posted through the engine; `sign` -1 books it back. */
function bookClass9(company: Company, sign: 1 | -1) {
  const [debit, credit] = sign === 1 ? ['9110', '1930'] : ['1930', '9110']
  return createJournalEntry(createToolPgClient(), company.companyId, company.userId, {
    fiscal_period_id: company.year,
    entry_date: '2025-12-30',
    description: 'Internredovisning',
    source_type: 'manual',
    lines: [
      { account_number: debit!, debit_amount: 250, credit_amount: 0 },
      { account_number: credit!, debit_amount: 0, credit_amount: 250 },
    ],
  })
}

/** What the posted and reversed verifikat of `year` leave on each account that is not zero. */
async function balances(company: Company, year: string): Promise<Record<string, number>> {
  const { rows } = await getPool().query<{ account_number: string; net: number }>(
    `SELECT l.account_number, sum(l.debit_amount - l.credit_amount)::float8 AS net
       FROM public.journal_entry_lines l
       JOIN public.journal_entries je ON je.id = l.journal_entry_id
      WHERE je.company_id = $1 AND je.fiscal_period_id = $2 AND je.status IN ('posted', 'reversed')
      GROUP BY l.account_number HAVING sum(l.debit_amount - l.credit_amount) <> 0
      ORDER BY l.account_number`,
    [company.companyId, year],
  )
  return Object.fromEntries(rows.map((row) => [row.account_number, row.net]))
}

const close = (client: ReturnType<typeof createToolPgClient>, company: Company) =>
  executeYearEndClosing(client, company.companyId, company.userId, company.year, () => ({
    linkBasis: linkBasisColumns('user_created'),
  }))

describe('a revaluation booked alone before the close (the v1 and the MCP door)', () => {
  it.each([
    ['on the balansdag', BALANSDAG],
    ['on another day of the year', '2025-11-30'],
  ])('%s: readiness says to take it back, the close posts nothing beside it, and runs once that is done', async (_when, day) => {
    const company = await companyWithEuroInvoice()
    const client = createToolPgClient()
    const readiness = () => validateYearEndReadiness(client, company.companyId, company.userId, company.year)
    expect(await readiness()).toMatchObject({ ready: true, blockers: [] })
    const booked = await executeCurrencyRevaluation(client, company.companyId, day, company.year, company.userId)

    const { blockers } = await readiness()
    expect(blockers.map((blocker) => blocker.code)).toEqual(['CURRENCY_REVALUATION_ALREADY_EXISTS'])
    // The verifikat by number and date: a year after a closed one also holds the återföring of the last.
    expect(blockers[0].message).toContain(`(verifikat ${formatVoucher(booked!.entry)}, ${day})`)
    const before = await ledger(company)
    const refused = await settle(close(client, company))
    expect(refused.ok === false && refused.error).toBeInstanceOf(CurrencyRevaluationAlreadyExistsError)
    expect(await ledger(company)).toEqual(before)

    await reverseEntry(client, company.companyId, company.userId, booked!.entry.id)
    expect(await readiness()).toMatchObject({ ready: true, blockers: [] })
    expect(await settle(close(client, company))).toMatchObject({ ok: true })
    expect(await yearRevaluations(company, company.year)).toEqual([{ entry_date: BALANSDAG, debit_1510: 1000 }])
  })
})

describe('a close stopped after the revaluation is posted', () => {
  /** The company, and a client under which a colleague posts on class 9 once the close has read the year as ready. */
  async function closeWithLateClass9(beforeRequest?: (method: string, pathname: string) => void) {
    const company = await companyWithEuroInvoice()
    await getPool().query(
      `INSERT INTO public.chart_of_accounts
         (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
       VALUES ($1, $2, '1930', 'Företagskonto', 1, 'asset', 'debit'),
              ($1, $2, '9110', 'Internredovisning', 9, 'expense', 'debit')
       ON CONFLICT DO NOTHING`,
      [company.userId, company.companyId],
    )
    let posted = false
    const client = createToolPgClient({
      beforeRequest: async (method, url) => {
        const { pathname } = new URL(url)
        if (!posted && method === 'POST' && pathname === '/journal_entries') {
          posted = true
          await bookClass9(company, 1)
        }
        beforeRequest?.(method, pathname)
      },
    })
    return { company, client }
  }

  it('takes the revaluation and its återföring back with the closing entry, and the same close runs again once corrected', async () => {
    const { company, client } = await closeWithLateClass9()

    const stopped = await settle(close(client, company))

    expect(stopped.ok === false && userFacingCode(stopped.error)).toBe('YEAR_END_CLASS_9_NOT_ZERO')
    // Only the colleague's verifikat is left in effect, in either year.
    expect(await balances(company, company.year)).toEqual({ '1930': -250, '9110': 250 })
    expect(await balances(company, company.nextYear)).toEqual({})

    await bookClass9(company, -1)
    const again = await settle(close(createToolPgClient(), company))

    expect(again).toMatchObject({ ok: true })
    // The year valued once, closed, and turned back once in the next.
    expect(await yearRevaluations(company, company.year)).toEqual([{ entry_date: BALANSDAG, debit_1510: 1000 }])
    const standing = (await ledger(company)).filter((entry) => entry.year === '2026' && entry.status === 'posted' && entry.named)
    expect(standing.filter((entry) => entry.source_type === 'currency_revaluation')).toHaveLength(1)
    const { rows: closed } = await getPool().query<{ is_closed: boolean }>(
      `SELECT is_closed FROM public.fiscal_periods WHERE id = $1`,
      [company.year],
    )
    expect(closed[0]?.is_closed).toBe(true)
  })

  it('a closing entry whose storno fails keeps the revaluation it was measured with', async () => {
    // The close's fourth verifikat is the storno of its closing entry, after
    // the revaluation, the återföring and the closing entry itself.
    let drafts = 0
    const { company, client } = await closeWithLateClass9((method, pathname) => {
      if (method === 'POST' && pathname === '/journal_entries' && (drafts += 1) === 4) throw new Error('connection lost')
    })

    const stopped = await settle(close(client, company))

    expect(stopped.ok === false && userFacingCode(stopped.error)).toBe('YEAR_END_CLASS_9_NOT_ZERO')
    expect((await ledger(company)).map((entry) => [entry.year, entry.source_type, entry.status])).toEqual(
      expect.arrayContaining([
        ['2025', 'currency_revaluation', 'posted'],
        ['2025', 'year_end', 'posted'],
        ['2026', 'currency_revaluation', 'posted'],
      ]),
    )
    // The result accounts still net to zero beside the closing entry.
    const left = await balances(company, company.year)
    expect((left['3960'] ?? 0) + (left['8999'] ?? 0)).toBe(0)
    // So readiness never says to reverse the revaluation alone.
    const { blockers } = await validateYearEndReadiness(createToolPgClient(), company.companyId, company.userId, company.year)
    expect(blockers.find((blocker) => blocker.code === 'CURRENCY_REVALUATION_ALREADY_EXISTS')?.message).toMatch(
      /stannat halvvägs.*återför du först verifikat \S+ med storno, sedan verifikat \S+, och kör bokslutet igen\.$/,
    )
  })

  /** How far the year has come: closed, locked, and linked to a closing entry. */
  async function yearState(company: Company) {
    const { rows } = await getPool().query<{ is_closed: boolean; locked: boolean; linked: boolean }>(
      `SELECT is_closed, locked_at IS NOT NULL AS locked, closing_entry_id IS NOT NULL AS linked
         FROM public.fiscal_periods WHERE id = $1`,
      [company.year],
    )
    return rows[0]
  }

  /** The same close again: the year closed with one revaluation, turned back once in the next year. */
  async function expectClosesAgain(company: Company) {
    expect(await settle(close(createToolPgClient(), company))).toMatchObject({ ok: true })
    expect(await yearState(company)).toEqual({ is_closed: true, locked: true, linked: true })
    expect(await yearRevaluations(company, company.year)).toEqual([{ entry_date: BALANSDAG, debit_1510: 1000 }])
    const standing = (await ledger(company)).filter(
      (entry) => entry.year === '2026' && entry.status === 'posted' && entry.source_type === 'currency_revaluation',
    )
    expect(standing).toHaveLength(1)
  }

  it('a revaluation stornoed after the closing entry was checked stops the close before the year is closed', async () => {
    const company = await companyWithEuroInvoice()
    // As another close taking its revaluation back would: after the check of
    // the result accounts, before the lock (the second change of the year).
    let changes = 0
    const client = createToolPgClient({
      beforeRequest: async (method, url) => {
        if (method !== 'PATCH' || new URL(url).pathname !== '/fiscal_periods' || (changes += 1) !== 2) return
        const { rows } = await getPool().query<{ id: string }>(
          `SELECT id FROM public.journal_entries
            WHERE company_id = $1 AND fiscal_period_id = $2 AND source_type = 'currency_revaluation' AND status = 'posted'`,
          [company.companyId, company.year],
        )
        await reverseEntry(createToolPgClient(), company.companyId, company.userId, rows[0]!.id)
      },
    })

    const stopped = await settle(close(client, company))

    expect(stopped.ok === false && String(stopped.error)).toContain('går inte jämnt ut')
    expect(await yearState(company)).toEqual({ is_closed: false, locked: false, linked: false })
    expect(await balances(company, company.year)).toEqual({})
    expect(await balances(company, company.nextYear)).toEqual({})
    await expectClosesAgain(company)
  })

  it('a bank row that arrives before the lock stops the close, and it runs again once the row is gone', async () => {
    const company = await companyWithEuroInvoice()
    let bankRow: string | undefined
    let drafts = 0
    const client = createToolPgClient({
      beforeRequest: async (method, url) => {
        const { pathname } = new URL(url)
        // The first change of the year links the closing entry; the lock,
        // which refuses a year with an unbooked bank row, comes after it.
        if (method === 'PATCH' && pathname === '/fiscal_periods' && bankRow === undefined) {
          bankRow = await insertTransaction({
            userId: company.userId,
            companyId: company.companyId,
            date: '2025-12-30',
            amount: -100,
          })
        }
        // The storno of the återföring, after the revaluation, the
        // återföring, the closing entry and the stornos of the closing entry
        // and the revaluation.
        if (method === 'POST' && pathname === '/journal_entries' && (drafts += 1) === 6) throw new Error('connection lost')
      },
    })

    const stopped = await settle(close(client, company))

    expect(stopped.ok === false && userFacingCode(stopped.error)).toBe('PERIOD_HAS_UNBOOKED_TRANSACTIONS')
    expect(drafts).toBe(6)
    expect(await yearState(company)).toEqual({ is_closed: false, locked: false, linked: false })
    expect(await balances(company, company.year)).toEqual({})
    // The återföring outlived its revaluation: the next close stornoes it.
    expect(await balances(company, company.nextYear)).toEqual({ '1510': -1000, '3960': 1000 })

    await getPool().query(`DELETE FROM public.transactions WHERE id = $1`, [bankRow])
    await expectClosesAgain(company)
  })
})
