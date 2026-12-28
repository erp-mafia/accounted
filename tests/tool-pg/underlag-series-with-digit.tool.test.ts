/**
 * Receipts named after the old system's verifikat, when that system's series
 * have digits in their names: `TR11-1.pdf` is number 1 of series TR11, not
 * number 11 of series TR. The real import, plan and series read over a real
 * PostgREST and Postgres; only the file archive is replaced.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { BAS_REFERENCE } from '@/lib/bookkeeping/bas-data'
import { buildUnderlagPlan, planPermitsAttach } from '@/lib/documents/underlag-import'
import { fetchYearSeriesIfAnyHasDigit } from '@/lib/documents/voucher-ref-resolver'
import { runSIEWorker } from '@/lib/import/sie-job-worker'
import { getSIEJob, submitSIEJob } from '@/lib/import/sie-jobs'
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
    archive.set(path, file)
    return { data: { path }, error: null }
  },
  download: async (path: string) => ({ data: archive.get(path)!, error: null }),
}) } })

const year = (start: number, vouchers: Array<[series: string, number: number]>) => [
  '#FLAGGA 0', '#PROGRAM "Kallsystem" "1.0"', '#SIETYP 4', `#RAR 0 ${start}0101 ${start}1231`,
  '#KONTO 1930 "Bank"', '#KONTO 4010 "Material"',
  ...vouchers.flatMap(([series, number]) => [
    `#VER ${series} ${number} ${start}0210 "${series} nummer ${number}"`, '{',
    '#TRANS 4010 {} 100.00', '#TRANS 1930 {} -100.00', '}']),
].join('\n')

let companyId: string
/** Both TR and TR11, and TR 12 left out as an import leaves out an empty voucher. */
let both: string
/** TR11 and no TR. */
let onlyNumbered: string
/** No series with a digit. */
let letters: string

beforeAll(async () => {
  vi.stubEnv('SIE_IMPORT_JOBS', 'true')
  const userId = await insertAuthUser()
  companyId = await insertCompany({ createdBy: userId })
  await insertCompanyMember({ companyId, userId, role: 'owner' })
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, accounting_method, entity_type) VALUES ($1, $2, 'accrual', 'aktiebolag')`,
    [userId, companyId])
  const imported = async (start: number, vouchers: Array<[string, number]>): Promise<string> => {
    const source = year(start, vouchers)
    const job = await submitSIEJob(supabase, companyId, userId, source,
      suggestSIEMappings(parseSIEFile(source), BAS_REFERENCE, []).mappings,
      { filename: `kalla-${start}.se`, createFiscalPeriod: true, importOpeningBalances: true, importTransactions: true })
    await runSIEWorker({ importId: job.id, supabase })
    expect((await getSIEJob(supabase, companyId, job.id))?.job_state).toBe('completed')
    const { rows } = await getPool().query(
      'SELECT id FROM public.fiscal_periods WHERE company_id = $1 AND period_start = $2', [companyId, `${start}-01-01`])
    return rows[0].id
  }
  letters = await imported(2022, [['A', 31], ['TR', 11]])
  onlyNumbered = await imported(2023, [['A', 31], ['TR11', 1], ['TR11', 2]])
  both = await imported(2024, [['A', 31], ['TR', 11], ['TR11', 1], ['TR11', 2], ['TR12', 1]])
}, 120_000)

const plan = async (periodId: string, name: string) => {
  const row = (await buildUnderlagPlan(supabase, companyId, [name], periodId)).rows[0]
  return { status: row.status, sources: row.candidates.map((candidate) => candidate.source_voucher_label).sort() }
}

describe('receipts named after a series with a digit', () => {
  it('knows the series of a year only when one of them has a digit', async () => {
    expect(await fetchYearSeriesIfAnyHasDigit(supabase, companyId, letters)).toEqual(new Set())
    expect(await fetchYearSeriesIfAnyHasDigit(supabase, companyId, onlyNumbered)).toEqual(new Set(['A', 'TR11']))
    expect(await fetchYearSeriesIfAnyHasDigit(supabase, companyId, both)).toEqual(new Set(['A', 'TR', 'TR11', 'TR12']))
  })

  it('finds number 1 of series TR11', async () => {
    expect(await plan(onlyNumbered, 'TR11-1.pdf')).toEqual({ status: 'matched', sources: ['TR11-1'] })
    expect(await plan(onlyNumbered, 'TR11-2_faktura.pdf')).toEqual({ status: 'matched', sources: ['TR11-2'] })
  })

  it('asks when the year has both verifikat the name can mean', async () => {
    expect(await plan(both, 'TR11-1.pdf')).toEqual({ status: 'ambiguous', sources: ['TR11', 'TR11-1'] })
  })

  it('never preselects the one that is there when the other can be a voucher the import left out', async () => {
    expect(await plan(both, 'TR11-2.pdf')).toEqual({ status: 'ambiguous', sources: ['TR11', 'TR11-2'] })
    expect(await plan(both, 'TR12-1.pdf')).toEqual({ status: 'needs_confirmation', sources: ['TR12-1'] })
    expect(await plan(both, 'TR11-7.pdf')).toEqual({ status: 'needs_confirmation', sources: ['TR11'] })
  })

  it('reads a year without such a series as before', async () => {
    expect(await plan(letters, 'TR11-1.pdf')).toEqual({ status: 'matched', sources: ['TR11'] })
    expect(await plan(both, 'A31_8c2db060.pdf')).toEqual({ status: 'matched', sources: ['A31'] })
  })

  it('lets the file be attached to the verifikat it names, and to no other', async () => {
    const id = async (series: string, number: number) => (await getPool().query(
      `SELECT id FROM public.journal_entries WHERE company_id = $1 AND fiscal_period_id = $2
         AND source_voucher_series = $3 AND source_voucher_number = $4`, [companyId, both, series, number])).rows[0].id as string
    const permits = async (series: string, number: number) =>
      planPermitsAttach(supabase, companyId, 'TR11-1.pdf', await id(series, number), both, false)

    expect(await permits('TR11', 1)).toBe(true)
    expect(await permits('TR', 11)).toBe(true)
    expect(await permits('TR11', 2)).toBe(false)
    expect(await permits('A', 31)).toBe(false)
  })
})
