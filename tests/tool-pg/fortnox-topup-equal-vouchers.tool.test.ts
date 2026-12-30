/**
 * The nightly Fortnox top-up when Fortnox gets a voucher with the date and
 * lines of one it already had (two equal sales on one day), over a real
 * PostgREST and Postgres: the real import, append plan, job worker and
 * writer, with only Fortnox's answer and the file archive replaced.
 *
 * Both are in the file under numbers of their own, so both belong in the
 * books. One that somebody has booked here by hand is still left out.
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

const sale = (number: number, date: string, amount: number) =>
  [`#VER A ${number} ${date} "Forsaljning"`, '{', `#TRANS 1930 {} ${amount}.00`, `#TRANS 3001 {} -${amount}.00`, '}']
const sie = (...vouchers: string[][]) => [
  '#FLAGGA 0', '#PROGRAM "Fortnox" 3.63', '#FORMAT PC8', '#SIETYP 4', '#RAR 0 20260101 20261231',
  '#KONTO 1930 "Bank"', '#KONTO 3001 "Forsaljning"', ...vouchers.flat(),
].join('\n')

const A1 = sale(1, '20260304', 100)
const A2 = sale(2, '20260304', 100)
const A3 = sale(3, '20260305', 75)

let userId: string
let companyId: string

/** One night of the cron with this file in Fortnox; the run as the connection keeps it. */
async function night(rawContent: string): Promise<FortnoxTopupRun> {
  vi.mocked(fetchProviderSieFiles).mockResolvedValue(
    { files: [{ fiscalYear: 2026, rawContent }], failedYears: [], sourceYears: [], omittedYears: [] } as never)
  await getPool().query(
    `UPDATE public.extension_data SET value = jsonb_set(value, '{startedAt}', '"2026-01-01T00:00:00.000Z"') WHERE company_id = $1 AND key = $2`,
    [companyId, FORTNOX_TOPUP_RUN_KEY])
  await runFortnoxTopups({ supabase, deadline: Date.now() + 60_000, hardDeadline: Date.now() + 100_000 })
  const { rows } = await getPool().query('SELECT value FROM public.extension_data WHERE company_id = $1 AND key = $2', [companyId, FORTNOX_TOPUP_RUN_KEY])
  return rows[0].value as FortnoxTopupRun
}

async function booked(): Promise<string[]> {
  const { rows } = await getPool().query(
    `SELECT coalesce(source_voucher_series || source_voucher_number, 'here') AS ref
       FROM public.journal_entries WHERE company_id = $1 AND status = 'posted' ORDER BY entry_date, source_voucher_number NULLS LAST`, [companyId])
  return rows.map((row) => row.ref as string)
}

describe('the nightly Fortnox top-up and a voucher equal to a booked one', () => {
  beforeAll(async () => {
    vi.stubEnv('SIE_IMPORT_JOBS', 'true')
    userId = await insertAuthUser()
    companyId = await insertCompany({ createdBy: userId })
    await insertCompanyMember({ companyId, userId, role: 'owner' })
    await getPool().query(
      `INSERT INTO public.company_settings (user_id, company_id, accounting_method, entity_type) VALUES ($1, $2, 'accrual', 'aktiebolag')`,
      [userId, companyId])
    const job = await submitSIEJob(supabase, companyId, userId, sie(A1), suggestSIEMappings(parseSIEFile(sie(A1)), BAS_REFERENCE, []).mappings,
      { filename: 'fortnox.se', createFiscalPeriod: true, importOpeningBalances: true, importTransactions: true, onExistingPeriod: 'block' },
      undefined, 'provider_migration')
    await runSIEWorker({ importId: job.id, supabase })
    expect((await getSIEJob(supabase, companyId, job.id))?.job_state).toBe('completed')
    await getPool().query(
      `INSERT INTO public.extension_data (company_id, user_id, extension_id, key, value) VALUES ($1, $2, 'arcim-migration', $3, $4)`,
      [companyId, userId, FORTNOX_TOPUP_KEY, JSON.stringify({ enabled: true, consentId: randomUUID(), changedBy: userId, changedAt: new Date().toISOString() })])
  }, 60_000)

  it('adds the second of two equal sales, and does not add it again', async () => {
    expect(await night(sie(A1, A2))).toMatchObject({ outcome: 'added', added: 1, skippedDuplicates: 0, reason: null })
    expect(await booked()).toEqual(['A1', 'A2'])
    expect(await night(sie(A1, A2))).toMatchObject({ outcome: 'nothing_new', added: 0, skippedDuplicates: 0, reason: null })
    expect(await booked()).toEqual(['A1', 'A2'])
  }, 60_000)

  it('leaves out one that is booked here by hand', async () => {
    const { rows } = await getPool().query('SELECT id FROM public.fiscal_periods WHERE company_id = $1', [companyId])
    await insertPostedJournalEntry({ userId, companyId, fiscalPeriodId: rows[0].id, entryDate: '2026-03-05', voucherNumber: 90,
      lines: [{ accountNumber: '1930', debitAmount: 75, creditAmount: 0 }, { accountNumber: '3001', debitAmount: 0, creditAmount: 75 }] })
    expect(await night(sie(A1, A2, A3))).toMatchObject({ outcome: 'nothing_new', added: 0, skippedDuplicates: 1, reason: null })
    expect(await booked()).toEqual(['A1', 'A2', 'here'])
  }, 60_000)
})
