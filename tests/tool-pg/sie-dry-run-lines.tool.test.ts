/**
 * POST /api/v1/.../imports/sie?dry_run=true&include=lines against a real
 * PostgREST and Postgres: the lines an append previews are the lines the same
 * request books without dry_run, as GET /journal-entries?include=lines reads
 * them back. The route, the plan, the job worker and the writer are the real
 * ones; only the key and the file archive are replaced.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { insertAuthUser, insertCompany, insertCompanyMember } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'

const session = vi.hoisted(() => ({ userId: '', companyId: '' }))
const archive = vi.hoisted(() => new Map<string, Blob>())

vi.mock('@/lib/auth/api-keys', async (importOriginal) => {
  const { createToolPgClient } = await import('./client')
  return {
    ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
    // The stack has no storage API: the archived files live here for the run.
    createServiceClientNoCookies: () => Object.defineProperty(createToolPgClient(), 'storage', { value: { from: () => ({
      upload: async (path: string, file: Blob) => {
        if (archive.has(path)) return { data: null, error: { message: 'The resource already exists' } }
        archive.set(path, file)
        return { data: { path }, error: null }
      },
      download: async (path: string) => archive.has(path)
        ? { data: archive.get(path)!, error: null } : { data: null, error: { message: 'Object not found' } },
    }) } }),
    validateApiKey: async () => ({
      userId: session.userId, companyId: session.companyId, apiKeyId: null, apiKeyName: 'Fördelning',
      scopes: ['reports:read', 'bookkeeping:write'], mode: 'live', unattendedCommitLimit: null,
      allowedCompanyIds: null, readOnlyCompanyIds: null, serviceAccount: null,
    }),
  }
})
// The worker is run by the test, when it wants it.
vi.mock('next/server', async (load) => ({ ...(await load<typeof import('next/server')>()), after: () => {} }))

import { GET as listEntries } from '@/app/api/v1/companies/[companyId]/journal-entries/route'
import { POST as importSie } from '@/app/api/v1/companies/[companyId]/imports/sie/route'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { runSIEWorker } from '@/lib/import/sie-job-worker'
import { getSIEJob } from '@/lib/import/sie-jobs'

const HEAD = ['#FLAGGA 0', '#PROGRAM "Fordelning" "1.0"', '#SIETYP 4', '#RAR 0 20260101 20261231',
  '#DIM 1 "Kostnadsstalle"', '#DIM 6 "Projekt"', '#OBJEKT 1 "KS10" "Lager"', '#OBJEKT 1 "KS20" "Butik"', '#OBJEKT 6 "P7" "Flytt"',
  '#KONTO 1930 "Bank"', '#KONTO 5010 "Lokalhyra"', '#KONTO 3001 "Forsaljning"']
const YEAR = [...HEAD, '#VER A 1 20260304 "Dagskassa"', '{', '#TRANS 1930 {} 100.00', '#TRANS 3001 {} -100.00', '}'].join('\n')
// The same file later, with one new voucher in a series the year does not use.
const APPEND = [YEAR, '#VER R 1 20260331 "Fordelning mars"', '{',
  '#TRANS 5010 {"1" "KS10" "6" "P7"} 333.33 "" "Hyra lager"', '#TRANS 5010 {"1" "KS20"} 666.67 "" "Hyra butik"',
  '#TRANS 5010 {} -1000.00', '}'].join('\n')

interface Line {
  account_number: string; debit_amount: number; credit_amount: number; line_description: string | null; dimensions: Record<string, string>
}
const params = () => ({ params: Promise.resolve({ companyId: session.companyId }) })
const headers = { Authorization: 'Bearer test-fixture-not-a-real-key' }
const url = (path: string) => `http://localhost/api/v1/companies/${session.companyId}/${path}`

async function submit(query: string, file: string, options: Record<string, unknown> = {}) {
  const body = new FormData()
  body.append('file', new File([file], 'fordelning.se', { type: 'application/octet-stream' }))
  body.append('options', JSON.stringify(options))
  const res = await importSie(new Request(url(`imports/sie${query}`), { method: 'POST', headers, body }), params())
  return { status: res.status, data: (await res.json()).data }
}

async function book(query: string, file: string, options: Record<string, unknown> = {}) {
  const { status, data } = await submit(query, file, options)
  expect(status).toBe(202)
  const supabase = createServiceClientNoCookies()
  await runSIEWorker({ importId: data.operation_id, supabase })
  expect((await getSIEJob(supabase, session.companyId, data.operation_id))?.job_state).toBe('completed')
}

async function entries() {
  const res = await listEntries(new Request(url('journal-entries?include=lines'), { headers }), params())
  return (await res.json()).data as Array<{ voucher_series: string; voucher_number: number; lines: Line[] }>
}

const shown = (lines: Line[]) => lines.map(({ account_number, debit_amount, credit_amount, line_description, dimensions }) =>
  ({ account_number, debit_amount, credit_amount, line_description, dimensions }))

describe('an SIE append previewed with its lines', () => {
  beforeAll(async () => {
    vi.stubEnv('SIE_IMPORT_JOBS', 'true')
    session.userId = await insertAuthUser()
    session.companyId = await insertCompany({ createdBy: session.userId })
    await insertCompanyMember({ companyId: session.companyId, userId: session.userId, role: 'owner' })
    await getPool().query(
      `INSERT INTO public.company_settings (user_id, company_id, accounting_method, entity_type) VALUES ($1, $2, 'accrual', 'aktiebolag')`,
      [session.userId, session.companyId])
    await book('', YEAR)
  }, 60_000)

  it('previews exactly the lines the same request books, and books nothing itself', async () => {
    const options = { onExistingPeriod: 'append', updateAccountNames: false }
    const before = await entries()
    const { status, data } = await submit('?dry_run=true&include=lines', APPEND, options)
    expect(status).toBe(200)
    expect(await entries()).toEqual(before)

    const { append } = data.preview
    expect(append.vouchers.map((v: { source_voucher: string }) => v.source_voucher)).toEqual(['R1'])
    expect(append.vouchers[0].lines).toEqual([
      { account_number: '5010', debit_amount: 333.33, credit_amount: 0, line_description: 'Hyra lager', dimensions: { '1': 'KS10', '6': 'P7' } },
      { account_number: '5010', debit_amount: 666.67, credit_amount: 0, line_description: 'Hyra butik', dimensions: { '1': 'KS20' } },
      { account_number: '5010', debit_amount: 0, credit_amount: 1000, line_description: null, dimensions: {} },
    ])
    expect(append.series).toEqual([{ source: 'R', target: 'R', exists: false, vouchers: 1 }])

    await book('?include=lines', APPEND, options)
    const booked = (await entries()).find((entry) => entry.voucher_series === 'R')!
    expect(booked.voucher_number).toBe(1)
    expect(shown(booked.lines)).toEqual(append.vouchers[0].lines)
  }, 60_000)
})
