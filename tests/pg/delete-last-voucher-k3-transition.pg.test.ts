import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from '@/tests/pg/setup'
import { insertFiscalPeriod, seedCompany } from '@/tests/pg/fixtures'

/**
 * Covers delete_last_voucher in
 * 20261210060512_delete_last_voucher_refuses_k3_transition.
 *
 * "Radera" reached the verifikat a K3 transition was booked with
 * (commit_k3_transition, 20261031201101) when it was the series' last.
 * Deleting it took the transition with it (k3_transitions.journal_entry_id is
 * ON DELETE CASCADE) and the records of its component splits with that
 * (asset_transition_splits.transition_id, the same), while the components the
 * splits made stayed on the assets: the transition could be started again
 * but no asset split again (ASSET_HAS_COMPONENTS), and the plain assets as
 * they were before the split (K3 35.18) were gone. This proves:
 *
 *   1. delete_last_voucher refuses that verifikat with SQLSTATE PT409, the
 *      registered name JOURNAL_ENTRY_DELETE_K3_TRANSITION as its message and
 *      the verifikat's id as DETAIL, behind the company's lock date too
 *      (20261211075112);
 *   2. the way back the refusal names holds: a storno of the verifikat opens
 *      the transition again, its split is changed, undone and made again, and
 *      the transition is booked again with a new verifikat, which the delete
 *      refuses in turn; booked again right after the storno, it keeps the
 *      same split and components;
 *   3. it deletes as before an ordinary last verifikat of a company whose
 *      transition is booked, and the storno of the transition's verifikat
 *      (the transition reads as booked again, its split kept);
 *   4. delete_last_voucher keeps its signature, SECURITY DEFINER, search_path
 *      public and its grants.
 */

const REFUSAL = 'JOURNAL_ENTRY_DELETE_K3_TRANSITION'

type Company = { userId: string; companyId: string; fiscalPeriodId: string }

const SPLIT_SQL = `SELECT public.split_asset_at_k3_transition($1::uuid, $2::uuid, $3::jsonb)`
const COMMIT_SQL = `SELECT * FROM public.commit_k3_transition(
  $1::uuid, $2::uuid, '2091', $3::numeric, $3::numeric, $4::jsonb
)`

/** 2025 under K2, 2026 the first K3 year (its own framework row). */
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
  return seed
}

/** A building bought 2016 for 1 000 000, with 120 000 written off at the end of 2025. */
async function building(w: Company): Promise<string> {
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
  return id
}

const SPLIT = [
  { name: 'Stomme', cost: 692_307.69, useful_life_months: 1200, salvage_value: 0, opening_accumulated_depreciation: 92_307.69 },
  { name: 'Tak', cost: 207_692.31, useful_life_months: 480, salvage_value: 0, opening_accumulated_depreciation: 27_692.31 },
  { name: 'Mark', cost: 100_000, useful_life_months: null, salvage_value: 0, opening_accumulated_depreciation: 0 },
]

function split(w: Company, assetId: string, components: unknown[] = SPLIT) {
  return getPool().query(SPLIT_SQL, [w.companyId, assetId, JSON.stringify(components)])
}

/** A draft in 2026, series A, numbered and posted by commit_journal_entry when `post` is set. */
async function draft(
  w: Company,
  lines: Array<[string, number, number]>,
  opts: { sourceType: string; entryDate: string; reverses?: string; post?: boolean },
): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.journal_entries (
       id, user_id, company_id, fiscal_period_id, voucher_number,
       voucher_series, entry_date, description, source_type, status, reverses_id
     ) VALUES ($1, $2, $3, $4, 0, 'A', $5, 'Övergång till K3', $6, 'draft', $7)`,
    [id, w.userId, w.companyId, w.fiscalPeriodId, opts.entryDate, opts.sourceType, opts.reverses ?? null],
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

const DEFERRED_TAX: Array<[string, number, number]> = [
  ['2091', 20_600, 0],
  ['2240', 0, 20_600],
]

const BUILDING_ITEM = {
  kind: 'building',
  label: 'Kontorshus',
  carrying_amount: 880_000,
  tax_value: 780_000,
  temporary_difference: 100_000,
  tax_rate: 0.206,
  deferred_tax: 20_600,
}

/** Books the transition: the opening deferred tax against 2091, dated the transition date. */
async function bookTransition(w: Company): Promise<string> {
  const entryId = await draft(w, DEFERRED_TAX, { sourceType: 'system', entryDate: '2026-01-01' })
  await getPool().query(COMMIT_SQL, [w.companyId, entryId, 20_600, JSON.stringify([BUILDING_ITEM])])
  return entryId
}

/** A storno of `entryId`, numbered next in the series, and the verifikat marked stornoed, as reverseEntry leaves them. */
async function storno(w: Company, entryId: string): Promise<string> {
  const stornoId = await draft(
    w,
    DEFERRED_TAX.map(([account, debit, credit]) => [account, credit, debit]),
    { sourceType: 'storno', entryDate: '2026-03-31', reverses: entryId, post: true },
  )
  await getPool().query(`UPDATE public.journal_entries SET status = 'reversed', reversed_by_id = $2 WHERE id = $1`, [
    entryId,
    stornoId,
  ])
  return stornoId
}

/** delete_last_voucher as the company's owner; the transaction is rolled back after `then`. */
function deleteAsOwner<T>(
  w: Company,
  entryId: string,
  then: (result: Record<string, unknown>, read: (sql: string, params: unknown[]) => Promise<unknown[]>) => Promise<T>,
) {
  return withUserContext(w.userId, async (client) => {
    const { rows } = await client.query<{ result: Record<string, unknown> }>(
      `SELECT public.delete_last_voucher($1::uuid, $2::uuid) AS result`,
      [w.companyId, entryId],
    )
    return then(rows[0]!.result, async (sql, params) => (await client.query(sql, params)).rows)
  })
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

/** The transition as it stands: its verifikat, whether it is booked, and the split's records and components. */
async function transitionOf(w: Company, assetId: string) {
  const { rows } = await getPool().query<{ journal_entry_id: string | null; committed: boolean }>(
    `SELECT t.journal_entry_id, public.k3_transition_is_committed(t.journal_entry_id, t.committed_at) AS committed
       FROM public.k3_transitions t WHERE t.company_id = $1`,
    [w.companyId],
  )
  const { rows: splits } = await getPool().query(`SELECT 1 FROM public.asset_transition_splits WHERE asset_id = $1`, [assetId])
  const { rows: components } = await getPool().query<{ name: string; useful_life_months: number | null }>(
    `SELECT name, useful_life_months FROM public.asset_components WHERE asset_id = $1 ORDER BY sort_order`,
    [assetId],
  )
  return { transition: rows[0] ?? null, splits: splits.length, components }
}

async function statusOf(entryId: string): Promise<string | undefined> {
  const { rows } = await getPool().query<{ status: string }>(`SELECT status FROM public.journal_entries WHERE id = $1`, [entryId])
  return rows[0]?.status
}

describe("delete_last_voucher and the K3 transition's verifikat (pg-real)", () => {
  it("refuses the transition's verifikat, the series' last, by its registered name", async () => {
    const w = await company()
    const assetId = await building(w)
    await getPool().query(`INSERT INTO public.k3_transitions (company_id, fiscal_period_id) VALUES ($1, $2)`, [
      w.companyId,
      w.fiscalPeriodId,
    ])
    await split(w, assetId)
    const entryId = await bookTransition(w)

    const error = await raised(deleteAsOwner(w, entryId, async (result) => result))
    expect(error).toMatchObject({ code: 'PT409', message: REFUSAL, detail: entryId })
    expect(error?.hint).toMatch(/storno/)

    expect(await statusOf(entryId)).toBe('posted')
    expect(await transitionOf(w, assetId)).toEqual({
      transition: { journal_entry_id: entryId, committed: true },
      splits: 1,
      components: [
        { name: 'Stomme', useful_life_months: 1200 },
        { name: 'Tak', useful_life_months: 480 },
        { name: 'Mark', useful_life_months: null },
      ],
    })
  })

  it("keeps the registered name for the transition's verifikat behind the company's lock date", async () => {
    const w = await company()
    await getPool().query(`INSERT INTO public.k3_transitions (company_id, fiscal_period_id) VALUES ($1, $2)`, [
      w.companyId,
      w.fiscalPeriodId,
    ])
    const entryId = await bookTransition(w)
    await getPool().query(`INSERT INTO public.company_settings (user_id, company_id) VALUES ($1, $2)`, [w.userId, w.companyId])
    await getPool().query(`UPDATE public.company_settings SET bookkeeping_locked_through = '2026-01-31' WHERE company_id = $1`, [
      w.companyId,
    ])

    expect(await raised(deleteAsOwner(w, entryId, async (result) => result))).toMatchObject({
      code: 'PT409',
      message: REFUSAL,
      detail: entryId,
    })
  })

  it('leaves the way back it names: a storno opens the transition, its split changes, and it is booked again', async () => {
    const w = await company()
    const assetId = await building(w)
    await getPool().query(`INSERT INTO public.k3_transitions (company_id, fiscal_period_id) VALUES ($1, $2)`, [
      w.companyId,
      w.fiscalPeriodId,
    ])
    await split(w, assetId)
    const first = await bookTransition(w)

    await storno(w, first)
    expect((await transitionOf(w, assetId)).transition).toEqual({ journal_entry_id: first, committed: false })

    // The split is the transition's again: changed, undone to the plain
    // asset as it was, and made again.
    await split(w, assetId, SPLIT.map((row) => (row.name === 'Tak' ? { ...row, useful_life_months: 360 } : row)))
    expect((await transitionOf(w, assetId)).components.map((row) => row.useful_life_months)).toEqual([1200, 360, null])
    await split(w, assetId, [])
    expect(await transitionOf(w, assetId)).toMatchObject({ splits: 0, components: [] })
    const { rows: plain } = await getPool().query<{ opening: string; opening_date: string }>(
      `SELECT opening_accumulated_depreciation AS opening, to_char(opening_depreciation_date, 'YYYY-MM-DD') AS opening_date
         FROM public.assets WHERE id = $1`,
      [assetId],
    )
    expect(plain.map((row) => [Number(row.opening), row.opening_date])).toEqual([[120_000, '2025-12-31']])
    await split(w, assetId)

    const second = await bookTransition(w)
    expect(await transitionOf(w, assetId)).toMatchObject({
      transition: { journal_entry_id: second, committed: true },
      splits: 1,
    })
    expect(await raised(deleteAsOwner(w, second, async (result) => result))).toMatchObject({
      code: 'PT409',
      message: REFUSAL,
      detail: second,
    })
  })

  it('books the transition again right after the storno, on the split as it stood: the same split and components', async () => {
    const w = await company()
    const assetId = await building(w)
    await getPool().query(`INSERT INTO public.k3_transitions (company_id, fiscal_period_id) VALUES ($1, $2)`, [
      w.companyId,
      w.fiscalPeriodId,
    ])
    await split(w, assetId)
    const splitRows = `SELECT s.transition_id, s.created_at,
                              (SELECT array_agg(c.id ORDER BY c.sort_order) FROM public.asset_components c WHERE c.asset_id = s.asset_id) AS components
                         FROM public.asset_transition_splits s WHERE s.asset_id = $1`
    const { rows: before } = await getPool().query(splitRows, [assetId])
    const first = await bookTransition(w)
    await storno(w, first)

    // commit_k3_transition names the new verifikat on the same transition;
    // the split hangs on the transition, not on a verifikat, so it stays.
    const second = await bookTransition(w)
    expect((await getPool().query(splitRows, [assetId])).rows).toEqual(before)
    expect(await transitionOf(w, assetId)).toEqual({
      transition: { journal_entry_id: second, committed: true },
      splits: 1,
      components: [
        { name: 'Stomme', useful_life_months: 1200 },
        { name: 'Tak', useful_life_months: 480 },
        { name: 'Mark', useful_life_months: null },
      ],
    })
    expect(await statusOf(first)).toBe('reversed')
  })

  it('deletes as before an ordinary last verifikat of a company whose transition is booked', async () => {
    const w = await company()
    const assetId = await building(w)
    await getPool().query(`INSERT INTO public.k3_transitions (company_id, fiscal_period_id) VALUES ($1, $2)`, [
      w.companyId,
      w.fiscalPeriodId,
    ])
    await split(w, assetId)
    const transitionEntry = await bookTransition(w)
    const ordinary = await draft(
      w,
      [
        ['1930', 1000, 0],
        ['3001', 0, 1000],
      ],
      { sourceType: 'manual', entryDate: '2026-02-01', post: true },
    )

    const gone = await deleteAsOwner(w, ordinary, async (result, read) => ({
      result,
      left: await read(`SELECT 1 FROM public.journal_entries WHERE id = $1`, [ordinary]),
      transition: await read(`SELECT journal_entry_id FROM public.k3_transitions WHERE company_id = $1`, [w.companyId]),
    }))
    expect(gone.result).toMatchObject({ deleted: true, voucher_series: 'A', voucher_number: 2 })
    expect(gone.left).toEqual([])
    expect(gone.transition).toEqual([{ journal_entry_id: transitionEntry }])
  })

  it("deletes as before the storno of the transition's verifikat: the transition reads as booked again", async () => {
    const w = await company()
    const assetId = await building(w)
    await getPool().query(`INSERT INTO public.k3_transitions (company_id, fiscal_period_id) VALUES ($1, $2)`, [
      w.companyId,
      w.fiscalPeriodId,
    ])
    await split(w, assetId)
    const entryId = await bookTransition(w)
    const stornoId = await storno(w, entryId)

    const after = await deleteAsOwner(w, stornoId, async (result, read) => ({
      result,
      entry: await read(`SELECT status, reversed_by_id FROM public.journal_entries WHERE id = $1`, [entryId]),
      // Booked: committed_at set and the verifikat it names posted
      // (k3_transition_is_committed, which no session may call).
      transition: await read(
        `SELECT journal_entry_id, committed_at IS NOT NULL AS committed FROM public.k3_transitions WHERE company_id = $1`,
        [w.companyId],
      ),
      splits: await read(`SELECT 1 FROM public.asset_transition_splits WHERE asset_id = $1`, [assetId]),
    }))
    expect(after.result).toMatchObject({ deleted: true, voucher_number: 2 })
    expect(after.entry).toEqual([{ status: 'posted', reversed_by_id: null }])
    expect(after.transition).toEqual([{ journal_entry_id: entryId, committed: true }])
    expect(after.splits).toHaveLength(1)
  })

  it('keeps delete_last_voucher as it was: signature, SECURITY DEFINER, search_path and grants', async () => {
    const { rows } = await getPool().query<Record<string, unknown>>(
      `SELECT p.oid::regprocedure::text AS sig,
              p.prosecdef AS definer,
              p.provolatile AS volatility,
              p.proconfig AS config,
              has_function_privilege('anon', p.oid, 'EXECUTE') AS anon,
              has_function_privilege('authenticated', p.oid, 'EXECUTE') AS authenticated,
              has_function_privilege('service_role', p.oid, 'EXECUTE') AS service_role,
              EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0) AS public_exec,
              obj_description(p.oid, 'pg_proc') AS comment
         FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace
          AND p.proname = 'delete_last_voucher'`,
    )
    expect(rows).toEqual([
      {
        sig: 'delete_last_voucher(uuid,uuid)',
        definer: true,
        volatility: 'v',
        config: ['search_path=public'],
        anon: false,
        authenticated: true,
        service_role: true,
        public_exec: false,
        comment: null,
      },
    ])
  })
})
