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
 * posts the pair's drafts: the ordinary commit refuses them.
 *
 * Riksbanken is the one thing faked: the month end's rate is set here.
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

import {
  executeCurrencyRevaluation,
  syncCurrencyRevaluationReversals,
} from '@/lib/bookkeeping/currency-revaluation'
import {
  executeMonthlyCurrencyRevaluation,
  MonthlyRevaluationError,
} from '@/lib/bookkeeping/currency-revaluation-monthly'
import { commitEntry, reverseEntry } from '@/lib/bookkeeping/engine'
import { MonthlyRevaluationPostedInPairError } from '@/lib/bookkeeping/errors'
import { whenInitialized } from '@/lib/initialized'
import { insertFiscalPeriod, seedCompany } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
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
    await first.atWrite

    // The second one runs to the end meanwhile.
    const second = await executeMonthlyCurrencyRevaluation(
      createToolPgClient(),
      seed.companyId,
      seed.fiscalPeriodId,
      MONTH_END,
      seed.userId,
    )
    expect(second?.entry.entry_date).toBe(MONTH_END)

    first.release()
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

    // The pair is stornoed whole: the month end can be booked again.
    const again = await executeMonthlyCurrencyRevaluation(client, seed.companyId, seed.fiscalPeriodId, MONTH_END, seed.userId)
    expect(again?.entry.entry_date).toBe(MONTH_END)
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
})
