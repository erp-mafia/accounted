/**
 * The nightly Fortnox top-up for a company whose next fiscal year already
 * exists in Fortnox while this year is still being booked, over a real
 * PostgREST and Postgres: the real import, append plan, job worker and
 * writer, with only Fortnox's answer and the file archive replaced.
 *
 * The new year's #IB is the balance of the day the year was created, and
 * what is booked in the old year since does not move it. The books carry the
 * old year's balance forward, so the two differ every night. That must not
 * stop the top-up, and a payment both systems hold, in one year each, must.
 */
import { randomUUID } from 'node:crypto'
import { beforeAll, describe, expect, it, vi } from 'vitest'

vi.mock('@/lib/providers/resolve-consent', () => ({
  resolveConsent: vi.fn(async () => ({ consent: { provider: 'fortnox' }, accessToken: 'token' })),
}))
vi.mock('@/extensions/general/arcim-migration/lib/sie-fetcher', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/extensions/general/arcim-migration/lib/sie-fetcher')>()),
  fetchProviderSieFiles: vi.fn(),
}))

import { fetchProviderSieFiles } from '@/extensions/general/arcim-migration/lib/sie-fetcher'
import {
  FORTNOX_TOPUP_KEY, FORTNOX_TOPUP_RUN_KEY, runFortnoxTopups, type FortnoxTopupRun,
} from '@/extensions/general/arcim-migration/lib/fortnox-topup'
import { BAS_REFERENCE } from '@/lib/bookkeeping/bas-data'
import { runSIEWorker } from '@/lib/import/sie-job-worker'
import { getSIEJob, submitSIEJob } from '@/lib/import/sie-jobs'
import { parseSIEFile } from '@/lib/import/sie-parser'
import { suggestSIEMappings } from '@/lib/import/sie-preview-mappings'
import { insertAuthUser, insertCompany, insertCompanyMember, insertPostedJournalEntry } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const supabase = createToolPgClient()
// The stack has no storage API: the archived files live here for the run.
const archive = new Map<string, Blob>()
Object.defineProperty(supabase, 'storage', { value: { from: () => ({
  upload: async (path: string, file: Blob) => {
    if (archive.has(path)) return { data: null, error: { message: 'The resource already exists' } }
    archive.set(path, file)
    return { data: { path }, error: null }
  },
  download: async (path: string) => archive.has(path)
    ? { data: archive.get(path)!, error: null } : { data: null, error: { message: 'Object not found' } },
}) } })

const ver = (series: string, number: number, date: string, amount: number) =>
  [`#VER ${series} ${number} ${date} "Faktura ${number}"`, '{', `#TRANS 1930 {} ${amount}.00`, `#TRANS 3001 {} -${amount}.00`, '}']
const sie = (year: number, balances: string[], ...vouchers: string[][]) => [
  '#FLAGGA 0', '#PROGRAM "Fortnox" 3.63', '#FORMAT PC8', '#SIETYP 4', `#RAR 0 ${year}0101 ${year}1231`, `#RAR -1 ${year - 1}0101 ${year - 1}1231`,
  '#KONTO 1930 "Bank"', '#KONTO 3001 "Forsaljning"', ...balances, ...vouchers.flat(),
].join('\n')
const old = (...vouchers: string[][]) => ({ fiscalYear: 2026, rawContent: sie(2026, [], ...vouchers) })
/** 2027 in Fortnox: created when the bank held 60, and 2026 closing on `closing` now. */
const next = (closing: number, ...vouchers: string[][]) =>
  ({ fiscalYear: 2027, rawContent: sie(2027, ['#IB 0 1930 60.00', `#UB -1 1930 ${closing}.00`], ...vouchers) })

const A1 = ver('A', 1, '20260304', 100)
const A2 = ver('A', 2, '20261216', 250)

let userId: string
let companyId: string

async function importYear(file: string) {
  const job = await submitSIEJob(supabase, companyId, userId, file, suggestSIEMappings(parseSIEFile(file), BAS_REFERENCE, []).mappings,
    { filename: 'fortnox.se', createFiscalPeriod: true, importOpeningBalances: true, importTransactions: true, onExistingPeriod: 'block' },
    undefined, 'provider_migration')
  await runSIEWorker({ importId: job.id, supabase })
  expect((await getSIEJob(supabase, companyId, job.id))?.job_state).toBe('completed')
}

/** One night of the cron with these files in Fortnox; the run as the connection keeps it. */
async function night(...files: Array<{ fiscalYear: number; rawContent: string }>): Promise<FortnoxTopupRun> {
  vi.mocked(fetchProviderSieFiles).mockResolvedValue({ files, failedYears: [], sourceYears: [], omittedYears: [] } as never)
  await getPool().query(
    `UPDATE public.extension_data SET value = jsonb_set(value, '{startedAt}', '"2026-01-01T00:00:00.000Z"') WHERE company_id = $1 AND key = $2`,
    [companyId, FORTNOX_TOPUP_RUN_KEY])
  await runFortnoxTopups({ supabase, deadline: Date.now() + 60_000, hardDeadline: Date.now() + 100_000 })
  const { rows } = await getPool().query('SELECT value FROM public.extension_data WHERE company_id = $1 AND key = $2', [companyId, FORTNOX_TOPUP_RUN_KEY])
  return rows[0].value as FortnoxTopupRun
}

async function booked(): Promise<string[]> {
  const { rows } = await getPool().query(
    `SELECT to_char(entry_date, 'YYYY') || ' ' || coalesce(source_voucher_series || source_voucher_number, 'here') AS ref
       FROM public.journal_entries WHERE company_id = $1 AND status = 'posted' ORDER BY entry_date, source_voucher_number NULLS LAST`, [companyId])
  return rows.map((row) => row.ref as string)
}

describe('the nightly Fortnox top-up with the next year already created in Fortnox', () => {
  beforeAll(async () => {
    vi.stubEnv('SIE_IMPORT_JOBS', 'true')
    userId = await insertAuthUser()
    companyId = await insertCompany({ createdBy: userId })
    await insertCompanyMember({ companyId, userId, role: 'owner' })
    await getPool().query(
      `INSERT INTO public.company_settings (user_id, company_id, accounting_method, entity_type) VALUES ($1, $2, 'accrual', 'aktiebolag')`,
      [userId, companyId])
    await importYear(old(A1).rawContent)
    await importYear(next(100).rawContent)
    await getPool().query(
      `INSERT INTO public.extension_data (company_id, user_id, extension_id, key, value) VALUES ($1, $2, 'arcim-migration', $3, $4)`,
      [companyId, userId, FORTNOX_TOPUP_KEY, JSON.stringify({ enabled: true, consentId: randomUUID(), changedBy: userId, changedAt: new Date().toISOString() })])
  }, 60_000)

  it('adds the old year\'s new voucher and stays on, though the empty new year opens on another balance', async () => {
    const run = await night(old(A1, A2), next(350))
    expect(run).toMatchObject({ outcome: 'added', added: 1, reason: null })
    expect(await booked()).toEqual(['2026 A1', '2026 A2'])
  }, 60_000)

  it('adds the new year\'s first voucher while the old year is still open', async () => {
    const run = await night(old(A1, A2), next(350, ver('A', 1, '20270104', 40)))
    expect(run).toMatchObject({ outcome: 'added', added: 1, reason: null })
    expect(await booked()).toEqual(['2026 A1', '2026 A2', '2027 A1'])
  }, 60_000)

  it('stops when the old year differs: a payment booked here in December and in Fortnox in January is not booked twice', async () => {
    const { rows } = await getPool().query(
      `SELECT id FROM public.fiscal_periods WHERE company_id = $1 AND period_end = '2026-12-31'`, [companyId])
    await insertPostedJournalEntry({ userId, companyId, fiscalPeriodId: rows[0].id, entryDate: '2026-12-30', voucherNumber: 90,
      lines: [{ accountNumber: '1930', debitAmount: 75, creditAmount: 0 }, { accountNumber: '3001', debitAmount: 0, creditAmount: 75 }] })
    const run = await night(old(A1, A2), next(350, ver('A', 1, '20270104', 40), ver('A', 2, '20270102', 75)))
    expect(run).toMatchObject({ outcome: 'stopped', added: 0, reason: { code: 'SIE_IMPORT_APPEND_OPENING_BALANCE_DIFFERS' } })
    expect((await booked()).filter((ref) => ref.startsWith('2027'))).toEqual(['2027 A1'])
  }, 60_000)
})
