/**
 * The page of vouchers a plain import's dry run shows (sie-voucher-preview.ts):
 * held against what the job itself saves for the writer, over the same file.
 */
import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { BAS_REFERENCE } from '@/lib/bookkeeping/bas-data'
import { createTableMockSupabase } from '@/tests/helpers'
import { SIE_JOB_VERSION, type SIEJob, type SIEPreparedEntry } from '../sie-job-contract'
import { prepareSIEJob } from '../sie-job-preparation'
import type { SIEJobInput, SIEJobOptions } from '../sie-jobs'
import { parseSIEFile } from '../sie-parser'
import { suggestSIEMappings } from '../sie-preview-mappings'
import { previewSIEVouchers, type SIEPreviewVoucher, type SIEPreviewYear } from '../sie-voucher-preview'

type Row = [account: string, amount: string, objects?: string]
const ver = (series: string, number: number | '', date: string, rows: Row[], text = `Verifikat ${number}`) =>
  [`#VER "${series}" ${number === '' ? '""' : number} ${date} "${text}"`, '{',
    ...rows.map(([account, amount, objects = '']) => `#TRANS ${account} {${objects}} ${amount}`), '}']

const HEAD = ['#FLAGGA 0', '#PROGRAM "Kallsystem" "1.0"', '#SIETYP 4', '#RAR 0 20260101 20261231',
  '#DIM 6 "Projekt"', '#OBJEKT 6 "P1" "Flytt"',
  '#KONTO 1930 "Bank"', '#KONTO 2081 "Aktiekapital"', '#KONTO 3001 "Forsaljning"', '#KONTO 5010 "Lokalhyra"']
const OPENING = ['#IB 0 1930 1000.00', '#IB 0 2081 -1000.00', '#OIB 0 1930 {6 "P1"} 400.00']
/** 70 kronor more than the vouchers hold, which the import's adjustment books when it has left some out. */
const CLOSING = ['#UB 0 1930 1473.00', '#UB 0 2081 -1000.00', '#RES 0 3001 -573.00', '#RES 0 5010 100.00']

const SMALL = [...HEAD, ...OPENING, ...CLOSING,
  ver('A', 1, '20260110', [['1930', '500.00'], ['3001', '-500.00', '6 "P1"']], 'Dagskassa'),
  ver('A', 2, '20260111', [['5010', '100.005'], ['1930', '-100.00']], 'Hyra'),
  ver('A', 3, '20260112', [['1930', '0.00'], ['3001', '0.00']], 'Makulerat'),
  ver('A', 4, '20260113', [['0099', '50.00'], ['0099', '-50.00']], 'Systemkonto'),
  ver('A', 5, '20260114', [['1930', '0.01'], ['3001', '0.00']], 'En rad'),
  ver('A', 1, '20260116', [['1930', '1.00'], ['3001', '-1.00']], 'Samma nummer'),
  ver('', '', '20260117', [['1930', '2.00'], ['3001', '-2.00']], 'Utan nummer'),
].flat().join('\n')

/** Three of the job's groups (200 vouchers each), with vouchers it leaves out in the first two. */
const LARGE = [...HEAD, ...OPENING,
  ...Array.from({ length: 450 }, (_, i) => ver('A', i + 1, '20260301', i === 7 || i === 199 || i === 200
    ? [['1930', '0.00'], ['3001', '0.00']]
    : [['1930', `${i + 1}.00`, i % 3 ? '' : '6 "P1"'], ['3001', `-${i + 1}.00`]])),
].flat().join('\n')

const OPTIONS: SIEJobOptions = { filename: 'kalla.se', createFiscalPeriod: true, importOpeningBalances: true, importTransactions: true }
const hash = (content: string) => createHash('sha256').update(content).digest('hex')
const inputOf = (content: string, options: Partial<SIEJobOptions> = {}): SIEJobInput => ({
  version: SIE_JOB_VERSION, sourceHash: hash(content), options: { ...OPTIONS, ...options },
  mappings: suggestSIEMappings(parseSIEFile(content), BAS_REFERENCE, []).mappings,
  fiscalYear: { start: '2026-01-01', end: '2026-12-31' },
})

interface Company {
  /** The registry before the import. */
  dimensions?: Array<{ id: string; sie_dim_no: number; name: string; is_active: boolean; resets_annually: boolean }>
  values?: Array<{ dimension_id: string; code: string; is_active: boolean }>
}
const PROJECTS = { id: 'dim-6', sie_dim_no: 6, name: 'Projekt', is_active: true, resets_annually: false }

function company({ dimensions = [], values = [] }: Company = {}) {
  return createTableMockSupabase({
    companies: { data: { entity_type: 'aktiebolag' } },
    company_settings: { data: { dimensions_enabled: false } },
    chart_of_accounts: { data: ['1930', '2081', '2099', '3001', '3740', '5010'].map((n) => ({ id: `acc-${n}`, account_number: n })) },
    dimensions: (chain) => ({ data: chain.reduce((rows, { method, args: [column, value] }) => method === 'eq' && column !== 'company_id'
      ? rows.filter((row) => row[column as keyof typeof row] === value) : rows, dimensions) }),
    dimension_values: { data: values },
  })
}

const BYTES = 4_000_000
const YEAR: SIEPreviewYear = { periodId: 'period-2026', priorActivity: false }
type Books = Pick<ReturnType<typeof company>, 'supabase'>
const page = ({ supabase }: Books, content: string, at: { cursor?: string; limit?: number; bytes?: number } = {},
  options: Partial<SIEJobOptions> = {}, year: Partial<SIEPreviewYear> = {}, companyId = 'company-1') =>
  previewSIEVouchers(supabase as unknown as SupabaseClient, companyId, content, inputOf(content, options), { ...YEAR, ...year },
    { cursor: at.cursor, limit: at.limit ?? 500, bytes: at.bytes ?? BYTES })

async function pages(books: Books, content: string, at: { limit?: number; bytes?: number }) {
  const all: SIEPreviewVoucher[][] = []
  let cursor: string | undefined
  do {
    const { vouchers, nextCursor } = await page(books, content, { ...at, cursor })
    all.push(vouchers)
    cursor = nextCursor
  } while (cursor)
  return all
}

/** What the job hands the writer: prepareSIEJob as the worker calls it, its rows kept by the double. */
async function jobEntries(books: ReturnType<typeof company>, content: string) {
  const rows = new Map<string, unknown[]>()
  books.setTable('rpc:save_sie_import_chunk', (chain) => {
    const { p_phase, p_chunk_no, p_payload } = chain[0].args[0] as { p_phase: string; p_chunk_no: number; p_payload: unknown[] }
    rows.set(`${p_phase}:${p_chunk_no}`, JSON.parse(JSON.stringify(p_payload)))
    return { data: null }
  })
  books.setTable('sie_import_chunks', (chain) => ({
    data: { payload: rows.get(`prepare:${chain.find((c) => c.method === 'eq' && c.args[0] === 'chunk_no')!.args[1]}`) },
  }))
  const fileHash = hash(content)
  const job = {
    id: 'import-1', company_id: 'company-1', user_id: 'user-1', fiscal_period_id: 'period-2026',
    fiscal_year_start: '2026-01-01', fiscal_year_end: '2026-12-31', prepared_through: 0,
    file_hash: fileHash, file_storage_path: `company-1/sie-jobs/${fileHash}.se`,
    manifest: { input: inputOf(content), prior_activity: false },
  } as unknown as SIEJob
  const storage = { from: () => ({ download: async () => ({ data: new Blob([content]), error: null }) }) }
  expect(await prepareSIEJob({ ...books.supabase, storage } as unknown as SupabaseClient, job, Infinity)).toBe(true)
  const phase = (name: string) => [...rows].filter(([key]) => key.startsWith(`${name}:`)).flatMap(([, payload]) => payload) as SIEPreparedEntry[]
  return { file: phase('vouchers'), generated: phase('finalize'), groups: job.manifest.preparedGroups }
}

const asBooked = (entry: SIEPreparedEntry, fromFile: boolean) => ({
  source_voucher: fromFile ? entry.sourceId : null, source_voucher_series: entry.sourceSeries, source_voucher_number: entry.sourceNumber,
  source_type: entry.sourceType, series: entry.series, date: entry.date, description: entry.description,
  lines: entry.lines.map(({ account_number, debit_amount, credit_amount, line_description, dimensions }) =>
    ({ account_number, debit_amount, credit_amount, line_description, dimensions })),
})
const booked = (vouchers: SIEPreviewVoucher[]) => vouchers.filter((v) => v.would_add)
  .map(({ amount: _amount, would_add: _added, skip_reason: _reason, ...voucher }) => voucher)

describe('previewSIEVouchers', () => {
  it.each([
    ['a file of three groups', LARGE, 3, 1],
    ['a file with every kind of voucher', SMALL, 1, 2],
  ])('shows, over all its pages, what the job saves for the writer: %s', async (_what, content, groups, generated) => {
    const job = await jobEntries(company(), content)
    expect([job.groups, job.generated.length]).toEqual([groups, generated])
    const shown = await pages(company(), content, { limit: 7 })
    expect(shown.slice(0, -1).every((vouchers) => vouchers.length === 7)).toBe(true)
    expect(booked(shown.flat())).toEqual([...job.file.map((e) => asBooked(e, true)), ...job.generated.map((e) => asBooked(e, false))])
  })

  it('books the opening balance once when it is a voucher dated before the year with its rows on the first day', async () => {
    const content = [...HEAD, '#UB -1 1930 1000.00', '#UB -1 2081 -1000.00', '#VER A 1 20251231 "Ingående balans"', '{',
      '#TRANS 1930 {} 1000.00 20260101', '#TRANS 2081 {} -1000.00 20260101', '}'].join('\n')
    const { vouchers } = await page(company(), content, {}, { splitVouchersByMonth: true })
    expect(vouchers.map((v) => [v.source_voucher, v.source_type, v.date, v.amount])).toEqual([['A1', 'opening_balance', '2026-01-01', 1000]])
  })

  it('lists the file in the job\'s order with the ones left out in their place, then what the import adds itself', async () => {
    const { voucher_counts, vouchers, nextCursor } = await page(company(), SMALL)
    expect(vouchers.map((v) => [v.source_voucher, v.source_voucher_series, v.source_voucher_number, v.source_type, v.series, v.amount, v.skip_reason]))
      .toEqual([
        ['A1', 'A', 1, 'import', 'A', 500, null],
        ['A2', 'A', 2, 'import', 'A', 100.01, null],
        ['A3', 'A', 3, null, null, null, 'zero_lines'],
        ['A4', 'A', 4, null, null, null, 'unmapped'],
        ['A5', 'A', 5, null, null, null, 'single_line'],
        ['#6', null, null, 'import', 'B', 2, null],
        ['A1#7', 'A', null, 'import', 'A', 1, null],
        [null, null, null, 'opening_balance', 'M', 1000, null],
        [null, null, null, 'import', 'M', 70.01, null],
      ])
    expect(voucher_counts).toEqual({ to_add: 4, skipped: 3, generated: 2 })
    expect(nextCursor).toBeUndefined()
    expect(vouchers.filter((v) => !v.would_add).map((v) => v.lines)).toEqual([[], [], []])
    expect(vouchers[0]).toMatchObject({ date: '2026-01-10', description: 'Dagskassa', lines: [
      { account_number: '1930', debit_amount: 500, credit_amount: 0, line_description: null, dimensions: {} },
      { account_number: '3001', debit_amount: 0, credit_amount: 500, line_description: null, dimensions: { '6': 'P1' } },
    ] })
    // One öre off once rounded: the import adds the öresutjämning itself.
    expect(vouchers[1].lines!.at(-1)).toMatchObject({ account_number: '3740', credit_amount: 0.01 })
  })

  it('places every voucher once, whatever the page size', async () => {
    const refs = (vouchers: SIEPreviewVoucher[]) => vouchers.map((v) => [v.source_voucher, v.skip_reason])
    const whole = (await pages(company(), LARGE, { limit: 500 })).flat()
    expect(whole).toHaveLength(451)
    expect(whole.filter((v) => v.skip_reason).map((v) => v.source_voucher)).toEqual(['A8', 'A200', 'A201'])
    // 199 to 202 is where one group ends and the next begins.
    expect(refs((await pages(company(), LARGE, { limit: 199 })).flat())).toEqual(refs(whole))
  })

  it('reads the company and nothing else: no write, no archive, no job', async () => {
    const books = company()
    await page(books, SMALL)
    expect(books.calls.filter((c) => ['insert', 'update', 'upsert', 'delete'].includes(c.method))).toEqual([])
    expect(books.calls.filter((c) => c.method === 'rpc')).toEqual([])
    expect('storage' in books.supabase).toBe(false)
  })

  describe('the opening balance', () => {
    const opening = async (books: Books, year: Partial<SIEPreviewYear> = {}) =>
      (await page(books, SMALL, {}, {}, year)).vouchers.filter((v) => v.source_type === 'opening_balance')

    it('is not shown to a company with earlier bookkeeping, which the import does not book it for', async () => {
      expect(await opening(company(), { priorActivity: true })).toEqual([])
      expect(await opening(company(), { periodId: null })).toHaveLength(1)
    })

    // The import registers P1, and projekt as a dimension that is carried over the year end, before it books.
    it.each([
      ['has no dimensions yet', {}, true],
      ['has the project', { dimensions: [PROJECTS], values: [{ dimension_id: 'dim-6', code: 'P1', is_active: true }] }, true],
      ['has archived the project', { dimensions: [PROJECTS], values: [{ dimension_id: 'dim-6', code: 'P1', is_active: false }] }, false],
      ['has archived projekt', { dimensions: [{ ...PROJECTS, is_active: false }] }, false],
      ['starts projekt from zero every year', { dimensions: [{ ...PROJECTS, resets_annually: true }] }, false],
    ] as Array<[string, Company, boolean]>)('is split per project as the import would split it: the company %s', async (_what, registry, split) => {
      const [{ lines }] = await opening(company(registry))
      expect(lines!.map((l) => [l.account_number, l.debit_amount - l.credit_amount, l.dimensions])).toEqual(split
        ? [['1930', 400, { '6': 'P1' }], ['1930', 600, {}], ['2081', -1000, {}]]
        : [['1930', 1000, {}], ['2081', -1000, {}]])
    })

    it.each(['dimensions', 'dimension_values'])('is not shown on a guess when %s cannot be read', async (table) => {
      const books = company({ dimensions: [PROJECTS] })
      books.setTable(table, { data: null, error: { message: 'canceling statement due to statement timeout', code: '57014' } })
      // The code is what makes the answer one to try again (503) and not a fault of ours (500).
      await expect(opening(books)).rejects.toMatchObject({ code: '57014' })
    })

    it('is all there is without the file\'s vouchers', async () => {
      const { voucher_counts, vouchers } = await page(company(), SMALL, {}, { importTransactions: false })
      expect(voucher_counts).toEqual({ to_add: 0, skipped: 0, generated: 1 })
      expect(vouchers.map((v) => v.source_type)).toEqual(['opening_balance'])
    })
  })

  describe('a page that would be too large', () => {
    const size = (value: unknown) => Buffer.byteLength(JSON.stringify(value), 'utf8')

    it('ends before the voucher that does not fit, and the next begins with it', async () => {
      const whole = (await page(company(), LARGE)).vouchers
      const shown = await pages(company(), LARGE, { bytes: 20_000 })
      expect(shown.length).toBeGreaterThan(2)
      expect(shown.every((vouchers) => size(vouchers) <= 20_001)).toBe(true)
      expect(shown.flat()).toEqual(whole)
    })

    it('names a voucher whose lines alone do not fit without them, and goes on', async () => {
      const rows = Array.from({ length: 60 }, (): Row[] => [['1930', '1.00'], ['3001', '-1.00']]).flat()
      const content = [...HEAD, ver('A', 1, '20260110', rows, 'Stor'), ver('A', 2, '20260111', [['1930', '1.00'], ['3001', '-1.00']], 'Liten')]
        .flat().join('\n')
      const { vouchers } = await page(company(), content, { bytes: 2_000 })
      expect(vouchers.map((v) => [v.description, v.amount, v.would_add, v.lines?.length ?? null])).toEqual([
        ['Stor', 60, true, null], ['Liten', 1, true, 2]])
    })
  })

  describe('a cursor', () => {
    const REFUSED = { code: 'VALIDATION_ERROR', message: expect.stringMatching(/^cursor hör till en annan fil eller/), details: { field: 'cursor' } }

    it('is refused for another preview, instead of answering it from the same place', async () => {
      const cursor = (await page(company(), SMALL, { limit: 2 })).nextCursor!
      expect((await page(company(), SMALL, { cursor, limit: 2 })).vouchers.map((v) => v.source_voucher)).toEqual(['A3', 'A4'])
      await expect(page(company(), LARGE, { cursor })).rejects.toMatchObject(REFUSED)
      await expect(page(company(), SMALL, { cursor }, { voucherSeries: 'K' })).rejects.toMatchObject(REFUSED)
      const remapped = inputOf(SMALL)
      remapped.mappings = remapped.mappings.map((m) => (m.sourceAccount === '5010' ? { ...m, targetAccount: '5011' } : m))
      await expect(previewSIEVouchers(company().supabase as unknown as SupabaseClient, 'company-1', SMALL, remapped, YEAR,
        { cursor, limit: 2, bytes: BYTES })).rejects.toMatchObject(REFUSED)
      // The same file in another company, or in one that got earlier bookkeeping since: another number of verifikat.
      await expect(page(company(), SMALL, { cursor }, {}, {}, 'company-2')).rejects.toMatchObject(REFUSED)
      await expect(page(company(), SMALL, { cursor }, {}, { priorActivity: true })).rejects.toMatchObject(REFUSED)
      await expect(page(company(), SMALL, { cursor }, {}, { periodId: 'period-other' })).rejects.toMatchObject(REFUSED)
    })

    it.each(['x', 'bnVsbA', Buffer.from('{"place":-1}').toString('base64url')])('that is no cursor is refused: %s', async (cursor) => {
      const books = company()
      await expect(page(books, SMALL, { cursor })).rejects.toMatchObject(REFUSED)
      expect(books.calls).toEqual([])
    })
  })

  it('refuses what the job refuses before it books anything', async () => {
    const content = SMALL.replaceAll('"P1"', `"${'K'.repeat(41)}"`)
    await expect(page(company(), content)).rejects.toThrow('Ogiltiga dimensionskoder')
  })
})
