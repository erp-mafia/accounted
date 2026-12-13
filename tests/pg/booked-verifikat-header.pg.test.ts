import { randomUUID } from 'node:crypto'
import type { PoolClient } from 'pg'
import { describe, expect, it } from 'vitest'
import { insertAuthUser, insertCompanyMember, seedCompany, setActiveCompany } from '@/tests/pg/fixtures'
import { getPool, runAsServiceRole, withUserContext } from '@/tests/pg/setup'

/**
 * Covers 20261211073500_booked_verifikat_header: what a request to the Data
 * API writes in a verifikat's header. A draft is edited and cancelled, and
 * commit_journal_entry posts it and stamps when it was booked; a booked
 * verifikat gets its note, and is marked reversed by its posted storno with
 * nothing else changing. The server's own functions are covered by their own
 * tests.
 */

const POSTED_BY_THE_SERVER = /commit_journal_entry posts a draft and stamps when it was booked/
const MARKED_BY_ITS_STORNO = /marked reversed by the posted storno that reverses it/
const NOTHING_ELSE = /a booked entry gets its note, or its storno's mark, and nothing else changes/

type Queryable = Pick<PoolClient, 'query'>

/** The two keys the app writes with: a person's session and the server's. */
type RunAs = <T>(userId: string, work: (client: PoolClient) => Promise<T>) => Promise<T>
const REQUESTS: Array<[string, RunAs]> = [
  ['in a person\'s session', withUserContext],
  ['with the server\'s key', (_userId, work) => runAsServiceRole(work)],
]

interface Books {
  companyId: string
  userId: string
  fiscalPeriodId: string
}

async function seedBooks(): Promise<Books> {
  const books = await seedCompany()
  await setActiveCompany(books.userId, books.companyId)
  return books
}

async function person(books: Books, role: 'admin' | 'member' | 'viewer' | 'invoicer'): Promise<string> {
  const userId = await insertAuthUser()
  await insertCompanyMember({ companyId: books.companyId, userId, role })
  await setActiveCompany(userId, books.companyId)
  return userId
}

/** A draft with its lines; `reverses` makes it the storno of that verifikat. */
async function insertDraft(books: Books, reverses: string | null = null, id = randomUUID()): Promise<string> {
  await getPool().query(
    `INSERT INTO public.journal_entries
       (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date, description, source_type, reverses_id)
     VALUES ($1, $2, $3, $4, 0, 'A', '2026-06-01', 'Testverifikat', $5, $6)`,
    [id, books.userId, books.companyId, books.fiscalPeriodId, reverses ? 'storno' : 'manual', reverses],
  )
  await getPool().query(
    `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
     VALUES ($1, $2, 1000, 0), ($1, $3, 0, 1000)`,
    reverses ? [id, '3001', '1930'] : [id, '1930', '3001'],
  )
  return id
}

/** A booked verifikat, numbered by commit_journal_entry. */
async function book(books: Books, reverses: string | null = null, id = randomUUID()): Promise<string> {
  await insertDraft(books, reverses, id)
  await getPool().query(`SELECT public.commit_journal_entry($1, $2)`, [books.companyId, id])
  return id
}

/** The storno's mark, as reverseEntry and correctEntry write it. */
const mark = (client: Queryable, entryId: string, stornoId: string | null) =>
  client.query(
    `UPDATE public.journal_entries SET status = 'reversed', reversed_by_id = $2 WHERE id = $1 AND status = 'posted'`,
    [entryId, stornoId],
  )

async function header(entryId: string) {
  const { rows } = await getPool().query(
    `SELECT status, voucher_series, voucher_number, reversed_by_id, committed_at FROM public.journal_entries WHERE id = $1`,
    [entryId],
  )
  return rows[0]
}

describe('a booked verifikat is marked reversed by its storno', () => {
  it.each(['owner', 'admin', 'member'] as const)('in the %s\'s own session', async (role) => {
    const books = await seedBooks()
    const entryId = await book(books)
    const userId = role === 'owner' ? books.userId : await person(books, role)

    const marked = await withUserContext(userId, async (client) => {
      // The whole storno in one session: the draft, its lines, its number.
      const stornoId = randomUUID()
      await client.query(
        `INSERT INTO public.journal_entries
           (id, user_id, company_id, fiscal_period_id, voucher_number, voucher_series, entry_date, description, source_type, reverses_id, status)
         VALUES ($1, $2, $3, $4, 0, 'A', '2026-06-01', 'Makulering: Testverifikat', 'storno', $5, 'draft')`,
        [stornoId, userId, books.companyId, books.fiscalPeriodId, entryId],
      )
      await client.query(
        `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
         VALUES ($1, '3001', 1000, 0), ($1, '1930', 0, 1000)`,
        [stornoId],
      )
      await client.query(`SELECT public.commit_journal_entry($1, $2)`, [books.companyId, stornoId])
      return (await mark(client, entryId, stornoId)).rowCount
    })
    expect(marked).toBe(1)
  })

  it('by the service role', async () => {
    const books = await seedBooks()
    const entryId = await book(books)
    const stornoId = await book(books, entryId)
    await runAsServiceRole((client) => mark(client, entryId, stornoId))
    expect(await header(entryId)).toMatchObject({ status: 'reversed', voucher_series: 'A', reversed_by_id: stornoId })
  })

  it('and behind the lock date too', async () => {
    const books = await seedBooks()
    const entryId = await book(books)
    const stornoId = await book(books, entryId)
    await getPool().query(
      `INSERT INTO public.company_settings (user_id, company_id, bookkeeping_locked_through) VALUES ($1, $2, '2026-12-31')
       ON CONFLICT (company_id) DO UPDATE SET bookkeeping_locked_through = EXCLUDED.bookkeeping_locked_through`,
      [books.userId, books.companyId],
    )
    await withUserContext(books.userId, async (client) => {
      await client.query('SAVEPOINT attempt')
      await expect(mark(client, entryId, null)).rejects.toThrow(MARKED_BY_ITS_STORNO)
      await client.query('ROLLBACK TO SAVEPOINT attempt')
      expect((await mark(client, entryId, stornoId)).rowCount).toBe(1)
    })
  })

  describe('and by nothing else', () => {
    const NOT_ITS_STORNO: Array<[string, (books: Books, entryId: string) => Promise<string | null>]> = [
      ['no verifikat', async () => null],
      ['a verifikat that reverses none', (books) => book(books)],
      ['the storno of another verifikat', async (books) => book(books, await book(books))],
      ['a verifikat of another company', async (_books, entryId) => book(await seedBooks(), entryId)],
      ['its storno while that is a draft', (books, entryId) => insertDraft(books, entryId)],
      [
        'its cancelled storno',
        async (books, entryId) => {
          const stornoId = await insertDraft(books, entryId)
          await getPool().query(`UPDATE public.journal_entries SET status = 'cancelled' WHERE id = $1`, [stornoId])
          return stornoId
        },
      ],
    ]

    it.each(NOT_ITS_STORNO)('%s', async (_name, other) => {
      const books = await seedBooks()
      const entryId = await book(books)
      const otherId = await other(books, entryId)

      await expect(withUserContext(books.userId, (client) => mark(client, entryId, otherId))).rejects.toThrow(MARKED_BY_ITS_STORNO)
      await expect(runAsServiceRole((client) => mark(client, entryId, otherId))).rejects.toThrow(MARKED_BY_ITS_STORNO)
      expect(await header(entryId)).toMatchObject({ status: 'posted', reversed_by_id: null })
    })

    it('not itself', async () => {
      const books = await seedBooks()
      const id = randomUUID()
      await book(books, id, id)
      await expect(withUserContext(books.userId, (client) => mark(client, id, id))).rejects.toThrow(MARKED_BY_ITS_STORNO)
    })

    it('not a storno that is being cancelled at the same moment', async () => {
      const books = await seedBooks()
      const entryId = await book(books)
      const stornoId = await book(books, entryId)

      const cancelling = await getPool().connect()
      try {
        await cancelling.query('BEGIN')
        await cancelling.query(`SELECT public.cancel_orphaned_entry($1, $2, $3)`, [books.companyId, stornoId, books.userId])

        const marking = withUserContext(books.userId, (client) => mark(client, entryId, stornoId))
        const outcome = marking.then(() => 'marked', (error: Error) => error.message)
        const waiting = new Promise((resolve) => setTimeout(() => resolve('waiting'), 300))
        expect(await Promise.race([outcome, waiting])).toBe('waiting')

        await cancelling.query('COMMIT')
        expect(await outcome).toMatch(MARKED_BY_ITS_STORNO)
      } finally {
        await cancelling.query('ROLLBACK').catch(() => {})
        cancelling.release()
      }
    })
  })

  it.each(REQUESTS)('and nothing else in its header changes with the mark, %s', async (_name, runAs) => {
    const books = await seedBooks()
    const elsewhere = await seedBooks()
    const entryId = await book(books)
    const stornoId = await book(books, entryId)
    const colleagueId = await person(books, 'member')

    // Values the columns' own constraints take, so a refusal is the rule's.
    const value: Record<string, string> = {
      user_id: `'${colleagueId}'`,
      company_id: `'${elsewhere.companyId}'`,
      reverses_id: `'${stornoId}'`,
      correction_of_id: `'${stornoId}'`,
      source_type: `'year_end'`,
      created_via: `'system'`,
      commit_method: `'legacy'`,
      committed_actor_type: `'cron'`,
    }
    const valueOfType: Record<string, (column: string) => string> = {
      uuid: () => 'gen_random_uuid()',
      text: (column) => `coalesce(${column}, '') || 'x'`,
      integer: (column) => `coalesce(${column}, 0) + 1`,
      date: (column) => `${column} + 1`,
      'timestamp with time zone': (column) => `coalesce(${column}, now()) - interval '1 year'`,
      jsonb: () => `'[{"x": 1}]'::jsonb`,
      ARRAY: () => `ARRAY['x']`,
    }
    // The rule's refusal, or that of a trigger which runs before it.
    const refused = new RegExp(
      [
        NOTHING_ELSE.source,
        'Cannot modify fields of a posted entry during reversal',
        'BANK_BOOKING_CONTEXT_IMMUTABLE',
        'SIE entry provenance is immutable',
        'no write access to company',
      ].join('|'),
    )

    // Every column the table has, so one added later is covered.
    const { rows: columns } = await getPool().query<{ column_name: string; data_type: string }>(
      `SELECT column_name, data_type FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'journal_entries'
          AND column_name NOT IN ('status', 'reversed_by_id', 'updated_at')`,
    )
    expect(columns.map((c) => c.column_name)).toEqual(expect.arrayContaining(['voucher_series', 'committed_at', 'created_at', 'user_id']))

    const otherwise = await runAs(books.userId, async (client) => {
      const outcomes: Array<[column: string, outcome: string]> = []
      for (const { column_name, data_type } of columns) {
        await client.query('SAVEPOINT attempt')
        const outcome = await client
          .query(
            `UPDATE public.journal_entries
                SET status = 'reversed', reversed_by_id = $2, ${column_name} = ${value[column_name] ?? valueOfType[data_type]!(column_name)}
              WHERE id = $1`,
            [entryId, stornoId],
          )
          .then(
            () => 'written',
            (error: Error) => error.message,
          )
        if (!refused.test(outcome)) outcomes.push([column_name, outcome])
        await client.query('ROLLBACK TO SAVEPOINT attempt')
      }
      expect((await mark(client, entryId, stornoId)).rowCount).toBe(1)
      return outcomes
    })
    expect(otherwise).toEqual([])
  })

  it.each(REQUESTS)('and nothing else, whatever ran before it in the transaction, %s', async (_name, runAs) => {
    const books = await seedBooks()
    const [entryId, reversedId] = [await book(books), await book(books)]
    await mark(getPool(), reversedId, await book(books, reversedId))

    await runAs(books.userId, async (client) => {
      for (const flag of ['allow_delete', 'allow_posted_cancel', 'allow_source_type_retag', 'allow_metadata_rattelse']) {
        await client.query(`SELECT set_config('gnubok.' || $1, 'true', true)`, [flag])
      }
      for (const [id, change] of [
        [reversedId, `status = 'posted'`],
        [entryId, `status = 'cancelled'`],
        [entryId, `source_type = 'opening_balance'`],
        [entryId, `entry_date = '2026-07-01'`],
      ]) {
        await client.query('SAVEPOINT attempt')
        await expect(client.query(`UPDATE public.journal_entries SET ${change} WHERE id = $1`, [id])).rejects.toThrow(NOTHING_ELSE)
        await client.query('ROLLBACK TO SAVEPOINT attempt')
      }
    })
  })

  it('and its note can be written before and after', async () => {
    const books = await seedBooks()
    const entryId = await book(books)
    const stornoId = await book(books, entryId)
    await withUserContext(books.userId, async (client) => {
      const note = (text: string) => client.query(`UPDATE public.journal_entries SET notes = $2 WHERE id = $1`, [entryId, text])
      expect((await note('Före')).rowCount).toBe(1)
      await mark(client, entryId, stornoId)
      expect((await note('Efter')).rowCount).toBe(1)
    })
  })

  it.each(['viewer', 'invoicer'] as const)('the %s writes nothing in it', async (role) => {
    const books = await seedBooks()
    const entryId = await book(books)
    const stornoId = await book(books, entryId)
    const userId = await person(books, role)
    await withUserContext(userId, async (client) => {
      expect((await mark(client, entryId, stornoId)).rowCount).toBe(0)
      expect((await client.query(`UPDATE public.journal_entries SET notes = 'x' WHERE id = $1`, [entryId])).rowCount).toBe(0)
    })
  })
})

describe('a draft is posted by commit_journal_entry', () => {
  it('and by nothing else in the person\'s session', async () => {
    const books = await seedBooks()
    const draftId = await insertDraft(books)
    const { rows } = await getPool().query<{ n: number }>(`SELECT public.next_voucher_number($1, $2, 'A') AS n`, [
      books.companyId,
      books.fiscalPeriodId,
    ])
    await expect(
      withUserContext(books.userId, (client) =>
        client.query(`UPDATE public.journal_entries SET status = 'posted', voucher_number = $2 WHERE id = $1`, [draftId, rows[0]!.n]),
      ),
    ).rejects.toThrow(POSTED_BY_THE_SERVER)
    expect(await header(draftId)).toMatchObject({ status: 'draft', voucher_number: 0 })
  })

  it('which stamps when it was booked', async () => {
    const books = await seedBooks()
    const draftId = await insertDraft(books)
    await expect(
      withUserContext(books.userId, (client) =>
        client.query(`UPDATE public.journal_entries SET committed_at = '2026-06-01' WHERE id = $1`, [draftId]),
      ),
    ).rejects.toThrow(POSTED_BY_THE_SERVER)

    // Posted through the server's key, as the API and the agents post it.
    const before = Date.now()
    await runAsServiceRole((client) => client.query(`SELECT public.commit_journal_entry($1, $2)`, [books.companyId, draftId]))
    const booked = await header(draftId)
    expect(booked.status).toBe('posted')
    expect(booked.committed_at.getTime()).toBeGreaterThan(before - 60_000)
  })

  it('after it was edited in the person\'s session as before', async () => {
    const books = await seedBooks()
    const draftId = await insertDraft(books)
    const posted = await withUserContext(books.userId, async (client) => {
      // The columns updateDraftEntry writes.
      await client.query(
        `UPDATE public.journal_entries
            SET fiscal_period_id = $2, entry_date = '2026-07-01', description = 'Ny text', voucher_series = 'B', notes = 'En not'
          WHERE id = $1`,
        [draftId, books.fiscalPeriodId],
      )
      await client.query(`SELECT public.commit_journal_entry($1, $2)`, [books.companyId, draftId])
      const { rows } = await client.query(
        `SELECT status, voucher_series, voucher_number, description, notes FROM public.journal_entries WHERE id = $1`,
        [draftId],
      )
      return rows[0]
    })
    expect(posted).toEqual({ status: 'posted', voucher_series: 'B', voucher_number: 1, description: 'Ny text', notes: 'En not' })
  })

  it('or cancelled in the person\'s session as before', async () => {
    const books = await seedBooks()
    const draftId = await insertDraft(books)
    await withUserContext(books.userId, async (client) => {
      const cancelled = await client.query(`UPDATE public.journal_entries SET status = 'cancelled' WHERE id = $1 AND status = 'draft'`, [draftId])
      expect(cancelled.rowCount).toBe(1)
    })
  })
})
