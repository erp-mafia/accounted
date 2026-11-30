import { describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { getPool, withUserContext } from '@/tests/pg/setup'
import { insertFiscalPeriod, insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'

/**
 * Covers 20261128170000_inline_date_rattelse_refuses_booked_salary_run.
 *
 * A booked salary run books its verifikat on its payment date and names them
 * by four pointers that do not move, so correct_entry_metadata refuses to
 * move the date of one while Korrigera lönekörning can correct the run (the
 * rule correct_entry_lines_inline applies to its lines since 20261128150000,
 * and refuseSalaryRun in lib/core/bookkeeping/own-correction-flow.ts). This
 * proves:
 *
 *   1. it refuses a date change of the verifikat behind each of the four
 *      pointers, through the service role and for a signed-in member calling
 *      it directly, with SQLSTATE P0001, HINT salary_run_correction_own_flow
 *      and the run's id as DETAIL; a call that changes the text too is
 *      refused whole, and nothing is written;
 *   2. a text-only rättelse of the same verifikat goes through, also when the
 *      call names the date it already has;
 *   3. the date moves as before when the run is paid, approved or corrected,
 *      for a salary_payment verifikat no run names, and when another
 *      company's run names it;
 *   4. the date moves as before once another posted verifikat of the run lies
 *      in a locked or closed year, or on or before the company lock date
 *      (where Korrigera lönekörning cannot act), and is still refused while
 *      that verifikat lies on another open day;
 *   5. the refusals the function made before still come first: a posted
 *      storno of the verifikat, its own period locked, its date or the new
 *      date on or before the company lock date, a new date outside its
 *      fiscal period;
 *   6. the function keeps one signature, SECURITY DEFINER, search_path public
 *      and its grants.
 */

const REFUSAL = /Verifikatet hör till en bokförd lönekörning och rättas med Korrigera lönekörning/
const HINT = 'salary_run_correction_own_flow'

type Pointer = 'salary_entry_id' | 'avgifter_entry_id' | 'vacation_entry_id' | 'pension_entry_id'
const POINTERS: Pointer[] = ['salary_entry_id', 'avgifter_entry_id', 'vacation_entry_id', 'pension_entry_id']

interface World {
  userId: string
  companyId: string
  fp2026: string
  fp2025: string
}

/** A company with an open 2026 and an open 2025. */
async function world(): Promise<World> {
  const { userId, companyId, fiscalPeriodId: fp2026 } = await seedCompany()
  const fp2025 = await insertFiscalPeriod({
    userId,
    companyId,
    name: '2025',
    periodStart: '2025-01-01',
    periodEnd: '2025-12-31',
  })
  return { userId, companyId, fp2026, fp2025 }
}

let voucherNumber = 0

/** A posted salary_payment verifikat (7210 debit, 1930 credit). */
async function postVoucher(
  w: Pick<World, 'userId' | 'companyId'>,
  opts: { fiscalPeriodId: string; entryDate: string; runId: string | null; description?: string },
): Promise<{ id: string }> {
  const id = await insertPostedJournalEntry({
    userId: w.userId,
    companyId: w.companyId,
    fiscalPeriodId: opts.fiscalPeriodId,
    entryDate: opts.entryDate,
    voucherNumber: ++voucherNumber,
    description: opts.description ?? 'Lön',
    sourceType: 'salary_payment',
    sourceId: opts.runId,
    lines: [
      { accountNumber: '7210', debitAmount: 30000, creditAmount: 0 },
      { accountNumber: '1930', debitAmount: 0, creditAmount: 30000 },
    ],
  })
  return { id }
}

/** A salary run of `companyId` with `status`, its pointers on the given verifikat. */
async function insertRun(
  w: Pick<World, 'userId' | 'companyId'>,
  opts: { id: string; status: string; month: number; year?: number; pointers: Partial<Record<Pointer, string>> },
): Promise<void> {
  const year = opts.year ?? 2026
  await getPool().query(
    `INSERT INTO public.salary_runs
       (id, company_id, user_id, period_year, period_month, payment_date, status,
        salary_entry_id, avgifter_entry_id, vacation_entry_id, pension_entry_id)
     VALUES ($1, $2, $3, $4::int, $5::int, make_date($4::int, $5::int, 25), $6, $7, $8, $9, $10)`,
    [
      opts.id,
      w.companyId,
      w.userId,
      year,
      opts.month,
      opts.status,
      opts.pointers.salary_entry_id ?? null,
      opts.pointers.avgifter_entry_id ?? null,
      opts.pointers.vacation_entry_id ?? null,
      opts.pointers.pension_entry_id ?? null,
    ],
  )
}

/**
 * A run of `status` with two posted verifikat, both on its payment date
 * (the 25th of `month` 2026) unless `other` places the second elsewhere:
 * `pointer` names the first (the one corrected), `otherPointer` the second.
 */
async function runWithTwoVouchers(
  w: World,
  opts: {
    status?: string
    month: number
    pointer?: Pointer
    otherPointer?: Pointer
    other?: { fiscalPeriodId: string; entryDate: string }
  },
) {
  const runId = randomUUID()
  const entryDate = `2026-${String(opts.month).padStart(2, '0')}-25`
  const voucher = await postVoucher(w, { fiscalPeriodId: w.fp2026, entryDate, runId })
  const other = await postVoucher(w, {
    fiscalPeriodId: opts.other?.fiscalPeriodId ?? w.fp2026,
    entryDate: opts.other?.entryDate ?? entryDate,
    runId,
    description: 'Arbetsgivaravgifter',
  })
  await insertRun(w, {
    id: runId,
    status: opts.status ?? 'booked',
    month: opts.month,
    pointers: {
      [opts.pointer ?? 'salary_entry_id']: voucher.id,
      [opts.otherPointer ?? 'avgifter_entry_id']: other.id,
    },
  })
  return { runId, voucher, other }
}

const METADATA_SQL = `SELECT public.correct_entry_metadata(
  p_company_id => $1::uuid, p_entry_id => $2::uuid, p_description => $3,
  p_entry_date => $4::date, p_user_id => $5::uuid) AS result`

type MetadataResult = { changed: boolean; old_entry_date?: string; new_entry_date?: string }

/** correct_entry_metadata through the service role; null leaves the text or the date as it is. */
function correct(
  w: Pick<World, 'companyId' | 'userId'>,
  entryId: string,
  change: { description?: string | null; entryDate?: string | null },
) {
  return getPool().query<{ result: MetadataResult }>(METADATA_SQL, [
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

const UNTOUCHED = ['1930 0 30000', '7210 30000 0']

async function setLockDate(w: Pick<World, 'companyId' | 'userId'>, date: string): Promise<void> {
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, bookkeeping_locked_through)
     VALUES ($1, $2, $3::date)
     ON CONFLICT (company_id) DO UPDATE SET bookkeeping_locked_through = $3::date`,
    [w.userId, w.companyId, date],
  )
}

/** The date moved and one metadata rättelse logged, the lines untouched. */
async function expectMoved(entryId: string, entryDate: string, description = 'Lön'): Promise<void> {
  expect(await state(entryId)).toEqual({
    entry: { status: 'posted', description, entry_date: entryDate },
    lines: UNTOUCHED,
    log: ['metadata'],
  })
}

describe('date rättelse of a booked salary run\'s verifikat (pg-real)', () => {
  it.each(POINTERS)('refuses a new date on the verifikat %s names, naming the run, and writes nothing', async (pointer) => {
    const w = await world()
    const otherPointer = pointer === 'salary_entry_id' ? 'avgifter_entry_id' : 'salary_entry_id'
    const { runId, voucher } = await runWithTwoVouchers(w, { month: 3, pointer, otherPointer })

    const error = await raised(correct(w, voucher.id, { entryDate: '2026-03-24' }))
    expect(error?.message).toMatch(REFUSAL)
    expect(error).toMatchObject({ code: 'P0001', hint: HINT, detail: runId })
    expect(await state(voucher.id)).toEqual({
      entry: { status: 'posted', description: 'Lön', entry_date: '2026-03-25' },
      lines: UNTOUCHED,
      log: [],
    })
  })

  it('refuses a call that changes the text and the date whole', async () => {
    const w = await world()
    const { runId, voucher } = await runWithTwoVouchers(w, { month: 3 })

    const error = await raised(correct(w, voucher.id, { description: 'Lön mars, rättad text', entryDate: '2026-03-24' }))
    expect(error).toMatchObject({ code: 'P0001', hint: HINT, detail: runId })
    expect(await state(voucher.id)).toEqual({
      entry: { status: 'posted', description: 'Lön', entry_date: '2026-03-25' },
      lines: UNTOUCHED,
      log: [],
    })
  })

  it('refuses a signed-in member calling it directly', async () => {
    const w = await world()
    const { runId, voucher } = await runWithTwoVouchers(w, { month: 3 })

    const error = await raised(
      withUserContext(w.userId, (client) => client.query(METADATA_SQL, [w.companyId, voucher.id, null, '2026-03-24', null])),
    )
    expect(error?.message).toMatch(REFUSAL)
    expect(error).toMatchObject({ code: 'P0001', hint: HINT, detail: runId })
    expect((await state(voucher.id)).entry.entry_date).toBe('2026-03-25')
  })

  it('corrects the text of the same verifikat, also when the call names the date it already has', async () => {
    const w = await world()
    const { voucher } = await runWithTwoVouchers(w, { month: 3 })

    const textOnly = await correct(w, voucher.id, { description: 'Lön mars' })
    expect(textOnly.rows[0]!.result.changed).toBe(true)
    const sameDate = await correct(w, voucher.id, { description: 'Lön mars, rättad text', entryDate: '2026-03-25' })
    expect(sameDate.rows[0]!.result.changed).toBe(true)
    // Nothing to change: the date it has, no text.
    const nothing = await correct(w, voucher.id, { entryDate: '2026-03-25' })
    expect(nothing.rows[0]!.result.changed).toBe(false)

    expect(await state(voucher.id)).toEqual({
      entry: { status: 'posted', description: 'Lön mars, rättad text', entry_date: '2026-03-25' },
      lines: UNTOUCHED,
      log: ['metadata', 'metadata'],
    })
  })

  it.each(['paid', 'approved', 'corrected'])('moves the date as before when the run is %s', async (status) => {
    const w = await world()
    const { voucher } = await runWithTwoVouchers(w, { status, month: 4 })

    const { rows } = await correct(w, voucher.id, { entryDate: '2026-04-24' })
    expect(rows[0]!.result).toMatchObject({ changed: true, new_entry_date: '2026-04-24' })
    await expectMoved(voucher.id, '2026-04-24')
  })

  it('moves the date as before for a salary_payment verifikat no run names', async () => {
    const w = await world()
    // No run at all behind its source_id.
    const noRun = await postVoucher(w, { fiscalPeriodId: w.fp2026, entryDate: '2026-05-25', runId: null })
    const missingRun = await postVoucher(w, { fiscalPeriodId: w.fp2026, entryDate: '2026-05-25', runId: randomUUID() })
    // A booked run its source_id names, whose pointers name other verifikat.
    const { runId } = await runWithTwoVouchers(w, { month: 5 })
    const stray = await postVoucher(w, { fiscalPeriodId: w.fp2026, entryDate: '2026-05-25', runId })

    for (const voucher of [noRun, missingRun, stray]) {
      const { rows } = await correct(w, voucher.id, { entryDate: '2026-05-24' })
      expect(rows[0]!.result.changed).toBe(true)
      await expectMoved(voucher.id, '2026-05-24')
    }
  })

  it("does not read another company's run", async () => {
    const w = await world()
    const other = await seedCompany()
    const runId = randomUUID()
    const voucher = await postVoucher(w, { fiscalPeriodId: w.fp2026, entryDate: '2026-06-25', runId })
    // The other company's booked run carries the id this verifikat names and points at it.
    await insertRun(other, { id: runId, status: 'booked', month: 6, pointers: { salary_entry_id: voucher.id } })

    const { rows } = await correct(w, voucher.id, { entryDate: '2026-06-24' })
    expect(rows[0]!.result.changed).toBe(true)
    await expectMoved(voucher.id, '2026-06-24')
  })

  it('moves the date once another verifikat of the run lies in a locked year, and refuses while that year is open', async () => {
    const w = await world()
    const { runId, voucher } = await runWithTwoVouchers(w, {
      month: 1,
      other: { fiscalPeriodId: w.fp2025, entryDate: '2025-12-31' },
    })

    // Another day, in an open year: Korrigera lönekörning can still reverse it.
    expect(await raised(correct(w, voucher.id, { entryDate: '2026-01-24' }))).toMatchObject({ hint: HINT, detail: runId })

    await getPool().query(`UPDATE public.fiscal_periods SET locked_at = now() WHERE id = $1`, [w.fp2025])
    const { rows } = await correct(w, voucher.id, { entryDate: '2026-01-24' })
    expect(rows[0]!.result.changed).toBe(true)
    await expectMoved(voucher.id, '2026-01-24')
  })

  it('moves the date once another verifikat of the run lies in a closed year', async () => {
    const w = await world()
    const { voucher } = await runWithTwoVouchers(w, {
      month: 1,
      other: { fiscalPeriodId: w.fp2025, entryDate: '2025-12-31' },
    })
    await getPool().query(`UPDATE public.fiscal_periods SET is_closed = true, closed_at = now() WHERE id = $1`, [
      w.fp2025,
    ])

    const { rows } = await correct(w, voucher.id, { entryDate: '2026-01-24' })
    expect(rows[0]!.result.changed).toBe(true)
    await expectMoved(voucher.id, '2026-01-24')
  })

  it('moves the date once another verifikat of the run is on or before the company lock date', async () => {
    const w = await world()
    const { runId, voucher } = await runWithTwoVouchers(w, {
      month: 2,
      other: { fiscalPeriodId: w.fp2026, entryDate: '2026-02-10' },
    })
    await setLockDate(w, '2026-02-09')
    // The lock date before the other verifikat: it is still reversible.
    expect(await raised(correct(w, voucher.id, { entryDate: '2026-02-24' }))).toMatchObject({ hint: HINT, detail: runId })

    await setLockDate(w, '2026-02-10')
    const { rows } = await correct(w, voucher.id, { entryDate: '2026-02-24' })
    expect(rows[0]!.result.changed).toBe(true)
    await expectMoved(voucher.id, '2026-02-24')
  })
})

describe('the refusals correct_entry_metadata made before come first', () => {
  it('refuses a run verifikat a posted storno already reverses with the storno sentence', async () => {
    const w = await world()
    const runId = randomUUID()
    const voucher = await postVoucher(w, { fiscalPeriodId: w.fp2025, entryDate: '2025-12-25', runId })
    const other = await postVoucher(w, {
      fiscalPeriodId: w.fp2025,
      entryDate: '2025-12-25',
      runId,
      description: 'Arbetsgivaravgifter',
    })
    await insertRun(w, {
      id: runId,
      status: 'booked',
      month: 12,
      year: 2025,
      pointers: { salary_entry_id: voucher.id, avgifter_entry_id: other.id },
    })

    // A storno in 2026 booked while 2025 was locked, then 2025 reopened: the
    // original stays posted in its year (as in inline-rattelse-stornoed-original).
    await getPool().query(`UPDATE public.fiscal_periods SET locked_at = now() WHERE id = $1`, [w.fp2025])
    const stornoId = randomUUID()
    await getPool().query(
      `INSERT INTO public.journal_entries
         (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
          entry_date, description, source_type, status, reverses_id)
       VALUES ($1, $2, $3, $4, 0, 'A', '2026-01-15', 'Storno av verifikat (2025-12-25): Lön', 'storno', 'draft', $5)`,
      [stornoId, w.userId, w.companyId, w.fp2026, voucher.id],
    )
    await getPool().query(
      `INSERT INTO public.journal_entry_lines
         (journal_entry_id, account_number, debit_amount, credit_amount, sort_order)
       VALUES ($1, '1930', 30000, 0, 1), ($1, '7210', 0, 30000, 2)`,
      [stornoId],
    )
    await getPool().query(`SELECT * FROM public.commit_journal_entry($1::uuid, $2::uuid)`, [w.companyId, stornoId])
    await getPool().query(`UPDATE public.fiscal_periods SET locked_at = NULL WHERE id = $1`, [w.fp2025])

    const error = await raised(correct(w, voucher.id, { entryDate: '2025-12-24' }))
    expect(error?.message).toMatch(/Verifikationen är redan rättad med storno i en senare period/)
    expect(error?.hint).toBeUndefined()
    expect((await state(voucher.id)).entry).toMatchObject({ status: 'posted', entry_date: '2025-12-25' })
  })

  it('keeps the period refusals for a run verifikat whose own period is locked or behind the lock date', async () => {
    const locked = await world()
    const inLockedYear = await runWithTwoVouchers(locked, { month: 1 })
    await getPool().query(`UPDATE public.fiscal_periods SET locked_at = now() WHERE id = $1`, [locked.fp2026])
    const lockedError = await raised(correct(locked, inLockedYear.voucher.id, { entryDate: '2026-01-24' }))
    expect(lockedError?.message).toMatch(/stängd eller låst/)
    expect(lockedError?.hint).toBeUndefined()

    const lockDated = await world()
    const behindLockDate = await runWithTwoVouchers(lockDated, { month: 1 })
    await setLockDate(lockDated, '2026-01-31')
    const lockDateError = await raised(correct(lockDated, behindLockDate.voucher.id, { entryDate: '2026-01-24' }))
    expect(lockDateError?.message).toMatch(/låst t\.o\.m/)
    expect(lockDateError?.hint).toBeUndefined()
  })

  it('keeps the lock date refusal for a new date on or before the company lock date', async () => {
    const w = await world()
    const { voucher } = await runWithTwoVouchers(w, { month: 3 })
    await setLockDate(w, '2026-03-10')

    const error = await raised(correct(w, voucher.id, { entryDate: '2026-03-05' }))
    expect(error?.message).toMatch(/låst t\.o\.m/)
    expect(error?.hint).toBeUndefined()
    expect((await state(voucher.id)).entry.entry_date).toBe('2026-03-25')
  })

  it('keeps the same-period refusal for a new date outside the fiscal period', async () => {
    const w = await world()
    const { voucher } = await runWithTwoVouchers(w, { month: 1 })

    const error = await raised(correct(w, voucher.id, { entryDate: '2025-12-31' }))
    expect(error?.message).toMatch(/Nytt datum måste ligga inom samma bokföringsperiod/)
    expect(error?.hint).toBeUndefined()
    expect((await state(voucher.id)).entry.entry_date).toBe('2026-01-25')
  })
})

describe('signature, security and grants', () => {
  it('correct_entry_metadata keeps one signature, SECURITY DEFINER with search_path public, executable by authenticated and service_role only', async () => {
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
         FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'correct_entry_metadata'`,
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]!.sig).toMatch(/^(public\.)?correct_entry_metadata\(uuid,uuid,text,date,uuid,text,text\)$/)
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
