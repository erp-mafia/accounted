import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from '@/tests/pg/setup'
import { insertFiscalPeriod, seedCompany } from '@/tests/pg/fixtures'

/**
 * Covers correct_entry_lines_inline and correct_entry_metadata in
 * 20261210142317_inline_rattelse_refuses_k3_transition_voucher.
 *
 * commit_k3_transition books the transition to K3 (BFNAR 2012:1 kap. 35) on
 * one verifikat dated the transition date (K3 35.7), and
 * k3_transitions.journal_entry_id names it. The inline rättelse changed that
 * verifikat in place: a new date anywhere in the year, or struck and added
 * lines, while the transition still read as booked. A storno and a new
 * booking is its way of correction. This proves:
 *
 *   1. correct_entry_lines_inline refuses any line rättelse of that
 *      verifikat (a strike with a replacement, and lines added alone),
 *      on the privileged pool connection and for a signed-in member, with SQLSTATE
 *      PT409, the registered name JOURNAL_RATTELSE_K3_TRANSITION_LINES as its
 *      message and the verifikat's id as DETAIL, and nothing is written;
 *   2. correct_entry_metadata refuses a new date of it, also with a new text,
 *      the same way with JOURNAL_RATTELSE_K3_TRANSITION_DATE, and lets a text
 *      rättelse through (with its own date given or left out), the transition
 *      still booked on it;
 *   3. the refusal follows the pointer: after a storno and a new booking the
 *      new verifikat is refused, and the reversed one is refused by its status
 *      as before;
 *   4. an ordinary verifikat of the same company is corrected as before, its
 *      lines and its date;
 *   5. the refusals the functions made before still come first (the company
 *      lock date);
 *   6. both keep one signature, SECURITY DEFINER, search_path public, their
 *      grants and no comment.
 */

const LINES_REFUSAL = 'JOURNAL_RATTELSE_K3_TRANSITION_LINES'
const DATE_REFUSAL = 'JOURNAL_RATTELSE_K3_TRANSITION_DATE'

type Company = { userId: string; companyId: string; fiscalPeriodId: string }

/** 2025 under K2, 2026 the first K3 year (its own framework row), its transition started, and the accounts the rättelser name in the chart. */
async function company(): Promise<Company> {
  const seed = await seedCompany()
  await insertFiscalPeriod({
    userId: seed.userId,
    companyId: seed.companyId,
    name: '2025',
    periodStart: '2025-01-01',
    periodEnd: '2025-12-31',
  })
  await getPool().query(`UPDATE public.companies SET accounting_framework = 'k3' WHERE id = $1`, [seed.companyId])
  await getPool().query(`UPDATE public.fiscal_period_frameworks SET framework = 'k3' WHERE fiscal_period_id = $1`, [
    seed.fiscalPeriodId,
  ])
  await getPool().query(
    `INSERT INTO public.chart_of_accounts
       (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
     VALUES ($1, $2, '2091', 'Balanserad vinst eller förlust', 2, 'equity', 'credit'),
            ($1, $2, '2099', 'Testkonto eget kapital', 2, 'equity', 'credit'),
            ($1, $2, '2240', 'Avsättningar för uppskjutna skatter', 2, 'liability', 'credit'),
            ($1, $2, '3970', 'Testkonto', 3, 'revenue', 'credit')
     ON CONFLICT DO NOTHING`,
    [seed.userId, seed.companyId],
  )
  await getPool().query(`INSERT INTO public.k3_transitions (company_id, fiscal_period_id) VALUES ($1, $2)`, [
    seed.companyId,
    seed.fiscalPeriodId,
  ])
  return seed
}

/** A building bought 2016 for 1 000 000, with 120 000 written off at the end of 2025, split at the transition. */
async function splitBuilding(w: Company): Promise<void> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.assets (
       id, user_id, company_id, name, category, acquisition_date,
       acquisition_cost, salvage_value, useful_life_months,
       depreciation_method, bas_asset_account, bas_accumulated_account,
       bas_expense_account, opening_accumulated_depreciation, opening_depreciation_date
     ) VALUES ($1, $2, $3, 'Kontorshus', 'building', '2016-01-01', 1000000, 0, 1000, 'linear',
               '1110', '1119', '7821', 120000, '2025-12-31')`,
    [id, w.userId, w.companyId],
  )
  await getPool().query(`SELECT public.split_asset_at_k3_transition($1::uuid, $2::uuid, $3::jsonb)`, [
    w.companyId,
    id,
    JSON.stringify([
      { name: 'Stomme', cost: 692_307.69, useful_life_months: 1200, salvage_value: 0, opening_accumulated_depreciation: 92_307.69 },
      { name: 'Tak', cost: 207_692.31, useful_life_months: 480, salvage_value: 0, opening_accumulated_depreciation: 27_692.31 },
      { name: 'Mark', cost: 100_000, useful_life_months: null, salvage_value: 0, opening_accumulated_depreciation: 0 },
    ]),
  ])
}

/** A draft in 2026, series A, numbered and posted by commit_journal_entry when `post` is set. */
async function draft(
  w: Company,
  lines: Array<[string, number, number]>,
  opts: { sourceType: string; entryDate: string; description: string; reverses?: string; post?: boolean },
): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.journal_entries (
       id, user_id, company_id, fiscal_period_id, voucher_number,
       voucher_series, entry_date, description, source_type, status, reverses_id
     ) VALUES ($1, $2, $3, $4, 0, 'A', $5, $6, $7, 'draft', $8)`,
    [id, w.userId, w.companyId, w.fiscalPeriodId, opts.entryDate, opts.description, opts.sourceType, opts.reverses ?? null],
  )
  for (const [account, debit, credit] of lines) {
    await getPool().query(
      `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
       VALUES ($1, $2, $3, $4)`,
      [id, account, debit, credit],
    )
  }
  if (opts.post) {
    await getPool().query(`SELECT * FROM public.commit_journal_entry($1::uuid, $2::uuid)`, [w.companyId, id])
  }
  return id
}

/** The opening deferred tax against 2091 (K3 35.11). */
const DEFERRED_TAX: Array<[string, number, number]> = [
  ['2091', 20_600, 0],
  ['2240', 0, 20_600],
]

const TRANSITION_TEXT = 'Övergång till K3 (BFNAR 2012:1 kap. 35)'

/** Books the transition, dated the transition date, through commit_k3_transition. */
async function bookTransition(w: Company): Promise<string> {
  const entryId = await draft(w, DEFERRED_TAX, { sourceType: 'system', entryDate: '2026-01-01', description: TRANSITION_TEXT })
  const item = {
    kind: 'building',
    label: 'Kontorshus',
    carrying_amount: 880_000,
    tax_value: 780_000,
    temporary_difference: 100_000,
    tax_rate: 0.206,
    deferred_tax: 20_600,
  }
  await getPool().query(
    `SELECT * FROM public.commit_k3_transition($1::uuid, $2::uuid, '2091', $3::numeric, $3::numeric, $4::jsonb)`,
    [w.companyId, entryId, 20_600, JSON.stringify([item])],
  )
  return entryId
}

/** A storno of `entryId`, numbered next in the series, and the verifikat marked stornoed, as reverseEntry leaves them. */
async function storno(w: Company, entryId: string): Promise<void> {
  const stornoId = await draft(
    w,
    DEFERRED_TAX.map(([account, debit, credit]) => [account, credit, debit]),
    { sourceType: 'storno', entryDate: '2026-03-31', description: `Storno: ${TRANSITION_TEXT}`, reverses: entryId, post: true },
  )
  await getPool().query(`UPDATE public.journal_entries SET status = 'reversed', reversed_by_id = $2 WHERE id = $1`, [
    entryId,
    stornoId,
  ])
}

const LINES_SQL = `SELECT public.correct_entry_lines_inline(
  p_company_id => $1::uuid, p_entry_id => $2::uuid, p_strike_line_ids => $3::uuid[],
  p_new_lines => $4::jsonb, p_user_id => $5::uuid) AS result`

const METADATA_SQL = `SELECT public.correct_entry_metadata(
  p_company_id => $1::uuid, p_entry_id => $2::uuid, p_description => $3,
  p_entry_date => $4::date, p_user_id => $5::uuid) AS result`

async function lineId(entryId: string, account: string): Promise<string> {
  const { rows } = await getPool().query<{ id: string }>(
    `SELECT id FROM public.journal_entry_lines WHERE journal_entry_id = $1 AND account_number = $2`,
    [entryId, account],
  )
  return rows[0]!.id
}

/** correct_entry_lines_inline on the privileged pool connection (not SET ROLE service_role; its EXECUTE grant is asserted apart, below). */
function strike(w: Company, entryId: string, strikeIds: string[], newLines: unknown[]) {
  return getPool().query<{ result: { struck_count: number; added_count: number } }>(LINES_SQL, [
    w.companyId,
    entryId,
    strikeIds,
    JSON.stringify(newLines),
    w.userId,
  ])
}

/** correct_entry_metadata on the privileged pool connection; null leaves the text or the date as it is. */
function correct(w: Company, entryId: string, change: { description?: string | null; entryDate?: string | null }) {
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

/** The verifikat as it stands: status, text, date, lines and its rättelse log. */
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

/** The transition: the verifikat it names and whether it reads as booked. */
async function transitionOf(w: Company) {
  const { rows } = await getPool().query<{ journal_entry_id: string | null; committed: boolean }>(
    `SELECT t.journal_entry_id, public.k3_transition_is_committed(t.journal_entry_id, t.committed_at) AS committed
       FROM public.k3_transitions t WHERE t.company_id = $1`,
    [w.companyId],
  )
  return rows[0] ?? null
}

const TRANSITION_LINES = ['2091 20600 0', '2240 0 20600']

/** The 2091 line struck and the same amount debited to 2099 instead. */
async function swapEquityAccount(entryId: string): Promise<[string[], unknown[]]> {
  return [[await lineId(entryId, '2091')], [{ account_number: '2099', debit_amount: 20_600, credit_amount: 0 }]]
}

describe("inline rättelse of the K3 transition's verifikat (pg-real)", () => {
  it('refuses any line rättelse of it by its registered name, and writes nothing', async () => {
    const w = await company()
    await splitBuilding(w)
    const entryId = await bookTransition(w)

    const swapped = await raised(strike(w, entryId, ...(await swapEquityAccount(entryId))))
    expect(swapped).toMatchObject({ code: 'PT409', message: LINES_REFUSAL, detail: entryId })
    expect(swapped?.hint).toMatch(/storno/)

    // Lines added alone change it too.
    const added = await raised(
      strike(w, entryId, [], [
        { account_number: '2091', debit_amount: 100, credit_amount: 0 },
        { account_number: '2240', debit_amount: 0, credit_amount: 100 },
      ]),
    )
    expect(added).toMatchObject({ code: 'PT409', message: LINES_REFUSAL, detail: entryId })

    expect(await state(entryId)).toMatchObject({ entry: { status: 'posted' }, lines: TRANSITION_LINES, log: [] })
    expect(await transitionOf(w)).toEqual({ journal_entry_id: entryId, committed: true })
  })

  it('refuses a signed-in member calling it directly', async () => {
    const w = await company()
    const entryId = await bookTransition(w)
    const [strikeIds, newLines] = await swapEquityAccount(entryId)

    const error = await raised(
      withUserContext(w.userId, (client) =>
        client.query(LINES_SQL, [w.companyId, entryId, strikeIds, JSON.stringify(newLines), null]),
      ),
    )
    expect(error).toMatchObject({ code: 'PT409', message: LINES_REFUSAL, detail: entryId })
    expect((await state(entryId)).lines).toEqual(TRANSITION_LINES)
  })

  it('refuses a new date of it, also with a new text, and writes nothing', async () => {
    const w = await company()
    const entryId = await bookTransition(w)

    for (const change of [{ entryDate: '2026-06-30' }, { entryDate: '2026-01-02', description: 'Övergång till K3, rättad' }]) {
      const error = await raised(correct(w, entryId, change))
      expect(error).toMatchObject({ code: 'PT409', message: DATE_REFUSAL, detail: entryId })
      expect(error?.hint).toMatch(/storno/)
    }
    const member = await raised(
      withUserContext(w.userId, (client) => client.query(METADATA_SQL, [w.companyId, entryId, null, '2026-06-30', null])),
    )
    expect(member).toMatchObject({ code: 'PT409', message: DATE_REFUSAL, detail: entryId })

    expect(await state(entryId)).toMatchObject({
      entry: { status: 'posted', description: TRANSITION_TEXT, entry_date: '2026-01-01' },
      log: [],
    })
  })

  it('lets a text rättelse of it through, with its own date given or left out, and the transition stays booked on it', async () => {
    const w = await company()
    const entryId = await bookTransition(w)

    const { rows: first } = await correct(w, entryId, { description: 'Övergång till K3 per 2026-01-01' })
    expect(first[0]!.result).toMatchObject({ changed: true })
    const { rows: second } = await correct(w, entryId, { description: 'Övergång till K3', entryDate: '2026-01-01' })
    expect(second[0]!.result).toMatchObject({ changed: true })

    expect(await state(entryId)).toMatchObject({
      entry: { status: 'posted', description: 'Övergång till K3', entry_date: '2026-01-01' },
      lines: TRANSITION_LINES,
      log: ['metadata', 'metadata'],
    })
    expect(await transitionOf(w)).toEqual({ journal_entry_id: entryId, committed: true })
  })

  it('follows the transition to its new verifikat after a storno and a new booking', async () => {
    const w = await company()
    const first = await bookTransition(w)
    await storno(w, first)
    const second = await bookTransition(w)
    expect(await transitionOf(w)).toEqual({ journal_entry_id: second, committed: true })

    expect(await raised(strike(w, second, ...(await swapEquityAccount(second))))).toMatchObject({
      code: 'PT409',
      message: LINES_REFUSAL,
      detail: second,
    })
    expect(await raised(correct(w, second, { entryDate: '2026-02-01' }))).toMatchObject({
      code: 'PT409',
      message: DATE_REFUSAL,
      detail: second,
    })
    // The stornoed one is refused by its status, as any reversed verifikat.
    const reversed = await raised(correct(w, first, { entryDate: '2026-02-01' }))
    expect(reversed?.message).toMatch(/Endast bokförda verifikat kan rättas/)
  })

  it('corrects an ordinary verifikat of the same company as before, its lines and its date', async () => {
    const w = await company()
    await bookTransition(w)
    const ordinary = await draft(
      w,
      [
        ['1930', 1000, 0],
        ['3001', 0, 1000],
      ],
      { sourceType: 'manual', entryDate: '2026-02-01', description: 'Försäljning', post: true },
    )

    const { rows: struck } = await strike(w, ordinary, [await lineId(ordinary, '3001')], [
      { account_number: '3970', debit_amount: 0, credit_amount: 1000 },
    ])
    expect(struck[0]!.result).toMatchObject({ struck_count: 1, added_count: 1 })
    const { rows: moved } = await correct(w, ordinary, { entryDate: '2026-02-15' })
    expect(moved[0]!.result).toMatchObject({ changed: true })

    expect(await state(ordinary)).toMatchObject({
      entry: { status: 'posted', entry_date: '2026-02-15' },
      lines: ['1930 1000 0', '3970 0 1000'],
      log: ['lines', 'metadata'],
    })
  })

  it('keeps the refusals the functions made before first: the company lock date', async () => {
    const w = await company()
    const entryId = await bookTransition(w)
    await getPool().query(
      `INSERT INTO public.company_settings (user_id, company_id, bookkeeping_locked_through)
       VALUES ($1, $2, '2026-01-31'::date)
       ON CONFLICT (company_id) DO UPDATE SET bookkeeping_locked_through = '2026-01-31'::date`,
      [w.userId, w.companyId],
    )

    const lines = await raised(strike(w, entryId, ...(await swapEquityAccount(entryId))))
    expect(lines?.message).toMatch(/Bokföringen är låst t\.o\.m\. 2026-01-31/)
    const date = await raised(correct(w, entryId, { entryDate: '2026-06-30' }))
    expect(date?.message).toMatch(/Bokföringen är låst t\.o\.m\. 2026-01-31/)
  })

  it('keeps both functions as they were: signature, SECURITY DEFINER, search_path, grants and no comment', async () => {
    const { rows } = await getPool().query<Record<string, unknown>>(
      `SELECT p.oid::regprocedure::text AS sig,
              p.prosecdef AS definer,
              p.proconfig AS config,
              has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
              has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role,
              EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0) AS public_exec,
              obj_description(p.oid, 'pg_proc') AS comment
         FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace
          AND p.proname IN ('correct_entry_lines_inline', 'correct_entry_metadata')
        ORDER BY p.proname`,
    )
    const kept = { definer: true, config: ['search_path=public'], anon: false, authenticated: true, service_role: true, public_exec: false, comment: null }
    expect(rows).toEqual([
      { sig: 'correct_entry_lines_inline(uuid,uuid,uuid[],jsonb,uuid,text,text)', ...kept },
      { sig: 'correct_entry_metadata(uuid,uuid,text,date,uuid,text,text)', ...kept },
    ])
  })
})
