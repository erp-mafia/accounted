import type { PoolClient } from 'pg'
import { beforeEach, describe, expect, it } from 'vitest'
import { insertAuthUser, insertCompanyMember, insertFiscalPeriod, insertPostedJournalEntry, seedCompany } from '@/tests/pg/fixtures'
import { getClient, getPool, withUserContext } from '@/tests/pg/setup'

// pg-real coverage for 20261219223000_opening_balance_names_every_account
// (#5524): a verifikat that leaves out accounts the year opens on is not the
// year's opening balance. "Märk som IB" refuses it, and the mark of one that
// got through can be taken away without touching the verifikat.

type Line = { accountNumber: string; debitAmount: number; creditAmount: number }
const debit = (accountNumber: string, amount: number): Line => ({ accountNumber, debitAmount: amount, creditAmount: 0 })
const credit = (accountNumber: string, amount: number): Line => ({ accountNumber, debitAmount: 0, creditAmount: amount })

/** What 2026 opens on after the year below: 2025 ended without a bokslut, so its result sits on 2099. */
const OPENS_ON = [
  { account_number: '1510', balance: 1250 },
  { account_number: '1930', balance: 40000 },
  { account_number: '2081', balance: -40000 },
  { account_number: '2099', balance: -1250 },
]
const WHOLE_IB = [debit('1510', 1250), debit('1930', 40000), credit('2081', 40000), credit('2099', 1250)]
const CONTRIBUTION = [debit('1930', 5000), credit('2093', 5000)]

async function twoYears() {
  const { userId, companyId, fiscalPeriodId: year } = await seedCompany()
  const before = await insertFiscalPeriod({ userId, companyId, periodStart: '2025-01-01', periodEnd: '2025-12-31', name: '2025' })
  const book = (voucherNumber: number, lines: Line[]) =>
    insertPostedJournalEntry({ userId, companyId, fiscalPeriodId: before, entryDate: '2025-03-01', voucherNumber, lines })
  await book(1, [debit('1930', 40000), credit('2081', 40000)])
  await book(2, [debit('1510', 1250), credit('3001', 1250)])
  return { userId, companyId, before, year }
}
type Seed = Awaited<ReturnType<typeof twoYears>>

const firstDay = (s: Seed, lines: Line[], sourceType = 'manual', voucherNumber = 1) =>
  insertPostedJournalEntry({
    userId: s.userId,
    companyId: s.companyId,
    fiscalPeriodId: s.year,
    entryDate: '2026-01-01',
    description: 'Aktieägartillskott',
    voucherNumber,
    sourceType,
    lines,
  })

/** The same booked by gnubok_create_voucher with is_opening_balance: the approved proposal names the verifikat. */
async function markedByTheTool(s: Seed, lines: Line[], voucherNumber = 1) {
  const entryId = await firstDay(s, lines, 'opening_balance', voucherNumber)
  await getPool().query(
    `INSERT INTO public.pending_operations (user_id, company_id, operation_type, status, title, params, result_data, resolved_at)
     VALUES ($1, $2, 'create_voucher', 'committed', 'Verifikat', '{"is_opening_balance": true}', jsonb_build_object('journal_entry_id', $3::text), now())`,
    [s.userId, s.companyId, entryId],
  )
  return entryId
}

const pointYearAt = (s: Seed, entryId: string) =>
  getPool().query(`UPDATE public.fiscal_periods SET opening_balance_entry_id = $2, opening_balances_set = true WHERE id = $1`, [s.year, entryId])

const mark = (s: Seed, entryId: string, userId = s.userId) =>
  withUserContext(userId, (client) => client.query(`SELECT public.mark_entry_as_opening_balance($1, $2)`, [s.companyId, entryId]))
const unmark = (s: Seed, entryId: string, userId = s.userId) =>
  withUserContext(userId, (client) => client.query(`SELECT public.unmark_entry_as_opening_balance($1, $2)`, [s.companyId, entryId]))

/** The accounts the verifikat page says the marked verifikat leaves out: what offers the mark's removal. */
const offered = async (s: Seed, entryId: string) =>
  (
    await withUserContext(s.userId, (client) =>
      client.query(`SELECT account_number FROM public.marked_opening_balance_left_out($1, $2) ORDER BY 1`, [s.companyId, entryId]),
    )
  ).rows.map((row) => row.account_number)

const asOwner = async (client: PoolClient, s: Seed) => {
  await client.query(`SELECT set_config('request.jwt.claims', $1, true), set_config('request.jwt.claim.sub', $2, true)`, [
    JSON.stringify({ sub: s.userId, role: 'authenticated' }),
    s.userId,
  ])
  await client.query(`SET LOCAL ROLE authenticated`)
}

/**
 * What the owner's call answers when `other` has written and not yet
 * committed: it must wait for that commit and see it. Never waiting fails.
 */
async function answerBeside(s: Seed, other: (client: PoolClient) => Promise<unknown>, sql: string, entryId: string): Promise<string> {
  const first = await getClient()
  const second = await getClient()
  try {
    await first.query('BEGIN')
    await other(first)
    await second.query('BEGIN')
    await asOwner(second, s)
    const { rows } = await second.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')
    const answer = second.query(sql, [s.companyId, entryId]).then(
      () => 'done',
      (error: Error) => error.message,
    )
    for (let attempt = 0; ; attempt += 1) {
      const { rows: activity } = await getPool().query<{ wait_event_type: string | null }>(
        'SELECT wait_event_type FROM pg_stat_activity WHERE pid = $1',
        [rows[0]!.pid],
      )
      if (activity[0]?.wait_event_type === 'Lock') break
      if (attempt === 150) throw new Error(`never waited, answered: ${await answer}`)
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    await first.query('COMMIT')
    return await answer
  } finally {
    await first.query('ROLLBACK').catch(() => {})
    await second.query('ROLLBACK').catch(() => {})
    first.release()
    second.release()
  }
}

const leftOut = async (companyId: string, start: string, accounts: string[]) =>
  (
    await getPool().query(
      `SELECT account_number, balance::float AS balance FROM public.opening_balance_accounts_left_out($1, $2::date, $3::text[]) ORDER BY 1`,
      [companyId, start, accounts],
    )
  ).rows

let s: Seed
beforeEach(async () => {
  s = await twoYears()
})

describe('the accounts an opening balance leaves out', () => {
  it('are the ones the year opens on that the verifikat does not name', async () => {
    expect(await leftOut(s.companyId, '2026-01-01', [])).toEqual(OPENS_ON)
    expect(await leftOut(s.companyId, '2026-01-01', ['1930', '2093'])).toEqual(OPENS_ON.filter((o) => o.account_number !== '1930'))
    expect(await leftOut(s.companyId, '2026-01-01', WHOLE_IB.map((l) => l.accountNumber))).toEqual([])
  })

  it('are none in a year with nothing before it', async () => {
    expect(await leftOut(s.companyId, '2025-01-01', ['1930'])).toEqual([])
  })

  it('are not shown to somebody outside the company', async () => {
    const outsider = await insertAuthUser()
    const { rows } = await withUserContext(outsider, (client) =>
      client.query(`SELECT 1 FROM public.opening_balance_accounts_left_out($1, '2026-01-01'::date, NULL)`, [s.companyId]),
    )
    expect(rows).toEqual([])
  })
})

describe('"Märk som IB"', () => {
  it('refuses an event on the first day, names the accounts and leaves it as it was', async () => {
    const entryId = await firstDay(s, CONTRIBUTION)
    await expect(mark(s, entryId)).rejects.toThrow('Opening balance would leave out accounts the year opens on: 1510, 2081, 2099')
    const { rows } = await getPool().query(`SELECT source_type FROM public.journal_entries WHERE id = $1`, [entryId])
    expect(rows[0].source_type).toBe('manual')
  })

  it("takes the year's whole opening balance", async () => {
    const entryId = await firstDay(s, WHOLE_IB)
    const { rows } = await mark(s, entryId)
    expect(rows[0].mark_entry_as_opening_balance).toMatchObject({ retagged: true, previous_source_type: 'manual' })
  })

  it('refuses a second one, pointed at by the year or not', async () => {
    const first = await firstDay(s, WHOLE_IB, 'opening_balance')
    const second = await firstDay(s, WHOLE_IB, 'manual', 2)
    await expect(mark(s, second)).rejects.toThrow('Fiscal period already has an opening balance')
    await pointYearAt(s, first)
    await expect(mark(s, second)).rejects.toThrow('Fiscal period already has an opening balance')
  })

  it('refuses a second one marked at the same moment', async () => {
    const first = await firstDay(s, WHOLE_IB)
    const second = await firstDay(s, WHOLE_IB, 'manual', 2)
    const sql = `SELECT public.mark_entry_as_opening_balance($1, $2)`
    const answer = await answerBeside(
      s,
      async (client) => {
        await asOwner(client, s)
        await client.query(sql, [s.companyId, first])
      },
      sql,
      second,
    )
    expect(answer).toBe('Fiscal period already has an opening balance')
  })
})

describe('taking the mark away', () => {
  const stateOf = async (client: { query: (sql: string, args: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> }, entryId: string) => {
    const { rows } = await client.query(
      `SELECT to_jsonb(e) - 'source_type' - 'updated_at' AS entry, e.source_type,
              (SELECT jsonb_agg(to_jsonb(l) ORDER BY l.sort_order) FROM public.journal_entry_lines l WHERE l.journal_entry_id = e.id) AS lines,
              fp.opening_balance_entry_id, fp.opening_balances_set
         FROM public.journal_entries e JOIN public.fiscal_periods fp ON fp.id = e.fiscal_period_id
        WHERE e.id = $1`,
      [entryId],
    )
    return rows[0]!
  }

  it.each([['the year points at', true], ['nothing points at', false]])(
    'makes an event that %s an ordinary verifikat again, and changes nothing in it',
    async (_name, linked) => {
      const entryId = await markedByTheTool(s, CONTRIBUTION)
      if (linked) await pointYearAt(s, entryId)
      expect(await offered(s, entryId)).toEqual(['1510', '2081', '2099'])
      await withUserContext(s.userId, async (client) => {
        const before = await stateOf(client, entryId)
        expect(before).toMatchObject({ source_type: 'opening_balance', opening_balance_entry_id: linked ? entryId : null })

        const { rows } = await client.query(`SELECT public.unmark_entry_as_opening_balance($1, $2) AS r`, [s.companyId, entryId])
        expect(rows[0].r).toMatchObject({ untagged: true, source_type: 'manual' })

        const after = await stateOf(client, entryId)
        expect(after).toMatchObject({ source_type: 'manual', opening_balance_entry_id: null, opening_balances_set: false })
        expect(after.entry).toEqual(before.entry)
        expect(after.lines).toEqual(before.lines)
      })
    },
  )

  it('takes away one set with "Märk som IB" too, and logs who did it', async () => {
    const entryId = await firstDay(s, CONTRIBUTION, 'opening_balance')
    await getPool().query(
      `INSERT INTO public.audit_log (user_id, company_id, action, table_name, record_id, actor_id, description)
       VALUES ($1, $2, 'UPDATE', 'journal_entries', $3, $1,
               'Re-tagged source_type import -> opening_balance (mark_entry_as_opening_balance RPC)')`,
      [s.userId, s.companyId, entryId],
    )
    await withUserContext(s.userId, async (client) => {
      await client.query(`SELECT public.unmark_entry_as_opening_balance($1, $2)`, [s.companyId, entryId])
      // manual, not import: an import names its batch, and this one has none.
      const { rows } = await client.query(`SELECT source_type FROM public.journal_entries WHERE id = $1`, [entryId])
      expect(rows[0].source_type).toBe('manual')
      const { rows: log } = await client.query(
        `SELECT actor_id, actor_type FROM public.audit_log WHERE record_id = $1 AND description LIKE 'Re-tagged source_type opening_balance -> manual %'`,
        [entryId],
      )
      expect(log).toEqual([{ actor_id: s.userId, actor_type: 'user' }])
    })
  })

  it("leaves a year's real opening balance alone, also one that has fallen behind on an account", async () => {
    const whole = await markedByTheTool(s, WHOLE_IB)
    await expect(unmark(s, whole)).rejects.toThrow('Entry is the opening balance of its fiscal period')

    s = await twoYears()
    const behind = await markedByTheTool(s, [debit('1930', 40000), credit('2081', 40000)])
    await pointYearAt(s, behind)
    await expect(unmark(s, behind)).rejects.toThrow('Entry is the opening balance of its fiscal period')
  })

  it('leaves one the opening balance form wrote alone, over a year before that holds only part of its bookkeeping', async () => {
    const typed = await firstDay(s, [debit('1930', 90000), debit('1220', 10000), credit('2081', 100000)], 'opening_balance')
    await pointYearAt(s, typed)
    expect(await offered(s, typed)).toEqual([])
    await expect(unmark(s, typed)).rejects.toThrow('it cannot be untagged')
  })

  const startImport = (client: Pick<PoolClient, 'query'>) =>
    client.query(
      `INSERT INTO public.sie_imports (company_id, user_id, filename, file_hash, sie_type, status, job_state, job_phase, fiscal_period_id)
       VALUES ($1, $2, '2025.se', md5(gen_random_uuid()::text), 4, 'pending', 'running', 'vouchers', $3)`,
      [s.companyId, s.userId, s.before],
    )

  it('waits for a SIE import that is still writing the years before', async () => {
    const entryId = await markedByTheTool(s, CONTRIBUTION)
    expect(await offered(s, entryId)).not.toEqual([])
    await startImport(getPool())
    expect(await offered(s, entryId)).toEqual([])
    await expect(unmark(s, entryId)).rejects.toThrow('a SIE import is unfinished')
  })

  it('sees an import that starts at the same moment', async () => {
    const entryId = await markedByTheTool(s, CONTRIBUTION)
    const answer = await answerBeside(
      s,
      async (client) => {
        // As start_sie_import_job: the company's import lock, then the job.
        await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('sie-company:' || $1::text, 0))`, [s.companyId])
        await startImport(client)
      },
      `SELECT public.unmark_entry_as_opening_balance($1, $2)`,
      entryId,
    )
    expect(answer).toContain('a SIE import is unfinished')
  })

  it('is logged as support when support does it, from the database only', async () => {
    const entryId = await markedByTheTool(s, CONTRIBUTION)
    const asSupport = `SELECT public.unmark_entry_as_opening_balance($1, $2, 'Anna på supporten')`
    await expect(withUserContext(s.userId, (client) => client.query(asSupport, [s.companyId, entryId]))).rejects.toThrow('unauthorized')

    const client = await getPool().connect()
    try {
      await client.query('BEGIN')
      await client.query(asSupport, [s.companyId, entryId])
      const { rows } = await client.query(
        `SELECT actor_type, actor_label, bool_or(actor_id IS NULL AND description LIKE 'Re-tagged source_type opening_balance -> manual %') AS names_nobody
           FROM public.audit_log
          WHERE company_id = $1 AND table_name = 'journal_entries' AND record_id = $2 AND created_at >= now()
          GROUP BY 1, 2`,
        [s.companyId, entryId],
      )
      expect(rows).toEqual([{ actor_type: 'system', actor_label: 'Support: Anna på supporten', names_nobody: true }])
    } finally {
      await client.query('ROLLBACK')
      client.release()
    }
  })

  it('refuses a verifikat that is not marked, a member who is not owner or admin, and somebody outside the company', async () => {
    const ordinary = await firstDay(s, CONTRIBUTION)
    await expect(unmark(s, ordinary)).rejects.toThrow('tagged as opening balance can be untagged')

    const marked = await markedByTheTool(s, CONTRIBUTION, 2)
    const member = await insertAuthUser()
    await insertCompanyMember({ companyId: s.companyId, userId: member, role: 'member' })
    await expect(unmark(s, marked, member)).rejects.toThrow('Only company owners and admins')
    await expect(unmark(s, marked, await insertAuthUser())).rejects.toThrow('unauthorized')
  })

  it.each([
    ['locked', `UPDATE public.fiscal_periods SET locked_at = now() WHERE id = $1`, /locked fiscal period/],
    ['closed', `UPDATE public.fiscal_periods SET is_closed = true, closed_at = now(), locked_at = now() WHERE id = $1`, /closed fiscal period/],
  ])('refuses in a %s year', async (_name, sql, refusal) => {
    const entryId = await markedByTheTool(s, CONTRIBUTION)
    await getPool().query(sql, [s.year])
    await expect(unmark(s, entryId)).rejects.toThrow(refusal)
  })

  it("refuses behind the company's lock date", async () => {
    const entryId = await markedByTheTool(s, CONTRIBUTION)
    await getPool().query(
      `INSERT INTO public.company_settings (company_id, user_id, bookkeeping_locked_through) VALUES ($1, $2, '2026-01-31')
       ON CONFLICT (company_id) DO UPDATE SET bookkeeping_locked_through = EXCLUDED.bookkeeping_locked_through`,
      [s.companyId, s.userId],
    )
    await expect(unmark(s, entryId)).rejects.toThrow('locked fiscal period')
  })

  it('opens no other way to change the type of a posted verifikat', async () => {
    const entryId = await firstDay(s, CONTRIBUTION, 'opening_balance')
    await expect(getPool().query(`UPDATE public.journal_entries SET source_type = 'manual' WHERE id = $1`, [entryId])).rejects.toThrow('immutable')

    const client = await getPool().connect()
    try {
      for (const change of [`source_type = 'manual', description = 'ändrad'`, `source_type = 'storno'`, `source_type = 'year_end'`]) {
        await client.query('BEGIN')
        await client.query(`SELECT set_config('gnubok.allow_source_type_retag', 'true', true)`)
        await expect(client.query(`UPDATE public.journal_entries SET ${change} WHERE id = $1`, [entryId])).rejects.toThrow('immutable')
        await client.query('ROLLBACK')
      }
    } finally {
      client.release()
    }
  })
})
