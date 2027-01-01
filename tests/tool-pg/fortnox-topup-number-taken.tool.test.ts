/**
 * The nightly Fortnox top-up of a year where a file from another program,
 * added by hand, brought in vouchers under numbers Fortnox has too, over a
 * real PostgREST and Postgres: the real import, append plan, job worker,
 * writer and undo, with only Fortnox's answer and the file archive replaced.
 *
 * A year holds a source number once (journal_import_source_owned_idx), so the
 * night cannot add them. It stops before it archives or books anything, and
 * names the numbers and the file that has them. With that import undone and
 * the fetch turned on again, each voucher is added once.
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
import { getSIEJob, requestSIEJobAction, submitSIEJob } from '@/lib/import/sie-jobs'
import { parseSIEFile } from '@/lib/import/sie-parser'
import { suggestSIEMappings } from '@/lib/import/sie-preview-mappings'
import { insertAuthUser, insertCompany, insertCompanyMember } from '@/tests/pg/fixtures'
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
const sie = (program: string, ...vouchers: string[][]) => [
  '#FLAGGA 0', `#PROGRAM "${program}" 1.0`, '#FORMAT PC8', '#SIETYP 4', '#RAR 0 20260101 20261231',
  '#KONTO 1930 "Bank"', '#KONTO 3001 "Forsaljning"', ...vouchers.flat(),
].join('\n')

const A1 = sale(1, '20260304', 100)
/** Fortnox's A2 is another sale than the file's; its A3 is the same sale with another amount. */
const FORTNOX = sie('Fortnox', A1, sale(2, '20260305', 200), sale(3, '20260306', 310), sale(4, '20260307', 400))
const BY_HAND = sie('Komplettering', sale(2, '20260320', 20), sale(3, '20260306', 300))

let userId: string
let companyId: string
let byHand: string

async function imported(source: string, options: Partial<Parameters<typeof submitSIEJob>[5]>): Promise<string> {
  const job = await submitSIEJob(supabase, companyId, userId, source, suggestSIEMappings(parseSIEFile(source), BAS_REFERENCE, []).mappings,
    { filename: 'fortnox.se', createFiscalPeriod: true, importOpeningBalances: true, importTransactions: true, ...options })
  await runSIEWorker({ importId: job.id, supabase })
  expect((await getSIEJob(supabase, companyId, job.id))?.job_state).toBe('completed')
  return job.id
}

/** One night of the cron with this file in Fortnox; the run as the connection keeps it. */
async function night(): Promise<FortnoxTopupRun> {
  vi.mocked(fetchProviderSieFiles).mockResolvedValue(
    { files: [{ fiscalYear: 2026, rawContent: FORTNOX }], failedYears: [], sourceYears: [], omittedYears: [] } as never)
  await getPool().query(
    `UPDATE public.extension_data SET value = jsonb_set(value, '{startedAt}', '"2026-01-01T00:00:00.000Z"') WHERE company_id = $1 AND key = $2`,
    [companyId, FORTNOX_TOPUP_RUN_KEY])
  await runFortnoxTopups({ supabase, deadline: Date.now() + 60_000, hardDeadline: Date.now() + 100_000 })
  const { rows } = await getPool().query('SELECT value FROM public.extension_data WHERE company_id = $1 AND key = $2', [companyId, FORTNOX_TOPUP_RUN_KEY])
  return rows[0].value as FortnoxTopupRun
}

/** The posted vouchers of the imports: source number, date and amount. */
async function booked(): Promise<Array<[string, string, number]>> {
  const { rows } = await getPool().query<{ ref: string; date: string; amount: number }>(
    `SELECT e.source_voucher_series || e.source_voucher_number AS ref, e.entry_date::text AS date,
            (SELECT sum(l.debit_amount)::float8 FROM public.journal_entry_lines l WHERE l.journal_entry_id = e.id) AS amount
       FROM public.journal_entries e WHERE e.company_id = $1 AND e.status = 'posted' AND e.source_type = 'import'
      ORDER BY e.source_voucher_number`, [companyId])
  return rows.map(({ ref, date, amount }) => [ref, date, amount])
}

const importCount = async () => (await getPool().query('SELECT count(*)::int AS n FROM public.sie_imports WHERE company_id = $1', [companyId])).rows[0].n

describe('the nightly Fortnox top-up and a number another program\'s file has', () => {
  beforeAll(async () => {
    vi.stubEnv('SIE_IMPORT_JOBS', 'true')
    userId = await insertAuthUser()
    companyId = await insertCompany({ createdBy: userId })
    await insertCompanyMember({ companyId, userId, role: 'owner' })
    await getPool().query(
      `INSERT INTO public.company_settings (user_id, company_id, accounting_method, entity_type) VALUES ($1, $2, 'accrual', 'aktiebolag')`,
      [userId, companyId])
    await imported(sie('Fortnox', A1), { onExistingPeriod: 'block' })
    byHand = await imported(BY_HAND, { filename: 'komplettering.se', onExistingPeriod: 'append' })
    await getPool().query(
      `INSERT INTO public.extension_data (company_id, user_id, extension_id, key, value) VALUES ($1, $2, 'arcim-migration', $3, $4)`,
      [companyId, userId, FORTNOX_TOPUP_KEY, JSON.stringify({ enabled: true, consentId: randomUUID(), changedBy: userId, changedAt: '2026-12-01T08:00:00.000Z' })])
  }, 60_000)

  it('stops the first night with the numbers and the file, and books and archives nothing', async () => {
    const before = await booked()
    expect(before).toEqual([['A1', '2026-03-04', 100], ['A2', '2026-03-20', 20], ['A3', '2026-03-06', 300]])
    const files = archive.size

    const run = await night()
    expect(run).toMatchObject({ outcome: 'stopped', added: 0, failures: 0, reason: { code: 'SIE_IMPORT_APPEND_CONFLICT' } })
    expect(run.reason!.message).toContain('har samma nummer som verifikationer från en annan fil, komplettering.se: A2, A3. ')
    expect(run.reason!.message_en).toContain('have the same numbers as vouchers from another file, komplettering.se: A2, A3. ')

    expect(await booked()).toEqual(before)
    expect([await importCount(), archive.size]).toEqual([2, files])
  }, 60_000)

  it('adds each voucher once when that import is undone and the fetch is turned on again', async () => {
    await requestSIEJobAction(supabase, companyId, userId, byHand, 'undo')
    await runSIEWorker({ importId: byHand, supabase })
    expect((await getSIEJob(supabase, companyId, byHand))?.job_state).toBe('undone')
    await getPool().query(
      `UPDATE public.extension_data SET value = jsonb_set(value, '{changedAt}', '"2026-12-02T08:00:00.000Z"') WHERE company_id = $1 AND key = $2`,
      [companyId, FORTNOX_TOPUP_KEY])

    expect(await night()).toMatchObject({ outcome: 'added', added: 3, skippedDuplicates: 0, skippedReversed: 0, reason: null })
    const fortnox = [['A1', '2026-03-04', 100], ['A2', '2026-03-05', 200], ['A3', '2026-03-06', 310], ['A4', '2026-03-07', 400]]
    expect(await booked()).toEqual(fortnox)
    expect(await night()).toMatchObject({ outcome: 'nothing_new', added: 0, reason: null })
    expect(await booked()).toEqual(fortnox)
  }, 60_000)
})
