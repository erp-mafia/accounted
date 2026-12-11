import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getClient, getPool, withUserContext } from './setup'
import {
  insertAuthUser,
  insertCompany,
  insertCompanyMember,
  insertDraftJournalEntry,
  insertFiscalPeriod,
  setActiveCompany,
} from './fixtures'

// pg-real coverage for 20261211060410_fiscal_period_own_company_keys and
// 20261211060420_validate_fiscal_period_own_company_keys: a verifikat belongs
// to a räkenskapsår of its own company, every other row that names one does
// too, and a year that is removed takes the same rows along as before.

/** A company's books: 2027, a year with nothing in it yet, and a verifikat and an asset from 2026. */
interface Books {
  userId: string
  companyId: string
  yearId: string
  entryId: string
  assetId: string
}

type Row = Record<string, unknown>

interface Table {
  /** One row of the table's, without its company and its year. */
  row: (own: Books) => Row
  /**
   * What becomes of the row when its year is removed: the row goes along, it
   * stays without a year, or the year stays. Not told where a guard of the
   * table's own answers before the key.
   */
  removed?: 'row goes' | 'row stays' | 'year stays'
}

/**
 * The tables whose key is what answers. Seven more name a year and have a
 * trigger of their own that answers first (annual_report_profiles, _versions
 * and _validation_runs, arsredovisning_signature_requests and _submissions,
 * fiscal_period_tax_adjustments, k3_transitions): the last case has their keys.
 */
const TABLES: Record<string, Table> = {
  journal_entries: {
    row: (own) => ({
      user_id: own.userId,
      voucher_number: 0,
      entry_date: '2027-03-01',
      description: 'Kontorsmaterial',
      source_type: 'manual',
    }),
    removed: 'year stays',
  },
  sie_imports: {
    row: (own) => ({
      user_id: own.userId,
      filename: 'bokforing.se',
      file_hash: randomUUID(),
      sie_type: 4,
      status: 'completed',
    }),
    removed: 'row stays',
  },
  voucher_sequences: { row: (own) => ({ user_id: own.userId, voucher_series: 'Q' }), removed: 'row goes' },
  fiscal_periods: {
    row: (own) => ({ user_id: own.userId, name: '2028', period_start: '2028-01-01', period_end: '2028-12-31' }),
    removed: 'year stays',
  },
  voucher_gap_explanations: {
    row: (own) => ({ user_id: own.userId, gap_start: 4, gap_end: 4, explanation: 'Makulerat utkast' }),
    removed: 'row goes',
  },
  depreciation_schedules: {
    row: (own) => ({ user_id: own.userId, asset_id: own.assetId, planned_depreciation: 1000 }),
    removed: 'year stays',
  },
  arsredovisning_narratives: { row: () => ({}), removed: 'row goes' },
  bokslut_checklist_items: {
    row: (own) => ({ item_key: 'bank', state: 'open', updated_by: own.userId }),
    removed: 'row goes',
  },
  kontantmetod_cutoff_entries: {
    row: (own) => ({ kind: 'receivable', journal_entry_id: own.entryId }),
    removed: 'row goes',
  },
  forenklat_arsbokslut_inputs: { row: (own) => ({ updated_by: own.userId }), removed: 'row goes' },
  finance_lease_postings: { row: () => ({}), removed: 'row goes' },
  inventory_counts: {
    row: (own) => ({ user_id: own.userId, balance_date: '2027-12-31', count_date: '2027-12-31' }),
    removed: 'row goes',
  },
  corporate_meetings: {
    row: () => ({ kind: 'arsstamma', organ: 'bolagsstamma', meeting_date: '2028-05-10' }),
    removed: 'row stays',
  },
  asset_value_adjustments: {
    row: (own) => ({
      user_id: own.userId,
      asset_id: own.assetId,
      kind: 'impairment',
      adjustment_date: '2027-12-31',
      amount: 100,
      reason: 'Skadad',
      expense_account: '7730',
      accumulated_account: '1228',
      journal_entry_id: own.entryId,
    }),
    removed: 'year stays',
  },
  deferred_tax_assessments: { row: () => ({}), removed: 'row goes' },
  deferred_tax_items: {
    row: (own) => ({
      journal_entry_id: own.entryId,
      kind: 'manual',
      label: 'Byggnad',
      carrying_amount: 0,
      tax_value: 0,
      temporary_difference: 0,
      tax_rate: 0.206,
      deferred_tax: 0,
    }),
  },
  contract_revenue_bookings: {
    row: (own) => ({
      journal_entry_id: own.entryId,
      balansdag: '2027-12-31',
      method: 'successiv',
      revenue_account: '3001',
      accounts: '{}',
      contracts: '[]',
      positions: '[]',
      targets: '{}',
      held_before: '{}',
    }),
  },
  annual_report_step_approvals: { row: () => ({ step_key: 'company', fingerprint: 'abc' }), removed: 'row goes' },
}

/** The column that names the year: in a year's own row, the one before it. */
const yearColumn = (table: string) => (table === 'fiscal_periods' ? 'previous_period_id' : 'fiscal_period_id')

const keyName = (table: string) => `${table}_${yearColumn(table)}_fkey`

const refused = (table: string) => ({ code: '23503', constraint: keyName(table) })

/** A row of `own`'s that names `yearId`. */
const rowIn = (table: string, own: Books, yearId: string): Row => ({
  ...TABLES[table].row(own),
  company_id: own.companyId,
  [yearColumn(table)]: yearId,
})

async function seedBooks(userId: string): Promise<Books> {
  const companyId = await insertCompany({ createdBy: userId })
  await insertCompanyMember({ companyId, userId })
  const earlierYearId = await insertFiscalPeriod({ userId, companyId })
  const yearId = await insertFiscalPeriod({
    userId,
    companyId,
    name: '2027',
    periodStart: '2027-01-01',
    periodEnd: '2027-12-31',
  })
  const entryId = await insertDraftJournalEntry({ userId, companyId, fiscalPeriodId: earlierYearId })
  const assetId = randomUUID()
  await getPool().query(
    `INSERT INTO public.assets
       (id, user_id, company_id, name, category, acquisition_date, acquisition_cost, useful_life_months,
        bas_asset_account, bas_accumulated_account, bas_expense_account)
     VALUES ($1, $2, $3, 'Svarv', 'equipment', '2026-01-01', 60000, 60, '1220', '1229', '7832')`,
    [assetId, userId, companyId],
  )
  return { userId, companyId, yearId, entryId, assetId }
}

async function insertRow(client: PoolClient, table: string, row: Row): Promise<void> {
  const columns = Object.keys(row)
  await client.query(
    `INSERT INTO public.${table} (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})`,
    Object.values(row),
  )
}

/** Runs `fn` on the server's own connection, outside RLS, and rolls it back. */
async function rolledBack<T>(fn: (client: PoolClient) => Promise<T>): Promise<T> {
  const client = await getClient()
  try {
    await client.query('BEGIN')
    return await fn(client)
  } finally {
    await client.query('ROLLBACK').catch(() => {})
    client.release()
  }
}

// One person's two companies.
let first: Books
let second: Books

beforeAll(async () => {
  const userId = await insertAuthUser()
  first = await seedBooks(userId)
  second = await seedBooks(userId)
})

describe('a verifikat belongs to a räkenskapsår of its own company (pg)', () => {
  /** One of `own`'s verifikat, saved as a draft in `yearId` in the person's own session, and what `then` does with it. */
  async function draftIn<T>(own: Books, yearId: string, then: (client: PoolClient, id: string) => Promise<T>) {
    await setActiveCompany(own.userId, own.companyId)
    return withUserContext(own.userId, async (client) => {
      const id = randomUUID()
      await insertRow(client, 'journal_entries', { id, ...rowIn('journal_entries', own, yearId) })
      return then(client, id)
    })
  }

  /** The same verifikat, posted, and how it stands then. */
  const postIn = (own: Books, yearId: string) =>
    draftIn(own, yearId, async (client, id) => {
      await client.query(
        `INSERT INTO public.journal_entry_lines (journal_entry_id, account_number, debit_amount, credit_amount)
         VALUES ($1, '6110', 100, 0), ($1, '1930', 0, 100)`,
        [id],
      )
      await client.query(`SELECT public.commit_journal_entry($1, $2)`, [own.companyId, id])
      const { rows } = await client.query<Row>(
        `SELECT status, voucher_number, company_id, fiscal_period_id FROM public.journal_entries WHERE id = $1`,
        [id],
      )
      return rows[0]
    })

  it('and is posted there, in each company', async () => {
    for (const own of [first, second]) {
      await expect(postIn(own, own.yearId)).resolves.toEqual({
        status: 'posted',
        voucher_number: 1,
        company_id: own.companyId,
        fiscal_period_id: own.yearId,
      })
    }
  })

  it('and to no other', async () => {
    for (const [own, other] of [
      [first, second],
      [second, first],
    ]) {
      await expect(postIn(own, other.yearId)).rejects.toMatchObject(refused('journal_entries'))
    }
  })

  it('also when the draft is changed', async () => {
    await expect(
      draftIn(first, first.yearId, (client, id) =>
        client.query(`UPDATE public.journal_entries SET fiscal_period_id = $1 WHERE id = $2`, [second.yearId, id]),
      ),
    ).rejects.toMatchObject(refused('journal_entries'))
  })
})

describe('a row that names a räkenskapsår (pg)', () => {
  it.each(Object.keys(TABLES))("%s: names its own company's", async (table) => {
    await expect(
      rolledBack((client) => insertRow(client, table, rowIn(table, first, first.yearId))),
    ).resolves.toBeUndefined()
    await expect(
      rolledBack((client) => insertRow(client, table, rowIn(table, first, second.yearId))),
    ).rejects.toMatchObject(refused(table))
  })

  it.each(Object.entries(TABLES).flatMap(([table, { removed }]) => (removed ? [[table, removed]] : [])))(
    '%s: when the year is removed, the %s',
    async (table, removed) => {
      const left = rolledBack(async (client) => {
        await insertRow(client, table, rowIn(table, first, first.yearId))
        await client.query(`DELETE FROM public.fiscal_periods WHERE id = $1`, [first.yearId])
        const { rows } = await client.query<Row>(
          `SELECT ${yearColumn(table)} AS year_id FROM public.${table} WHERE company_id = $1`,
          [first.companyId],
        )
        return rows
      })
      if (removed === 'year stays') await expect(left).rejects.toMatchObject({ constraint: keyName(table) })
      else await expect(left).resolves.toEqual(removed === 'row goes' ? [] : [{ year_id: null }])
    },
  )
})

describe('every key to a räkenskapsår (pg)', () => {
  it('holds the company of the row that names it, and is validated', async () => {
    const { rows } = await getPool().query<{ key: string; holds_company: boolean; validated: boolean }>(
      `SELECT fk.conname AS key,
              coalesce(own.attnum = ANY (fk.conkey), false) AS holds_company,
              fk.convalidated AS validated
         FROM pg_constraint fk
         LEFT JOIN pg_attribute own ON own.attrelid = fk.conrelid AND own.attname = 'company_id' AND NOT own.attisdropped
        WHERE fk.contype = 'f' AND fk.confrelid = 'public.fiscal_periods'::regclass
        ORDER BY 1`,
    )
    const keys = rows.map((row) => row.key)
    for (const table of Object.keys(TABLES)) expect(keys).toContain(keyName(table))
    // A new table's: FOREIGN KEY (fiscal_period_id, company_id) REFERENCES public.fiscal_periods (id, company_id).
    expect(rows.filter((row) => !row.holds_company || !row.validated)).toEqual([])
  })
})
