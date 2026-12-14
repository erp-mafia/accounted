import { randomUUID } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getPool, withUserContext } from './setup'
import { insertAuthUser, insertCompanyMember, seedCompany, setActiveCompany } from './fixtures'

// pg-real coverage for 20261214123113_income_tax_return_submissions: each
// INK2 or INK3 put in the company's eget utrymme at Skatteverket is a row its
// members read and a writer of the active company records as themselves.
// Nobody changes or removes one through a session, a viewer records none, and
// a row names a räkenskapsår of its own company only.

const SHA = 'a'.repeat(64)

function insertSql(columns: { companyId: string; fiscalPeriodId: string; userId: string; outcome?: string }) {
  return {
    sql: `INSERT INTO public.income_tax_return_submissions
            (company_id, fiscal_period_id, form, ra_tom, taxonomy_version, environment, outcome, xbrl_sha256, user_id)
          VALUES ($1, $2, 'INK2', '2025-12-31', '2024-09-12', 'test', $3, $4, $5)
          RETURNING id`,
    params: [columns.companyId, columns.fiscalPeriodId, columns.outcome ?? 'saved', SHA, columns.userId],
  }
}

async function insertAsService(columns: Parameters<typeof insertSql>[0]): Promise<string> {
  const { sql, params } = insertSql(columns)
  const { rows } = await getPool().query<{ id: string }>(sql, params)
  return rows[0].id
}

/** Run one statement as the user, expecting it to fail, without aborting the transaction. */
async function expectRefused(client: PoolClient, sql: string, params: unknown[]): Promise<string> {
  await client.query('SAVEPOINT refused')
  try {
    await client.query(sql, params)
  } catch (err) {
    await client.query('ROLLBACK TO SAVEPOINT refused')
    return (err as Error).message
  }
  await client.query('ROLLBACK TO SAVEPOINT refused')
  throw new Error(`expected the statement to be refused: ${sql}`)
}

describe('income_tax_return_submissions', () => {
  it("members read their company's attempts, an outsider reads none", async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    const outsider = await insertAuthUser()
    const id = await insertAsService({ companyId, fiscalPeriodId, userId })

    const own = await withUserContext(userId, (client) =>
      client.query('SELECT id FROM public.income_tax_return_submissions WHERE company_id = $1', [companyId]),
    )
    expect(own.rows.map((row) => row.id)).toEqual([id])

    const theirs = await withUserContext(outsider, (client) =>
      client.query('SELECT id FROM public.income_tax_return_submissions WHERE company_id = $1', [companyId]),
    )
    expect(theirs.rowCount).toBe(0)
  })

  it('a writer records an attempt for the active company, as themselves only', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    await setActiveCompany(userId, companyId)

    const recorded = await withUserContext(userId, async (client) => {
      const { sql, params } = insertSql({ companyId, fiscalPeriodId, userId })
      const ok = await client.query<{ id: string }>(sql, params)
      const asSomeoneElse = insertSql({ companyId, fiscalPeriodId, userId: randomUUID() })
      const refused = await expectRefused(client, asSomeoneElse.sql, asSomeoneElse.params)
      return { id: ok.rows[0]?.id, refused }
    })

    expect(recorded.id).toBeTruthy()
    expect(recorded.refused).toMatch(/row-level security/)
  })

  it('a viewer records nothing', async () => {
    const { companyId, fiscalPeriodId } = await seedCompany()
    const viewer = await insertAuthUser()
    await insertCompanyMember({ companyId, userId: viewer, role: 'viewer' })
    await setActiveCompany(viewer, companyId)

    const refused = await withUserContext(viewer, (client) => {
      const { sql, params } = insertSql({ companyId, fiscalPeriodId, userId: viewer })
      return expectRefused(client, sql, params)
    })

    expect(refused).toMatch(/row-level security/)
  })

  it('nobody changes or removes an attempt through a session', async () => {
    const { userId, companyId, fiscalPeriodId } = await seedCompany()
    await setActiveCompany(userId, companyId)
    const id = await insertAsService({ companyId, fiscalPeriodId, userId })

    const { updateRefused, deleteRefused } = await withUserContext(userId, async (client) => ({
      updateRefused: await expectRefused(
        client,
        `UPDATE public.income_tax_return_submissions SET outcome = 'refused' WHERE id = $1`,
        [id],
      ),
      deleteRefused: await expectRefused(client, 'DELETE FROM public.income_tax_return_submissions WHERE id = $1', [id]),
    }))

    expect(updateRefused).toMatch(/permission denied/)
    expect(deleteRefused).toMatch(/permission denied/)
    const { rows } = await getPool().query('SELECT outcome FROM public.income_tax_return_submissions WHERE id = $1', [id])
    expect(rows[0].outcome).toBe('saved')
  })

  it("names a räkenskapsår of its own company only, and refuses what the table's checks refuse", async () => {
    const own = await seedCompany()
    const other = await seedCompany()

    await expect(
      insertAsService({ companyId: own.companyId, fiscalPeriodId: other.fiscalPeriodId, userId: own.userId }),
    ).rejects.toThrow(/income_tax_return_submissions_fiscal_period_id_fkey/)
    await expect(
      insertAsService({ companyId: own.companyId, fiscalPeriodId: own.fiscalPeriodId, userId: own.userId, outcome: 'filed' }),
    ).rejects.toThrow(/check constraint/)
    await expect(
      getPool().query(
        `INSERT INTO public.income_tax_return_submissions
           (company_id, fiscal_period_id, form, ra_tom, taxonomy_version, environment, outcome, signing_url, xbrl_sha256, user_id)
         VALUES ($1, $2, 'INK2', '2025-12-31', '2024-09-12', 'test', 'saved', 'javascript:alert(1)', $3, $4)`,
        [own.companyId, own.fiscalPeriodId, SHA, own.userId],
      ),
    ).rejects.toThrow(/check constraint/)
  })
})
