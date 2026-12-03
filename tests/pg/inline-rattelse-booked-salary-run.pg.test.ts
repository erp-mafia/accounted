import { describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { getPool, withUserContext } from '@/tests/pg/setup'
import { insertFiscalPeriod, insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'

/**
 * Covers 20261128150000_inline_rattelse_refuses_booked_salary_run.
 *
 * A booked salary run names its verifikat by four pointers that do not move,
 * so correct_entry_lines_inline refuses to strike the lines of one while
 * Korrigera lönekörning can correct the run (the rule refuseSalaryRun reads in
 * lib/core/bookkeeping/own-correction-flow.ts). This proves:
 *
 *   1. it refuses the verifikat behind each of the four pointers, through the
 *      service role and for a signed-in member calling it directly, with
 *      SQLSTATE P0001, HINT salary_run_correction_own_flow and the run's id
 *      as DETAIL, and nothing is written;
 *   2. it strikes as before when the run is paid, approved or corrected, for a
 *      salary_payment verifikat no run names, and when another company's run
 *      names it;
 *   3. it strikes as before once another posted verifikat of the run lies in a
 *      locked or closed year, or on or before the company lock date (where
 *      Korrigera lönekörning cannot act), and still refuses while that
 *      verifikat lies on another open day;
 *   4. a run verifikat whose own period is locked or behind the lock date
 *      still gets the period refusals it got before (storno is the way);
 *   5. correct_entry_metadata still corrects the text of a booked run's
 *      verifikat, and since 20261128170000 refuses an in-period date
 *      (covered in inline-date-rattelse-booked-salary-run.pg.test.ts);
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

/** A company with an open 2026 and an open 2025, and 7220 in the chart (the replacement line's account). */
async function world(): Promise<World> {
  const { userId, companyId, fiscalPeriodId: fp2026 } = await seedCompany()
  const fp2025 = await insertFiscalPeriod({
    userId,
    companyId,
    name: '2025',
    periodStart: '2025-01-01',
    periodEnd: '2025-12-31',
  })
  await getPool().query(
    `INSERT INTO public.chart_of_accounts
       (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
     VALUES ($1, $2, '7220', 'Löner till tjänstemän', 7, 'expense', 'debit')
     ON CONFLICT DO NOTHING`,
    [userId, companyId],
  )
  return { userId, companyId, fp2026, fp2025 }
}

let voucherNumber = 0

/** A posted salary_payment verifikat (7210 debit, 1930 credit) and the id of its 7210 line. */
async function postVoucher(
  w: Pick<World, 'userId' | 'companyId'>,
  opts: { fiscalPeriodId: string; entryDate: string; runId: string | null; description?: string },
): Promise<{ id: string; costLineId: string }> {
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
  const { rows } = await getPool().query<{ id: string }>(
    `SELECT id FROM public.journal_entry_lines WHERE journal_entry_id = $1 AND account_number = '7210'`,
    [id],
  )
  return { id, costLineId: rows[0]!.id }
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
 * unless `other` places the second elsewhere: `pointer` names the first (the
 * one corrected), `otherPointer` the second.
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

/** The struck 7210 debit, replaced by the same amount on 7220. */
const REPLACEMENT = JSON.stringify([{ account_number: '7220', debit_amount: 30000, credit_amount: 0 }])

const LINES_SQL = `SELECT public.correct_entry_lines_inline(
  p_company_id => $1::uuid, p_entry_id => $2::uuid, p_strike_line_ids => ARRAY[$3::uuid],
  p_new_lines => $4::jsonb, p_user_id => $5::uuid) AS result`

const METADATA_SQL = `SELECT public.correct_entry_metadata(
  p_company_id => $1::uuid, p_entry_id => $2::uuid, p_description => $3,
  p_entry_date => $4::date, p_user_id => $5::uuid) AS result`

function strike(w: Pick<World, 'companyId' | 'userId'>, voucher: { id: string; costLineId: string }) {
  return getPool().query<{ result: { struck_count: number; added_count: number } }>(LINES_SQL, [
    w.companyId,
    voucher.id,
    voucher.costLineId,
    REPLACEMENT,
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

const STRUCK = ['1930 0 30000', '7220 30000 0']
const UNTOUCHED = ['1930 0 30000', '7210 30000 0']

async function setLockDate(w: Pick<World, 'companyId' | 'userId'>, date: string): Promise<void> {
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, bookkeeping_locked_through)
     VALUES ($1, $2, $3::date)
     ON CONFLICT (company_id) DO UPDATE SET bookkeeping_locked_through = $3::date`,
    [w.userId, w.companyId, date],
  )
}

describe('inline rättelse of a booked salary run\'s verifikat (pg-real)', () => {
  it.each(POINTERS)('refuses the verifikat %s names, naming the run, and writes nothing', async (pointer) => {
    const w = await world()
    const otherPointer = pointer === 'salary_entry_id' ? 'avgifter_entry_id' : 'salary_entry_id'
    const { runId, voucher } = await runWithTwoVouchers(w, { month: 3, pointer, otherPointer })

    const error = await raised(strike(w, voucher))
    expect(error?.message).toMatch(REFUSAL)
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
      withUserContext(w.userId, (client) =>
        client.query(LINES_SQL, [w.companyId, voucher.id, voucher.costLineId, REPLACEMENT, null]),
      ),
    )
    expect(error?.message).toMatch(REFUSAL)
    expect(error).toMatchObject({ code: 'P0001', hint: HINT, detail: runId })
    expect((await state(voucher.id)).lines).toEqual(UNTOUCHED)
  })

  it.each(['paid', 'approved', 'corrected'])('strikes as before when the run is %s', async (status) => {
    const w = await world()
    const { voucher } = await runWithTwoVouchers(w, { status, month: 4 })

    const { rows } = await strike(w, voucher)
    expect(rows[0]!.result).toMatchObject({ struck_count: 1, added_count: 1 })
    expect(await state(voucher.id)).toMatchObject({ lines: STRUCK, log: ['lines'] })
  })

  it('strikes as before for a salary_payment verifikat no run names', async () => {
    const w = await world()
    // No run at all behind its source_id.
    const noRun = await postVoucher(w, { fiscalPeriodId: w.fp2026, entryDate: '2026-05-25', runId: null })
    const missingRun = await postVoucher(w, { fiscalPeriodId: w.fp2026, entryDate: '2026-05-25', runId: randomUUID() })
    // A booked run its source_id names, whose pointers name other verifikat.
    const { runId } = await runWithTwoVouchers(w, { month: 5 })
    const stray = await postVoucher(w, { fiscalPeriodId: w.fp2026, entryDate: '2026-05-25', runId })

    for (const voucher of [noRun, missingRun, stray]) {
      const { rows } = await strike(w, voucher)
      expect(rows[0]!.result).toMatchObject({ struck_count: 1, added_count: 1 })
      expect((await state(voucher.id)).lines).toEqual(STRUCK)
    }
  })

  it("does not read another company's run", async () => {
    const w = await world()
    const other = await seedCompany()
    const runId = randomUUID()
    const voucher = await postVoucher(w, { fiscalPeriodId: w.fp2026, entryDate: '2026-06-25', runId })
    // The other company's booked run carries the id this verifikat names and points at it.
    await insertRun(other, { id: runId, status: 'booked', month: 6, pointers: { salary_entry_id: voucher.id } })

    const { rows } = await strike(w, voucher)
    expect(rows[0]!.result).toMatchObject({ struck_count: 1 })
    expect((await state(voucher.id)).lines).toEqual(STRUCK)
  })

  it('strikes once another verifikat of the run lies in a locked year, and refuses while that year is open', async () => {
    const w = await world()
    const { runId, voucher } = await runWithTwoVouchers(w, {
      month: 1,
      other: { fiscalPeriodId: w.fp2025, entryDate: '2025-12-31' },
    })

    // Another day, in an open year: Korrigera lönekörning can still reverse it.
    expect(await raised(strike(w, voucher))).toMatchObject({ hint: HINT, detail: runId })

    await getPool().query(`UPDATE public.fiscal_periods SET locked_at = now() WHERE id = $1`, [w.fp2025])
    const { rows } = await strike(w, voucher)
    expect(rows[0]!.result).toMatchObject({ struck_count: 1, added_count: 1 })
    expect(await state(voucher.id)).toMatchObject({ lines: STRUCK, log: ['lines'] })
  })

  it('strikes once another verifikat of the run lies in a closed year', async () => {
    const w = await world()
    const { voucher } = await runWithTwoVouchers(w, {
      month: 1,
      other: { fiscalPeriodId: w.fp2025, entryDate: '2025-12-31' },
    })
    await getPool().query(`UPDATE public.fiscal_periods SET is_closed = true, closed_at = now() WHERE id = $1`, [
      w.fp2025,
    ])

    const { rows } = await strike(w, voucher)
    expect(rows[0]!.result).toMatchObject({ struck_count: 1 })
    expect((await state(voucher.id)).lines).toEqual(STRUCK)
  })

  it('strikes once another verifikat of the run is on or before the company lock date', async () => {
    const w = await world()
    const { runId, voucher } = await runWithTwoVouchers(w, {
      month: 2,
      other: { fiscalPeriodId: w.fp2026, entryDate: '2026-02-10' },
    })
    await setLockDate(w, '2026-02-09')
    // The lock date before the other verifikat: it is still reversible.
    expect(await raised(strike(w, voucher))).toMatchObject({ hint: HINT, detail: runId })

    await setLockDate(w, '2026-02-10')
    const { rows } = await strike(w, voucher)
    expect(rows[0]!.result).toMatchObject({ struck_count: 1 })
    expect((await state(voucher.id)).lines).toEqual(STRUCK)
  })

  it('keeps the period refusals for a run verifikat whose own period is locked or behind the lock date', async () => {
    const locked = await world()
    const inLockedYear = await runWithTwoVouchers(locked, { month: 1 })
    await getPool().query(`UPDATE public.fiscal_periods SET locked_at = now() WHERE id = $1`, [locked.fp2026])
    const lockedError = await raised(strike(locked, inLockedYear.voucher))
    expect(lockedError?.message).toMatch(/stängd eller låst/)
    expect(lockedError?.hint).toBeUndefined()

    const lockDated = await world()
    const behindLockDate = await runWithTwoVouchers(lockDated, { month: 1 })
    await setLockDate(lockDated, '2026-01-31')
    const lockDateError = await raised(strike(lockDated, behindLockDate.voucher))
    expect(lockDateError?.message).toMatch(/låst t\.o\.m/)
    expect(lockDateError?.hint).toBeUndefined()
  })
})

describe('correct_entry_metadata of a booked salary run\'s verifikat', () => {
  // Since 20261128170000 a new date is refused as the lines are
  // (inline-date-rattelse-booked-salary-run.pg.test.ts); the text is not.
  it('still corrects the text, and refuses an in-period date', async () => {
    const w = await world()
    const { runId, voucher } = await runWithTwoVouchers(w, { month: 7 })

    const { rows } = await getPool().query<{ result: { changed: boolean } }>(METADATA_SQL, [
      w.companyId,
      voucher.id,
      'Lön juli, rättad text',
      null,
      w.userId,
    ])
    expect(rows[0]!.result.changed).toBe(true)
    const error = await raised(getPool().query(METADATA_SQL, [w.companyId, voucher.id, null, '2026-07-24', w.userId]))
    expect(error).toMatchObject({ code: 'P0001', hint: HINT, detail: runId })
    expect(await state(voucher.id)).toEqual({
      entry: { status: 'posted', description: 'Lön juli, rättad text', entry_date: '2026-07-25' },
      lines: UNTOUCHED,
      log: ['metadata'],
    })
  })
})

describe('signature, security and grants', () => {
  it('correct_entry_lines_inline keeps one signature, SECURITY DEFINER with search_path public, executable by authenticated and service_role only', async () => {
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
         FROM pg_proc p WHERE p.pronamespace = 'public'::regnamespace AND p.proname = 'correct_entry_lines_inline'`,
    )
    expect(rows).toHaveLength(1)
    expect(rows[0]!.sig).toMatch(/^(public\.)?correct_entry_lines_inline\(uuid,uuid,uuid\[\],jsonb,uuid,text,text\)$/)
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
