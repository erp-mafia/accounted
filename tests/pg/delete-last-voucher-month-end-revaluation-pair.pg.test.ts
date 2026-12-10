import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from '@/tests/pg/setup'
import { insertBalancedLines, insertDraftJournalEntry, insertFiscalPeriod, insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'

/**
 * Covers delete_last_voucher and is_month_end_revaluation_half in
 * 20261210021600_rattelse_and_delete_refuse_month_end_revaluation_half.
 *
 * A month end's currency revaluation and its återföring of the next day turn
 * each other back across the month end, so the pair is undone only whole, by
 * a storno of each half on its own date
 * (lib/bookkeeping/currency-revaluation-monthly.ts). "Radera" right after a
 * run reaches the återföring, the series' last verifikat: deleted, it left
 * the revaluation standing with nothing to turn it back. This proves:
 *
 *   1. delete_last_voucher refuses each half, with SQLSTATE P0001, HINT
 *      fx_monthly_revaluation_pair, the verifikat's id as DETAIL and a
 *      sentence that names the pair and the way out, and deletes nothing;
 *   2. it deletes as before an ordinary last verifikat, a revaluation on a
 *      month end that no återföring names (the year's revaluation run on a
 *      mid-year date), the year-end close's återföring moved by a date
 *      rättelse to 1 February (it names the balansdag revaluation of the
 *      year before), the storno of a half (the half stands posted again)
 *      and a draft of a half;
 *   3. the three functions that refuse a half read one definition of it,
 *      is_month_end_revaluation_half, and none writes it out again;
 *   4. delete_last_voucher keeps its signature, SECURITY DEFINER,
 *      search_path public and its grants, and the definition runs as its
 *      caller and is executable by no session.
 */

const REFUSAL =
  'Verifikatet är ena halvan av valutaomvärderingen per månadsskifte och dess återföring, som tar ut varandra över månadsskiftet, och raderas inte ensamt. Makulera båda verifikaten, vart och ett på sitt eget datum.'
const HINT = 'fx_monthly_revaluation_pair'

interface World {
  userId: string
  companyId: string
  fiscalPeriodId: string
}

/** A posted currency_revaluation of 625 kr on 1510/3960 in 2026, or, naming one, its återföring. */
function postRevaluation(w: World, opts: { entryDate: string; voucherNumber: number; turnsBack?: string }) {
  const reversal = opts.turnsBack !== undefined
  return insertPostedJournalEntry({
    userId: w.userId,
    companyId: w.companyId,
    fiscalPeriodId: w.fiscalPeriodId,
    entryDate: opts.entryDate,
    voucherNumber: opts.voucherNumber,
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
}

/**
 * A posted storno of `reverses`, its reverses_id set on insert (the
 * immutability trigger refuses adding it later), and the original marked
 * stornoed, as delete-last-voucher.pg.test.ts sets one up.
 */
async function postStorno(w: World, reverses: string, opts: { entryDate: string; voucherNumber: number }): Promise<string> {
  const id = randomUUID()
  await getPool().query(
    `INSERT INTO public.journal_entries
       (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
        entry_date, description, source_type, status, reverses_id)
     VALUES ($1, $2, $3, $4, $5, 'A', $6, 'Makulering: Återföring omvärdering utländsk valuta', 'storno', 'draft', $7)`,
    [id, w.userId, w.companyId, w.fiscalPeriodId, opts.voucherNumber, opts.entryDate, reverses],
  )
  await insertBalancedLines(id)
  await getPool().query(`UPDATE public.journal_entries SET status = 'posted' WHERE id = $1`, [id])
  await getPool().query(`UPDATE public.journal_entries SET status = 'reversed', reversed_by_id = $1 WHERE id = $2`, [id, reverses])
  return id
}

/** delete_last_voucher as the company's owner; the transaction is rolled back after `then`. */
function deleteAsOwner<T>(w: World, entryId: string, then: (result: Record<string, unknown>, read: (sql: string, params: unknown[]) => Promise<unknown[]>) => Promise<T>) {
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

async function statusOf(entryId: string): Promise<string | undefined> {
  const { rows } = await getPool().query<{ status: string }>(`SELECT status FROM public.journal_entries WHERE id = $1`, [entryId])
  return rows[0]?.status
}

describe("delete_last_voucher and half of a month end's currency revaluation pair (pg-real)", () => {
  it("refuses the återföring, the series' last verifikat, naming the pair and the way out, and deletes nothing", async () => {
    const w = await seedCompany()
    const revaluation = await postRevaluation(w, { entryDate: '2026-06-30', voucherNumber: 1 })
    const reversal = await postRevaluation(w, { entryDate: '2026-07-01', voucherNumber: 2, turnsBack: revaluation })

    const error = await raised(deleteAsOwner(w, reversal, async (result) => result))
    expect(error).toMatchObject({ code: 'P0001', hint: HINT, detail: reversal, message: REFUSAL })
    expect(await statusOf(reversal)).toBe('posted')
    expect(await statusOf(revaluation)).toBe('posted')
  })

  it("refuses the revaluation were it the series' last, also once its återföring is stornoed", async () => {
    const w = await seedCompany()
    // Numbered out of order on purpose, so the revaluation is the series' last.
    const revaluation = await postRevaluation(w, { entryDate: '2026-06-30', voucherNumber: 3 })
    const reversal = await postRevaluation(w, { entryDate: '2026-07-01', voucherNumber: 1, turnsBack: revaluation })

    expect(await raised(deleteAsOwner(w, revaluation, async (result) => result))).toMatchObject({
      code: 'P0001',
      hint: HINT,
      detail: revaluation,
      message: REFUSAL,
    })

    // The återföring stornoed: the revaluation is still half of the pair.
    await postStorno(w, reversal, { entryDate: '2026-07-01', voucherNumber: 2 })
    expect(await raised(deleteAsOwner(w, revaluation, async (result) => result))).toMatchObject({ hint: HINT, detail: revaluation })
    expect(await statusOf(revaluation)).toBe('posted')
  })

  it("deletes an ordinary last verifikat as before", async () => {
    const w = await seedCompany()
    const entry = await insertPostedJournalEntry({ ...w, entryDate: '2026-07-01', voucherNumber: 1 })

    const gone = await deleteAsOwner(w, entry, async (result, read) => ({
      result,
      left: await read(`SELECT 1 FROM public.journal_entries WHERE id = $1`, [entry]),
    }))
    expect(gone.result).toMatchObject({ deleted: true, voucher_series: 'A', voucher_number: 1 })
    expect(gone.left).toEqual([])
  })

  it('deletes as before a revaluation on a month end that no återföring names (the year\'s revaluation run on a mid-year date)', async () => {
    const w = await seedCompany()
    const revaluation = await postRevaluation(w, { entryDate: '2026-06-30', voucherNumber: 1 })

    const gone = await deleteAsOwner(w, revaluation, async (result, read) => ({
      result,
      left: await read(`SELECT 1 FROM public.journal_entries WHERE id = $1`, [revaluation]),
    }))
    expect(gone.result).toMatchObject({ deleted: true, voucher_number: 1 })
    expect(gone.left).toEqual([])
  })

  it("deletes as before the year-end close's återföring moved by a date rättelse to 1 February", async () => {
    const w = await seedCompany()
    const fp2027 = await insertFiscalPeriod({ userId: w.userId, companyId: w.companyId, name: '2027', periodStart: '2027-01-01', periodEnd: '2027-12-31' })
    const closing = await postRevaluation(w, { entryDate: '2026-12-31', voucherNumber: 1 })
    // As a date rättelse leaves it: on the first day of a later month, naming the balansdag revaluation of 2026.
    const moved = await postRevaluation({ ...w, fiscalPeriodId: fp2027 }, { entryDate: '2027-02-01', voucherNumber: 1, turnsBack: closing })

    const gone = await deleteAsOwner(w, moved, async (result, read) => ({
      result,
      left: await read(`SELECT 1 FROM public.journal_entries WHERE id = $1`, [moved]),
    }))
    expect(gone.result).toMatchObject({ deleted: true, voucher_number: 1 })
    expect(gone.left).toEqual([])
  })

  it('deletes the storno of a half as before: the half stands posted again', async () => {
    const w = await seedCompany()
    const revaluation = await postRevaluation(w, { entryDate: '2026-06-30', voucherNumber: 1 })
    const reversal = await postRevaluation(w, { entryDate: '2026-07-01', voucherNumber: 2, turnsBack: revaluation })
    const storno = await postStorno(w, reversal, { entryDate: '2026-07-01', voucherNumber: 3 })
    expect(await statusOf(reversal)).toBe('reversed')

    const after = await deleteAsOwner(w, storno, async (result, read) => ({
      result,
      reversal: await read(`SELECT status, reversed_by_id FROM public.journal_entries WHERE id = $1`, [reversal]),
    }))
    expect(after.result).toMatchObject({ deleted: true, voucher_number: 3 })
    expect(after.reversal).toEqual([{ status: 'posted', reversed_by_id: null }])
  })

  it('deletes a draft of a half as before', async () => {
    const w = await seedCompany()
    const revaluation = await postRevaluation(w, { entryDate: '2026-06-30', voucherNumber: 1 })
    const draft = await insertDraftJournalEntry({
      ...w,
      entryDate: '2026-07-01',
      description: 'Återföring omvärdering utländsk valuta',
      sourceType: 'currency_revaluation',
      sourceId: revaluation,
    })

    const gone = await deleteAsOwner(w, draft, async (result) => result)
    expect(gone).toMatchObject({ deleted: true, was_draft: true })
  })

  it('reads one definition of a half: the three functions call it and none writes it out', async () => {
    const { rows } = await getPool().query<{ name: string; src: string }>(
      `SELECT p.proname AS name, p.prosrc AS src
         FROM pg_proc p
        WHERE p.pronamespace = 'public'::regnamespace
          AND p.proname IN ('correct_entry_lines_inline', 'correct_entry_metadata', 'delete_last_voucher', 'is_month_end_revaluation_half')`,
    )
    const src = Object.fromEntries(rows.map((row) => [row.name, row.src]))
    expect(Object.keys(src).sort()).toEqual([
      'correct_entry_lines_inline',
      'correct_entry_metadata',
      'delete_last_voucher',
      'is_month_end_revaluation_half',
    ])
    for (const name of ['correct_entry_lines_inline', 'correct_entry_metadata', 'delete_last_voucher']) {
      expect(src[name]).toContain('public.is_month_end_revaluation_half(p_entry_id)')
      expect(src[name]).not.toContain('tb.source_id = je.id')
    }
    expect(src.is_month_end_revaluation_half).toContain('tb.source_id = je.id')
  })

  it('keeps delete_last_voucher as it was, and the definition runs as its caller for no session', async () => {
    const { rows } = await getPool().query<Record<string, unknown>>(
      `SELECT p.proname AS name,
              p.oid::regprocedure::text AS sig,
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
          AND p.proname IN ('delete_last_voucher', 'is_month_end_revaluation_half')
        ORDER BY p.proname`,
    )
    expect(rows).toEqual([
      {
        name: 'delete_last_voucher',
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
      {
        name: 'is_month_end_revaluation_half',
        sig: 'is_month_end_revaluation_half(uuid)',
        definer: false,
        volatility: 's',
        config: ['search_path=public'],
        anon: false,
        authenticated: false,
        service_role: true,
        public_exec: false,
        comment: expect.stringContaining('The one SQL definition'),
      },
    ])
  })
})
