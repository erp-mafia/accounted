/**
 * pg-real test for get_trial_balance_aggregates (migration 20260910163731,
 * issue #2470).
 *
 * The RPC is the SQL side of generateTrialBalance: per-account debit/credit
 * sums for one fiscal period under one ClosingEntryMode, split into a
 * 'period' bucket and (for a sub-range) a 'rollforward' bucket. The
 * exclusion semantics used to live in JS behind PostgREST filters
 * (lib/reports/trial-balance.ts); this suite pins them against real
 * Postgres, mirroring the closing-mode cases of the unit suite on real rows:
 *
 *   - the base set is posted AND reversed entries of the period, minus
 *     p_exclude_entry_id (the opening-balance entry);
 *   - 'include' keeps the year-end chain;
 *   - 'exclude-final' drops ONLY the result transfers into equity
 *     (result_closing_entry_ids, migrations 20260924202408 and 20261219153000): the linked
 *     fiscal_periods.closing_entry_id plus a resultatavslut booked in the
 *     previous system or by hand, and only while posted (a reversed closing
 *     stays with its storno); keeps tax/appropriation year_end entries, and
 *     fails closed on a closed period without the link unless
 *     closed_externally;
 *   - 'exclude-all-year-end' drops every year_end entry plus stornos and
 *     corrections of REVERSED year-end entries, company-wide, and keeps
 *     stornos of ordinary reversed entries; since 20261024140100 it also
 *     drops a resultatavslut booked outside the year-end run that zeroes
 *     the result accounts it books (year_end_chain_entry_ids), on both the
 *     summary and the line-level path;
 *   - a from/to range buckets [period_start, from) as 'rollforward' and
 *     [from, to] as 'period', and drops entries after to;
 *   - p_dimensions is jsonb containment on the line;
 *   - SECURITY INVOKER: a non-member gets no rows under RLS, a member gets
 *     the same rows as the superuser.
 */
import { describe, it, expect } from 'vitest'
import { randomUUID } from 'node:crypto'
import { getPool, withUserContext } from './setup'
import {
  insertAuthUser,
  insertCompany,
  insertCompanyMember,
  insertFiscalPeriod,
} from './fixtures'

type ClosingMode = 'include' | 'exclude-final' | 'exclude-all-year-end'

interface AggRow {
  bucket: 'period' | 'rollforward'
  account_number: string
  debit: number
  credit: number
}

interface CallOptions {
  fromDate?: string | null
  toDate?: string | null
  excludeEntryId?: string | null
  dimensions?: Record<string, string> | null
}

// The RPC returns one jsonb array (no PostgREST max-rows cap on the wire).
const CALL_SQL = `SELECT public.get_trial_balance_aggregates($1, $2, $3, $4, $5, $6, $7::jsonb) AS payload`

function callParams(
  companyId: string,
  fiscalPeriodId: string,
  mode: ClosingMode,
  opts: CallOptions = {},
): unknown[] {
  return [
    companyId,
    fiscalPeriodId,
    mode,
    opts.fromDate ?? null,
    opts.toDate ?? null,
    opts.excludeEntryId ?? null,
    opts.dimensions ? JSON.stringify(opts.dimensions) : null,
  ]
}

async function callRpc(
  companyId: string,
  fiscalPeriodId: string,
  mode: ClosingMode,
  opts: CallOptions = {},
): Promise<AggRow[]> {
  const { rows } = await getPool().query<{ payload: AggRow[] }>(
    CALL_SQL,
    callParams(companyId, fiscalPeriodId, mode, opts),
  )
  return rows[0].payload
}

/** Map of account -> {debit, credit} for one bucket, amounts as numbers. */
function bucket(rows: AggRow[], name: 'period' | 'rollforward') {
  return new Map(
    rows
      .filter((r) => r.bucket === name)
      .map((r) => [r.account_number, { debit: Number(r.debit), credit: Number(r.credit) }]),
  )
}

async function insertJournalEntry(params: {
  userId: string
  companyId: string
  fiscalPeriodId: string
  voucherNumber: number
  status?: 'draft' | 'posted' | 'reversed'
  sourceType?: string
  entryDate?: string
  reversesId?: string | null
  correctionOfId?: string | null
  lines: Array<{ account: string; debit: number; credit: number; dimensions?: Record<string, string> }>
}): Promise<string> {
  const id = randomUUID()
  const status = params.status ?? 'posted'
  const client = await getPool().connect()
  // Insert directly, bypassing commit_journal_entry's voucher sequencing:
  // fine for a read-side RPC that only aggregates line/account references.
  try {
    await client.query('BEGIN')
    // An imported verifikat needs the durable SIE batch identity
    // (guard_sie_entry_provenance).
    const importBatchId =
      params.sourceType === 'import'
        ? (
            await client.query<{ id: string }>(
              `INSERT INTO public.sie_imports (company_id, user_id, filename, file_hash, sie_type, status)
               VALUES ($1, $2, 'tb-rpc-test.se', md5(gen_random_uuid()::text), 4, 'completed')
               RETURNING id`,
              [params.companyId, params.userId],
            )
          ).rows[0].id
        : null
    await client.query(
      `INSERT INTO public.journal_entries
         (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series,
          entry_date, description, source_type, status, reverses_id, correction_of_id,
          import_batch_id, source_ordinal, source_content_hash)
       VALUES ($1, $2, $3, $4, $5, 'A', $6, 'TB RPC test', $7, $8, $9, $10,
          $11, CASE WHEN $11::uuid IS NOT NULL THEN 0 END,
          CASE WHEN $11::uuid IS NOT NULL THEN repeat('a', 64) END)`,
      [
        id,
        params.userId,
        params.companyId,
        params.fiscalPeriodId,
        params.voucherNumber,
        params.entryDate ?? '2026-03-15',
        params.sourceType ?? 'manual',
        status,
        params.reversesId ?? null,
        params.correctionOfId ?? null,
        importBatchId,
      ],
    )
    for (const line of params.lines) {
      await client.query(
        `INSERT INTO public.journal_entry_lines
           (journal_entry_id, account_number, debit_amount, credit_amount, dimensions)
         VALUES ($1, $2, $3, $4, $5::jsonb)`,
        [id, line.account, line.debit, line.credit, JSON.stringify(line.dimensions ?? {})],
      )
    }
    if (status === 'posted') {
      await client.query('SET CONSTRAINTS check_balance_on_posted_insert IMMEDIATE')
    }
    await client.query('COMMIT')
    return id
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {})
    throw error
  } finally {
    client.release()
  }
}

async function seedCompany(period: { isClosed?: boolean } = {}) {
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId })
  await insertCompanyMember({ companyId, userId, role: 'owner' })
  const fiscalPeriodId = await insertFiscalPeriod({ userId, companyId, isClosed: period.isClosed })
  return { userId, companyId, fiscalPeriodId }
}

/**
 * Full scenario, the unit suite's closing-mode cases on real rows: a linked
 * OB entry, posted activity across three months, a reversed manual entry, a
 * posted tax year_end entry, the posted final closing entry (linked as
 * fiscal_periods.closing_entry_id), and an undone year-end chain (reversed
 * year_end + its storno + a correction).
 */
async function seedFullScenario() {
  const ctx = await seedCompany()

  const obEntryId = await insertJournalEntry({
    ...ctx, voucherNumber: 1, sourceType: 'opening_balance', entryDate: '2026-01-01',
    lines: [
      { account: '1930', debit: 5000, credit: 0 },
      { account: '2010', debit: 0, credit: 5000 },
    ],
  })
  await getPool().query(
    `UPDATE public.fiscal_periods SET opening_balance_entry_id = $1 WHERE id = $2`,
    [obEntryId, ctx.fiscalPeriodId],
  )

  // January: revenue
  await insertJournalEntry({
    ...ctx, voucherNumber: 2, entryDate: '2026-01-15',
    lines: [
      { account: '3001', debit: 0, credit: 10000 },
      { account: '2611', debit: 0, credit: 2500 },
      { account: '1930', debit: 12500, credit: 0 },
    ],
  })
  // February: expense, plus a REVERSED manual entry (in the base set)
  await insertJournalEntry({
    ...ctx, voucherNumber: 3, entryDate: '2026-02-10',
    lines: [
      { account: '5010', debit: 3000, credit: 0 },
      { account: '1930', debit: 0, credit: 3000 },
    ],
  })
  await insertJournalEntry({
    ...ctx, voucherNumber: 4, status: 'reversed', entryDate: '2026-02-20',
    lines: [{ account: '3001', debit: 0, credit: 700 }],
  })
  // June: a draft never enters the base set
  await insertJournalEntry({
    ...ctx, voucherNumber: 5, status: 'draft', entryDate: '2026-06-01',
    lines: [{ account: '5010', debit: 99999, credit: 0 }],
  })

  // December: posted tax year_end entry (kept by exclude-final)
  await insertJournalEntry({
    ...ctx, voucherNumber: 6, sourceType: 'year_end', entryDate: '2026-12-31',
    lines: [
      { account: '8910', debit: 1000, credit: 0 },
      { account: '2512', debit: 0, credit: 1000 },
    ],
  })
  // December: the posted final closing entry, linked on the period
  const closingEntryId = await insertJournalEntry({
    ...ctx, voucherNumber: 7, sourceType: 'year_end', entryDate: '2026-12-31',
    lines: [
      { account: '8999', debit: 5000, credit: 0 },
      { account: '2099', debit: 0, credit: 5000 },
    ],
  })
  await getPool().query(
    `UPDATE public.fiscal_periods SET closing_entry_id = $1 WHERE id = $2`,
    [closingEntryId, ctx.fiscalPeriodId],
  )
  // Undone year-end chain: reversed year_end + its storno + a correction
  const reversedYearEndId = await insertJournalEntry({
    ...ctx, voucherNumber: 8, sourceType: 'year_end', status: 'reversed', entryDate: '2026-12-31',
    lines: [
      { account: '8999', debit: 400, credit: 0 },
      { account: '2099', debit: 0, credit: 400 },
    ],
  })
  await insertJournalEntry({
    ...ctx, voucherNumber: 9, sourceType: 'storno', entryDate: '2026-12-31',
    reversesId: reversedYearEndId,
    lines: [
      { account: '8999', debit: 0, credit: 400 },
      { account: '2099', debit: 400, credit: 0 },
    ],
  })
  await insertJournalEntry({
    ...ctx, voucherNumber: 10, sourceType: 'correction', entryDate: '2026-12-31',
    correctionOfId: reversedYearEndId,
    lines: [
      { account: '6200', debit: 250, credit: 0 },
      { account: '1930', debit: 0, credit: 250 },
    ],
  })

  return { ...ctx, obEntryId, closingEntryId }
}

describe('get_trial_balance_aggregates RPC', () => {
  it("'include' covers posted and reversed entries, drops only the excluded OB entry", async () => {
    const ctx = await seedFullScenario()
    const rows = await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'include', { excludeEntryId: ctx.obEntryId })

    expect(rows.every((r) => r.bucket === 'period')).toBe(true)
    const tb = bucket(rows, 'period')
    // OB entry excluded: 1930 period debit is 12500, not 17500; 2010 absent.
    expect(tb.get('1930')).toEqual({ debit: 12500, credit: 3250 })
    expect(tb.has('2010')).toBe(false)
    // Reversed manual entry included; draft never.
    expect(tb.get('3001')).toEqual({ debit: 0, credit: 10700 })
    expect(tb.get('5010')).toEqual({ debit: 3000, credit: 0 })
    // Whole year-end chain present.
    expect(tb.get('8999')).toEqual({ debit: 5400, credit: 400 })
    expect(tb.get('2099')).toEqual({ debit: 400, credit: 5400 })
    expect(tb.get('8910')).toEqual({ debit: 1000, credit: 0 })
    expect(tb.get('6200')).toEqual({ debit: 250, credit: 0 })
  })

  it('includes the OB entry when p_exclude_entry_id is NULL', async () => {
    const ctx = await seedFullScenario()
    const tb = bucket(await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'include'), 'period')

    expect(tb.get('1930')).toEqual({ debit: 17500, credit: 3250 })
    expect(tb.get('2010')).toEqual({ debit: 0, credit: 5000 })
  })

  it("'exclude-final' drops only the linked posted closing entry and keeps other year_end entries", async () => {
    const ctx = await seedFullScenario()
    const tb = bucket(
      await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'exclude-final', { excludeEntryId: ctx.obEntryId }),
      'period',
    )

    // The final closing (8999 5000 / 2099 5000) is gone; the undone chain
    // (reversed year_end 400 + storno 400) and the tax entry stay.
    expect(tb.get('8999')).toEqual({ debit: 400, credit: 400 })
    expect(tb.get('2099')).toEqual({ debit: 400, credit: 400 })
    expect(tb.get('8910')).toEqual({ debit: 1000, credit: 0 })
    expect(tb.get('2512')).toEqual({ debit: 0, credit: 1000 })
    expect(tb.get('6200')).toEqual({ debit: 250, credit: 0 })
    expect(tb.get('3001')).toEqual({ debit: 0, credit: 10700 })
  })

  it("'exclude-final' keeps a REVERSED closing entry together with its storno", async () => {
    const ctx = await seedFullScenario()
    await getPool().query(`UPDATE public.journal_entries SET status = 'reversed' WHERE id = $1`, [
      ctx.closingEntryId,
    ])
    await insertJournalEntry({
      ...ctx, voucherNumber: 11, sourceType: 'storno', entryDate: '2026-12-31',
      reversesId: ctx.closingEntryId,
      lines: [
        { account: '8999', debit: 0, credit: 5000 },
        { account: '2099', debit: 5000, credit: 0 },
      ],
    })

    const tb = bucket(
      await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'exclude-final', { excludeEntryId: ctx.obEntryId }),
      'period',
    )
    // Closing 5000 + undone chain 400 on each side: the pairs net to zero.
    expect(tb.get('8999')).toEqual({ debit: 5400, credit: 5400 })
    expect(tb.get('2099')).toEqual({ debit: 5400, credit: 5400 })
  })

  it("'exclude-final' fails closed on a closed period without closing_entry_id", async () => {
    const ctx = await seedCompany({ isClosed: true })

    await expect(callRpc(ctx.companyId, ctx.fiscalPeriodId, 'exclude-final')).rejects.toThrow(
      /missing closing_entry_id/,
    )
    // The other modes are unaffected.
    await expect(callRpc(ctx.companyId, ctx.fiscalPeriodId, 'include')).resolves.toEqual([])
  })

  it("'exclude-final' does not fail closed for a period closed_externally", async () => {
    // Book first, then klarmarkera: the period-lock trigger refuses writes
    // into a closed period.
    const ctx = await seedCompany()
    await insertJournalEntry({
      ...ctx, voucherNumber: 1, entryDate: '2026-03-01',
      lines: [
        { account: '1930', debit: 10, credit: 0 },
        { account: '3001', debit: 0, credit: 10 },
      ],
    })
    await getPool().query(
      `UPDATE public.fiscal_periods
          SET is_closed = true, closed_at = now(), closed_externally = true
        WHERE id = $1`,
      [ctx.fiscalPeriodId],
    )

    const tb = bucket(await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'exclude-final'), 'period')
    expect(tb.get('3001')).toEqual({ debit: 0, credit: 10 })
  })

  it("'exclude-all-year-end' drops year_end entries plus stornos/corrections of reversed year-ends", async () => {
    const ctx = await seedFullScenario()
    const tb = bucket(
      await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'exclude-all-year-end', { excludeEntryId: ctx.obEntryId }),
      'period',
    )

    expect(tb.get('3001')).toEqual({ debit: 0, credit: 10700 })
    expect(tb.get('5010')).toEqual({ debit: 3000, credit: 0 })
    expect(tb.has('8999')).toBe(false)
    expect(tb.has('2099')).toBe(false)
    expect(tb.has('8910')).toBe(false)
    expect(tb.has('2512')).toBe(false)
    expect(tb.has('6200')).toBe(false)
    // The correction's 1930 credit (250) disappears with it.
    expect(tb.get('1930')).toEqual({ debit: 12500, credit: 3000 })
  })

  it("'exclude-all-year-end' keeps stornos of ordinary reversed entries", async () => {
    const ctx = await seedCompany()
    const plainReversed = await insertJournalEntry({
      ...ctx, voucherNumber: 1, status: 'reversed', entryDate: '2026-04-01',
      lines: [{ account: '5010', debit: 100, credit: 0 }],
    })
    await insertJournalEntry({
      ...ctx, voucherNumber: 2, sourceType: 'storno', entryDate: '2026-04-02',
      reversesId: plainReversed,
      lines: [
        { account: '5010', debit: 0, credit: 100 },
        { account: '2999', debit: 100, credit: 0 },
      ],
    })

    const tb = bucket(await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'exclude-all-year-end'), 'period')
    expect(tb.get('5010')).toEqual({ debit: 100, credit: 100 })
  })

  it("'exclude-all-year-end' chains out a storno of a year-end reversed in ANOTHER period", async () => {
    const ctx = await seedCompany()
    const priorPeriodId = await insertFiscalPeriod({
      userId: ctx.userId,
      companyId: ctx.companyId,
      name: '2025',
      periodStart: '2025-01-01',
      periodEnd: '2025-12-31',
    })
    const reversedYearEnd = await insertJournalEntry({
      ...ctx, fiscalPeriodId: priorPeriodId, voucherNumber: 1, sourceType: 'year_end', status: 'reversed',
      entryDate: '2025-12-31',
      lines: [{ account: '8999', debit: 300, credit: 0 }],
    })
    await insertJournalEntry({
      ...ctx, voucherNumber: 2, sourceType: 'storno', entryDate: '2026-01-02',
      reversesId: reversedYearEnd,
      lines: [
        { account: '8999', debit: 0, credit: 300 },
        { account: '2099', debit: 300, credit: 0 },
      ],
    })

    const rows = await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'exclude-all-year-end')
    expect(rows).toEqual([])
    // ...while 'include' still sees it.
    expect(bucket(await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'include'), 'period').get('8999')).toEqual({
      debit: 0,
      credit: 300,
    })
  })

  it('buckets [period_start, from) as rollforward and [from, to] as period, drops entries after to', async () => {
    const ctx = await seedFullScenario()
    const rows = await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'include', {
      fromDate: '2026-02-01',
      toDate: '2026-06-30',
      excludeEntryId: ctx.obEntryId,
    })

    const roll = bucket(rows, 'rollforward')
    const period = bucket(rows, 'period')
    // January lands in rollforward.
    expect(roll.get('3001')).toEqual({ debit: 0, credit: 10000 })
    expect(roll.get('1930')).toEqual({ debit: 12500, credit: 0 })
    // February in period.
    expect(period.get('5010')).toEqual({ debit: 3000, credit: 0 })
    expect(period.get('3001')).toEqual({ debit: 0, credit: 700 })
    expect(period.get('1930')).toEqual({ debit: 0, credit: 3000 })
    // December is after to_date: in neither bucket.
    expect(roll.has('8999')).toBe(false)
    expect(period.has('8999')).toBe(false)
  })

  it('emits no rollforward bucket when from equals period_start, and honours to alone', async () => {
    const ctx = await seedFullScenario()
    const fromStart = await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'include', {
      fromDate: '2026-01-01',
      excludeEntryId: ctx.obEntryId,
    })
    expect(fromStart.some((r) => r.bucket === 'rollforward')).toBe(false)
    expect(bucket(fromStart, 'period').get('8999')).toEqual({ debit: 5400, credit: 400 })

    const toOnly = await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'include', {
      toDate: '2026-01-31',
      excludeEntryId: ctx.obEntryId,
    })
    expect(toOnly.some((r) => r.bucket === 'rollforward')).toBe(false)
    expect(bucket(toOnly, 'period').get('3001')).toEqual({ debit: 0, credit: 10000 })
    expect(bucket(toOnly, 'period').has('5010')).toBe(false)
  })

  it('applies the closing mode inside the rollforward bucket too', async () => {
    const ctx = await seedCompany()
    // A year_end entry dated before the requested window (an early
    // depreciation booking, say) must be chained out of the rollforward
    // under 'exclude-all-year-end' exactly as it is out of the period.
    await insertJournalEntry({
      ...ctx, voucherNumber: 1, sourceType: 'year_end', entryDate: '2026-02-01',
      lines: [
        { account: '7832', debit: 500, credit: 0 },
        { account: '1229', debit: 0, credit: 500 },
      ],
    })
    await insertJournalEntry({
      ...ctx, voucherNumber: 2, entryDate: '2026-02-02',
      lines: [
        { account: '5010', debit: 70, credit: 0 },
        { account: '1930', debit: 0, credit: 70 },
      ],
    })

    const rows = await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'exclude-all-year-end', {
      fromDate: '2026-03-01',
      toDate: '2026-03-31',
    })
    const roll = bucket(rows, 'rollforward')
    expect(roll.has('7832')).toBe(false)
    expect(roll.get('5010')).toEqual({ debit: 70, credit: 0 })
  })

  it('filters lines by jsonb containment when p_dimensions is given', async () => {
    const ctx = await seedCompany()
    await insertJournalEntry({
      ...ctx, voucherNumber: 1, entryDate: '2026-03-01',
      lines: [
        { account: '3001', debit: 0, credit: 100, dimensions: { '6': 'P001' } },
        { account: '3001', debit: 0, credit: 40, dimensions: { '6': 'P002' } },
        { account: '3001', debit: 0, credit: 7, dimensions: { '6': 'P001', '1': 'KS01' } },
        { account: '1930', debit: 147, credit: 0 },
      ],
    })

    const p001 = bucket(
      await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'include', { dimensions: { '6': 'P001' } }),
      'period',
    )
    expect(p001.get('3001')).toEqual({ debit: 0, credit: 107 })
    expect(p001.has('1930')).toBe(false)

    // AND across keys.
    const both = bucket(
      await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'include', { dimensions: { '6': 'P001', '1': 'KS01' } }),
      'period',
    )
    expect(both.get('3001')).toEqual({ debit: 0, credit: 7 })

    // An empty object matches every line, like no filter.
    const none = bucket(await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'include', { dimensions: {} }), 'period')
    expect(none.get('3001')).toEqual({ debit: 0, credit: 147 })
    expect(none.get('1930')).toEqual({ debit: 147, credit: 0 })
  })

  it('sums öre exactly (numeric, not float)', async () => {
    const ctx = await seedCompany()
    await insertJournalEntry({
      ...ctx, voucherNumber: 1, entryDate: '2026-03-01',
      lines: [
        { account: '1930', debit: 0.1, credit: 0 },
        { account: '1930', debit: 0.2, credit: 0 },
        { account: '1930', debit: 33.33, credit: 0 },
        { account: '3001', debit: 0, credit: 33.63 },
      ],
    })

    const rows = await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'include')
    const line = rows.find((r) => r.account_number === '1930')!
    // jsonb carries the numeric verbatim: 33.63, never 33.629999...
    expect(line.debit).toBe(33.63)
  })

  it("'exclude-final' on a CLOSED period with the link set drops the closing entry without raising", async () => {
    // The actual årsredovisning state: bokslut done, closing entry linked.
    const ctx = await seedFullScenario()
    await getPool().query(
      `UPDATE public.fiscal_periods SET is_closed = true, closed_at = now() WHERE id = $1`,
      [ctx.fiscalPeriodId],
    )

    const tb = bucket(
      await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'exclude-final', { excludeEntryId: ctx.obEntryId }),
      'period',
    )
    expect(tb.get('8999')).toEqual({ debit: 400, credit: 400 })
    expect(tb.get('3001')).toEqual({ debit: 0, credit: 10700 })
    expect(tb.get('8910')).toEqual({ debit: 1000, credit: 0 })
  })

  it('applies the dimension filter inside the rollforward bucket too', async () => {
    const ctx = await seedCompany()
    await insertJournalEntry({
      ...ctx, voucherNumber: 1, entryDate: '2026-02-01',
      lines: [
        { account: '3001', debit: 0, credit: 100, dimensions: { '6': 'P001' } },
        { account: '3001', debit: 0, credit: 40, dimensions: { '6': 'P002' } },
        { account: '1930', debit: 140, credit: 0 },
      ],
    })
    await insertJournalEntry({
      ...ctx, voucherNumber: 2, entryDate: '2026-04-10',
      lines: [
        { account: '3001', debit: 0, credit: 9, dimensions: { '6': 'P001' } },
        { account: '1930', debit: 9, credit: 0 },
      ],
    })

    const rows = await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'include', {
      fromDate: '2026-04-01',
      toDate: '2026-04-30',
      dimensions: { '6': 'P001' },
    })
    expect(bucket(rows, 'rollforward').get('3001')).toEqual({ debit: 0, credit: 100 })
    expect(bucket(rows, 'rollforward').has('1930')).toBe(false)
    expect(bucket(rows, 'period').get('3001')).toEqual({ debit: 0, credit: 9 })
  })

  it("'exclude-final': a reversed closing and its storno net to zero across the rollforward/period split", async () => {
    // reverseEntry allows a storno date after the original's, so a sub-range
    // can put the reversed closing in rollforward and the storno in period.
    // The caller folds rollforward into IB; IB + period must still net out.
    const ctx = await seedCompany()
    const closingEntryId = await insertJournalEntry({
      ...ctx, voucherNumber: 1, sourceType: 'year_end', status: 'reversed', entryDate: '2026-06-30',
      lines: [
        { account: '8999', debit: 5000, credit: 0 },
        { account: '2099', debit: 0, credit: 5000 },
      ],
    })
    await getPool().query(`UPDATE public.fiscal_periods SET closing_entry_id = $1 WHERE id = $2`, [
      closingEntryId,
      ctx.fiscalPeriodId,
    ])
    await insertJournalEntry({
      ...ctx, voucherNumber: 2, sourceType: 'storno', entryDate: '2026-07-15',
      reversesId: closingEntryId,
      lines: [
        { account: '8999', debit: 0, credit: 5000 },
        { account: '2099', debit: 5000, credit: 0 },
      ],
    })

    const rows = await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'exclude-final', {
      fromDate: '2026-07-01',
      toDate: '2026-12-31',
    })
    expect(bucket(rows, 'rollforward').get('8999')).toEqual({ debit: 5000, credit: 0 })
    expect(bucket(rows, 'period').get('8999')).toEqual({ debit: 0, credit: 5000 })
    expect(bucket(rows, 'rollforward').get('2099')).toEqual({ debit: 0, credit: 5000 })
    expect(bucket(rows, 'period').get('2099')).toEqual({ debit: 5000, credit: 0 })
  })

  it('rejects an unknown closing mode', async () => {
    const ctx = await seedCompany()
    await expect(callRpc(ctx.companyId, ctx.fiscalPeriodId, 'exclude-closing' as ClosingMode)).rejects.toThrow(
      /unknown closing mode/,
    )
  })

  it('is SECURITY INVOKER: a member sees the rows, a non-member sees none', async () => {
    const ctx = await seedFullScenario()
    const params = callParams(ctx.companyId, ctx.fiscalPeriodId, 'include', { excludeEntryId: ctx.obEntryId })

    const asMember = await withUserContext(ctx.userId, async (client) => {
      const { rows } = await client.query<{ payload: AggRow[] }>(CALL_SQL, params)
      return rows[0].payload
    })
    expect(bucket(asMember, 'period').get('1930')).toEqual({ debit: 12500, credit: 3250 })

    const stranger = await insertAuthUser()
    const asStranger = await withUserContext(stranger, async (client) => {
      const { rows } = await client.query<{ payload: AggRow[] }>(CALL_SQL, params)
      return rows[0].payload
    })
    expect(asStranger).toEqual([])
  })
})

// ── Result transfers booked outside our year-end run ─────────────────────
// A year migrated from another system can carry that system's own
// resultatavslut as an ordinary imported verifikat (source_type 'import'),
// with no fiscal_periods.closing_entry_id. 'exclude-final' used to strip
// nothing there, so the statutory resultaträkning (and the next year's
// jämförelseår) read 0 kr on every row while the balance sheet was right.

async function resultClosingIds(companyId: string, fiscalPeriodId: string): Promise<string[]> {
  const { rows } = await getPool().query<{ ids: string[] }>(
    `SELECT public.result_closing_entry_ids($1, $2) AS ids`,
    [companyId, fiscalPeriodId],
  )
  return rows[0].ids
}

async function yearEndIds(companyId: string, fiscalPeriodId: string): Promise<string[]> {
  const { rows } = await getPool().query<{ ids: string[] }>(
    `SELECT public.year_end_chain_entry_ids($1, $2) AS ids`,
    [companyId, fiscalPeriodId],
  )
  return rows[0].ids
}

/**
 * The RPC on the summary path (a company starts built) or, with `raw`, on the
 * line-level path: the built marker is removed inside a rolled-back
 * transaction, as ledger-account-days.pg.test.ts does.
 */
async function callRpcOnPath(
  raw: boolean,
  companyId: string,
  fiscalPeriodId: string,
  mode: ClosingMode,
  opts: CallOptions = {},
): Promise<AggRow[]> {
  if (!raw) return callRpc(companyId, fiscalPeriodId, mode, opts)
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    await client.query(`DELETE FROM public.ledger_account_days_companies WHERE company_id = $1`, [companyId])
    const { rows } = await client.query<{ payload: AggRow[] }>(
      CALL_SQL,
      callParams(companyId, fiscalPeriodId, mode, opts),
    )
    return rows[0].payload
  } finally {
    await client.query('ROLLBACK').catch(() => {})
    client.release()
  }
}

/** A migrated year: activity, then the previous system's resultatavslut. */
async function seedMigratedYear() {
  const ctx = await seedCompany()
  await insertJournalEntry({
    ...ctx, voucherNumber: 1, sourceType: 'import', entryDate: '2026-05-10',
    lines: [
      { account: '1930', debit: 12500, credit: 0 },
      { account: '3001', debit: 0, credit: 10000 },
      { account: '2611', debit: 0, credit: 2500 },
    ],
  })
  await insertJournalEntry({
    ...ctx, voucherNumber: 2, sourceType: 'import', entryDate: '2026-06-10',
    lines: [
      { account: '5010', debit: 4000, credit: 0 },
      { account: '1930', debit: 0, credit: 4000 },
    ],
  })
  const importedClosingId = await insertJournalEntry({
    ...ctx, voucherNumber: 3, sourceType: 'import', entryDate: '2026-12-31',
    lines: [
      { account: '3001', debit: 10000, credit: 0 },
      { account: '5010', debit: 0, credit: 4000 },
      { account: '2099', debit: 0, credit: 6000 },
    ],
  })
  return { ...ctx, importedClosingId }
}

describe('result_closing_entry_ids and exclude-final on a migrated year', () => {
  it("'exclude-final' restores the resultaträkning of a year closed by an imported resultatavslut", async () => {
    const ctx = await seedMigratedYear()
    await getPool().query(
      `UPDATE public.fiscal_periods
          SET is_closed = true, closed_at = now(), closed_externally = true
        WHERE id = $1`,
      [ctx.fiscalPeriodId],
    )

    const preClosing = bucket(await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'exclude-final'), 'period')
    expect(preClosing.get('3001')).toEqual({ debit: 0, credit: 10000 })
    expect(preClosing.get('5010')).toEqual({ debit: 4000, credit: 0 })
    expect(preClosing.has('2099')).toBe(false)

    // The balance sheet view keeps it: 2099 carries årets resultat.
    const full = bucket(await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'include'), 'period')
    expect(full.get('3001')).toEqual({ debit: 10000, credit: 10000 })
    expect(full.get('2099')).toEqual({ debit: 0, credit: 6000 })

    expect(await resultClosingIds(ctx.companyId, ctx.fiscalPeriodId)).toEqual([ctx.importedClosingId])
  })

  it('recognises a resultatavslut split over several vouchers, and a hand-booked one', async () => {
    const ctx = await seedCompany()
    await insertJournalEntry({
      ...ctx, voucherNumber: 1, sourceType: 'import', entryDate: '2026-03-01',
      lines: [
        { account: '1930', debit: 800, credit: 0 },
        { account: '3001', debit: 0, credit: 1000 },
        { account: '6212', debit: 200, credit: 0 },
      ],
    })
    const revenue = await insertJournalEntry({
      ...ctx, voucherNumber: 2, sourceType: 'import', entryDate: '2026-12-31',
      lines: [
        { account: '3001', debit: 1000, credit: 0 },
        { account: '2099', debit: 0, credit: 1000 },
      ],
    })
    const expense = await insertJournalEntry({
      ...ctx, voucherNumber: 3, sourceType: 'manual', entryDate: '2026-12-31',
      lines: [
        { account: '6212', debit: 0, credit: 200 },
        { account: '2099', debit: 200, credit: 0 },
      ],
    })

    const tb = bucket(await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'exclude-final'), 'period')
    expect(tb.get('3001')).toEqual({ debit: 0, credit: 1000 })
    expect(tb.get('6212')).toEqual({ debit: 200, credit: 0 })
    expect(tb.has('2099')).toBe(false)
    expect((await resultClosingIds(ctx.companyId, ctx.fiscalPeriodId)).sort()).toEqual([revenue, expense].sort())
  })

  it('drops an 8999 to 2099 omföring but keeps moves between result accounts via 8999', async () => {
    const ctx = await seedCompany()
    await insertJournalEntry({
      ...ctx, voucherNumber: 1, sourceType: 'import', entryDate: '2026-03-01',
      lines: [
        { account: '1930', debit: 500, credit: 0 },
        { account: '3001', debit: 0, credit: 500 },
      ],
    })
    // Öresutjämning booked against 8999 on bokslutsdagen: result-internal,
    // no equity line, so it is real activity and stays.
    await insertJournalEntry({
      ...ctx, voucherNumber: 2, sourceType: 'import', entryDate: '2026-12-31',
      lines: [
        { account: '3740', debit: 0, credit: 1 },
        { account: '8999', debit: 1, credit: 0 },
      ],
    })
    // The Fortnox-style omföring of årets resultat.
    const omforing = await insertJournalEntry({
      ...ctx, voucherNumber: 3, sourceType: 'import', entryDate: '2026-12-31',
      lines: [
        { account: '8999', debit: 500, credit: 0 },
        { account: '2099', debit: 0, credit: 500 },
      ],
    })

    const tb = bucket(await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'exclude-final'), 'period')
    expect(tb.get('3001')).toEqual({ debit: 0, credit: 500 })
    expect(tb.get('3740')).toEqual({ debit: 0, credit: 1 })
    expect(tb.get('8999')).toEqual({ debit: 1, credit: 0 })
    expect(tb.has('2099')).toBe(false)
    expect(await resultClosingIds(ctx.companyId, ctx.fiscalPeriodId)).toEqual([omforing])
  })

  it('keeps entries that are not a result transfer by shape', async () => {
    const ctx = await seedCompany()
    // Against 2099 but before bokslutsdagen.
    await insertJournalEntry({
      ...ctx, voucherNumber: 1, sourceType: 'import', entryDate: '2026-12-30',
      lines: [
        { account: '6992', debit: 15, credit: 0 },
        { account: '2099', debit: 0, credit: 15 },
      ],
    })
    // A private payment of a business cost in an enskild firma (2010).
    await insertJournalEntry({
      ...ctx, voucherNumber: 2, sourceType: 'manual', entryDate: '2026-12-31',
      lines: [
        { account: '6570', debit: 40, credit: 0 },
        { account: '2010', debit: 0, credit: 40 },
      ],
    })
    // Result and 2099, but also a balance-sheet account.
    await insertJournalEntry({
      ...ctx, voucherNumber: 3, sourceType: 'manual', entryDate: '2026-12-31',
      lines: [
        { account: '5010', debit: 70, credit: 0 },
        { account: '2099', debit: 0, credit: 20 },
        { account: '1930', debit: 0, credit: 50 },
      ],
    })

    const tb = bucket(await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'exclude-final'), 'period')
    expect(tb.get('6992')).toEqual({ debit: 15, credit: 0 })
    expect(tb.get('6570')).toEqual({ debit: 40, credit: 0 })
    expect(tb.get('5010')).toEqual({ debit: 70, credit: 0 })
    expect(await resultClosingIds(ctx.companyId, ctx.fiscalPeriodId)).toEqual([])
  })

  it('keeps a reversed imported resultatavslut together with its storno', async () => {
    const ctx = await seedMigratedYear()
    await getPool().query(`UPDATE public.journal_entries SET status = 'reversed' WHERE id = $1`, [
      ctx.importedClosingId,
    ])
    await insertJournalEntry({
      ...ctx, voucherNumber: 4, sourceType: 'storno', entryDate: '2026-12-31',
      reversesId: ctx.importedClosingId,
      lines: [
        { account: '3001', debit: 0, credit: 10000 },
        { account: '5010', debit: 4000, credit: 0 },
        { account: '2099', debit: 6000, credit: 0 },
      ],
    })

    const tb = bucket(await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'exclude-final'), 'period')
    // Activity 10000 + closing 10000 + storno 10000: the pair nets to zero.
    expect(tb.get('3001')).toEqual({ debit: 10000, credit: 20000 })
    expect(tb.get('2099')).toEqual({ debit: 6000, credit: 6000 })
    expect(await resultClosingIds(ctx.companyId, ctx.fiscalPeriodId)).toEqual([])
  })

  // Some source systems end every year on 28 February and date the closing
  // then; the SIE import reads such a year as ending on the 29th.
  it('recognises a resultatavslut dated 28 February in a year ending 29 February, on both views', async () => {
    const userId = await insertAuthUser()
    const companyId = await insertCompany({ createdBy: userId })
    await insertCompanyMember({ companyId, userId, role: 'owner' })
    const fiscalPeriodId = await insertFiscalPeriod({
      userId, companyId, name: '2023/2024', periodStart: '2023-03-01', periodEnd: '2024-02-29',
    })
    const ctx = { userId, companyId, fiscalPeriodId }
    await insertJournalEntry({
      ...ctx, voucherNumber: 1, sourceType: 'import', entryDate: '2023-05-10',
      lines: [
        { account: '1930', debit: 1000, credit: 0 },
        { account: '3001', debit: 0, credit: 1000 },
      ],
    })
    // Real activity on the 28th and the leap day: no line on the equity account.
    await insertJournalEntry({
      ...ctx, voucherNumber: 2, sourceType: 'import', entryDate: '2024-02-28',
      lines: [
        { account: '5010', debit: 300, credit: 0 },
        { account: '1930', debit: 0, credit: 300 },
      ],
    })
    await insertJournalEntry({
      ...ctx, voucherNumber: 3, sourceType: 'import', entryDate: '2024-02-29',
      lines: [
        { account: '5010', debit: 100, credit: 0 },
        { account: '1930', debit: 0, credit: 100 },
      ],
    })
    // Closing-shaped, but two days before the end: not the year's closing.
    await insertJournalEntry({
      ...ctx, voucherNumber: 4, sourceType: 'import', entryDate: '2024-02-27',
      lines: [
        { account: '3740', debit: 1, credit: 0 },
        { account: '2099', debit: 0, credit: 1 },
      ],
    })
    const closing = await insertJournalEntry({
      ...ctx, voucherNumber: 5, sourceType: 'import', entryDate: '2024-02-28',
      lines: [
        { account: '3001', debit: 1000, credit: 0 },
        { account: '5010', debit: 0, credit: 400 },
        { account: '2099', debit: 0, credit: 600 },
      ],
    })

    expect(await resultClosingIds(companyId, fiscalPeriodId)).toEqual([closing])
    for (const mode of ['exclude-final', 'exclude-all-year-end'] as const) {
      for (const raw of [false, true]) {
        const tb = bucket(await callRpcOnPath(raw, companyId, fiscalPeriodId, mode), 'period')
        expect(tb.get('3001'), `${mode} raw=${raw}`).toEqual({ debit: 0, credit: 1000 })
        expect(tb.get('5010'), `${mode} raw=${raw}`).toEqual({ debit: 400, credit: 0 })
      }
    }
  })

  it('does not read the day before an ordinary year end, 28 February included, as a closing day', async () => {
    const userId = await insertAuthUser()
    const companyId = await insertCompany({ createdBy: userId })
    await insertCompanyMember({ companyId, userId, role: 'owner' })
    const fiscalPeriodId = await insertFiscalPeriod({
      userId, companyId, name: '2022/2023', periodStart: '2022-03-01', periodEnd: '2023-02-28',
    })
    const line = { userId, companyId, fiscalPeriodId, sourceType: 'import' as const }
    await insertJournalEntry({
      ...line, voucherNumber: 1, entryDate: '2023-02-27',
      lines: [
        { account: '3001', debit: 500, credit: 0 },
        { account: '2099', debit: 0, credit: 500 },
      ],
    })
    const onTheLastDay = await insertJournalEntry({
      ...line, voucherNumber: 2, entryDate: '2023-02-28',
      lines: [
        { account: '3001', debit: 0, credit: 200 },
        { account: '2099', debit: 200, credit: 0 },
      ],
    })
    expect(await resultClosingIds(companyId, fiscalPeriodId)).toEqual([onTheLastDay])
  })

  it('returns the linked closing entry of our own year-end run', async () => {
    const ctx = await seedFullScenario()
    expect(await resultClosingIds(ctx.companyId, ctx.fiscalPeriodId)).toEqual([ctx.closingEntryId])
  })

  it("'exclude-all-year-end' leaves the imported resultatavslut out too, on both paths; 'include' keeps it", async () => {
    const ctx = await seedMigratedYear()
    for (const raw of [false, true]) {
      const operational = bucket(
        await callRpcOnPath(raw, ctx.companyId, ctx.fiscalPeriodId, 'exclude-all-year-end'),
        'period',
      )
      // The year before its resultatavslut (20261024140100), as for our own.
      expect(operational.get('3001')).toEqual({ debit: 0, credit: 10000 })
      expect(operational.get('5010')).toEqual({ debit: 4000, credit: 0 })
      expect(operational.has('2099')).toBe(false)
      const full = bucket(await callRpcOnPath(raw, ctx.companyId, ctx.fiscalPeriodId, 'include'), 'period')
      expect(full.get('3001')).toEqual({ debit: 10000, credit: 10000 })
    }
    expect(await yearEndIds(ctx.companyId, ctx.fiscalPeriodId)).toEqual([ctx.importedClosingId])
  })

  it("a member's own last-day voucher against 2099 cannot hide a cost: the result still equals booked 2099", async () => {
    // Security review of this change (PR #3012): any member can post a
    // voucher of this shape. Dropping it is safe because the shape can only
    // be a transfer of result into equity: the statutory resultaträkning
    // keeps showing the full activity, and its result equals the booked 2099.
    const ctx = await seedCompany()
    await insertJournalEntry({
      ...ctx, voucherNumber: 1, entryDate: '2026-05-10',
      lines: [
        { account: '1930', debit: 12500, credit: 0 },
        { account: '3001', debit: 0, credit: 10000 },
        { account: '2611', debit: 0, credit: 2500 },
      ],
    })
    await insertJournalEntry({
      ...ctx, voucherNumber: 2, entryDate: '2026-06-10',
      lines: [
        { account: '5010', debit: 4000, credit: 0 },
        { account: '1930', debit: 0, credit: 4000 },
      ],
    })
    // The member moves 1 000 of the cost straight into equity.
    await insertJournalEntry({
      ...ctx, voucherNumber: 3, entryDate: '2026-12-31',
      lines: [
        { account: '5010', debit: 0, credit: 1000 },
        { account: '2099', debit: 1000, credit: 0 },
      ],
    })
    // Then our own resultatavslut closes what is left, linked on the period.
    const closingEntryId = await insertJournalEntry({
      ...ctx, voucherNumber: 4, sourceType: 'year_end', entryDate: '2026-12-31',
      lines: [
        { account: '3001', debit: 10000, credit: 0 },
        { account: '5010', debit: 0, credit: 3000 },
        { account: '2099', debit: 0, credit: 7000 },
      ],
    })
    await getPool().query(`UPDATE public.fiscal_periods SET closing_entry_id = $1 WHERE id = $2`, [
      closingEntryId,
      ctx.fiscalPeriodId,
    ])

    const preClosing = bucket(await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'exclude-final'), 'period')
    const full = bucket(await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'include'), 'period')

    // The full cost stays on the resultaträkning.
    expect(preClosing.get('5010')).toEqual({ debit: 4000, credit: 0 })
    const rrResult = [...preClosing.entries()]
      .filter(([account]) => account >= '3' && account < '9')
      .reduce((sum, [, v]) => sum + v.credit - v.debit, 0)
    const booked2099 = full.get('2099')!.credit - full.get('2099')!.debit
    expect(rrResult).toBe(6000)
    expect(booked2099).toBe(6000)
    // The voucher itself stays in the ledger.
    expect(full.get('5010')).toEqual({ debit: 4000, credit: 4000 })
  })

  it('is SECURITY INVOKER: a non-member gets an empty set', async () => {
    const ctx = await seedMigratedYear()
    const stranger = await insertAuthUser()
    const ids = await withUserContext(stranger, async (client) => {
      const { rows } = await client.query<{ ids: string[] }>(
        `SELECT public.result_closing_entry_ids($1, $2) AS ids`,
        [ctx.companyId, ctx.fiscalPeriodId],
      )
      return rows[0].ids
    })
    expect(ids).toEqual([])

    const asMember = await withUserContext(ctx.userId, async (client) => {
      const { rows } = await client.query<{ ids: string[] }>(
        `SELECT public.result_closing_entry_ids($1, $2) AS ids`,
        [ctx.companyId, ctx.fiscalPeriodId],
      )
      return rows[0].ids
    })
    expect(asMember).toEqual([ctx.importedClosingId])
  })
})

// ── 'exclude-all-year-end' and a resultatavslut booked outside the run ───
// year_end_chain_entry_ids (20261024140100): besides the year_end chain, an
// entry of result_closing_entry_ids that books a result account outside
// 8990-8999 and leaves every such account it books at zero for the year.

/** Revenue 1 000 and a cost of 200 during the year. */
async function seedActivity() {
  const ctx = await seedCompany()
  await insertJournalEntry({
    ...ctx, voucherNumber: 1, entryDate: '2026-03-01',
    lines: [
      { account: '1930', debit: 800, credit: 0 },
      { account: '3001', debit: 0, credit: 1000 },
      { account: '6212', debit: 200, credit: 0 },
    ],
  })
  return ctx
}

describe("year_end_chain_entry_ids: a resultatavslut booked outside the year-end run", () => {
  it('drops a resultatavslut split over two vouchers, on both paths', async () => {
    const ctx = await seedActivity()
    const revenue = await insertJournalEntry({
      ...ctx, voucherNumber: 2, sourceType: 'import', entryDate: '2026-12-31',
      lines: [
        { account: '3001', debit: 1000, credit: 0 },
        { account: '2099', debit: 0, credit: 1000 },
      ],
    })
    const expense = await insertJournalEntry({
      ...ctx, voucherNumber: 3, sourceType: 'manual', entryDate: '2026-12-31',
      lines: [
        { account: '6212', debit: 0, credit: 200 },
        { account: '2099', debit: 200, credit: 0 },
      ],
    })

    expect((await yearEndIds(ctx.companyId, ctx.fiscalPeriodId)).sort()).toEqual([revenue, expense].sort())
    for (const raw of [false, true]) {
      const tb = bucket(await callRpcOnPath(raw, ctx.companyId, ctx.fiscalPeriodId, 'exclude-all-year-end'), 'period')
      expect(tb.get('3001')).toEqual({ debit: 0, credit: 1000 })
      expect(tb.get('6212')).toEqual({ debit: 200, credit: 0 })
      expect(tb.has('2099')).toBe(false)
    }
  })

  it('keeps an öre rounding against 2099 and a pure 8999 omföring (the Resultatrapport lists 8999)', async () => {
    const ctx = await seedActivity()
    await insertJournalEntry({
      ...ctx, voucherNumber: 2, sourceType: 'import', entryDate: '2026-12-31',
      lines: [
        { account: '3740', debit: 0, credit: 0.37 },
        { account: '2099', debit: 0.37, credit: 0 },
      ],
    })
    await insertJournalEntry({
      ...ctx, voucherNumber: 3, sourceType: 'import', entryDate: '2026-12-31',
      lines: [
        { account: '8999', debit: 800.37, credit: 0 },
        { account: '2099', debit: 0, credit: 800.37 },
      ],
    })

    expect(await yearEndIds(ctx.companyId, ctx.fiscalPeriodId)).toEqual([])
    for (const raw of [false, true]) {
      const tb = bucket(await callRpcOnPath(raw, ctx.companyId, ctx.fiscalPeriodId, 'exclude-all-year-end'), 'period')
      expect(tb.get('3740')).toEqual({ debit: 0, credit: 0.37 })
      expect(tb.get('8999')).toEqual({ debit: 800.37, credit: 0 })
      expect(tb.get('2099')).toEqual({ debit: 0.37, credit: 800.37 })
    }
  })

  it('keeps a voucher that books the result a second time, and one that moves part of an account', async () => {
    const ctx = await seedActivity()
    // Same sign as the year's revenue: 3001 ends at 2 000, not 0.
    await insertJournalEntry({
      ...ctx, voucherNumber: 2, sourceType: 'import', entryDate: '2026-12-31',
      lines: [
        { account: '3001', debit: 0, credit: 1000 },
        { account: '2099', debit: 1000, credit: 0 },
      ],
    })
    // Moves 50 of the 200 cost into equity: 6212 ends at 150.
    await insertJournalEntry({
      ...ctx, voucherNumber: 3, sourceType: 'manual', entryDate: '2026-12-31',
      lines: [
        { account: '6212', debit: 0, credit: 50 },
        { account: '2099', debit: 50, credit: 0 },
      ],
    })

    expect(await yearEndIds(ctx.companyId, ctx.fiscalPeriodId)).toEqual([])
    const tb = bucket(await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'exclude-all-year-end'), 'period')
    expect(tb.get('3001')).toEqual({ debit: 0, credit: 2000 })
    expect(tb.get('6212')).toEqual({ debit: 200, credit: 50 })
  })

  it('keeps a resultatavslut that is reversed, together with its storno', async () => {
    const ctx = await seedMigratedYear()
    await getPool().query(`UPDATE public.journal_entries SET status = 'reversed' WHERE id = $1`, [
      ctx.importedClosingId,
    ])
    await insertJournalEntry({
      ...ctx, voucherNumber: 4, sourceType: 'storno', entryDate: '2026-12-31',
      reversesId: ctx.importedClosingId,
      lines: [
        { account: '3001', debit: 0, credit: 10000 },
        { account: '5010', debit: 4000, credit: 0 },
        { account: '2099', debit: 6000, credit: 0 },
      ],
    })

    expect(await yearEndIds(ctx.companyId, ctx.fiscalPeriodId)).toEqual([])
    const tb = bucket(await callRpc(ctx.companyId, ctx.fiscalPeriodId, 'exclude-all-year-end'), 'period')
    expect(tb.get('3001')).toEqual({ debit: 10000, credit: 20000 })
  })

  it('returns exactly the year_end chain for our own year-end run', async () => {
    const ctx = await seedFullScenario()
    const { rows } = await getPool().query<{ id: string }>(
      `SELECT e.id FROM public.journal_entries e
        WHERE e.fiscal_period_id = $1
          AND (e.source_type = 'year_end'
               OR e.reverses_id IN (SELECT id FROM public.journal_entries WHERE source_type = 'year_end' AND status = 'reversed')
               OR e.correction_of_id IN (SELECT id FROM public.journal_entries WHERE source_type = 'year_end' AND status = 'reversed'))
        ORDER BY e.id`,
      [ctx.fiscalPeriodId],
    )
    expect(rows.length).toBe(5)
    expect(await yearEndIds(ctx.companyId, ctx.fiscalPeriodId)).toEqual(rows.map((r) => r.id))
  })

  it('is SECURITY INVOKER: a non-member gets an empty set, a member the resultatavslut', async () => {
    const ctx = await seedMigratedYear()
    const read = (userId: string) =>
      withUserContext(userId, async (client) => {
        const { rows } = await client.query<{ ids: string[] }>(
          `SELECT public.year_end_chain_entry_ids($1, $2) AS ids`,
          [ctx.companyId, ctx.fiscalPeriodId],
        )
        return rows[0].ids
      })
    expect(await read(await insertAuthUser())).toEqual([])
    expect(await read(ctx.userId)).toEqual([ctx.importedClosingId])
  })
})
