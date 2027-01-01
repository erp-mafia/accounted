/**
 * The monthly currency revaluation over a real PostgREST and Postgres
 * (executeMonthlyCurrencyRevaluation, lib/bookkeeping/currency-revaluation-monthly.ts):
 * the open foreign-currency invoices are valued at a month end and the
 * valuation is turned back on the next day.
 *
 * The återföring is an ordinary verifikat, not a storno: the valuation was
 * not an error (BFL 5 kap. 5 § is the rättelse of an error; BFNAR 2013:2,
 * kommentaren till punkt 2.19, lets a company book its periodbokslut posts
 * under the rules for löpande bokföring). The two verifikat are posted
 * together or not at all, and two requests for the same month end post one
 * pair: the claim is taken in the transaction that posts it. A pair stands or
 * goes whole: a half left standing after the other was stornoed by hand is
 * stornoed when the month end is booked again, or by the year's revaluation
 * on the balansdag, so monetary items stand at the balansdag rate (BFNAR
 * 2012:1 punkt 30.3; BFNAR 2016:10 punkt 13.5 and 17.8). Only the paired door
 * posts the pair's drafts: the ordinary commit refuses them. A half is undone
 * only whole, by a storno on its own date and the month end run again: a
 * rättelse of it is refused, and a storno of it while the pair cannot be
 * booked again; a refused run posts nothing.
 *
 * Two things are faked: Riksbanken, whose rates are set here, and that the days
 * revalued are over.
 */
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/currency/riksbanken', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/currency/riksbanken')>()),
  // EUR at 11,50 on the month end and 11,80 on the balansdag.
  fetchExchangeRate: vi.fn(async (currency: string, date: Date) => {
    const iso = date.toISOString().slice(0, 10)
    const rate = currency === 'EUR' ? ({ '2026-06-30': 11.5, '2026-12-31': 11.8 } as Record<string, number>)[iso] : undefined
    return rate === undefined ? null : { currency: 'EUR', rate, date: iso }
  }),
}))

// The year revalued here is 2026, also while it runs: a balansdag is booked only
// once it is over (assertRevaluationDayOver).
vi.mock('@/lib/dates/iso', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dates/iso')>()),
  hasEnded: () => true,
}))

import {
  executeCurrencyRevaluation,
  syncCurrencyRevaluationReversals,
} from '@/lib/bookkeeping/currency-revaluation'
import {
  executeMonthlyCurrencyRevaluation,
  MonthlyRevaluationError,
} from '@/lib/bookkeeping/currency-revaluation-monthly'
import { commitEntry, reverseEntry } from '@/lib/bookkeeping/engine'
import {
  AccountsNotInChartError,
  CurrencyRevaluationAlreadyExistsError,
  CurrencyRevaluationCorrectionOwnFlowError,
  MonthlyRevaluationCorrectionRefusedError,
  MonthlyRevaluationHalfStandsError,
  MonthlyRevaluationPostedInPairError,
  MonthlyRevaluationStornoRefusedError,
  TargetPeriodLockedError,
} from '@/lib/bookkeeping/errors'
import { correctEntry, recordateEntry } from '@/lib/core/bookkeeping/storno-service'
import { correctJournalEntryMetadata, redateJournalEntry, strikeJournalEntryLines } from '@/lib/core/bookkeeping/journal-entry-corrections'
import { assertNoOwnCorrectionFlow } from '@/lib/core/bookkeeping/own-correction-flow'
import { createLogger } from '@/lib/logger'
import type { OperationContext } from '@/lib/operations/types'
import { whenInitialized } from '@/lib/initialized'
import { insertFiscalPeriod, seedCompany } from '@/tests/pg/fixtures'
import { getPool, withUserContext } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

type Seeded = Awaited<ReturnType<typeof seedCompany>>

const MONTH_END = '2026-06-30'
const NEXT_DAY = '2026-07-01'

const previousPostingEvents = process.env.POSTING_EVENTS

beforeAll(async () => {
  // As production posts: every verifikat linked to the business event it
  // books, the link refused means nothing is posted.
  process.env.POSTING_EVENTS = 'strict'
  // The engine announces every draft and commit: load the handlers once, up
  // front, so the first posting is not timed with the module load.
  await whenInitialized()
}, 180_000)

afterAll(() => {
  if (previousPostingEvents === undefined) delete process.env.POSTING_EVENTS
  else process.env.POSTING_EVENTS = previousPostingEvents
})

/**
 * A company with the monthly revaluation switched on and one open invoice of
 * 1 250 EUR booked at 11,00: 13 750 kr on 1510. At 11,50 on the month end it
 * is worth 14 375 kr, an unrealised gain of 625 kr.
 */
async function companyWithEuroInvoice(): Promise<Seeded> {
  const seed = await seedCompany()
  const pool = getPool()
  await pool.query(
    `INSERT INTO public.company_settings (user_id, company_id, company_name, accounting_method, fx_revaluation_monthly)
     VALUES ($1, $2, 'Valuta AB', 'accrual', true)`,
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
     VALUES ($1, $2, $3, $4, $5, '2026-06-10', '2026-07-10', 'sent', 'invoice',
             'EUR', 11, 1000, 250, 1250, 0, 1250, 'standard_25')`,
    [randomUUID(), seed.userId, seed.companyId, customerId, `F-${randomUUID().slice(0, 8)}`],
  )
  return seed
}

interface EntryRow {
  id: string
  entry_date: string
  status: string
  source_type: string
  source_id: string | null
  reverses_id: string | null
  reversed_by_id: string | null
  description: string
  voucher_series: string
  voucher_number: number
  lines: Array<{ account_number: string; debit: number; credit: number }>
}

/** Every verifikat of the company, in voucher order, with its lines. */
async function ledger(companyId: string, statuses: string[] = ['posted', 'reversed']): Promise<EntryRow[]> {
  const { rows } = await getPool().query<EntryRow>(
    `SELECT je.id, je.entry_date::text AS entry_date, je.status, je.source_type, je.source_id, je.reverses_id,
            je.reversed_by_id, je.description, je.voucher_series, je.voucher_number,
            coalesce((SELECT json_agg(json_build_object('account_number', l.account_number,
                                                        'debit', l.debit_amount::float8,
                                                        'credit', l.credit_amount::float8)
                                      ORDER BY l.account_number)
                        FROM public.journal_entry_lines l WHERE l.journal_entry_id = je.id), '[]') AS lines
       FROM public.journal_entries je
      WHERE je.company_id = $1 AND je.status = ANY($2)
      ORDER BY je.voucher_series, je.voucher_number`,
    [companyId, statuses],
  )
  return rows
}

/** Debit less credit on `account` over the verifikat dated up to `through`, stornoed ones and their stornos included. */
async function balance(companyId: string, account: string, through = '2026-12-31'): Promise<number> {
  let net = 0
  for (const entry of await ledger(companyId)) {
    if (entry.entry_date > through) continue
    for (const line of entry.lines) if (line.account_number === account) net += line.debit - line.credit
  }
  return Math.round(net * 100) / 100
}

/** The storno that turns `entryId` back, as the engine posted it. */
async function stornoOf(companyId: string, entryId: string): Promise<EntryRow | undefined> {
  return (await ledger(companyId)).find((entry) => entry.reverses_id === entryId)
}

async function setLockDate(companyId: string, date: string): Promise<void> {
  await getPool().query(`UPDATE public.company_settings SET bookkeeping_locked_through = $2 WHERE company_id = $1`, [
    companyId,
    date,
  ])
}

/** The voucher numbers drawn in series A of 2026: a refusal draws none. */
async function lastVoucherNumber(seed: Seeded): Promise<number> {
  const { rows } = await getPool().query<{ last_number: number }>(
    `SELECT last_number FROM public.voucher_sequences
      WHERE company_id = $1 AND fiscal_period_id = $2 AND voucher_series = 'A'`,
    [seed.companyId, seed.fiscalPeriodId],
  )
  return rows[0]?.last_number ?? 0
}

/** The id of the verifikat's 3960 line. */
async function resultLineId(entryId: string): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `SELECT id FROM public.journal_entry_lines WHERE journal_entry_id = $1 AND account_number = '3960'`,
    [entryId],
  )
  return rows[0]!.id
}

/** The year-end close's steps 2 and 2a for 2026, with 2027 as the next year. */
async function closeYear(client: ReturnType<typeof createToolPgClient>, seed: Seeded) {
  const balansdag = await executeCurrencyRevaluation(client, seed.companyId, '2026-12-31', seed.fiscalPeriodId, seed.userId)
  const nextYear = await insertFiscalPeriod({
    userId: seed.userId,
    companyId: seed.companyId,
    periodStart: '2027-01-01',
    periodEnd: '2027-12-31',
    name: '2027',
  })
  const next = async () => ({ id: nextYear, period_start: '2027-01-01' })
  const synced = await syncCurrencyRevaluationReversals(client, seed.companyId, seed.userId, seed.fiscalPeriodId, next)
  return { balansdag, synced }
}

/** A client whose first draft insert waits until released: a request stopped between its check and its write. */
function heldWriter() {
  let reachedWrite!: () => void
  const atWrite = new Promise<void>((resolve) => {
    reachedWrite = resolve
  })
  let release!: () => void
  const released = new Promise<void>((resolve) => {
    release = resolve
  })
  let holding = true
  const client = createToolPgClient({
    beforeRequest: async (method, url) => {
      if (holding && method === 'POST' && new URL(url).pathname === '/journal_entries') {
        holding = false
        reachedWrite()
        await released
      }
    },
  })
  return { client, atWrite, release }
}

describe('the monthly currency revaluation, over a real PostgREST', () => {
  it('turns the valuation back the next day with an ordinary verifikat, not a storno', async () => {
    const seed = await companyWithEuroInvoice()

    const result = await executeMonthlyCurrencyRevaluation(
      createToolPgClient(),
      seed.companyId,
      seed.fiscalPeriodId,
      MONTH_END,
      seed.userId,
    )

    const [revaluation, aterforing, ...rest] = await ledger(seed.companyId)
    expect(rest).toEqual([])
    expect(result?.entry.id).toBe(revaluation.id)
    expect(result?.reversal.id).toBe(aterforing.id)

    // The valuation stands: it was right on the month end.
    expect(revaluation).toMatchObject({
      entry_date: MONTH_END,
      status: 'posted',
      source_type: 'currency_revaluation',
      source_id: null,
      reversed_by_id: null,
      voucher_series: 'A',
      voucher_number: 1,
    })
    expect(revaluation.lines).toEqual([
      { account_number: '1510', debit: 625, credit: 0 },
      { account_number: '3960', debit: 0, credit: 625 },
    ])

    // The återföring names the valuation it turns back, says so, and is no
    // storno: no "Makulering", no reverses_id, nothing marked reversed.
    expect(aterforing).toMatchObject({
      entry_date: NEXT_DAY,
      status: 'posted',
      source_type: 'currency_revaluation',
      source_id: revaluation.id,
      reverses_id: null,
      reversed_by_id: null,
      voucher_series: 'A',
      voucher_number: 2,
    })
    expect(aterforing.description).toBe(`Återföring omvärdering utländsk valuta ${MONTH_END} (månadsskifte)`)
    expect(aterforing.lines).toEqual([
      { account_number: '1510', debit: 0, credit: 625 },
      { account_number: '3960', debit: 625, credit: 0 },
    ])

    // Both linked to a business event before their numbers were drawn.
    const { rows: links } = await getPool().query<{ journal_entry_id: string }>(
      `SELECT journal_entry_id FROM public.business_event_entries WHERE journal_entry_id = ANY($1)`,
      [[revaluation.id, aterforing.id]],
    )
    expect(links.map((l) => l.journal_entry_id).sort()).toEqual([revaluation.id, aterforing.id].sort())
  })

  it('posts one pair when the same month end is asked for twice at once', async () => {
    const seed = await companyWithEuroInvoice()
    const first = heldWriter()

    // The first request has passed every check and stops before its first write.
    const firstRun = executeMonthlyCurrencyRevaluation(
      first.client,
      seed.companyId,
      seed.fiscalPeriodId,
      MONTH_END,
      seed.userId,
    ).then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    )
    try {
      // The write gate, or the first run settling before it: a run that
      // fails before its write fails the test with its own error.
      const reachedWrite = await Promise.race([first.atWrite.then(() => true), firstRun.then(() => false)])
      if (!reachedWrite) {
        const early = await firstRun
        throw early.ok ? new Error('The first run finished without reaching its first write') : early.error
      }

      // The second one runs to the end meanwhile.
      const second = await executeMonthlyCurrencyRevaluation(
        createToolPgClient(),
        seed.companyId,
        seed.fiscalPeriodId,
        MONTH_END,
        seed.userId,
      )
      expect(second?.entry.entry_date).toBe(MONTH_END)
    } finally {
      // Released and drained on every exit: the first run is never left parked.
      first.release()
      await firstRun
    }
    const firstOutcome = await firstRun

    expect(firstOutcome.ok).toBe(false)
    if (!firstOutcome.ok) {
      expect(firstOutcome.error).toBeInstanceOf(MonthlyRevaluationError)
      expect((firstOutcome.error as MonthlyRevaluationError).code).toBe('FX_MONTHLY_REVALUATION_EXISTS')
    }

    const posted = await ledger(seed.companyId)
    expect(posted.map((e) => [e.entry_date, e.voucher_number])).toEqual([
      [MONTH_END, 1],
      [NEXT_DAY, 2],
    ])
    // The refused request leaves no draft behind, and no number was drawn for it.
    expect(await ledger(seed.companyId, ['draft'])).toEqual([])
  })

  it('posts neither verifikat when the request fails between the two, and a retry posts the pair', async () => {
    const seed = await companyWithEuroInvoice()
    let draftInserts = 0
    const failing = createToolPgClient({
      beforeRequest: async (method, url) => {
        if (method === 'POST' && new URL(url).pathname === '/journal_entries') {
          draftInserts += 1
          if (draftInserts === 2) throw new Error('connection lost before the second verifikat')
        }
      },
    })

    await expect(
      executeMonthlyCurrencyRevaluation(failing, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId),
    ).rejects.toThrow()

    // Nothing stands: no valuation without its återföring.
    expect(await ledger(seed.companyId)).toEqual([])
    expect(await ledger(seed.companyId, ['draft'])).toEqual([])

    // Nothing was claimed either: the retry posts the pair, numbered from 1.
    await executeMonthlyCurrencyRevaluation(
      createToolPgClient(),
      seed.companyId,
      seed.fiscalPeriodId,
      MONTH_END,
      seed.userId,
    )
    const posted = await ledger(seed.companyId)
    expect(posted.map((e) => [e.entry_date, e.status, e.voucher_number])).toEqual([
      [MONTH_END, 'posted', 1],
      [NEXT_DAY, 'posted', 2],
    ])
  })

  it("leaves the balansdag to the year-end close, which values it from the original rate and turns only its own back", async () => {
    const seed = await companyWithEuroInvoice()
    const client = createToolPgClient()
    const month = await executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId)

    // The close's revaluation (year-end step 2): the month's pair is not the year's.
    const balansdag = await executeCurrencyRevaluation(client, seed.companyId, '2026-12-31', seed.fiscalPeriodId, seed.userId)
    expect(balansdag?.entry.entry_date).toBe('2026-12-31')

    // Its återföring on the next year's first day (year-end step 2a), and none for the month.
    const nextYear = await insertFiscalPeriod({
      userId: seed.userId,
      companyId: seed.companyId,
      periodStart: '2027-01-01',
      periodEnd: '2027-12-31',
      name: '2027',
    })
    const next = async () => ({ id: nextYear, period_start: '2027-01-01' })
    const synced = await syncCurrencyRevaluationReversals(client, seed.companyId, seed.userId, seed.fiscalPeriodId, next)
    expect(synced.stornoed).toEqual([])
    expect(synced.posted.map((e) => e.source_id)).toEqual([balansdag!.entry.id])
    expect(await syncCurrencyRevaluationReversals(client, seed.companyId, seed.userId, seed.fiscalPeriodId, next)).toEqual({
      posted: [],
      stornoed: [],
    })

    const posted = (await ledger(seed.companyId)).sort((a, b) => a.entry_date.localeCompare(b.entry_date))
    expect(posted.map((e) => [e.entry_date, e.status, e.source_id])).toEqual([
      [MONTH_END, 'posted', null],
      [NEXT_DAY, 'posted', month!.entry.id],
      ['2026-12-31', 'posted', null],
      ['2027-01-01', 'posted', balansdag!.entry.id],
    ])
    // 1 250 EUR from 11,00 to 11,80: 1 000 kr, measured from the original
    // rate; the month's 625 kr came and went in the year.
    expect(posted[2].lines).toEqual([
      { account_number: '1510', debit: 1000, credit: 0 },
      { account_number: '3960', debit: 0, credit: 1000 },
    ])
  })

  it('a revaluation stornoed by hand: the close stornoes its återföring on the balansdag and values the balansdag at 1 000 kr', async () => {
    const seed = await companyWithEuroInvoice()
    const client = createToolPgClient()
    const june = await executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId)
    await reverseEntry(client, seed.companyId, seed.userId, june!.entry.id)
    // The återföring alone: 1510 625 kr below the original rate.
    expect(await balance(seed.companyId, '1510')).toBe(-625)

    const { balansdag, synced } = await closeYear(client, seed)

    // The återföring left standing is stornoed on the balansdag, before the valuation.
    expect(await stornoOf(seed.companyId, june!.reversal.id)).toMatchObject({
      entry_date: '2026-12-31',
      status: 'posted',
      source_type: 'storno',
    })
    expect(balansdag?.entry.lines?.find((l) => l.account_number === '1510')?.debit_amount).toBe(1000)
    // 1 250 EUR at 11,80 against 11,00: 1 000 kr, the balansdag rate (BFNAR 2012:1 punkt 30.3).
    expect(await balance(seed.companyId, '1510')).toBe(1000)
    expect(await balance(seed.companyId, '3960')).toBe(-1000)
    // Only the balansdag revaluation is turned back in the next year.
    expect(synced).toMatchObject({ stornoed: [] })
    expect(synced.posted.map((e) => e.source_id)).toEqual([balansdag!.entry.id])

    // The återföring's storno is dated the balansdag: from 1 July until then
    // it still turns June back, so June is not booked again in this year.
    await expect(
      executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId),
    ).rejects.toMatchObject({ code: 'FX_MONTHLY_REVALUATION_EXISTS' })
    expect(await balance(seed.companyId, '1510')).toBe(1000)
  })

  it('an återföring stornoed by hand: the close is not refused, stornoes the revaluation on the balansdag and values the balansdag at 1 000 kr', async () => {
    const seed = await companyWithEuroInvoice()
    const client = createToolPgClient()
    const june = await executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId)
    await reverseEntry(client, seed.companyId, seed.userId, june!.reversal.id)
    expect(await balance(seed.companyId, '1510')).toBe(625)

    const { balansdag, synced } = await closeYear(client, seed)

    expect(balansdag?.entry.entry_date).toBe('2026-12-31')
    expect(await stornoOf(seed.companyId, june!.entry.id)).toMatchObject({ entry_date: '2026-12-31', source_type: 'storno' })
    expect(await balance(seed.companyId, '1510')).toBe(1000)
    // June's revaluation is the month's: never turned back in the next year.
    expect(synced.posted.map((e) => e.source_id)).toEqual([balansdag!.entry.id])
    expect(synced.stornoed).toEqual([])
  })

  it('a lock date over the month does not stop the close: the storno of the half left alone is dated the balansdag', async () => {
    const seed = await companyWithEuroInvoice()
    const client = createToolPgClient()
    const june = await executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId)
    await reverseEntry(client, seed.companyId, seed.userId, june!.entry.id)
    // The company locks its books through the third quarter.
    await getPool().query(`UPDATE public.company_settings SET bookkeeping_locked_through = '2026-09-30' WHERE company_id = $1`, [
      seed.companyId,
    ])

    await closeYear(client, seed)

    expect(await stornoOf(seed.companyId, june!.reversal.id)).toMatchObject({ entry_date: '2026-12-31', status: 'posted' })
    expect(await balance(seed.companyId, '1510')).toBe(1000)
  })

  it('a month end booked again after a storno of its revaluation: the återföring left standing is stornoed on its own date first', async () => {
    const seed = await companyWithEuroInvoice()
    const client = createToolPgClient()
    const first = await executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId)
    await reverseEntry(client, seed.companyId, seed.userId, first!.entry.id)

    const again = await executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId)

    expect(await stornoOf(seed.companyId, first!.reversal.id)).toMatchObject({ entry_date: NEXT_DAY, source_type: 'storno' })
    expect(again?.entry).toMatchObject({ entry_date: MONTH_END, status: 'posted' })
    // The month end valued once, and turned back the next day.
    expect(await balance(seed.companyId, '1510', MONTH_END)).toBe(625)
    expect(await balance(seed.companyId, '1510', NEXT_DAY)).toBe(0)
    // While the new pair stands, the month end is booked.
    await expect(
      executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId),
    ).rejects.toMatchObject({ code: 'FX_MONTHLY_REVALUATION_EXISTS' })
  })

  it('the drafts of a run killed before its commit cannot be posted alone through the ordinary commit', async () => {
    const seed = await companyWithEuroInvoice()
    // The process dies as it calls the paired commit: nothing after reaches
    // the database, not even the cancel of the drafts.
    let dead = false
    const dying = createToolPgClient({
      beforeRequest: async (_method, url) => {
        if (new URL(url).pathname === '/rpc/commit_monthly_currency_revaluation') dead = true
        if (dead) throw new Error('process killed')
      },
    })
    await expect(
      executeMonthlyCurrencyRevaluation(dying, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId),
    ).rejects.toThrow()
    // Drafts carry no number yet: put them in date order.
    const byDate = (rows: EntryRow[]) => [...rows].sort((a, b) => a.entry_date.localeCompare(b.entry_date))
    const drafts = byDate(await ledger(seed.companyId, ['draft']))
    expect(drafts.map((e) => e.entry_date)).toEqual([MONTH_END, NEXT_DAY])

    const client = createToolPgClient()
    for (const draft of drafts) {
      const refusal = await commitEntry(client, seed.companyId, seed.userId, draft.id).catch((error: unknown) => error)
      expect(refusal).toBeInstanceOf(MonthlyRevaluationPostedInPairError)
      expect(refusal).toMatchObject({ code: 'FX_MONTHLY_REVALUATION_POSTED_IN_PAIR', journalEntryId: draft.id })
    }
    // Nothing posted and no number drawn: the month end is run again as a pair.
    expect(await ledger(seed.companyId)).toEqual([])
    expect(byDate(await ledger(seed.companyId, ['draft'])).map((e) => e.id)).toEqual(drafts.map((e) => e.id))
    const rerun = await executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId)
    expect([rerun?.entry.voucher_number, rerun?.reversal.voucher_number]).toEqual([1, 2])
  })
  it('a rättelse of either half is refused, by storno and inside the verifikat alike, and nothing is written', async () => {
    const seed = await companyWithEuroInvoice()
    const client = createToolPgClient()
    const june = await executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId)
    const before = await ledger(seed.companyId)
    const ctx = { supabase: client, companyId: seed.companyId, userId: seed.userId, log: createLogger('tool-pg') } as OperationContext

    for (const half of [june!.entry, june!.reversal]) {
      // Storno and a corrected verifikat, and storno and the same lines on another date.
      const corrected = [
        { account_number: '1510', debit_amount: 600, credit_amount: 0 },
        { account_number: '3960', debit_amount: 0, credit_amount: 600 },
      ]
      const correction = await correctEntry(client, seed.companyId, seed.userId, half.id, corrected).catch((e: unknown) => e)
      expect(correction).toBeInstanceOf(MonthlyRevaluationCorrectionRefusedError)
      expect(correction).toMatchObject({ code: 'FX_MONTHLY_REVALUATION_CORRECTION_REFUSED', journalEntryId: half.id })
      await expect(recordateEntry(client, seed.companyId, seed.userId, half.id, '2026-07-15')).rejects.toBeInstanceOf(
        MonthlyRevaluationCorrectionRefusedError,
      )

      // The dry runs of the two doors answer the same, not the refusal of the year's own revaluation.
      const redateDryRun = await redateJournalEntry(ctx, half.id, { new_entry_date: '2026-07-15' }, { dryRun: true })
      expect(redateDryRun).toMatchObject({ ok: false, code: 'FX_MONTHLY_REVALUATION_CORRECTION_REFUSED' })
      await expect(assertNoOwnCorrectionFlow(client, seed.companyId, half, { moved: false })).rejects.toBeInstanceOf(
        MonthlyRevaluationCorrectionRefusedError,
      )

      // Inside the verifikat: its lines, and its date (correct_entry_lines_inline, correct_entry_metadata).
      const strike = await strikeJournalEntryLines(ctx, half.id, {
        strike_line_ids: [await resultLineId(half.id)],
        lines: [{ account_number: '3960', debit_amount: 0, credit_amount: 0.01 }],
      })
      expect(strike).toMatchObject({ ok: false, code: 'FX_MONTHLY_REVALUATION_CORRECTION_REFUSED' })
      const redate = await correctJournalEntryMetadata(ctx, half.id, { entry_date: '2026-07-15' })
      expect(redate).toMatchObject({ ok: false, code: 'FX_MONTHLY_REVALUATION_CORRECTION_REFUSED' })

      // A storno dated another day than its own.
      const offDate = await reverseEntry(client, seed.companyId, seed.userId, half.id, '2026-07-15').catch((e: unknown) => e)
      expect(offDate).toBeInstanceOf(MonthlyRevaluationStornoRefusedError)
      expect(offDate).toMatchObject({ reason: 'own_date_only', date: '2026-07-15' })
    }

    // Nothing written: the pair as it was, no rättelse logged, no number drawn.
    expect(await ledger(seed.companyId)).toEqual(before)
    expect(await ledger(seed.companyId, ['draft'])).toEqual([])
    const { rows: log } = await getPool().query(
      `SELECT id FROM public.journal_entry_rattelse_log WHERE journal_entry_id = ANY($1)`,
      [[june!.entry.id, june!.reversal.id]],
    )
    expect(log).toEqual([])
    expect(await lastVoucherNumber(seed)).toBe(2)

    // A text rättelse changes no amount and no date: it goes through.
    const text = await correctJournalEntryMetadata(ctx, june!.reversal.id, { description: 'Återföring, rättad text' })
    expect(text).toMatchObject({ ok: true })
  })

  it("a revaluation on a month end that no återföring turns back, as the year's revaluation run on a mid-year date posts it, is no half: corrected inside the verifikat, and by storno only taken back", async () => {
    const seed = await companyWithEuroInvoice()
    const client = createToolPgClient()
    // The year's revaluation on a mid-year date (v1 as_of_date, MCP closing_date): no monthly option needed.
    await getPool().query(`UPDATE public.company_settings SET fx_revaluation_monthly = false WHERE company_id = $1`, [seed.companyId])
    const alone = await executeCurrencyRevaluation(client, seed.companyId, MONTH_END, seed.fiscalPeriodId, seed.userId)
    const ctx = { supabase: client, companyId: seed.companyId, userId: seed.userId, log: createLogger('tool-pg') } as OperationContext

    const strike = await strikeJournalEntryLines(ctx, alone!.entry.id, {
      strike_line_ids: [await resultLineId(alone!.entry.id)],
      lines: [{ account_number: '3960', debit_amount: 0, credit_amount: 600 }, { account_number: '1510', debit_amount: 0, credit_amount: 25 }],
    })
    expect(strike).toMatchObject({ ok: true })
    const redate = await correctJournalEntryMetadata(ctx, alone!.entry.id, { entry_date: '2026-06-29' })
    expect(redate).toMatchObject({ ok: true })
    // It is the year's own: a corrected copy would not count as one, and the
    // close would value the year beside it (own-correction-flow.ts).
    await expect(correctEntry(client, seed.companyId, seed.userId, alone!.entry.id, [
      { account_number: '1510', debit_amount: 500, credit_amount: 0 },
      { account_number: '3960', debit_amount: 0, credit_amount: 500 },
    ])).rejects.toBeInstanceOf(CurrencyRevaluationCorrectionOwnFlowError)
    const reversal = await reverseEntry(client, seed.companyId, seed.userId, alone!.entry.id)
    expect(reversal).toMatchObject({ entry_date: '2026-06-29', status: 'posted' })
  })

  it("the year-end close's återföring, moved by a date rättelse to the first day of a later month, is corrected as before", async () => {
    const seed = await companyWithEuroInvoice()
    const client = createToolPgClient()
    // The year-end close as a company without the monthly option runs it.
    await getPool().query(`UPDATE public.company_settings SET fx_revaluation_monthly = false WHERE company_id = $1`, [seed.companyId])
    const { balansdag, synced } = await closeYear(client, seed)
    const turnBack = synced.posted[0]!
    expect(turnBack).toMatchObject({ entry_date: '2027-01-01', source_id: balansdag!.entry.id })
    const ctx = { supabase: client, companyId: seed.companyId, userId: seed.userId, log: createLogger('tool-pg') } as OperationContext

    // On the next year's first day it is no half: its date moves to 1 February.
    expect(await correctJournalEntryMetadata(ctx, turnBack.id, { entry_date: '2027-02-01' })).toMatchObject({ ok: true })

    // There it has a month end's shape, but it names the balansdag
    // revaluation of 2026, not one of 31 January: its lines and its date
    // are corrected inside the verifikat, and by storno, as before.
    const strike = await strikeJournalEntryLines(ctx, turnBack.id, {
      strike_line_ids: [await resultLineId(turnBack.id)],
      lines: [{ account_number: '3960', debit_amount: 990, credit_amount: 0 }, { account_number: '1510', debit_amount: 10, credit_amount: 0 }],
    })
    expect(strike).toMatchObject({ ok: true })
    expect(await correctJournalEntryMetadata(ctx, turnBack.id, { entry_date: '2027-03-01' })).toMatchObject({ ok: true })
    const { reversal, corrected } = await recordateEntry(client, seed.companyId, seed.userId, turnBack.id, '2027-03-15')
    expect(reversal).toMatchObject({ reverses_id: turnBack.id, status: 'posted' })
    expect(corrected).toMatchObject({ entry_date: '2027-03-15', status: 'posted' })
  })

  it("a half behind a lock: its storno is refused with nothing posted, the pair stands whole and the balansdag is valued at 1 000 kr", async () => {
    const seed = await companyWithEuroInvoice()
    const client = createToolPgClient()
    const june = await executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId)
    // The company locks its books through the month end: the revaluation is behind the lock, its återföring is not.
    await setLockDate(seed.companyId, MONTH_END)
    const before = await ledger(seed.companyId)

    // The revaluation on its own date, behind the lock.
    await expect(reverseEntry(client, seed.companyId, seed.userId, june!.entry.id)).rejects.toBeInstanceOf(
      TargetPeriodLockedError,
    )
    // Nor moved past the lock.
    const moved = await reverseEntry(client, seed.companyId, seed.userId, june!.entry.id, '2026-07-15').catch((e: unknown) => e)
    expect(moved).toMatchObject({ code: 'FX_MONTHLY_REVALUATION_STORNO_REFUSED', reason: 'own_date_only' })
    await expect(correctEntry(client, seed.companyId, seed.userId, june!.entry.id, [
      { account_number: '1510', debit_amount: 600, credit_amount: 0 },
      { account_number: '3960', debit_amount: 0, credit_amount: 600 },
    ])).rejects.toBeInstanceOf(MonthlyRevaluationCorrectionRefusedError)
    // Its återföring, on an open date, while the revaluation it turns back stands behind the lock.
    const reversal = await reverseEntry(client, seed.companyId, seed.userId, june!.reversal.id).catch((e: unknown) => e)
    expect(reversal).toBeInstanceOf(MonthlyRevaluationStornoRefusedError)
    expect(reversal).toMatchObject({ reason: 'month_end_locked', entryDate: NEXT_DAY, date: MONTH_END })

    // Nothing posted, no draft, no number drawn.
    expect(await ledger(seed.companyId)).toEqual(before)
    expect(await ledger(seed.companyId, ['draft'])).toEqual([])
    expect(await lastVoucherNumber(seed)).toBe(2)

    // The pair stands whole and nets to zero across the month end; the close
    // values the balansdag alone: 1 250 EUR at 11,80 against 11,00 (BFNAR
    // 2012:1 punkt 30.3; BFNAR 2016:10 punkterna 13.5 and 17.8).
    expect(await balance(seed.companyId, '1510', MONTH_END)).toBe(625)
    expect(await balance(seed.companyId, '1510', NEXT_DAY)).toBe(0)
    const { synced } = await closeYear(client, seed)
    expect(await balance(seed.companyId, '1510')).toBe(1000)
    expect(await balance(seed.companyId, '3960')).toBe(-1000)
    expect(synced.stornoed).toEqual([])
    expect(await stornoOf(seed.companyId, june!.entry.id)).toBeUndefined()
    expect(await stornoOf(seed.companyId, june!.reversal.id)).toBeUndefined()
  })

  it('a refused run posts nothing: the storno of the half left alone waits for every date the run writes on', async () => {
    const seed = await companyWithEuroInvoice()
    const client = createToolPgClient()
    const june = await executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId)
    // The revaluation stornoed by hand while the month was open, then the books locked through the month end.
    await reverseEntry(client, seed.companyId, seed.userId, june!.entry.id)
    await setLockDate(seed.companyId, MONTH_END)
    const before = await ledger(seed.companyId)
    const numbers = await lastVoucherNumber(seed)

    const refused = await executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId).catch(
      (e: unknown) => e,
    )
    expect(refused).toBeInstanceOf(TargetPeriodLockedError)
    expect(refused).toMatchObject({ code: 'TARGET_PERIOD_LOCKED', date: MONTH_END })

    // The återföring left alone is not stornoed on its open date first: nothing posted, no draft, no number.
    expect(await ledger(seed.companyId)).toEqual(before)
    expect(await stornoOf(seed.companyId, june!.reversal.id)).toBeUndefined()
    expect(await ledger(seed.companyId, ['draft'])).toEqual([])
    expect(await lastVoucherNumber(seed)).toBe(numbers)

    // The close stornoes it on the balansdag and values the balansdag at 1 000 kr.
    await closeYear(client, seed)
    expect(await stornoOf(seed.companyId, june!.reversal.id)).toMatchObject({ entry_date: '2026-12-31' })
    expect(await balance(seed.companyId, '1510')).toBe(1000)
  })

  it("the year's revaluation on a day that is not the balansdag is refused while a half stands alone, with nothing written; the balansdag stornoes the half", async () => {
    const seed = await companyWithEuroInvoice()
    const client = createToolPgClient()
    const june = await executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId)
    // The revaluation stornoed by hand: its återföring stands alone.
    await reverseEntry(client, seed.companyId, seed.userId, june!.entry.id)
    const before = await ledger(seed.companyId)
    const numbers = await lastVoucherNumber(seed)

    // As the v1 as_of_date and the MCP closing_date run it, on 30 September.
    const refused = await executeCurrencyRevaluation(client, seed.companyId, '2026-09-30', seed.fiscalPeriodId, seed.userId).catch(
      (e: unknown) => e,
    )
    expect(refused).toBeInstanceOf(MonthlyRevaluationHalfStandsError)
    expect(refused).toMatchObject({
      code: 'FX_MONTHLY_REVALUATION_HALF_STANDS',
      journalEntryId: june!.reversal.id,
      entryDate: NEXT_DAY,
      monthEnd: MONTH_END,
      closingDate: '2026-09-30',
    })
    expect(await ledger(seed.companyId)).toEqual(before)
    expect(await ledger(seed.companyId, ['draft'])).toEqual([])
    expect(await lastVoucherNumber(seed)).toBe(numbers)

    // On the balansdag the close stornoes it there and values the balansdag at
    // 1 000 kr: 1 250 EUR at 11,80 against 11,00 (BFNAR 2012:1 punkt 30.3;
    // BFNAR 2016:10 punkterna 13.5 and 17.8).
    await closeYear(client, seed)
    expect(await stornoOf(seed.companyId, june!.reversal.id)).toMatchObject({ entry_date: '2026-12-31' })
    expect(await balance(seed.companyId, '1510')).toBe(1000)
    expect(await balance(seed.companyId, '3960')).toBe(-1000)
  })

  it('Radera refuses the återföring a run just posted, the series\' last verifikat, and deletes nothing', async () => {
    const seed = await companyWithEuroInvoice()
    const client = createToolPgClient()
    const june = await executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId)
    const before = await ledger(seed.companyId)

    // As the voucher page's Radera calls it: the company's owner, signed in.
    const refused = await withUserContext(seed.userId, (owner) =>
      owner.query(`SELECT public.delete_last_voucher($1::uuid, $2::uuid)`, [seed.companyId, june!.reversal.id]),
    ).catch((e: { code?: string; hint?: string; detail?: string; message: string }) => e)
    expect(refused).toMatchObject({ code: 'P0001', hint: 'fx_monthly_revaluation_pair', detail: june!.reversal.id })
    expect((refused as { message: string }).message).toMatch(/Makulera båda verifikaten, vart och ett på sitt eget datum/)
    expect(await ledger(seed.companyId)).toEqual(before)

    // The way out: a storno of each half on its own date, then the month end is free.
    await reverseEntry(client, seed.companyId, seed.userId, june!.reversal.id)
    await reverseEntry(client, seed.companyId, seed.userId, june!.entry.id)
    expect(await balance(seed.companyId, '1510', NEXT_DAY)).toBe(0)
    await expect(
      executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId),
    ).resolves.toMatchObject({ entry: { entry_date: MONTH_END } })
  })
})

describe('a month end pair kept whole across its dates, its locks and the requests around it', () => {
  it('a month end whose återföring the balansdag stornoed is not booked again: the old återföring still turns June back until the balansdag', async () => {
    const seed = await companyWithEuroInvoice()
    const client = createToolPgClient()
    const june = await executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId)
    await reverseEntry(client, seed.companyId, seed.userId, june!.entry.id)
    // The balansdag's run, the year left open (the v1 as_of_date on the balansdag).
    await executeCurrencyRevaluation(client, seed.companyId, '2026-12-31', seed.fiscalPeriodId, seed.userId)
    expect(await stornoOf(seed.companyId, june!.reversal.id)).toMatchObject({ entry_date: '2026-12-31' })
    const before = await ledger(seed.companyId)

    const again = await executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId).catch(
      (e: unknown) => e,
    )

    expect(again).toBeInstanceOf(MonthlyRevaluationError)
    expect(again).toMatchObject({ code: 'FX_MONTHLY_REVALUATION_EXISTS' })
    expect(await ledger(seed.companyId)).toEqual(before)
    expect(await ledger(seed.companyId, ['draft'])).toEqual([])
    // From 1 July to the balansdag the old återföring alone turns June back: once.
    expect(await balance(seed.companyId, '1510', '2026-09-30')).toBe(-625)
  })

  it('a month end whose revaluation the balansdag stornoed is not booked again: the old revaluation still values June until the balansdag', async () => {
    const seed = await companyWithEuroInvoice()
    const client = createToolPgClient()
    const june = await executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId)
    await reverseEntry(client, seed.companyId, seed.userId, june!.reversal.id)
    await executeCurrencyRevaluation(client, seed.companyId, '2026-12-31', seed.fiscalPeriodId, seed.userId)
    expect(await stornoOf(seed.companyId, june!.entry.id)).toMatchObject({ entry_date: '2026-12-31' })
    const before = await ledger(seed.companyId)

    const again = await executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId).catch(
      (e: unknown) => e,
    )

    expect(again).toMatchObject({ code: 'FX_MONTHLY_REVALUATION_EXISTS' })
    expect(await ledger(seed.companyId)).toEqual(before)
    // June 30 valued once.
    expect(await balance(seed.companyId, '1510', MONTH_END)).toBe(625)
  })

  it("the year's revaluation on a month end whose pair stands is the month end's valuation already: refused, nothing posted", async () => {
    const seed = await companyWithEuroInvoice()
    const client = createToolPgClient()
    await executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId)
    const before = await ledger(seed.companyId)

    // As the v1 as_of_date and the MCP closing_date run it, on the month end itself.
    const refused = await executeCurrencyRevaluation(client, seed.companyId, MONTH_END, seed.fiscalPeriodId, seed.userId).catch(
      (e: unknown) => e,
    )

    expect(refused).toBeInstanceOf(CurrencyRevaluationAlreadyExistsError)
    expect(await ledger(seed.companyId)).toEqual(before)
    expect(await ledger(seed.companyId, ['draft'])).toEqual([])
    expect(await balance(seed.companyId, '1510', MONTH_END)).toBe(625)
  })

  it('a storno of a half made by hand while the balansdag is valued, after the run read the year: the run sees it and stornoes the other half', async () => {
    const seed = await companyWithEuroInvoice()
    const client = createToolPgClient()
    const june = await executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId)
    // The run reads the year (the pair whole), then stops at its first write.
    const held = heldWriter()
    const run = executeCurrencyRevaluation(held.client, seed.companyId, '2026-12-31', seed.fiscalPeriodId, seed.userId)
    await held.atWrite
    // In that window the revaluation is stornoed by hand, on its own date.
    await reverseEntry(client, seed.companyId, seed.userId, june!.entry.id)
    held.release()
    const balansdag = await run

    expect(balansdag?.entry.entry_date).toBe('2026-12-31')
    // The återföring the storno left alone is stornoed on the balansdag too.
    expect(await stornoOf(seed.companyId, june!.reversal.id)).toMatchObject({ entry_date: '2026-12-31', status: 'posted' })
    // 1 250 EUR at 11,80 against 11,00: 1 000 kr, the valuation's alone.
    expect(await balance(seed.companyId, '1510')).toBe(1000)
    expect(await balance(seed.companyId, '3960')).toBe(-1000)
    expect(await ledger(seed.companyId, ['draft'])).toEqual([])
  })

  it('a month end booked again with 3960 made inactive since: refused before anything is posted, the half left alone still stands', async () => {
    const seed = await companyWithEuroInvoice()
    const client = createToolPgClient()
    const june = await executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId)
    await reverseEntry(client, seed.companyId, seed.userId, june!.entry.id)
    await getPool().query(
      `UPDATE public.chart_of_accounts SET is_active = false WHERE company_id = $1 AND account_number = '3960'`,
      [seed.companyId],
    )
    const before = await ledger(seed.companyId)
    const numbers = await lastVoucherNumber(seed)

    const refused = await executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId).catch(
      (e: unknown) => e,
    )

    expect(refused).toBeInstanceOf(AccountsNotInChartError)
    // The återföring left alone is not stornoed: the run posts all of it or nothing.
    expect(await stornoOf(seed.companyId, june!.reversal.id)).toBeUndefined()
    expect(await ledger(seed.companyId)).toEqual(before)
    expect(await lastVoucherNumber(seed)).toBe(numbers)
  })

  it("a lock date saved over the month end while the återföring's storno is on its way: the storno is refused, the pair stands whole", async () => {
    const seed = await companyWithEuroInvoice()
    const client = createToolPgClient()
    const june = await executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId)
    // The storno passes its checks (the month end open), then stops at its first write.
    const held = heldWriter()
    const storno = reverseEntry(held.client, seed.companyId, seed.userId, june!.reversal.id)
    await held.atWrite
    // The books are locked through the month end in that window.
    await setLockDate(seed.companyId, MONTH_END)
    held.release()
    const refused = await storno.catch((e: unknown) => e)

    expect(refused).toBeInstanceOf(MonthlyRevaluationStornoRefusedError)
    expect(refused).toMatchObject({ reason: 'month_end_locked', entryDate: NEXT_DAY, date: MONTH_END })
    expect(await stornoOf(seed.companyId, june!.reversal.id)).toBeUndefined()
    expect((await ledger(seed.companyId)).map((e) => e.status)).toEqual(['posted', 'posted'])
    expect(await ledger(seed.companyId, ['draft'])).toEqual([])
    // The pair nets to zero across the month end.
    expect(await balance(seed.companyId, '1510', NEXT_DAY)).toBe(0)
  })

  it("a half stornoed by hand after the year is valued on its balansdag is refused, naming the valuation: 1510 stays at 1 000 kr", async () => {
    const seed = await companyWithEuroInvoice()
    const client = createToolPgClient()
    const june = await executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId)
    // The year valued on its balansdag while it is still open.
    const valued = await executeCurrencyRevaluation(client, seed.companyId, '2026-12-31', seed.fiscalPeriodId, seed.userId)
    expect(await balance(seed.companyId, '1510')).toBe(1000)
    const before = await ledger(seed.companyId)

    // Either storno would leave the other half beside the valuation: 1510 at
    // 375 kr after the revaluation's, 1 625 kr after the återföring's.
    for (const half of [june!.entry, june!.reversal]) {
      const refused = await reverseEntry(client, seed.companyId, seed.userId, half.id).catch((e: unknown) => e)
      expect(refused).toBeInstanceOf(MonthlyRevaluationStornoRefusedError)
      expect(refused).toMatchObject({
        reason: 'year_revaluation_stands',
        journalEntryId: half.id,
        date: '2026-12-31',
        yearRevaluationId: valued!.entry.id,
      })
    }
    expect(await ledger(seed.companyId)).toEqual(before)
    expect(await ledger(seed.companyId, ['draft'])).toEqual([])
    expect(await balance(seed.companyId, '1510')).toBe(1000)

    // The valuation stornoed first, as a reopened year does: the half goes,
    // and the year's revaluation stornoes the other half on the balansdag
    // and values the year again.
    await reverseEntry(client, seed.companyId, seed.userId, valued!.entry.id)
    await reverseEntry(client, seed.companyId, seed.userId, june!.entry.id)
    await executeCurrencyRevaluation(client, seed.companyId, '2026-12-31', seed.fiscalPeriodId, seed.userId)
    expect(await stornoOf(seed.companyId, june!.reversal.id)).toMatchObject({ entry_date: '2026-12-31', status: 'posted' })
    expect(await balance(seed.companyId, '1510')).toBe(1000)
    expect(await balance(seed.companyId, '3960')).toBe(-1000)
  })
})
