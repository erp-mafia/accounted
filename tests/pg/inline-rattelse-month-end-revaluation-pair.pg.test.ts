import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from '@/tests/pg/setup'
import { insertFiscalPeriod, insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'

/**
 * Covers correct_entry_lines_inline and correct_entry_metadata in
 * 20261210021600_rattelse_and_delete_refuse_month_end_revaluation_half
 * (delete_last_voucher: delete-last-voucher-month-end-revaluation-pair.pg.test.ts).
 *
 * A month end's currency revaluation and its återföring of the next day turn
 * each other back across the month end, so the pair is undone only whole: a
 * storno of the half on its own date, then the month end revalued again
 * (lib/bookkeeping/currency-revaluation-monthly.ts). This proves:
 *
 *   1. correct_entry_lines_inline refuses the lines of each half, through the
 *      service role and for a signed-in member calling it directly, with
 *      SQLSTATE P0001, HINT fx_monthly_revaluation_pair and the verifikat's id
 *      as DETAIL, and nothing is written;
 *   2. correct_entry_metadata refuses a new date for each half, also when the
 *      text changes with it, and lets a text-only rättelse through;
 *   3. both act as before for a currency_revaluation without the shape: the
 *      year-end close's revaluation on the balansdag and its återföring on
 *      the next year's first day, a revaluation on a day that is no month end
 *      and an återföring on a day that is no month's first, and a revaluation
 *      on a month end that no återföring turns back (the year's revaluation
 *      run on a mid-year date); a revaluation whose återföring is stornoed
 *      stays a half;
 *   3a. an återföring on a month's first day is a half only while it names a
 *      revaluation of the same company and fiscal year dated the day before:
 *      the year-end close's återföring moved by a date rättelse to 1 February,
 *      and an återföring naming a revaluation of another day or another
 *      company, are corrected as before;
 *   4. the refusals the functions made before still come first (a locked
 *      year, the company lock date), and correct_entry_metadata's sentences
 *      read with a colon and "till" where they had a dash;
 *   5. both keep one signature, SECURITY DEFINER, search_path public and
 *      their grants.
 */

const REFUSAL = /Valutaomvärderingen per månadsskifte och dess återföring rättas inte var för sig/
const HINT = 'fx_monthly_revaluation_pair'

interface World {
  userId: string
  companyId: string
  fp2026: string
  fp2027: string
}

/** A company with an open 2026 and 2027, and 3970 in the chart (the replacement line's account). */
async function world(): Promise<World> {
  const { userId, companyId, fiscalPeriodId: fp2026 } = await seedCompany()
  const fp2027 = await insertFiscalPeriod({
    userId,
    companyId,
    name: '2027',
    periodStart: '2027-01-01',
    periodEnd: '2027-12-31',
  })
  await getPool().query(
    `INSERT INTO public.chart_of_accounts
       (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
     VALUES ($1, $2, '3970', 'Testkonto', 3, 'revenue', 'credit')
     ON CONFLICT DO NOTHING`,
    [userId, companyId],
  )
  return { userId, companyId, fp2026, fp2027 }
}

let voucherNumber = 0

interface Revaluation {
  id: string
  /** The 3960 line: credit on a revaluation, debit on its återföring. */
  resultLineId: string
  side: 'debit' | 'credit'
}

/**
 * A posted currency_revaluation of 625 kr on 1510/3960: a revaluation (no
 * source_id) or, naming one, its återföring on the opposite side.
 */
async function postRevaluation(
  w: World,
  opts: { fiscalPeriodId: string; entryDate: string; turnsBack?: string },
): Promise<Revaluation> {
  const reversal = opts.turnsBack !== undefined
  const id = await insertPostedJournalEntry({
    userId: w.userId,
    companyId: w.companyId,
    fiscalPeriodId: opts.fiscalPeriodId,
    entryDate: opts.entryDate,
    voucherNumber: ++voucherNumber,
    description: reversal ? 'Återföring omvärdering utländsk valuta' : 'Omvärdering utländsk valuta',
    sourceType: 'currency_revaluation',
    sourceId: opts.turnsBack ?? null,
    lines: reversal
      ? [
          { accountNumber: '1510', debitAmount: 0, creditAmount: 625 },
          { accountNumber: '3960', debitAmount: 625, creditAmount: 0 },
        ]
      : [
          { accountNumber: '1510', debitAmount: 625, creditAmount: 0 },
          { accountNumber: '3960', debitAmount: 0, creditAmount: 625 },
        ],
  })
  const { rows } = await getPool().query<{ id: string }>(
    `SELECT id FROM public.journal_entry_lines WHERE journal_entry_id = $1 AND account_number = '3960'`,
    [id],
  )
  return { id, resultLineId: rows[0]!.id, side: reversal ? 'debit' : 'credit' }
}

/** A month end's pair: the revaluation on 2026-06-30 and its återföring on 2026-07-01. */
async function monthEndPair(w: World): Promise<{ revaluation: Revaluation; reversal: Revaluation }> {
  const revaluation = await postRevaluation(w, { fiscalPeriodId: w.fp2026, entryDate: '2026-06-30' })
  const reversal = await postRevaluation(w, { fiscalPeriodId: w.fp2026, entryDate: '2026-07-01', turnsBack: revaluation.id })
  return { revaluation, reversal }
}

const LINES_SQL = `SELECT public.correct_entry_lines_inline(
  p_company_id => $1::uuid, p_entry_id => $2::uuid, p_strike_line_ids => ARRAY[$3::uuid],
  p_new_lines => $4::jsonb, p_user_id => $5::uuid) AS result`

const METADATA_SQL = `SELECT public.correct_entry_metadata(
  p_company_id => $1::uuid, p_entry_id => $2::uuid, p_description => $3,
  p_entry_date => $4::date, p_user_id => $5::uuid) AS result`

/** The 3960 line struck and the same amount, on the same side, added on 3970. */
function replacement(entry: Revaluation): string {
  return JSON.stringify([
    { account_number: '3970', debit_amount: entry.side === 'debit' ? 625 : 0, credit_amount: entry.side === 'credit' ? 625 : 0 },
  ])
}

function strike(w: World, entry: Revaluation) {
  return getPool().query<{ result: { struck_count: number; added_count: number } }>(LINES_SQL, [
    w.companyId,
    entry.id,
    entry.resultLineId,
    replacement(entry),
    w.userId,
  ])
}

/** correct_entry_metadata through the service role; null leaves the text or the date as it is. */
function correct(w: World, entryId: string, change: { description?: string | null; entryDate?: string | null }) {
  return getPool().query<{ result: { changed: boolean } }>(METADATA_SQL, [
    w.companyId,
    entryId,
    change.description ?? null,
    change.entryDate ?? null,
    w.userId,
  ])
}

/** The error a call raised, or null when it went through. */
async function raised(call: Promise<unknown>): Promise<{ code?: string; hint?: string; detail?: string; message: string } | null> {
  try {
    await call
    return null
  } catch (err) {
    return err as { code?: string; hint?: string; detail?: string; message: string }
  }
}

async function state(entryId: string) {
  const [{ rows: entry }, { rows: lines }, { rows: log }] = await Promise.all([
    getPool().query<{ status: string; description: string; entry_date: string }>(
      `SELECT status, description, entry_date::text FROM public.journal_entries WHERE id = $1`,
      [entryId],
    ),
    getPool().query<{ account_number: string; debit: string; credit: string }>(
      `SELECT account_number, debit_amount::text AS debit, credit_amount::text AS credit
         FROM public.journal_entry_lines WHERE journal_entry_id = $1 ORDER BY account_number`,
      [entryId],
    ),
    getPool().query<{ rattelse_type: string }>(
      `SELECT rattelse_type FROM public.journal_entry_rattelse_log WHERE journal_entry_id = $1 ORDER BY created_at`,
      [entryId],
    ),
  ])
  return {
    entry: entry[0]!,
    lines: lines.map((l) => `${l.account_number} ${Number(l.debit)} ${Number(l.credit)}`),
    log: log.map((l) => l.rattelse_type),
  }
}

const REVALUATION_LINES = ['1510 625 0', '3960 0 625']
const REVERSAL_LINES = ['1510 0 625', '3960 625 0']

async function setLockDate(w: World, date: string): Promise<void> {
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, bookkeeping_locked_through)
     VALUES ($1, $2, $3::date)
     ON CONFLICT (company_id) DO UPDATE SET bookkeeping_locked_through = $3::date`,
    [w.userId, w.companyId, date],
  )
}

describe("line rättelse of a month end's currency revaluation pair (pg-real)", () => {
  it.each(['revaluation', 'reversal'] as const)('refuses the lines of the %s, naming it, and writes nothing', async (half) => {
    const w = await world()
    const pair = await monthEndPair(w)
    const entry = pair[half]

    const error = await raised(strike(w, entry))
    expect(error?.message).toMatch(REFUSAL)
    expect(error).toMatchObject({ code: 'P0001', hint: HINT, detail: entry.id })
    expect(await state(entry.id)).toMatchObject({
      entry: { status: 'posted' },
      lines: half === 'revaluation' ? REVALUATION_LINES : REVERSAL_LINES,
      log: [],
    })
  })

  it('refuses a signed-in member calling it directly', async () => {
    const w = await world()
    const { reversal } = await monthEndPair(w)

    const error = await raised(
      withUserContext(w.userId, (client) =>
        client.query(LINES_SQL, [w.companyId, reversal.id, reversal.resultLineId, replacement(reversal), null]),
      ),
    )
    expect(error?.message).toMatch(REFUSAL)
    expect(error).toMatchObject({ code: 'P0001', hint: HINT, detail: reversal.id })
    expect((await state(reversal.id)).lines).toEqual(REVERSAL_LINES)
  })

  it("strikes as before a currency_revaluation without the month end's shape", async () => {
    const w = await world()
    // A revaluation on a day that is no month end, an återföring on a day that is no month's first.
    const midMonth = await postRevaluation(w, { fiscalPeriodId: w.fp2026, entryDate: '2026-06-15' })
    const lateReversal = await postRevaluation(w, { fiscalPeriodId: w.fp2026, entryDate: '2026-07-02', turnsBack: midMonth.id })
    // The year-end close's pair: the balansdag, and the next year's first day.
    // Posted after the mid-month one is turned back: a fiscal year's own
    // revaluation is posted once (refuse_second_year_currency_revaluation,
    // 20261210184511), and the mid-month one is the year's own until an
    // återföring of the year names it.
    const closing = await postRevaluation(w, { fiscalPeriodId: w.fp2026, entryDate: '2026-12-31' })
    const closingReversal = await postRevaluation(w, {
      fiscalPeriodId: w.fp2027,
      entryDate: '2027-01-01',
      turnsBack: closing.id,
    })

    for (const entry of [closing, closingReversal, midMonth, lateReversal]) {
      const { rows } = await strike(w, entry)
      expect(rows[0]!.result).toMatchObject({ struck_count: 1, added_count: 1 })
      expect((await state(entry.id)).log).toEqual(['lines'])
    }
  })

  it('strikes as before a revaluation on a month end that no återföring turns back', async () => {
    const w = await world()
    // An återföring of another revaluation, on another day, makes it none.
    // Posted first: a fiscal year's own revaluation is posted once
    // (refuse_second_year_currency_revaluation, 20261210184511), and the
    // other one is the year's own until its återföring names it.
    const other = await postRevaluation(w, { fiscalPeriodId: w.fp2026, entryDate: '2026-05-15' })
    await postRevaluation(w, { fiscalPeriodId: w.fp2026, entryDate: '2026-07-01', turnsBack: other.id })
    // As the year's revaluation run on a mid-year date posts it (v1
    // as_of_date, MCP closing_date): the shape of a revaluation, no pair.
    const alone = await postRevaluation(w, { fiscalPeriodId: w.fp2026, entryDate: '2026-06-30' })

    const { rows } = await strike(w, alone)
    expect(rows[0]!.result).toMatchObject({ struck_count: 1, added_count: 1 })
    expect((await state(alone.id)).log).toEqual(['lines'])
  })

  it('refuses the revaluation also once its återföring is stornoed: the pair is undone whole', async () => {
    const w = await world()
    const { revaluation, reversal } = await monthEndPair(w)
    await getPool().query(`UPDATE public.journal_entries SET status = 'reversed' WHERE id = $1`, [reversal.id])

    const error = await raised(strike(w, revaluation))
    expect(error).toMatchObject({ code: 'P0001', hint: HINT, detail: revaluation.id })
  })

  it('keeps the refusals that came first: a locked year, the company lock date', async () => {
    const w = await world()
    const { revaluation, reversal } = await monthEndPair(w)

    await setLockDate(w, '2026-06-30')
    const lockDateError = await raised(strike(w, revaluation))
    expect(lockDateError?.message).toBe('Bokföringen är låst t.o.m. 2026-06-30: använd rättelseverifikat (storno).')
    expect(lockDateError?.hint).toBeUndefined()
    // The återföring lies after the lock date: the pair's own refusal.
    expect(await raised(strike(w, reversal))).toMatchObject({ hint: HINT, detail: reversal.id })

    await getPool().query(`UPDATE public.fiscal_periods SET locked_at = now() WHERE id = $1`, [w.fp2026])
    const lockedError = await raised(strike(w, reversal))
    expect(lockedError?.message).toBe('Perioden är stängd eller låst: använd rättelseverifikat (storno).')
    expect(lockedError?.hint).toBeUndefined()
  })
})

describe("date rättelse of a month end's currency revaluation pair (pg-real)", () => {
  it.each([
    ['revaluation', '2026-06-29'],
    ['reversal', '2026-07-02'],
  ] as const)('refuses a new date for the %s and writes nothing', async (half, newDate) => {
    const w = await world()
    const pair = await monthEndPair(w)
    const entry = pair[half]
    const before = await state(entry.id)

    const error = await raised(correct(w, entry.id, { entryDate: newDate }))
    expect(error?.message).toMatch(REFUSAL)
    expect(error).toMatchObject({ code: 'P0001', hint: HINT, detail: entry.id })
    expect(await state(entry.id)).toEqual(before)
  })

  it('refuses a call that changes the text and the date whole', async () => {
    const w = await world()
    const { revaluation } = await monthEndPair(w)

    const error = await raised(correct(w, revaluation.id, { description: 'Omvärdering, rättad text', entryDate: '2026-06-29' }))
    expect(error).toMatchObject({ code: 'P0001', hint: HINT, detail: revaluation.id })
    expect((await state(revaluation.id)).entry).toEqual({
      status: 'posted',
      description: 'Omvärdering utländsk valuta',
      entry_date: '2026-06-30',
    })
  })

  it('refuses a signed-in member calling it directly', async () => {
    const w = await world()
    const { reversal } = await monthEndPair(w)

    const error = await raised(
      withUserContext(w.userId, (client) => client.query(METADATA_SQL, [w.companyId, reversal.id, null, '2026-07-02', null])),
    )
    expect(error?.message).toMatch(REFUSAL)
    expect(error).toMatchObject({ code: 'P0001', hint: HINT, detail: reversal.id })
  })

  it.each(['revaluation', 'reversal'] as const)('corrects the text alone of the %s, also when the call names its own date', async (half) => {
    const w = await world()
    const pair = await monthEndPair(w)
    const entry = pair[half]
    const ownDate = half === 'revaluation' ? '2026-06-30' : '2026-07-01'

    const { rows } = await correct(w, entry.id, { description: 'Rättad text', entryDate: ownDate })
    expect(rows[0]!.result).toMatchObject({ changed: true })
    expect(await state(entry.id)).toMatchObject({
      entry: { status: 'posted', description: 'Rättad text', entry_date: ownDate },
      log: ['metadata'],
    })
  })

  it("moves the date as before of a currency_revaluation without the month end's shape", async () => {
    const w = await world()
    const midMonth = await postRevaluation(w, { fiscalPeriodId: w.fp2026, entryDate: '2026-06-15' })

    const { rows } = await correct(w, midMonth.id, { entryDate: '2026-06-16' })
    expect(rows[0]!.result).toMatchObject({ changed: true })
    expect((await state(midMonth.id)).entry.entry_date).toBe('2026-06-16')
  })

  it('moves the date as before of a revaluation on a month end that no återföring turns back', async () => {
    const w = await world()
    const alone = await postRevaluation(w, { fiscalPeriodId: w.fp2026, entryDate: '2026-06-30' })

    const { rows } = await correct(w, alone.id, { entryDate: '2026-06-29' })
    expect(rows[0]!.result).toMatchObject({ changed: true })
    expect((await state(alone.id)).entry.entry_date).toBe('2026-06-29')
  })

  it('keeps the refusals that came first, in sentences without a dash', async () => {
    const w = await world()
    const { revaluation, reversal } = await monthEndPair(w)

    const outside = await raised(correct(w, reversal.id, { entryDate: '2027-01-02' }))
    expect(outside?.message).toBe(
      'Nytt datum måste ligga inom samma bokföringsperiod (2026-01-01 till 2026-12-31). Använd "Flytta till annat datum" för att byta period.',
    )
    expect(outside?.hint).toBeUndefined()

    await setLockDate(w, '2026-06-30')
    const lockDateError = await raised(correct(w, revaluation.id, { entryDate: '2026-06-29' }))
    expect(lockDateError?.message).toBe('Bokföringen är låst t.o.m. 2026-06-30: använd rättelseverifikat (storno).')
    expect(lockDateError?.hint).toBeUndefined()

    await getPool().query(`UPDATE public.fiscal_periods SET locked_at = now() WHERE id = $1`, [w.fp2026])
    const lockedError = await raised(correct(w, reversal.id, { entryDate: '2026-07-02' }))
    expect(lockedError?.message).toBe('Perioden är stängd eller låst: använd rättelseverifikat (storno).')
    expect(lockedError?.hint).toBeUndefined()
  })
})

describe('an återföring is a half only with its revaluation of the day before, in the same company and year (pg-real)', () => {
  it("corrects as before the year-end close's återföring moved by a date rättelse to 1 February", async () => {
    const w = await world()
    const closing = await postRevaluation(w, { fiscalPeriodId: w.fp2026, entryDate: '2026-12-31' })
    const closingReversal = await postRevaluation(w, { fiscalPeriodId: w.fp2027, entryDate: '2027-01-01', turnsBack: closing.id })

    // On the year's first day it has no month end's shape: its date moves.
    const moved = await correct(w, closingReversal.id, { entryDate: '2027-02-01' })
    expect(moved.rows[0]!.result).toMatchObject({ changed: true })

    // On 1 February it has the shape, but the revaluation it names is the
    // balansdag of 2026, not 31 January of its own year: still no half.
    const { rows } = await strike(w, closingReversal)
    expect(rows[0]!.result).toMatchObject({ struck_count: 1, added_count: 1 })
    const again = await correct(w, closingReversal.id, { entryDate: '2027-03-01' })
    expect(again.rows[0]!.result).toMatchObject({ changed: true })
    expect(await state(closingReversal.id)).toMatchObject({
      entry: { status: 'posted', entry_date: '2027-03-01' },
      log: ['metadata', 'lines', 'metadata'],
    })
  })

  it('corrects as before an återföring on a month\'s first day naming a revaluation of another day, or of another company', async () => {
    const w = await world()
    const mayEnd = await postRevaluation(w, { fiscalPeriodId: w.fp2026, entryDate: '2026-05-31' })
    const notTheDayBefore = await postRevaluation(w, { fiscalPeriodId: w.fp2026, entryDate: '2026-07-01', turnsBack: mayEnd.id })
    const other = await world()
    const elsewhere = await postRevaluation(other, { fiscalPeriodId: other.fp2026, entryDate: '2026-06-30' })
    const namingElsewhere = await postRevaluation(w, { fiscalPeriodId: w.fp2026, entryDate: '2026-07-01', turnsBack: elsewhere.id })

    for (const entry of [notTheDayBefore, namingElsewhere]) {
      const { rows } = await strike(w, entry)
      expect(rows[0]!.result).toMatchObject({ struck_count: 1, added_count: 1 })
      const moved = await correct(w, entry.id, { entryDate: '2026-07-02' })
      expect(moved.rows[0]!.result).toMatchObject({ changed: true })
      expect((await state(entry.id)).log).toEqual(['lines', 'metadata'])
    }
  })
})

describe('signature, security and grants', () => {
  it.each([
    ['correct_entry_lines_inline', /^(public\.)?correct_entry_lines_inline\(uuid,uuid,uuid\[\],jsonb,uuid,text,text\)$/],
    ['correct_entry_metadata', /^(public\.)?correct_entry_metadata\(uuid,uuid,text,date,uuid,text,text\)$/],
  ])('%s keeps one signature, SECURITY DEFINER with search_path public, executable by authenticated and service_role only', async (name, signature) => {
    const { rows } = await getPool().query<{
      sig: string
      definer: boolean
      config: string[] | null
      anon: boolean
      authenticated: boolean
      service_role: boolean
      public_exec: boolean
    }>(
      `SELECT p.oid::regprocedure::text AS sig,
              p.prosecdef AS definer,
              p.proconfig AS config,
              has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
              has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role,
              EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0) AS public_exec
         FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = $1`,
      [name],
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]!.sig).toMatch(signature)
    expect(rows[0]!.config).toEqual(['search_path=public'])
    expect(rows[0]).toMatchObject({
      definer: true,
      anon: false,
      authenticated: true,
      service_role: true,
      public_exec: false,
    })
  })
})
