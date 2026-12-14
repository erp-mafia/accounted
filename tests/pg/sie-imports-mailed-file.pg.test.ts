import { randomUUID } from 'node:crypto'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import type { PoolClient } from 'pg'
import { getPool } from './setup'

/**
 * Covers 20261214000500_sie_imports_mailed_file: the import of an SIE file
 * mailed to the inbox address is marked as such (sie_imports.mailed_file,
 * taken at insert from the job's sealed input and never changed after), and
 * imported_entries says which imported verifikat such an import wrote, so a
 * reader of the previous system's books can leave them out.
 *
 * The jobs start through start_sie_import_job as service_role, the way
 * submitSIEJob starts them, inside one transaction that rolls back.
 */
let client: PoolClient
let actor: string

beforeAll(async () => {
  client = await getPool().connect()
  await client.query('BEGIN')
})
afterAll(async () => {
  if (client) {
    await client.query('ROLLBACK')
    client.release()
  }
})
beforeEach(async () => {
  await client.query('SAVEPOINT scenario')
  actor = randomUUID()
  await client.query(
    `INSERT INTO auth.users(id,email,instance_id) VALUES($1,$2,'00000000-0000-0000-0000-000000000000')`,
    [actor, `sie-mailed-${actor}@test.invalid`],
  )
})
afterEach(async () => {
  await client.query('RESET ROLE')
  await client.query('ROLLBACK TO SAVEPOINT scenario')
})

interface Year {
  company: string
  period: string
  accounts: string[]
}

/** A company of its own with a 2026 fiscal year and two accounts: one job per company. */
async function companyWithYear(): Promise<Year> {
  const [company, period] = [randomUUID(), randomUUID()]
  await client.query(
    `INSERT INTO companies(id,name,entity_type,created_by) VALUES($1,'Synthetic Mail AB','aktiebolag',$2)`,
    [company, actor],
  )
  await client.query(`INSERT INTO company_members(company_id,user_id,role) VALUES($1,$2,'owner')`, [company, actor])
  await client.query(
    `INSERT INTO fiscal_periods(id,company_id,user_id,name,period_start,period_end) VALUES($1,$2,$3,'2026','2026-01-01','2026-12-31')`,
    [period, company, actor],
  )
  const accounts = [randomUUID(), randomUUID()]
  for (const [i, number] of ['1930', '3001'].entries()) {
    await client.query(
      `INSERT INTO chart_of_accounts(id,company_id,user_id,account_number,account_name,account_type,account_class,normal_balance)
       VALUES($1,$2,$3,$4,'Synthetic account',$5,$6,$7)`,
      [accounts[i], company, actor, number, i ? 'revenue' : 'asset', i ? 3 : 1, i ? 'credit' : 'debit'],
    )
  }
  return { company, period, accounts }
}

/** Start a job as submitSIEJob does; `mailed` seals input.mailedFile as a file that came by mail does. */
async function startJob(year: Year, mailed: boolean): Promise<string> {
  const input = {
    filename: 'kassa.si',
    options: {},
    mappings: [],
    fiscalYear: { start: '2026-01-01', end: '2026-12-31' },
    ...(mailed ? { mailedFile: true } : {}),
  }
  await client.query(`SELECT set_config('request.jwt.claims','{"role":"service_role"}',true)`)
  await client.query(`SELECT set_config('request.jwt.claim.role','service_role',true)`)
  await client.query('SET LOCAL ROLE service_role')
  const started = await client.query(`SELECT j.* FROM start_sie_import_job($1,$2,$3,'kassa.si',$4,$5) j`, [
    year.company, actor, year.period, randomUUID().replace(/-/g, '').padEnd(64, '0'),
    JSON.stringify({ input, file_storage_path: 'kassa.si' }),
  ])
  await client.query('RESET ROLE')
  return started.rows[0].id
}

async function mailedFileOf(job: string): Promise<boolean> {
  const { rows } = await client.query('SELECT mailed_file FROM sie_imports WHERE id = $1', [job])
  return rows[0].mailed_file
}

/**
 * One posted imported verifikat of `job`, as a completed import leaves it: the
 * year's hold released (complete_sie_import_job does), and written past the
 * provenance guard, which lets only the import engine (not a client role)
 * write a batch's verifikat.
 */
async function importedVoucher(year: Year, job: string, number: number): Promise<string> {
  await client.query('UPDATE fiscal_periods SET import_hold = NULL WHERE id = $1 AND import_hold = $2', [year.period, job])
  const id = randomUUID()
  await client.query(
    `INSERT INTO journal_entries (id,user_id,company_id,fiscal_period_id,voucher_number,voucher_series,entry_date,description,
       source_type,source_voucher_series,source_voucher_number,status,import_batch_id,source_ordinal,source_content_hash)
     VALUES ($1,$2,$3,$4,$5,'K','2026-03-01','Dagskassa','import','K',$5,'draft',$6,$5,$7)`,
    [id, actor, year.company, year.period, number, job, 'c'.repeat(64)],
  )
  for (const [i, [account, debit, credit]] of [[0, 100, 0], [1, 0, 100]].entries()) {
    await client.query(
      `INSERT INTO journal_entry_lines (journal_entry_id,account_number,account_id,debit_amount,credit_amount,currency,sort_order,dimensions)
       VALUES ($1,$2,$3,$4,$5,'SEK',$6,'{}'::jsonb)`,
      [id, account ? '3001' : '1930', year.accounts[account], debit, credit, i],
    )
  }
  await client.query(`UPDATE journal_entries SET status = 'posted' WHERE id = $1`, [id])
  return id
}

describe('the import of a mailed SIE file is marked, and its verifikat are told apart (pg-real)', () => {
  it('marks a job whose sealed input says the file came by mail, and no other', async () => {
    const mailed = await startJob(await companyWithYear(), true)
    const uploaded = await startJob(await companyWithYear(), false)

    expect(await mailedFileOf(mailed)).toBe(true)
    expect(await mailedFileOf(uploaded)).toBe(false)
  })

  it('keeps the mark as it was set at insert: an update of the column changes nothing', async () => {
    const mailed = await startJob(await companyWithYear(), true)
    const uploaded = await startJob(await companyWithYear(), false)

    await client.query('UPDATE sie_imports SET mailed_file = false WHERE id = $1', [mailed])
    await client.query('UPDATE sie_imports SET mailed_file = true WHERE id = $1', [uploaded])

    expect(await mailedFileOf(mailed)).toBe(true)
    expect(await mailedFileOf(uploaded)).toBe(false)
  })

  it('takes the mark from the sealed input whatever an insert itself says', async () => {
    const { company } = await companyWithYear()
    const insert = async (manifest: unknown, mailedFile: boolean) => {
      const id = randomUUID()
      await client.query(
        `INSERT INTO sie_imports (id, user_id, company_id, filename, file_hash, sie_type, status, manifest, mailed_file)
         VALUES ($1, $2, $3, 'kassa.si', $4, 4, 'completed', $5, $6)`,
        [id, actor, company, randomUUID(), JSON.stringify(manifest), mailedFile],
      )
      return id
    }

    expect(await mailedFileOf(await insert({ input: { mailedFile: true } }, false))).toBe(true)
    expect(await mailedFileOf(await insert({ input: {} }, true))).toBe(false)
    expect(await mailedFileOf(await insert({ input: { mailedFile: 'true' } }, true))).toBe(false)
  })

  it('imported_entries names the verifikat a mailed file brought and leaves the others false', async () => {
    const register = await companyWithYear()
    const mailedJob = await startJob(register, true)
    const mailedVoucher = await importedVoucher(register, mailedJob, 1)
    const migrated = await companyWithYear()
    const migrationJob = await startJob(migrated, false)
    const migratedVoucher = await importedVoucher(migrated, migrationJob, 1)

    const { rows } = await client.query(
      'SELECT id, company_id, import_batch_id, mailed_file FROM imported_entries WHERE id = ANY($1) ORDER BY mailed_file',
      [[mailedVoucher, migratedVoucher]],
    )
    expect(rows).toEqual([
      { id: migratedVoucher, company_id: migrated.company, import_batch_id: migrationJob, mailed_file: false },
      { id: mailedVoucher, company_id: register.company, import_batch_id: mailedJob, mailed_file: true },
    ])
  })

  it('reads with the caller\'s rights: the view is security_invoker and anon may not read it', async () => {
    const { rows } = await client.query(
      `SELECT c.reloptions, has_table_privilege('anon', c.oid, 'SELECT') AS anon_reads,
              has_table_privilege('authenticated', c.oid, 'SELECT') AS members_read
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relname = 'imported_entries'`,
    )
    expect(rows).toEqual([{ reloptions: ['security_invoker=true'], anon_reads: false, members_read: true }])
  })
})
