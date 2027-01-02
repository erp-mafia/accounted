/**
 * POST /api/v1/.../imports/sie?dry_run=true&include=lines against a real
 * PostgREST and Postgres: the verifikat and lines an append and a whole year
 * preview are the ones the same request books without dry_run, as
 * GET /journal-entries?include=lines reads them back. The route, the plan, the
 * job worker and the writer are the real ones; only the key and the file
 * archive are replaced.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { insertAuthUser, insertCompany, insertCompanyMember, insertFiscalPeriod, insertPostedJournalEntry } from '@/tests/pg/fixtures'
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
import type { SIEPreviewVoucher } from '@/lib/import/sie-voucher-preview'

const head = (year: number) => ['#FLAGGA 0', '#PROGRAM "Fordelning" "1.0"', '#SIETYP 4', `#RAR 0 ${year}0101 ${year}1231`,
  '#DIM 1 "Kostnadsstalle"', '#DIM 6 "Projekt"', '#OBJEKT 1 "KS10" "Lager"', '#OBJEKT 1 "KS20" "Butik"', '#OBJEKT 6 "P7" "Flytt"',
  '#KONTO 1930 "Bank"', '#KONTO 5010 "Lokalhyra"', '#KONTO 3001 "Forsaljning"']
const YEAR = [...head(2026), '#VER A 1 20260304 "Dagskassa"', '{', '#TRANS 1930 {} 100.00', '#TRANS 3001 {} -100.00', '}'].join('\n')
// The same file later, with one new voucher in a series the year does not use.
const APPEND = [YEAR, '#VER R 1 20260331 "Fordelning mars"', '{',
  '#TRANS 5010 {"1" "KS10" "6" "P7"} 333.33 "" "Hyra lager"', '#TRANS 5010 {"1" "KS20"} 666.67 "" "Hyra butik"',
  '#TRANS 5010 {} -1000.00', '}'].join('\n')

interface Line {
  account_number: string; debit_amount: number; credit_amount: number; line_description: string | null; dimensions: Record<string, string>
}
interface Entry {
  voucher_series: string; voucher_number: number; entry_date: string; description: string; source_type: string
  source_voucher_series: string | null; source_voucher_number: number | null; lines: Line[]
}
const params = () => ({ params: Promise.resolve({ companyId: session.companyId }) })
const headers = { Authorization: 'Bearer test-fixture-not-a-real-key' }
const url = (path: string) => `http://localhost/api/v1/companies/${session.companyId}/${path}`

async function submit(query: string, file: string, options: Record<string, unknown> = {}) {
  const body = new FormData()
  body.append('file', new File([file], 'fordelning.se', { type: 'application/octet-stream' }))
  body.append('options', JSON.stringify(options))
  const res = await importSie(new Request(url(`imports/sie${query}`), { method: 'POST', headers, body }), params())
  return { status: res.status, ...(await res.json()) }
}

async function book(query: string, file: string, options: Record<string, unknown> = {}) {
  const { status, data } = await submit(query, file, options)
  expect(status).toBe(202)
  const supabase = createServiceClientNoCookies()
  await runSIEWorker({ importId: data.operation_id, supabase })
  expect((await getSIEJob(supabase, session.companyId, data.operation_id))?.job_state).toBe('completed')
}

/** Read to the last page. The writer books a group in one transaction, so its rows share created_at across pages. */
async function entries(filter = '') {
  const all: Entry[] = []
  for (let cursor = ''; ;) {
    const res = await listEntries(new Request(url(`journal-entries?include=lines&limit=3${filter}${cursor && `&cursor=${cursor}`}`), { headers }), params())
    const { data, meta } = await res.json()
    all.push(...data)
    if (!meta.next_cursor) return all
    cursor = meta.next_cursor
  }
}

const shown = (lines: Line[]) => lines.map(({ account_number, debit_amount, credit_amount, line_description, dimensions }) =>
  ({ account_number, debit_amount, credit_amount, line_description, dimensions }))

async function newCompany() {
  vi.stubEnv('SIE_IMPORT_JOBS', 'true')
  session.userId = await insertAuthUser()
  session.companyId = await insertCompany({ createdBy: session.userId })
  await insertCompanyMember({ companyId: session.companyId, userId: session.userId, role: 'owner' })
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, accounting_method, entity_type) VALUES ($1, $2, 'accrual', 'aktiebolag')`,
    [session.userId, session.companyId])
}

describe('an SIE append previewed with its lines', () => {
  beforeAll(async () => {
    await newCompany()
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

const ver = (series: string, number: number | '""', date: number, text: string, rows: string[]) =>
  [`#VER ${series} ${number} ${date} "${text}"`, '{', ...rows.map((row) => `#TRANS ${row}`), '}']

// One of each: an opening balance split on a project, a sum one öre off once rounded, two vouchers the
// import leaves out for their amounts, a number used twice, none at all, and closing balances 70 kronor
// over the vouchers, which the import's adjustment books.
const WHOLE = [...head(2026), '#KONTO 2081 "Aktiekapital"',
  '#IB 0 1930 1000.00', '#IB 0 2081 -1000.00', '#OIB 0 1930 {6 "P7"} 400.00',
  '#UB 0 1930 1473.00', '#UB 0 2081 -1000.00', '#RES 0 3001 -573.00', '#RES 0 5010 100.00',
  ver('A', 1, 20260304, 'Dagskassa', ['1930 {} 500.00', '3001 {6 "P7"} -500.00']),
  ver('A', 2, 20260305, 'Hyra', ['5010 {1 "KS10"} 100.005 "" "Hyra lager"', '1930 {} -100.00']),
  ver('A', 3, 20260306, 'En rad', ['1930 {} 0.01', '3001 {} 0.00']),
  ver('A', 4, 20260307, 'Makulerat', ['1930 {} 0.00', '3001 {} 0.00']),
  ver('A', 1, 20260308, 'Samma nummer', ['1930 {} 1.00', '3001 {} -1.00']),
  ver('B', '""', 20260309, 'Utan nummer', ['1930 {} 2.00', '3001 {} -2.00']),
].flat().join('\n')
// The next year of a program that moves last year's result, 473, straight onto 2091 in its opening balance.
const NEXT = [...head(2027), '#KONTO 2081 "Aktiekapital"', '#KONTO 2091 "Balanserat resultat"', '#KONTO 2099 "Arets resultat"',
  '#IB 0 1930 1473.00', '#IB 0 2081 -1000.00', '#IB 0 2091 -473.00', '#IB 0 2099 0.00',
  ver('A', 1, 20270304, 'Dagskassa', ['1930 {} 100.00', '3001 {} -100.00']),
].flat().join('\n')

/** A hash of the company's rows in every table that has any. */
async function companyRows(): Promise<Record<string, string>> {
  const { rows: tables } = await getPool().query<{ name: string }>(
    `SELECT c.table_name AS name FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
      WHERE c.table_schema = 'public' AND c.column_name = 'company_id' AND t.table_type = 'BASE TABLE'`)
  const hashes: Record<string, string> = {}
  for (const { name } of tables) {
    const { rows } = await getPool().query<{ hash: string | null }>(
      `SELECT md5(string_agg(r::text, '|' ORDER BY r::text)) AS hash FROM public."${name}" r WHERE r.company_id = $1`, [session.companyId])
    if (rows[0].hash) hashes[name] = rows[0].hash
  }
  return hashes
}

describe('a whole year previewed verifikat by verifikat', () => {
  beforeAll(newCompany, 60_000)

  async function preview(file: string) {
    const vouchers: SIEPreviewVoucher[] = []
    for (let cursor = ''; ;) {
      const { status, data, meta } = await submit(`?dry_run=true&include=lines&limit=3${cursor && `&cursor=${cursor}`}`, file)
      expect(status).toBe(200)
      vouchers.push(...data.preview.vouchers)
      if (!meta.next_cursor) return { counts: data.preview.voucher_counts, vouchers }
      cursor = meta.next_cursor
    }
  }

  // Both sides as the booked verifikat names it, sorted: the list is newest first, the preview in file order.
  const sorted = <T>(rows: T[]) => [...rows].sort((a, b) => JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)
  const previewed = (vouchers: SIEPreviewVoucher[]) => sorted(vouchers.filter((v) => v.would_add).map((v) => ({
    source_voucher_series: v.source_voucher_series, source_voucher_number: v.source_voucher_number, source_type: v.source_type,
    voucher_series: v.series, entry_date: v.date, description: v.description, lines: v.lines })))
  const booked = (rows: Entry[]) => sorted(rows.map((e) => ({
    source_voucher_series: e.source_voucher_series, source_voucher_number: e.source_voucher_number, source_type: e.source_type,
    voucher_series: e.voucher_series, entry_date: e.entry_date, description: e.description, lines: shown(e.lines) })))

  it('previews exactly the verifikat the same request books, and writes nothing itself', async () => {
    const [before, archived] = [await companyRows(), archive.size]
    const sent = vi.spyOn(globalThis, 'fetch')
    const { counts, vouchers } = await preview(WHOLE)
    const requests = sent.mock.calls.map(([to, init]) => `${init?.method ?? 'GET'} ${new URL(String(to)).pathname}`)
    sent.mockRestore()

    expect(await companyRows()).toEqual(before)
    expect(archive.size).toBe(archived)
    // All it asked the database: reads, and functions that Postgres itself does not let write.
    const functions = new Set(requests.filter((r) => !/^(GET|HEAD) /.test(r)).map((r) => r.replace('POST /rpc/', '')))
    expect(functions).toContain('sie_import_prior_activity')
    const { rows } = await getPool().query<{ proname: string }>(
      `SELECT DISTINCT proname FROM pg_proc WHERE pronamespace = 'public'::regnamespace AND proname = ANY($1) AND provolatile <> 'v'`, [[...functions]])
    expect(new Set(rows.map((r) => r.proname))).toEqual(functions)

    expect(counts).toEqual({ to_add: 4, skipped: 2, generated: 2 })
    expect(vouchers.map((v) => [v.source_voucher, v.skip_reason])).toEqual([
      ['A1', null], ['A2', null], ['A3', 'single_line'], ['A4', 'zero_lines'], ['B#5', null], ['A1#6', null], [null, null], [null, null]])

    await book('?include=lines', WHOLE)
    expect(booked(await entries())).toEqual(previewed(vouchers))
  }, 120_000)

  // The books already hold the opening balance: the import leaves the file's out, and so does the preview.
  it('previews the next year without an opening balance; last year\'s result is the one verifikat that comes on top', async () => {
    const { counts, vouchers } = await preview(NEXT)
    expect(counts).toEqual({ to_add: 1, skipped: 0, generated: 0 })
    await book('', NEXT)
    const year = await entries('&date_from=2027-01-01&date_to=2027-12-31')
    const onTop = year.filter((e) => e.source_type === 'result_appropriation')
    expect(onTop.map((e) => e.lines.map((l) => [l.account_number, l.debit_amount - l.credit_amount]).sort())).toEqual([[['2091', -473], ['2099', 473]]])
    expect(booked(year.filter((e) => !onTop.includes(e)))).toEqual(previewed(vouchers))
  }, 120_000)
})

// No #IB: the opening balance is the file's first verifikat.
const OPENING_VOUCHER = [...head(2026), '#KONTO 2081 "Aktiekapital"',
  ver('A', 1, 20260101, 'Ingående balans', ['1930 {} 1000.00', '2081 {} -1000.00']),
  ver('A', 2, 20260304, 'Dagskassa', ['1930 {} 100.00', '3001 {} -100.00']),
].flat().join('\n')

describe('a file whose opening balance is a verifikat, into a year that has one', () => {
  it.each([
    ['points at it', true],
    ['does not point at it', false],
  ])('is refused alike with and without dry_run when the year %s, and nothing is stored or booked', async (_how, linked) => {
    await newCompany()
    const { userId, companyId } = session
    const fiscalPeriodId = await insertFiscalPeriod({ userId, companyId })
    const opening = await insertPostedJournalEntry({
      userId, companyId, fiscalPeriodId, entryDate: '2026-01-01', voucherNumber: 1, sourceType: 'opening_balance',
      lines: [{ accountNumber: '1930', debitAmount: 1000, creditAmount: 0 }, { accountNumber: '2081', debitAmount: 0, creditAmount: 1000 }],
    })
    if (linked) await getPool().query('UPDATE public.fiscal_periods SET opening_balance_entry_id = $1 WHERE id = $2', [opening, fiscalPeriodId])
    const [before, archived] = [await companyRows(), archive.size]

    for (const query of ['?dry_run=true', '']) {
      const { status, error } = await submit(query, OPENING_VOUCHER)
      expect([status, error]).toMatchObject(
        [409, { code: 'OB_PERIOD_ALREADY_HAS_BALANCES', details: { sourceVoucher: 'A1', existingEntryId: opening } }])
    }
    expect(await companyRows()).toEqual(before)
    expect(archive.size).toBe(archived)
  }, 60_000)
})
