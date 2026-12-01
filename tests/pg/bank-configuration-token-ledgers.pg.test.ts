import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { getPool, withUserContext } from '@/tests/pg/setup'
import { insertDraftJournalEntry, seedCompany } from '@/tests/pg/fixtures'

// Migration 20261201170000_bank_configuration_token_reads_ledger_summaries.sql:
// bank_configuration_token reads the posted 19xx ledger set from
// ledger_account_days once the company's summaries are built, instead of
// every journal line of the company. The token must not move: a caller holds
// a token from one request and compares it in the next, and the bank
// callback, account selection and disconnect refuse a stale one.
//
// The oracle is the previous body (20261028121000), run on the same rows.
// The two are compared after every write path that changes the set or its
// summary rows (posting, a draft, storno, inline rättelse from another
// backend, a date moved by metadata rättelse, compaction, a deleted
// verifikat), on both the summary and the line path, and
// as the company's own member under RLS.

type Q = Pick<PoolClient, 'query'>

const OLD_TOKEN_SQL = `
  SELECT encode(extensions.digest(jsonb_build_object('version', 1, 'company', $1::uuid,
    'connections', (SELECT coalesce(jsonb_agg(public.bank_connection_configuration_state(to_jsonb(b)) ORDER BY b.id), '[]')
      FROM public.bank_connections b WHERE b.company_id = $1::uuid),
    'cash', (SELECT coalesce(jsonb_agg(to_jsonb(c) - public.cash_account_observation_keys() ORDER BY c.id), '[]')
      FROM public.cash_accounts c WHERE c.company_id = $1::uuid),
    'posted_ledgers', (SELECT coalesce(jsonb_agg(account_number ORDER BY account_number), '[]') FROM (
      SELECT DISTINCT l.account_number FROM public.journal_entry_lines l JOIN public.journal_entries j ON j.id = l.journal_entry_id
      WHERE j.company_id = $1::uuid AND j.status IN ('posted','reversed') AND l.account_number ~ '^19[0-9]{2}$'
    ) ledgers)
  )::text, 'sha256'), 'hex') AS token`

const OLD_LEDGERS_SQL = `
  SELECT coalesce(jsonb_agg(account_number ORDER BY account_number), '[]') AS ledgers FROM (
    SELECT DISTINCT l.account_number FROM public.journal_entry_lines l JOIN public.journal_entries j ON j.id = l.journal_entry_id
    WHERE j.company_id = $1::uuid AND j.status IN ('posted','reversed') AND l.account_number ~ '^19[0-9]{2}$'
  ) x`

const ACCOUNTS = ['1910', '1920', '1930', '1940', '1950', '1960', '19A0', '2440', '5010']

interface World {
  userId: string
  companyId: string
  periodId: string
}

interface Line {
  account: string
  debit?: number
  credit?: number
}

async function world(): Promise<World> {
  const { userId, companyId, fiscalPeriodId } = await seedCompany()
  for (const account of ACCOUNTS) {
    await getPool().query(
      `INSERT INTO public.chart_of_accounts
         (user_id, company_id, account_number, account_name, account_class, account_type, normal_balance)
       VALUES ($1, $2, $3, 'Konto ' || $3, left($3, 1)::int,
               CASE WHEN $3 < '2000' THEN 'asset' WHEN $3 < '3000' THEN 'liability' ELSE 'expense' END,
               CASE WHEN $3 < '2000' OR $3 >= '4000' THEN 'debit' ELSE 'credit' END)
       ON CONFLICT DO NOTHING`,
      [userId, companyId, account],
    )
  }
  return { userId, companyId, periodId: fiscalPeriodId }
}

/** A draft with lines, posted the way the fixtures post (draft -> posted), on `client`. */
async function post(
  w: World,
  params: { date: string; voucher: number; lines: Line[]; sourceType?: string; reversesId?: string; status?: 'posted' | 'draft' },
  client: Q = getPool(),
): Promise<{ id: string; lineIds: string[] }> {
  const id = await insertDraftJournalEntry({
    userId: w.userId,
    companyId: w.companyId,
    fiscalPeriodId: w.periodId,
    entryDate: params.date,
    sourceType: params.sourceType ?? 'manual',
    status: 'draft',
    voucherNumber: params.voucher,
  })
  if (params.reversesId) {
    await client.query(`UPDATE public.journal_entries SET reverses_id = $2 WHERE id = $1`, [id, params.reversesId])
  }
  const lineIds: string[] = []
  for (const [i, line] of params.lines.entries()) {
    const { rows } = await client.query<{ id: string }>(
      `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount, sort_order)
       VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [id, line.account, line.debit ?? 0, line.credit ?? 0, i],
    )
    lineIds.push(rows[0].id)
  }
  if ((params.status ?? 'posted') === 'posted') {
    await client.query(`UPDATE public.journal_entries SET status = 'posted' WHERE id = $1`, [id])
  }
  return { id, lineIds }
}

async function tokens(companyId: string, client: Q = getPool()): Promise<{ token: string; old: string; ledgers: string[] }> {
  const { rows: now } = await client.query<{ token: string }>(`SELECT public.bank_configuration_token($1) AS token`, [companyId])
  const { rows: old } = await client.query<{ token: string }>(OLD_TOKEN_SQL, [companyId])
  const { rows: ledgers } = await client.query<{ ledgers: string[] }>(OLD_LEDGERS_SQL, [companyId])
  return { token: now[0].token, old: old[0].token, ledgers: ledgers[0].ledgers }
}

/** The token on the line path: the company's summaries hidden, inside a rolled-back transaction. */
async function linePathTokens(companyId: string): Promise<{ token: string; old: string; ledgers: string[] }> {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    await client.query(`DELETE FROM public.ledger_account_days_companies WHERE company_id = $1`, [companyId])
    const { rows } = await client.query<{ ready: boolean }>(`SELECT public.ledger_account_days_ready($1) AS ready`, [companyId])
    expect(rows[0].ready).toBe(false)
    return await tokens(companyId, client)
  } finally {
    await client.query('ROLLBACK').catch(() => {})
    client.release()
  }
}

async function expectSameToken(w: World, ledgers: string[]): Promise<void> {
  const { rows } = await getPool().query<{ ready: boolean }>(`SELECT public.ledger_account_days_ready($1) AS ready`, [w.companyId])
  expect(rows[0].ready).toBe(true)

  const summary = await tokens(w.companyId)
  expect(summary.ledgers).toEqual(ledgers)
  expect(summary.token).toBe(summary.old)

  const line = await linePathTokens(w.companyId)
  expect(line.token).toBe(line.old)
  expect(line.token).toBe(summary.token)

  const member = await withUserContext(w.userId, (client) => tokens(w.companyId, client))
  expect(member.token).toBe(member.old)
  expect(member.token).toBe(summary.token)
}

describe('bank_configuration_token: the posted 19xx ledger set from the summaries', () => {
  it('gives the previous token through posting, drafts, storno, inline rättelse and a deleted verifikat', async () => {
    const w = await world()
    await expectSameToken(w, [])

    // A posted verifikat on 1930; a draft on 1910 and a 19xx-looking account
    // that is not four digits never count.
    await post(w, { date: '2026-02-01', voucher: 1, lines: [{ account: '5010', debit: 100 }, { account: '1930', credit: 100 }] })
    await post(w, {
      date: '2026-02-02', voucher: 2, status: 'draft',
      lines: [{ account: '5010', debit: 50 }, { account: '1910', credit: 50 }],
    })
    await post(w, { date: '2026-02-03', voucher: 3, lines: [{ account: '2440', debit: 10 }, { account: '19A0', credit: 10 }] })
    await expectSameToken(w, ['1930'])

    // A stornerad verifikat on 1940: both the reversed original and its
    // storno still count.
    const reversedLines: Line[] = [{ account: '1940', debit: 70 }, { account: '2440', credit: 70 }]
    const original = await post(w, { date: '2026-03-01', voucher: 4, lines: reversedLines })
    const stornoId = (await post(w, {
      date: '2026-03-02', voucher: 5, sourceType: 'storno', reversesId: original.id,
      lines: reversedLines.map((l) => ({ account: l.account, debit: l.credit, credit: l.debit })),
    })).id
    await getPool().query(`UPDATE public.journal_entries SET status = 'reversed', reversed_by_id = $2 WHERE id = $1`, [original.id, stornoId])
    await expectSameToken(w, ['1930', '1940'])

    // Inline rättelse from another backend moves the only 1950 line to 1960:
    // 1950's key keeps a row in each backend's slot that together count zero.
    const a = await getPool().connect()
    const b = await getPool().connect()
    try {
      const target = await post(w, { date: '2026-04-01', voucher: 6, lines: [{ account: '1950', debit: 300 }, { account: '2440', credit: 300 }] }, a)
      await b.query(
        `SELECT public.correct_entry_lines_inline($1::uuid, $2::uuid, $3::uuid[], $4::jsonb, $5::uuid)`,
        [w.companyId, target.id, [target.lineIds[0]],
          JSON.stringify([{ account_number: '1960', debit_amount: 300, credit_amount: 0, line_description: 'Rätt konto' }]),
          w.userId],
      )
    } finally {
      a.release()
      b.release()
    }
    const { rows: slots } = await getPool().query<{ rows: string; lines: string }>(
      `SELECT count(*)::text AS rows, sum(line_count)::text AS lines FROM public.ledger_account_days
        WHERE company_id = $1 AND account_number = '1950'`,
      [w.companyId],
    )
    expect(Number(slots[0].rows)).toBeGreaterThan(0)
    expect(Number(slots[0].lines)).toBe(0)
    await expectSameToken(w, ['1930', '1940', '1960'])

    // A date moved by metadata rättelse, and the slots folded by compaction.
    const moved = await post(w, { date: '2026-04-10', voucher: 7, lines: [{ account: '5010', debit: 40 }, { account: '1910', credit: 40 }] })
    await getPool().query(
      `SELECT public.correct_entry_metadata($1::uuid, $2::uuid, NULL, '2026-04-20'::date, $3::uuid)`,
      [w.companyId, moved.id, w.userId],
    )
    await expectSameToken(w, ['1910', '1930', '1940', '1960'])
    await getPool().query(`SELECT public.compact_ledger_account_days($1)`, [w.companyId])
    await expectSameToken(w, ['1910', '1930', '1940', '1960'])

    // The last verifikat, the only one on 1920, deleted.
    const last = await post(w, { date: '2026-05-01', voucher: 8, lines: [{ account: '5010', debit: 20 }, { account: '1920', credit: 20 }] })
    await expectSameToken(w, ['1910', '1920', '1930', '1940', '1960'])
    await getPool().query(
      `INSERT INTO public.voucher_sequences (user_id, company_id, fiscal_period_id, voucher_series, last_number)
       VALUES ($1, $2, $3, 'A', 8)
       ON CONFLICT (company_id, fiscal_period_id, voucher_series) DO UPDATE SET last_number = 8`,
      [w.userId, w.companyId, w.periodId],
    )
    await withUserContext(w.userId, async (client) => {
      const { rows } = await client.query<{ r: { deleted: boolean } }>(`SELECT public.delete_last_voucher($1, $2) AS r`, [w.companyId, last.id])
      expect(rows[0].r.deleted).toBe(true)
      await client.query('RESET ROLE')
      const after = await tokens(w.companyId, client)
      expect(after.ledgers).toEqual(['1910', '1930', '1940', '1960'])
      expect(after.token).toBe(after.old)
    })
  })

  it('moves when a 19xx account gets its first posted line, and not for another company', async () => {
    const w = await world()
    const other = await world()
    const before = await tokens(w.companyId)
    const otherBefore = await tokens(other.companyId)
    await post(w, { date: '2026-06-01', voucher: 1, lines: [{ account: '5010', debit: 5 }, { account: '1930', credit: 5 }] })
    const after = await tokens(w.companyId)
    expect(after.token).not.toBe(before.token)
    expect(after.token).toBe(after.old)
    expect((await tokens(other.companyId)).token).toBe(otherBefore.token)
  })
})
