/**
 * The append planner (issue #108): one verdict per file voucher, read from
 * the books (sie_append_plan, its rule pinned in tests/pg/sie-append-import),
 * and what the planner makes of it: what is added, what refuses the whole
 * append, what only warns. The books are a scripted Supabase double.
 */
import { createHash } from 'node:crypto'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/vat/filing-record-store', () => ({ listVatFilings: vi.fn() }))
vi.mock('@/lib/company/entity-type', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/entity-type')>()),
  resolveCompanyEntityType: vi.fn(async () => 'aktiebolag'),
}))
vi.mock('@/lib/reports/trial-balance', () => ({ generateTrialBalance: vi.fn(async () => ({ rows: [] })) }))
vi.mock('../sie-continuity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../sie-continuity')>()),
  appendOpeningBalanceDifferences: vi.fn(async () => []),
}))

import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { listVatFilings } from '@/lib/vat/filing-record-store'
import { appendOpeningBalanceDifferences } from '../sie-continuity'
import { parseSIEFile } from '../sie-parser'
import {
  appendBooksByMonth, appendConflictRefusal, appendVoucherImbalance, invalidSkippedVouchers, planSIEAppend,
  prepareSIEAppendParts, readSIEAppendVerdicts, selectSIEAppendEntries, numberedVouchersOf,
  type SIEAppendNumberHolder, type SIEAppendOptions, type SIEAppendVerdict, type SIEAppendVerdictRow,
} from '../sie-append'
import type { SIEPreparedEntry } from '../sie-job-contract'
import { appendJobOptions } from '../sie-jobs'
import { prepareSIEVouchers } from '../sie-import'
import { isYearEndAccount } from '@/lib/bookkeeping/bas-data/result-accounts'
import type { AccountMapping } from '../types'

const ACCOUNTS = ['1930', '3001', '6110', '2890', '8999', '2099', '3740']
const mappings: AccountMapping[] = ACCOUNTS.map((number) => ({
  sourceAccount: number, targetAccount: number, sourceName: 'Konto', targetName: 'Konto',
  confidence: 1, matchType: 'exact', isOverride: false,
}))

function ver(series: string, number: string, date: string, text: string, lines: Array<[string, string]>): string[] {
  return [`#VER ${series} ${number} ${date} "${text}"`, '{', ...lines.map(([account, amount]) => `#TRANS ${account} {} ${amount}`), '}']
}

function sie(...vouchers: string[][]): string {
  return ['#FLAGGA 0', '#PROGRAM "Fortnox" "3.0"', '#SIETYP 4', '#RAR 0 20260101 20261231', ...vouchers.flat()].join('\n')
}

const A1 = ver('A', '1', '20260304', 'Faktura 1', [['1930', '100.00'], ['3001', '-100.00']])
const A2 = ver('A', '2', '20260305', 'Faktura 2', [['1930', '200.00'], ['3001', '-200.00']])
const CARD = ver('""', '""', '20260306', 'Kortköp', [['6110', '50.00'], ['2890', '-50.00']])
const K1 = ver('K', '1', '20260307', 'Kort', [['6110', '30.00'], ['2890', '-30.00']])

/** A completed import of the year: its sealed mappings, and the accounts its verifikat use. */
interface YearImport {
  mappings: AccountMapping[]
  /** The class 9 accounts (every one it maps, unless named), as the job seals them. */
  uses?: string[]
  /** The archived file of an import from before the job sealed them. */
  file?: string
  unreadable?: boolean
  /** Targets other accounts moved. */
  alsoMoved?: string[]
}

interface BookedVerifikat { status?: 'posted' | 'reversed' | 'cancelled'; corrects?: string; reverses?: string; description?: string; furtherMonth?: boolean }

interface Books {
  period?: Record<string, unknown> | null
  base?: string | null
  /** What the year's imports did with rows dated in another month than their voucher, the last import first. */
  rowMonths?: Array<{ program: string; by_month: boolean }>
  /** The year's own import first, then its appends. */
  imports?: YearImport[]
  /** The year holds an import from before import jobs (job_state NULL). */
  legacyImport?: boolean
  /** By sourceId; a voucher asked about part by part, by the part's day, or its day and source type. */
  verdicts?: Record<string, SIEAppendVerdict>
  /** By sourceId: the source numbers of the verifikat a possible duplicate looks like. */
  alike?: Record<string, Array<{ series: string | null; number: number }>>
  /** By source number ("A2"): the verifikat of another program's file that has it. */
  held?: Record<string, SIEAppendNumberHolder>
  series?: string[]
  lockedThrough?: string | null
  nextYear?: Record<string, unknown> | null
  /** The verifikat of the books by their number; 'entry-A1' is the one a verdict of A1 names, posted unless said. */
  entries?: Record<string, BookedVerifikat>
}

const OPEN_YEAR = { id: 'period-2026', name: '2026', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false,
  locked_at: null, closed_externally: null, closing_entry_id: null }

let planRequests: Array<Record<string, unknown>> = []
/** The imports whose sealed mappings were read. */
let mappingsRead: unknown[] = []

/** The books, answered per table; sie_append_plan answers by sourceId. */
function books(config: Books = {}): SupabaseClient {
  const imports = (config.imports ?? []).map(({ mappings: rows, uses, file, unreadable, alsoMoved = [] }, i) => {
    const class9 = rows.filter((m) => m.sourceAccount.startsWith('9') && (uses ?? [m.sourceAccount]).includes(m.sourceAccount))
    const hash = createHash('sha256').update(file ?? '').digest('hex')
    return { id: `import-${i}`, company_id: 'company-1', file_hash: hash, file_storage_path: `company-1/sie-jobs/${hash}.se`, file: unreadable ? undefined : file, rows,
      class9: file === undefined ? Object.fromEntries(class9.map((m) => [m.sourceAccount, 0])) : null,
      movements: [...class9.map((m) => m.targetAccount), ...alsoMoved].map((account) => [account, 0]) }
  })
  const mock = createTableMockSupabase({
    fiscal_periods: (calls) => calls.some((c) => c.method === 'gt')
      ? { data: config.nextYear ?? null }
      : { data: config.period === undefined ? OPEN_YEAR : config.period },
    // The legacy reading goes through whereSieImportInPlace (its `or`).
    sie_imports: (calls) => {
      if (calls.some((c) => c.method === 'or')) return { data: config.legacyImport ? [{ id: 'legacy-import' }] : [] }
      const columns = String(calls.find((c) => c.method === 'select')?.args[0])
      // Which of the imports booked rows by month (fetchOtherParts).
      if (columns === 'id' && calls.some((c) => c.method === 'in')) return { data: [{ id: 'base-import' }] }
      if (columns.includes('class9:')) return { data: imports }
      if (columns.startsWith('mappings:')) {
        const id = calls.find((c) => c.method === 'eq' && c.args[0] === 'id')?.args[1]
        mappingsRead.push(id)
        return { data: { mappings: imports.find((row) => row.id === id)?.rows ?? null } }
      }
      if (columns.startsWith('program:')) return { data: config.rowMonths ?? [] }
      return { data: config.base === null ? null : { id: config.base ?? 'base-import' } }
    },
    chart_of_accounts: { data: ACCOUNTS.map((n) => ({ id: `acc-${n}`, account_number: n })) },
    voucher_sequences: { data: (config.series ?? ['A']).map((s) => ({ voucher_series: s })) },
    company_settings: { data: { bookkeeping_locked_through: config.lockedThrough ?? null } },
    journal_entries: (calls) => ({ data: Object.entries<BookedVerifikat>({ A1: {}, ...config.entries }).map(([voucher, entry]) => ({
      id: `entry-${voucher}`, company_id: 'company-1', fiscal_period_id: OPEN_YEAR.id, status: entry.status ?? 'posted', description: entry.description ?? 'Faktura', import_batch_id: 'base-import',
      source_voucher_series: 'A', source_voucher_number: entry.furtherMonth ? null : Number(voucher.slice(1)),
      correction_of_id: entry.corrects ? `entry-${entry.corrects}` : null, reverses_id: entry.reverses ? `entry-${entry.reverses}` : null, voucher_series: 'A', voucher_number: Number(voucher.slice(1)) }))
      .filter((row) => calls.every(({ method, args: [column, value] }) => {
        const held = row[column as keyof typeof row]
        if (method === 'eq' || method === 'is') return held === value
        if (method === 'in') return (value as unknown[]).includes(held)
        return true
      })) }),
    journal_entry_rattelse_log: { data: [] },
    'rpc:sie_append_plan': () => {
      const args = mock.findCalls('rpc:sie_append_plan', 'rpc').at(-1)![0] as Record<string, unknown>
      planRequests.push(args)
      return {
        data: (args.p_entries as SIEPreparedEntry[]).map((entry) => {
          const verdict = (entry.sourceOrdinal < 0 ? config.verdicts?.[`${entry.date} ${entry.sourceType}`] ?? config.verdicts?.[entry.date]
            : config.verdicts?.[entry.sourceId]) ?? 'new'
          return { sourceOrdinal: entry.sourceOrdinal, verdict, entryId: verdict === 'new' ? null : `entry-${entry.sourceId}`,
            voucher: verdict === 'new' ? null : entry.sourceId,
            ...(config.alike?.[entry.sourceId] ? { alikeSources: config.alike[entry.sourceId] } : {}),
            ...(config.held?.[`${entry.sourceSeries}${entry.sourceNumber}`] ? { numberHeld: config.held[`${entry.sourceSeries}${entry.sourceNumber}`] } : {}) }
        }),
      }
    },
  })
  const storage = { from: () => ({ download: async (path: string) => {
    const content = imports.find((row) => row.file !== undefined && row.file_storage_path === path)?.file
    return content === undefined ? { data: null, error: { message: 'Object not found' } } : { data: new Blob([content]), error: null }
  } }) }
  return { ...mock.supabase, storage } as unknown as SupabaseClient
}

beforeEach(() => {
  vi.clearAllMocks()
  planRequests = []
  mappingsRead = []
  vi.mocked(listVatFilings).mockResolvedValue([])
})

describe('planSIEAppend', () => {
  it('adds only what the books do not hold, and reads source numbers within the file\'s program', async () => {
    const plan = await planSIEAppend(books({ verdicts: { A1: 'present' } }), 'company-1', parseSIEFile(sie(A1, A2)), mappings)
    expect(plan.refusal).toBeNull()
    expect(plan).toMatchObject({ fiscalPeriodId: 'period-2026', baseImportId: 'base-import' })
    expect(plan.counts).toEqual({ total: 2, present: 1, conflicts: 0, possibleDuplicates: 0, new: 1, toAdd: 1 })
    expect(plan.vouchers.map((v) => [v.sourceId, v.verdict, v.amount])).toEqual([['A2', 'new', 200]])
    expect(planRequests[0]).toMatchObject({ p_company_id: 'company-1', p_period_id: 'period-2026', p_source_program: 'Fortnox' })
  })

  describe('a voucher with the date and lines of a booked one', () => {
    const TWIN = ver('B', '7', '20260304', 'Faktura 7', [['1930', '100.00'], ['3001', '-100.00']])
    const a1 = { series: 'A', number: 1 }
    const planned = async (file: string, alike?: Books['alike'], options: SIEAppendOptions = {}) => {
      const plan = await planSIEAppend(books({ verdicts: { A1: 'present', B7: 'possible_duplicate' }, alike }), 'company-1',
        parseSIEFile(file), mappings, options)
      return { duplicates: plan.counts.possibleDuplicates, vouchers: plan.vouchers.map((v) => [v.sourceId, v.verdict, v.matchedVoucher]),
        toAdd: plan.counts.toAdd, refusal: plan.refusal?.code }
    }

    it('is added when the file holds the booked one too: the source system has both', async () => {
      expect(await planned(sie(A1, TWIN), { B7: [a1] }))
        .toEqual({ duplicates: 0, vouchers: [['B7', 'new', null]], toAdd: 1, refusal: undefined })
    })

    it.each([
      ['the file no longer holds the booked one, which may have got this number', sie(TWIN, A2), [a1]],
      ['one of several booked is not in the file', sie(A1, TWIN), [a1, { series: 'C', number: 4 }]],
      ['one of them has no number the books can name', sie(A1, TWIN), undefined],
      ['the file holds the booked one with other rows: it was corrected here since', sie(ver('A', '1', '20260304', 'Faktura 1', [['1930', '90.00'], ['3001', '-90.00']]), TWIN), [a1]],
      ['the file holds the booked one on another date', sie(ver('A', '1', '20260305', 'Faktura 1', [['1930', '100.00'], ['3001', '-100.00']]), TWIN), [a1]],
    ])('is still left out when %s', async (_why, file, sources) => {
      const plan = await planned(file, sources && { B7: sources })
      expect(plan).toMatchObject({ duplicates: 1 })
      expect(plan.vouchers).toContainEqual(['B7', 'possible_duplicate', 'B7'])
    })

    it('is still left out when it has no number of its own: the same voucher written twice', async () => {
      const plan = await planSIEAppend(books({ verdicts: { A1: 'present', 'A1#2': 'possible_duplicate' }, alike: { 'A1#2': [a1] } }), 'company-1',
        parseSIEFile(sie(A1, A1)), mappings)
      expect(plan.vouchers.map((v) => [v.sourceId, v.verdict])).toEqual([['A1#2', 'possible_duplicate']])
    })

    it('is judged by the whole file when only a part of its vouchers is asked about, and the file is read once', async () => {
      const parsed = parseSIEFile(sie(A1, TWIN, ver('B', '8', '20260304', 'Faktura 8', [['1930', '100.00'], ['3001', '-100.00']])))
      const twin = prepareSIEVouchers(parsed, new Map(ACCOUNTS.map((n) => [n, n])), 'B', 'batch',
        { startOrdinal: 0, accountIds: new Map(ACCOUNTS.map((n) => [n, `id-${n}`])) }).preparedEntries.slice(1)
      const read = vi.fn(async () => numberedVouchersOf(parsed.vouchers))
      const asked = (config: Books) => readSIEAppendVerdicts(books(config), 'company-1', 'period-2026', 'Fortnox', twin, read)
      expect((await asked({ verdicts: { B7: 'possible_duplicate', B8: 'possible_duplicate' }, alike: { B7: [a1], B8: [a1] } }))).toEqual(new Map(
        [1, 2].map((ordinal) => [ordinal, { sourceOrdinal: ordinal, verdict: 'new', entryId: null, voucher: null }])))
      expect(read).toHaveBeenCalledTimes(1)
      // Nothing to ask the file for.
      expect((await asked({ verdicts: { B7: 'possible_duplicate' } })).get(1)?.verdict).toBe('possible_duplicate')
      expect(read).toHaveBeenCalledTimes(1)
    })
  })

  // The database lets one posted import of the year have a series and number, whatever program its file came from
  // (journal_import_source_owned_idx): an append that did not know planned it, and the writer refused it.
  describe('a voucher whose number a verifikat from another program\'s file has', () => {
    const otherImport = { importId: 'import-9', filename: 'komplettering.se' }
    const holder: SIEAppendNumberHolder = { entryId: 'entry-A9', voucher: 'A9', ...otherImport }
    const planned = (config: Books, options: SIEAppendOptions = {}, file = sie(A1, A2, K1)) =>
      planSIEAppend(books({ verdicts: { A1: 'present' }, ...config }), 'company-1', parseSIEFile(file), mappings, options)

    it('is a conflict: the verifikat and its file are named, with what to do', async () => {
      const plan = await planned({ held: { A2: holder } })
      expect(plan.refusal).toEqual({
        code: 'SIE_IMPORT_APPEND_CONFLICT',
        message: '1 av filens verifikationer har samma nummer som en verifikation från en annan fil, komplettering.se: A2 (bokförd som A9). ' +
          'Ett nummer kan bara användas en gång i varje serie och räkenskapsår. ' +
          'Ska filens verifikation in: återför hela den bokförda och försök igen. Saknas en affärshändelse i bokföringen efter det: bokför den på nytt. ' +
          'Är det olika affärshändelser kan filens verifikation i stället få en egen serie i filen.',
        messageEn: "1 of the file's vouchers has the same number as a voucher from another file, komplettering.se: A2 (booked as A9). " +
          'A number can be used only once in each series and fiscal year. ' +
          "If the file's voucher is to go in, reverse the whole of the booked one and try again. If an event is then missing from the books, book it anew. " +
          "If they are different events, the file's voucher can be given a series of its own in the file instead.",
        details: { conflicts: [{ sourceId: 'A2', voucher: 'A9', otherImport }] },
      })
      expect(plan.counts).toEqual({ total: 3, present: 1, conflicts: 1, possibleDuplicates: 0, new: 1, toAdd: 1 })
      expect(plan.vouchers.map((v) => [v.sourceId, v.verdict, v.matchedVoucher])).toEqual([['A2', 'conflict', 'A9'], ['K1', 'new', null]])
    })

    // Only its first month has the number. Reversed alone, it would leave the other beside the file's voucher.
    it('is named with every month when it was booked by its rows\' months, or what stands in the place of one', async () => {
      const MAY_AND_JUNE = { A9: { description: 'Hyra (del 1 av 2)' }, A10: { furtherMonth: true, description: 'Hyra (A9 i filen, daterad 2026-05-31, del 2 av 2)' } }
      const named = async (entries: Books['entries'], options?: SIEAppendOptions, verdicts: Books['verdicts'] = { A1: 'present' }) =>
        (await planned({ held: { A2: holder }, entries, verdicts }, options)).refusal
      const both = await named(MAY_AND_JUNE)
      expect(both?.details).toEqual({ conflicts: [{ sourceId: 'A2', voucher: 'A9, A10', otherImport }] })
      expect(both?.message).toContain('komplettering.se: A2 (bokförd som A9, A10). ')
      expect(both?.messageEn).toContain('komplettering.se: A2 (booked as A9, A10). ')
      const corrected = await named({ ...MAY_AND_JUNE, A10: { ...MAY_AND_JUNE.A10, status: 'reversed' }, A11: { corrects: 'A10' } })
      expect(corrected?.details).toEqual({ conflicts: [{ sourceId: 'A2', voucher: 'A9, A11', otherImport }] })
      const included = await named(MAY_AND_JUNE, { includePossibleDuplicates: true }, { A1: 'present', A2: 'possible_duplicate' })
      expect(included?.details).toEqual({ conflicts: [{ sourceId: 'A2', voucher: 'A9, A10', otherImport }] })
      // Corrected out of a locked month A9 stays posted, with the number: reversing A11 would not give it back.
      const locked = await named({ A9: {}, A10: { reverses: 'A9' }, A11: { corrects: 'A9' } })
      expect(locked?.details).toEqual({ conflicts: [{ sourceId: 'A2', voucher: 'A9', otherImport }] })
    })

    it('does not advise to undo or replace an import, which takes out the vouchers that only it has', async () => {
      const { refusal } = await planned({ held: { A2: holder, K1: { ...holder, voucher: 'K1' } } })
      expect(refusal?.message).toContain('2 av filens verifikationer har samma nummer som verifikationer från en annan fil, komplettering.se: A2 (bokförd som A9), K1. Ett')
      expect(refusal?.messageEn).toContain("2 of the file's vouchers have the same numbers as vouchers from another file, komplettering.se: A2 (booked as A9), K1. A")
      expect(refusal?.message).not.toMatch(/ångra|ersätt/i)
      expect(refusal?.messageEn).not.toMatch(/undo|replace/i)
    })

    it('is left out as before when it looks booked, and refuses the append only when the user includes it', async () => {
      const looksBooked: Books = { verdicts: { A1: 'present', A2: 'possible_duplicate' }, held: { A2: { ...holder, voucher: 'A2' } } }
      const left = await planned(looksBooked)
      expect([left.refusal, left.counts.possibleDuplicates, left.counts.toAdd]).toEqual([null, 1, 1])
      const included = await planned(looksBooked, { includePossibleDuplicates: true })
      expect(included.refusal?.details).toEqual({ conflicts: [{ sourceId: 'A2', voucher: 'A2', otherImport }] })
      // Still counted: the wizard shows the choice to include them by this count, and it must be possible to take back.
      expect(included.counts).toMatchObject({ conflicts: 1, possibleDuplicates: 1, toAdd: 1 })
    })

    it('is one also when it is the second of two equal sales, which is added otherwise', async () => {
      const twin = ver('B', '7', '20260304', 'Faktura 7', [['1930', '100.00'], ['3001', '-100.00']])
      const equal: Books = { verdicts: { A1: 'present', B7: 'possible_duplicate' }, alike: { B7: [{ series: 'A', number: 1 }] } }
      expect((await planned(equal, {}, sie(A1, twin))).counts).toMatchObject({ new: 1, toAdd: 1 })
      expect((await planned({ ...equal, held: { B7: holder } }, {}, sie(A1, twin))).refusal?.details)
        .toEqual({ conflicts: [{ sourceId: 'B7', voucher: 'A9', otherImport }] })
    })

    it('is named file by file, with the advice once, beside a voucher that has changed in its own program', async () => {
      const { refusal } = await planned({ verdicts: { A1: 'conflict' }, held: { A2: holder, K1: { ...holder, voucher: 'K1', importId: 'import-10', filename: 'kort.se' } } })
      expect(refusal?.message).toMatch(new RegExp('^1 av filens verifikationer har samma nummer som bokförda verifikationer men annat innehåll: A1\\. .*' +
        'från en annan fil, komplettering\\.se: A2 \\(bokförd som A9\\)\\. 1 av [^:]* från en annan fil, kort\\.se: K1\\. Ett nummer'))
      expect(refusal?.message.split('Ska filens verifikation in')).toHaveLength(2)
    })
  })

  it('asks the books with the numbers a voucher holds, and adds it without them (crm#1599)', async () => {
    // A2 cancelled in the source: every row struck, nothing to book.
    const cancelled = ['#VER A 2 20260305 "Makulerad"', '{', '#BTRANS 1930 {} 200.00', '#BTRANS 3001 {} -200.00', '}']
    const A3 = ver('A', '3', '20260306', 'Faktura 3', [['1930', '300.00'], ['3001', '-300.00']])
    const plan = await planSIEAppend(books({ verdicts: { A1: 'present' } }), 'company-1', parseSIEFile(sie(A1, cancelled, A3)), mappings)
    expect(plan.refusal).toBeNull()
    // The plan sees the hold: sie_append_plan matches a voucher whose stored
    // hash kept numberGap (written before the writer left it out) as well.
    // The cancelled A2 is asked for without lines (changedLeftOutVouchers).
    const sent = planRequests.flatMap((r) => r.p_entries as SIEPreparedEntry[]).filter((e) => e.lines.length > 0)
    expect(sent.map((e) => [e.sourceId, e.numberGap?.count ?? 0])).toEqual([['A1', 0], ['A3', 1]])
    expect(plan.counts).toMatchObject({ new: 1, toAdd: 1 })
  })

  it('skips a possible duplicate by default and books it when the user includes it', async () => {
    const parsed = () => parseSIEFile(sie(A1, CARD))
    const config = { verdicts: { A1: 'present', '#2': 'possible_duplicate' } as Record<string, SIEAppendVerdict> }
    const skipped = await planSIEAppend(books(config), 'company-1', parsed(), mappings)
    expect(skipped.refusal?.code).toBe('SIE_IMPORT_APPEND_NOTHING_NEW')
    expect(skipped.refusal?.message).toContain('1 ser ut som dubbletter')
    const included = await planSIEAppend(books(config), 'company-1', parsed(), mappings, { includePossibleDuplicates: true })
    expect(included.refusal).toBeNull()
    expect(included.counts).toMatchObject({ possibleDuplicates: 1, toAdd: 1 })
  })

  it('refuses the whole append when a booked voucher changed, naming it', async () => {
    const plan = await planSIEAppend(books({ verdicts: { A1: 'conflict' } }), 'company-1', parseSIEFile(sie(A1, A2)), mappings)
    expect(plan.refusal?.code).toBe('SIE_IMPORT_APPEND_CONFLICT')
    expect(plan.refusal?.message).toContain('A1')
    expect(plan.refusal?.details).toEqual({ conflicts: [{ sourceId: 'A1', voucher: 'A1' }] })
  })

  it('refuses a file whose #IB differs from what the year opens on', async () => {
    vi.mocked(appendOpeningBalanceDifferences).mockResolvedValueOnce([{ account: '1930', file: 500, books: 400, difference: -100 }])
    const withIb = sie(A2).replace('#RAR 0 20260101 20261231', '#RAR 0 20260101 20261231\n#IB 0 1930 500.00\n#IB 0 2099 -500.00')
    const plan = await planSIEAppend(books(), 'company-1', parseSIEFile(withIb), mappings)
    expect(plan.refusal?.code).toBe('SIE_IMPORT_APPEND_OPENING_BALANCE_DIFFERS')
    expect(plan.refusal?.message).toContain('1930 (filen 500, bokfört 400)')
  })

  describe('a new year the source system created while the old one is still booked', () => {
    // The #IB is the balance of the day the year was created; the #UB -1 is
    // the old year as booked since. Its result is not on 2099 yet.
    const file = (previousBank: string | null, ...vouchers: string[][]) => parseSIEFile(sie(...vouchers)
      .replace('#RAR 0 20260101 20261231', ['#RAR 0 20260101 20261231', '#RAR -1 20250101 20251231', '#IB 0 1930 500.00',
        ...(previousBank ? [`#UB -1 1930 ${previousBank}`] : [])].join('\n')))
    const booksOpenOn = (amount: number) => vi.mocked(appendOpeningBalanceDifferences).mockResolvedValueOnce([
      ...(amount === 500 ? [] : [{ account: '1930', file: 500, books: amount, difference: amount - 500 }]),
      { account: '2099', file: 0, books: -amount, difference: -amount }])

    it('has nothing to add from a year without vouchers, whatever its #IB', async () => {
      const plan = await planSIEAppend(books(), 'company-1', file(null), mappings)
      expect(plan.refusal?.code).toBe('SIE_IMPORT_APPEND_NOTHING_NEW')
      expect(appendOpeningBalanceDifferences).not.toHaveBeenCalled()
    })

    it('adds its vouchers when the books open on the file\'s own #UB -1, and names the difference', async () => {
      booksOpenOn(400)
      const plan = await planSIEAppend(books(), 'company-1', file('400.00', A2), mappings)
      expect(plan.refusal).toBeNull()
      expect(plan.counts.toAdd).toBe(1)
      expect(plan.warnings).toEqual([expect.stringContaining('på 2 konton: 1930 (filen 500, bokfört 400), 2099 (filen 0, bokfört -400)')])
      expect(plan.warnings[0]).toContain('ändrades för hand')
    })

    it('adds its vouchers when only the old year\'s result differs, on 2099', async () => {
      booksOpenOn(500)
      const plan = await planSIEAppend(books(), 'company-1', file('500.00', A2), mappings)
      expect(plan.refusal).toBeNull()
      expect(plan.counts.toAdd).toBe(1)
      expect(plan.warnings[0]).toContain('på 1 konto: 2099')
      expect(plan.warnings[0]).not.toContain('ändrades för hand')
    })

    it.each([
      ['differs from the #UB -1 too: one side holds a voucher the other does not', '450.00'],
      ['has no #UB -1 to be judged by', null],
    ])('refuses its vouchers when the books\' opening balance %s', async (_case, previousBank) => {
      booksOpenOn(400)
      const plan = await planSIEAppend(books(), 'company-1', file(previousBank, A2), mappings)
      expect(plan.refusal?.code).toBe('SIE_IMPORT_APPEND_OPENING_BALANCE_DIFFERS')
    })

    // The year's import books what an #IB lacks to balance on 2099, so the
    // books never open on such an #IB: here they do on every other account.
    it('adds its vouchers when 2099 holds just what the #IB lacks to balance, without a #UB -1', async () => {
      booksOpenOn(500)
      const plan = await planSIEAppend(books(), 'company-1', file(null, A2), mappings)
      expect(plan.refusal).toBeNull()
      expect(plan.counts.toAdd).toBe(1)
      expect(plan.warnings).toEqual([expect.stringContaining('500 saknas för att den ska gå jämnt ut, och är bokfört på 2099')])
    })

    it.each([
      ['2099 holds another amount than the #IB lacks', [{ account: '2099', file: 0, books: -450, difference: -450 }]],
      ['what the #IB lacks is on another account', [{ account: '2091', file: 0, books: -500, difference: -500 }]],
      ['another account differs too', [{ account: '2099', file: 0, books: -500, difference: -500 },
        { account: '2440', file: 0, books: 30, difference: 30 }]],
    ])('refuses its vouchers without a #UB -1 when %s', async (_case, differences) => {
      vi.mocked(appendOpeningBalanceDifferences).mockResolvedValueOnce(differences)
      const plan = await planSIEAppend(books(), 'company-1', file(null, A2), mappings)
      expect(plan.refusal?.code).toBe('SIE_IMPORT_APPEND_OPENING_BALANCE_DIFFERS')
    })

    it('refuses its vouchers when what the #IB lacks is on an account without a target', async () => {
      booksOpenOn(500)
      const parsed = file(null, A2)
      parsed.openingBalances.push({ yearIndex: 0, account: '0999', amount: -500 })
      const plan = await planSIEAppend(books(), 'company-1', parsed, mappings)
      expect(plan.refusal?.code).toBe('SIE_IMPORT_APPEND_OPENING_BALANCE_DIFFERS')
    })

    // A cost the owner paid is booked on an equity account and a result
    // account only: the bank agrees, 2018 does not.
    it('refuses when only an equity account and the result differ', async () => {
      vi.mocked(appendOpeningBalanceDifferences).mockResolvedValueOnce([
        { account: '1930', file: 500, books: 400, difference: -100 },
        { account: '2018', file: 0, books: -30, difference: -30 },
        { account: '2099', file: 0, books: -370, difference: -370 }])
      const plan = await planSIEAppend(books(), 'company-1', file('400.00', A2), mappings)
      expect(plan.refusal?.code).toBe('SIE_IMPORT_APPEND_OPENING_BALANCE_DIFFERS')
    })
  })

  it('is strict about balance: a voucher 0.50 off refuses, where the import books 3740 öresutjämning', async () => {
    const off = ver('A', '3', '20260308', 'Avrundad', [['1930', '100.50'], ['3001', '-100.00']])
    const plan = await planSIEAppend(books(), 'company-1', parseSIEFile(sie(off)), mappings)
    expect(plan.refusal?.code).toBe('SIE_IMPORT_APPEND_INVALID_VOUCHERS')
    expect(plan.refusal?.message).toContain('A3')
  })

  it('refuses an unmapped account in a new voucher', async () => {
    const plan = await planSIEAppend(books(), 'company-1', parseSIEFile(sie(A2)),
      mappings.filter((m) => m.sourceAccount !== '3001'))
    expect(plan.refusal?.code).toBe('SIE_IMPORT_APPEND_INVALID_VOUCHERS')
    expect(plan.refusal?.message).toContain('konton utan koppling: A2')
  })

  describe('a new voucher on an unmapped account that moves no balance', () => {
    const system = (number: string, ...rows: Array<[string, string]>) => ver('A', number, '20260309', 'System', rows)
    const plan = (...vouchers: string[][]) => planSIEAppend(books(), 'company-1', parseSIEFile(sie(...vouchers)), mappings)

    it('is left out and named, and the others are added', async () => {
      const one = await plan(A2, system('3', ['0099', '50.00'], ['0099', '-50.00']))
      expect(one.refusal).toBeNull()
      expect(one.counts.toAdd).toBe(1)
      expect(one.vouchers.map((v) => v.sourceId)).toEqual(['A2'])
      expect(one.warnings).toEqual(['Verifikation A3 bokförs inte: den är på ett konto utan målkonto och ändrar inget saldo.'])
      const two = await plan(A2, system('3', ['0099', '50.00'], ['0099', '-50.00']), system('4', ['0099', '0.00']))
      expect(two.warnings).toEqual(['2 verifikationer bokförs inte: A3, A4. De är på konton utan målkonto och ändrar inga saldon.'])
    })

    it('is nothing new on its own', async () => {
      expect((await plan(system('3', ['0099', '50.00'], ['0099', '-50.00']))).refusal?.code).toBe('SIE_IMPORT_APPEND_NOTHING_NEW')
    })

    it('refuses when the books hold its number: booked with amounts, and changed since', async () => {
      const file = parseSIEFile(sie(A2, system('3', ['0099', '50.00'], ['0099', '-50.00'])))
      const { refusal, counts } = await planSIEAppend(books({ verdicts: { A3: 'conflict' } }), 'company-1', file, mappings)
      expect(refusal?.code).toBe('SIE_IMPORT_APPEND_CONFLICT')
      expect(refusal?.message).toContain('A3')
      expect(counts.conflicts).toBe(1)
      const asked = planRequests.flatMap((r) => r.p_entries as SIEPreparedEntry[]).find((e) => e.sourceId === 'A3')
      expect(asked).toMatchObject({ sourceSeries: 'A', sourceNumber: 3, lines: [] })
    })

    it('still refuses when a mapped account on it moves', async () => {
      const { refusal } = await plan(A2, system('3', ['0099', '50.00'], ['0099', '-50.00'], ['1930', '10.00'], ['3001', '-10.00']))
      expect(refusal?.code).toBe('SIE_IMPORT_APPEND_INVALID_VOUCHERS')
      expect(refusal?.message).toContain('konton utan koppling: A3')
    })
  })

  describe('a voucher the file has no amounts on, as one the source system has cancelled', () => {
    const emptied: Record<string, string[]> = {
      'zero rows': ver('A', '1', '20260304', 'Faktura 1', [['1930', '0.00'], ['3001', '0.00']]),
      'only the rows struck': ['#VER A 1 20260304 "Faktura 1"', '{', '#BTRANS 1930 {} 100.00', '#BTRANS 3001 {} -100.00', '}'],
    }
    const plan = (file: string[], config: Books = {}) => planSIEAppend(books(config), 'company-1', parseSIEFile(sie(file, A2)), mappings)

    it.each(Object.entries(emptied))('refuses when it is booked with amounts: %s', async (_what, file) => {
      const { refusal, counts } = await plan(file, { verdicts: { A1: 'conflict' } })
      expect(refusal?.code).toBe('SIE_IMPORT_APPEND_CONFLICT')
      expect(refusal?.message).toBe('En bokförd verifikation har inga belopp längre i filen: A1. ' +
        'Är den makulerad i det gamla programmet: återför den i bokföringen också och försök igen.')
      expect(refusal?.details).toEqual({ conflicts: [{ sourceId: 'A1', voucher: 'A1', emptied: true }] })
      expect(counts.conflicts).toBe(1)
    })

    const CORRECTED = { A1: { status: 'reversed' }, A57: { corrects: 'A1' } } satisfies Books['entries']
    const PARTS = { A1: { description: 'Hyra (del 1 av 2)' }, A40: { furtherMonth: true, description: 'Hyra (A1 i filen, daterad 2026-05-31, del 2 av 2)' },
      A41: { furtherMonth: true, description: 'Hyra (A11 i filen, daterad 2026-05-31, del 2 av 2)' },
      A42: { furtherMonth: true, description: 'Hyra (A1 i filen, numret upprepas, daterad 2026-05-31, del 2 av 2)' } } satisfies Books['entries']
    it.each<[string, Books['entries'], string | null]>([
      ['the company has reversed it', { A1: { status: 'reversed' } }, null],
      ['it is corrected', CORRECTED, 'A57'],
      ['its correction is reversed', { ...CORRECTED, A57: { status: 'reversed', corrects: 'A1' } }, null],
      ['its correction is corrected', { ...CORRECTED, A57: { status: 'reversed', corrects: 'A1' }, A58: { corrects: 'A57' } }, 'A58'],
      ['a correction of it was never booked', { ...CORRECTED, A57: { status: 'cancelled', corrects: 'A1' } }, null],
      ['it was corrected out of a locked month', { A56: { reverses: 'A1' }, A57: { corrects: 'A1' } }, 'A57'],
      ['it was corrected out of a locked month, and the correction is reversed', { A56: { reverses: 'A1' }, A57: { status: 'reversed', corrects: 'A1' } }, null],
      ['its own text speaks of parts', { A1: { description: 'Leasing (del 1 av 12)', status: 'reversed' } }, null],
      ['it is booked by month', PARTS, 'A1, A40'],
      ['one month of it is reversed', { ...PARTS, A1: { ...PARTS.A1, status: 'reversed' } }, 'A40'],
      ['every month of it is reversed', { ...PARTS, A1: { ...PARTS.A1, status: 'reversed' }, A40: { ...PARTS.A40, status: 'reversed' } }, null],
    ])('is stopped by what still stands in the books: %s', async (_what, entries, standing) => {
      const { refusal, counts } = await plan(emptied['zero rows'], { verdicts: { A1: 'conflict' }, entries })
      expect(refusal?.details).toEqual(standing ? { conflicts: [{ sourceId: 'A1', voucher: standing, emptied: true }] } : undefined)
      if (standing) expect(refusal?.message).toContain(standing === 'A1' ? ': A1. ' : `: A1 (bokförd som ${standing}). `)
      expect(counts).toMatchObject({ conflicts: standing ? 1 : 0, toAdd: 1 })
    })

    it('stops an append without advice when a month of it is not found', async () => {
      const { refusal } = await plan(emptied['zero rows'], { verdicts: { A1: 'conflict' }, entries: { A1: { status: 'reversed' },
        A40: { furtherMonth: true, status: 'reversed', description: 'Hyra (A1 i filen, daterad 2026-05-31, del 2 av 3)' } } })
      expect(refusal?.details).toEqual({ conflicts: [{ sourceId: 'A1', voucher: 'A1' }] })
      expect(refusal?.message).not.toContain('återför')
    })

    it('is left out without a word when the books never held it', async () => {
      const { refusal, counts, warnings } = await plan(emptied['zero rows'])
      expect(refusal).toBeNull()
      expect(counts.toAdd).toBe(1)
      expect(warnings).toEqual([])
    })
  })

  it('refuses a closed or locked year with the import\'s own sentence', async () => {
    const plan = await planSIEAppend(books({ period: { ...OPEN_YEAR, locked_at: '2026-06-30T00:00:00Z' } }), 'company-1',
      parseSIEFile(sie(A2)), mappings)
    expect(plan.refusal?.code).toBe('SIE_IMPORT_PERIOD_LOCKED')
    expect(plan.refusal?.message).toContain('är låst')
    expect(planRequests).toHaveLength(0)
  })

  it('refuses a new voucher behind the company lock date', async () => {
    const plan = await planSIEAppend(books({ lockedThrough: '2026-03-31' }), 'company-1', parseSIEFile(sie(A2)), mappings)
    expect(plan.refusal?.code).toBe('SIE_IMPORT_PERIOD_LOCKED')
    expect(plan.refusal?.message).toContain('låst t.o.m. 2026-03-31')
  })

  it('refuses a year without an import to add to', async () => {
    const plan = await planSIEAppend(books({ base: null }), 'company-1', parseSIEFile(sie(A2)), mappings)
    expect(plan.refusal?.code).toBe('SIE_IMPORT_APPEND_NO_BASE')
    expect(plan.refusal?.message).toContain('Importera filen som en vanlig import')
    expect(planRequests).toHaveLength(0)
  })

  it('names the way out when the year\'s import is from before import jobs (crm#1816)', async () => {
    const supabase = books({ base: null, legacyImport: true })
    const plan = await planSIEAppend(supabase, 'company-1', parseSIEFile(sie(A2)), mappings)
    // Still a refusal: a legacy import is never an append base.
    expect(plan.refusal?.code).toBe('SIE_IMPORT_APPEND_NO_BASE')
    expect(plan.baseImportId).toBeNull()
    expect(plan.refusal?.details).toEqual({ fiscal_period_id: 'period-2026', reason: 'legacy_import' })
    expect(plan.refusal?.message).toContain('Bokföring > Ny verifikation')
    expect(plan.refusal?.message).not.toContain('vanlig import')
    expect(planRequests).toHaveLength(0)
  })

  it('maps a series the year lacks and lists the year\'s own', async () => {
    const plan = await planSIEAppend(books({ series: ['A', 'B'] }), 'company-1', parseSIEFile(sie(A2, K1)), mappings,
      { seriesMap: { K: 'A' } })
    expect(plan.series).toEqual([
      { source: 'A', target: 'A', exists: true, vouchers: 1 },
      { source: 'K', target: 'A', exists: false, vouchers: 1 },
    ])
    expect(plan.yearSeries).toEqual(['A', 'B'])
    expect(plan.vouchers.find((v) => v.sourceId === 'K1')?.series).toBe('A')
  })

  it('warns about a filed VAT period and about year-end vouchers while next year has a posted IB', async () => {
    vi.mocked(listVatFilings).mockResolvedValue([{ tax_period: '2026-03', period_start: '2026-03-01', period_end: '2026-03-31' }] as never)
    const closing = ver('A', '9', '20261231', 'Årets resultat', [['8999', '100.00'], ['2099', '-100.00']])
    const plan = await planSIEAppend(books({ nextYear: { id: 'p-2027', name: '2027', opening_balance_entry_id: 'ib-2027' } }),
      'company-1', parseSIEFile(sie(A2, closing)), mappings)
    expect(plan.refusal).toBeNull()
    expect(plan.vouchers.map((v) => [v.sourceId, v.yearEnd])).toEqual([['A2', false], ['A9', true]])
    expect(plan.warnings).toHaveLength(2)
    expect(plan.warnings[0]).toContain('Momsdeklarationen för 2026-03 är redan inlämnad')
    expect(plan.warnings[1]).toContain('Räkenskapsåret 2027 har redan en bokförd ingående balans')
  })
})

describe('selectSIEAppendEntries', () => {
  const entry = (sourceOrdinal: number, sourceId: string, series = 'A') =>
    ({ sourceOrdinal, sourceId, series, lines: [] }) as unknown as SIEPreparedEntry
  const row = (sourceOrdinal: number, verdict: SIEAppendVerdict): SIEAppendVerdictRow =>
    ({ sourceOrdinal, verdict, entryId: null, voucher: verdict === 'new' ? null : `A${sourceOrdinal}` })
  const balanced = { lines: [{ account: '1930', amount: 10 }, { account: '3001', amount: -10 }] }
  const map = new Map([['1930', '1930'], ['3001', '3001']])

  it('applies each verdict and the series map', () => {
    const verdicts = new Map([[0, row(0, 'present')], [1, row(1, 'conflict')], [2, row(2, 'possible_duplicate')], [3, row(3, 'new')]])
    const result = selectSIEAppendEntries([entry(0, 'A1'), entry(1, 'A2'), entry(2, 'B#3'), entry(3, 'K4', 'K')], verdicts,
      () => balanced as never, map, { seriesMap: { K: 'A' } })
    expect(result.present).toBe(1)
    expect(result.conflicts).toEqual([{ sourceId: 'A2', voucher: 'A1' }])
    expect(result.possibleDuplicatesSkipped).toBe(1)
    expect(result.entries.map((e) => [e.sourceId, e.series])).toEqual([['K4', 'A']])
  })

  it('writes an appended voucher without numberGap: an append holds no numbers (crm#1599)', () => {
    const held = { ...entry(51, 'A51'), numberGap: { count: 1, explanation: 'SIE-import: A50 bokfördes inte.' } }
    const result = selectSIEAppendEntries([held], new Map([[51, row(51, 'new')]]), () => balanced as never, map, {})
    expect(result.entries.map((e) => e.sourceId)).toEqual(['A51'])
    expect(result.entries[0]).not.toHaveProperty('numberGap')
  })

  it('throws when the books gave no verdict for an entry', () => {
    expect(() => selectSIEAppendEntries([entry(0, 'A1')], new Map(), () => balanced as never, map, {})).toThrow(/no verdict/)
  })
})

// crm#1751: an append booked a voucher the file gives no series in B, whatever
// series the caller chose. It follows the first import's rule now: the file's
// own series are kept, voucherSeries (B without one) fills a missing one, and
// the series map moves a series after that.
describe('the series of an append (crm#1751)', () => {
  // The file's own series A and K, and a card voucher without a series ("#2").
  const file = () => parseSIEFile(sie(A2, CARD, K1))
  const booked = (plan: Awaited<ReturnType<typeof planSIEAppend>>) => plan.vouchers.map((v) => [v.sourceId, v.series])
  const base = { filename: 'append.se', createFiscalPeriod: true, importOpeningBalances: true, importTransactions: true }

  it('keeps the file\'s series and books a voucher without one in voucherSeries', async () => {
    const plan = await planSIEAppend(books(), 'company-1', file(), mappings, { voucherSeries: 'N' })
    expect(plan.refusal).toBeNull()
    expect(booked(plan)).toEqual([['A2', 'A'], ['#2', 'N'], ['K1', 'K']])
    expect(plan.series.map((s) => [s.source, s.target])).toEqual([['A', 'A'], ['K', 'K'], ['N', 'N']])
  })

  it('books a voucher without a series in B when no series is chosen', async () => {
    const plan = await planSIEAppend(books(), 'company-1', file(), mappings)
    expect(booked(plan)).toEqual([['A2', 'A'], ['#2', 'B'], ['K1', 'K']])
  })

  it('moves a mapped series; a series the map leaves out keeps its letter, a voucher without one its fallback', async () => {
    const plan = await planSIEAppend(books({ series: ['A', 'N'] }), 'company-1', file(), mappings,
      { voucherSeries: 'N', seriesMap: { K: 'A' } })
    expect(booked(plan)).toEqual([['A2', 'A'], ['#2', 'N'], ['K1', 'A']])
    expect(plan.series.find((s) => s.source === 'N')).toEqual({ source: 'N', target: 'N', exists: true, vouchers: 1 })
  })

  it('seals the chosen series, and the job books what the plan showed', () => {
    const parsed = file()
    const sealed = appendJobOptions({ ...base, voucherSeries: 'N', seriesMap: { K: 'A' }, openingBalanceSeries: 'Z',
      supersedesImportId: '00000000-0000-0000-0000-000000000001',
      bookOpeningBalanceDifference: [{ account: '2350', difference: -400 }, { account: '2390', difference: 400 }] }, parsed)
    expect(sealed).toMatchObject({ voucherSeries: 'N', seriesMap: { K: 'A' }, onExistingPeriod: 'append',
      createFiscalPeriod: false, importOpeningBalances: false, importTransactions: true, updateAccountNames: false })
    expect(sealed).not.toHaveProperty('openingBalanceSeries')
    expect(sealed).not.toHaveProperty('supersedesImportId')
    // An append never asks about the year's opening balance: it books vouchers.
    expect(sealed).not.toHaveProperty('bookOpeningBalanceDifference')
    // The job's preparation (sie-job-preparation.ts): the sealed series as
    // the fallback, then the append's selection with the sealed options.
    const accountMap = new Map(ACCOUNTS.map((n) => [n, n]))
    const prepared = prepareSIEVouchers(parsed, accountMap, sealed.voucherSeries ?? 'B', 'job-1',
      { startOrdinal: 0, accountIds: new Map(ACCOUNTS.map((n) => [n, `acc-${n}`])) })
    const verdicts = new Map(prepared.preparedEntries.map((e) => [e.sourceOrdinal,
      { sourceOrdinal: e.sourceOrdinal, verdict: 'new' as const, entryId: null, voucher: null }]))
    const selected = selectSIEAppendEntries(prepared.preparedEntries, verdicts, (o) => parsed.vouchers[o], accountMap, sealed)
    expect(selected.entries.map((e) => [e.sourceId, e.series])).toEqual([['A2', 'A'], ['#2', 'N'], ['K1', 'A']])
  })

  it('seals no series where it books nothing differently: B, or a file whose every voucher has one', () => {
    expect(appendJobOptions({ ...base, voucherSeries: 'B' }, file())).not.toHaveProperty('voucherSeries')
    expect(appendJobOptions({ ...base, voucherSeries: 'N' }, parseSIEFile(sie(A2, K1)))).not.toHaveProperty('voucherSeries')
    expect(appendJobOptions(base, file())).not.toHaveProperty('voucherSeries')
  })
})

describe('rows dated in another month than their voucher (sie-voucher-months.ts)', () => {
  const row = (account: string, amount: string, date: string) => `#TRANS ${account} {} ${amount} ${date}`
  const MAY_AND_JUNE = ['#VER A 1 20260531 "Hyra"', '{', row('1930', '100.00', '20260531'), row('3001', '-100.00', '20260531'),
    row('1930', '300.00', '20260610'), row('3001', '-300.00', '20260610'), '}']
  const file = () => parseSIEFile(sie(MAY_AND_JUNE, A2))
  const plan = (config: Books, options: SIEAppendOptions = {}) => planSIEAppend(books(config), 'company-1', file(), mappings, options)
  const BY_MONTH = { splitVouchersByMonth: true }
  const rows = ({ vouchers }: Awaited<ReturnType<typeof plan>>) => vouchers.map((v) => [v.sourceId, v.date, v.amount, v.description])
  /** What the books were asked about: the source's number, the day, and whether it is a part. */
  const asked = () => planRequests.flatMap((r) => r.p_entries as SIEPreparedEntry[])
    .map((e) => [`${e.sourceSeries ?? ''}${e.sourceNumber ?? ''}`, e.date, e.sourceOrdinal < 0])
  const WHOLE = [['A1', '2026-05-31', 400, 'Hyra'], ['A2', '2026-03-05', 200, 'Faktura 2']]
  const MONTHS = [['A1', '2026-05-31', 100, 'Hyra (del 1 av 2)'], ['A1', '2026-06-10', 300, 'Hyra (A1 i filen, daterad 2026-05-31, del 2 av 2)'], WHOLE[1]]

  it('are booked in their own month when chosen, and a voucher over two months is two verifikat', async () => {
    const chosen = await plan({}, BY_MONTH)
    expect(chosen.refusal).toBeNull()
    expect(rows(chosen)).toEqual(MONTHS)
    expect(new Set(chosen.vouchers.map((v) => v.sourceOrdinal)).size).toBe(3)
    // Vouchers are counted as the file has them, and what is added as it is booked.
    expect(chosen.counts).toEqual({ total: 2, present: 0, conflicts: 0, possibleDuplicates: 0, new: 2, toAdd: 3 })
    expect(chosen.series).toEqual([{ source: 'A', target: 'A', exists: true, vouchers: 3 }])
    expect(chosen.voucherRows).toBe(3)
    expect(chosen.voucherMonths).toMatchObject({ byMonth: true, vouchers: 1, split: 1, added: 1 })
  })

  it('are booked on the voucher\'s date otherwise, and the plan says there are such rows', async () => {
    const without = await plan({})
    expect(rows(without)).toEqual(WHOLE)
    expect(without.voucherMonths).toMatchObject({ byMonth: false, vouchers: 1, movable: 1 })
    expect(without.warnings).toEqual([])
    // Nothing in the year is booked by month: the books are asked as they always were.
    expect(asked()).toEqual([['A1', '2026-05-31', false], ['A2', '2026-03-05', false]])
  })

  it.each([
    ['the year\'s last import of the program', [{ program: 'Fortnox', by_month: true }, { program: 'Fortnox', by_month: false }], undefined, true],
    ['the last one, not an earlier one', [{ program: 'Fortnox', by_month: false }, { program: 'Fortnox', by_month: true }], undefined, false],
    ['no other program\'s import', [{ program: 'Lonesystem', by_month: true }], undefined, false],
    ['the answer given now, before the year\'s', [{ program: 'Fortnox', by_month: true }], false, false],
    ['the answer given now, in a year without one', [], true, true],
  ])('follow %s', async (_whose, rowMonths, splitVouchersByMonth, byMonth) => {
    const found = await plan({ rowMonths }, { splitVouchersByMonth })
    expect(rows(found)).toEqual(byMonth ? MONTHS : WHOLE)
    expect(found.voucherMonths?.byMonth).toBe(byMonth)
    expect(await appendBooksByMonth(books({ rowMonths }), 'company-1', file(), splitVouchersByMonth)).toBe(byMonth)
  })

  it('ask nothing of the year when the file has none', async () => {
    const supabase = books({ rowMonths: [{ program: 'Fortnox', by_month: true }] })
    expect(await appendBooksByMonth(supabase, 'company-1', parseSIEFile(sie(A2)), true)).toBe(false)
    expect((await planSIEAppend(supabase, 'company-1', parseSIEFile(sie(A2)), mappings, BY_MONTH)).voucherMonths).toBeUndefined()
    expect(asked()).toEqual([['A2', '2026-03-05', false]])
  })

  // The year has one import by month: whatever is chosen now, the books may hold the voucher whole or in parts.
  const EITHER: Books = { rowMonths: [{ program: 'Fortnox', by_month: true }] }
  it.each<[string, Books['verdicts'], Partial<Awaited<ReturnType<typeof plan>>['counts']>]>([
    ['is there when the books hold it whole', { A1: 'present', '2026-05-31': 'conflict' }, { present: 1, conflicts: 0, new: 1 }],
    ['is there when the books hold its first part, whatever its others look like', { A1: 'conflict', '2026-05-31': 'present', '2026-06-10': 'new' }, { present: 1, conflicts: 0, new: 1 }],
    ['has changed when neither is as the file has it', { A1: 'conflict', '2026-05-31': 'conflict', '2026-06-10': 'possible_duplicate' }, { present: 0, conflicts: 1, new: 1 }],
    ['looks booked when the whole of it does', { A1: 'possible_duplicate' }, { possibleDuplicates: 1, new: 1 }],
    ['looks booked when every part of it does', { '2026-05-31': 'possible_duplicate', '2026-06-10': 'possible_duplicate' }, { possibleDuplicates: 1, new: 1 }],
    ['is new when only one of its parts looks booked', { '2026-06-10': 'possible_duplicate' }, { possibleDuplicates: 0, new: 2 }],
  ])('is one voucher to the books, and %s', async (_what, verdicts, counts) => {
    for (const splitVouchersByMonth of [true, false]) {
      planRequests = []
      const found = await plan({ ...EITHER, verdicts }, { splitVouchersByMonth })
      expect(found.counts).toMatchObject({ total: 2, ...counts })
      expect(asked()).toEqual([['A1', '2026-05-31', false], ['A1', '2026-05-31', true], ['A', '2026-06-10', true], ['A2', '2026-03-05', false]])
    }
  })

  it('are a conflict when another program\'s file has the number of their voucher, and stay out when all of it looks booked', async () => {
    const held = { A1: { entryId: 'entry-A1', voucher: 'A1', importId: 'import-9', filename: 'komplettering.se' } }
    for (const splitVouchersByMonth of [true, false]) {
      const taken = await plan({ ...EITHER, held, verdicts: { '2026-05-31': 'possible_duplicate' } }, { splitVouchersByMonth })
      expect(taken.refusal?.details).toMatchObject({ conflicts: [{ sourceId: 'A1', voucher: 'A1', otherImport: { importId: 'import-9' } }] })
      expect(taken.counts).toMatchObject({ conflicts: 1, toAdd: 1 })
      const booked: Books = { ...EITHER, held, verdicts: { '2026-05-31': 'possible_duplicate', '2026-06-10': 'possible_duplicate' } }
      const left = await plan(booked, { splitVouchersByMonth })
      expect([left.refusal, left.counts.possibleDuplicates, left.counts.toAdd]).toEqual([null, 1, 1])
      expect((await plan(booked, { splitVouchersByMonth, includePossibleDuplicates: true })).counts).toMatchObject({ conflicts: 1, toAdd: 1 })
    }
  })

  it('come in with all of a possible duplicate or not at all, listed once until then', async () => {
    const typedByHand: Books = { verdicts: { '2026-05-31': 'possible_duplicate', '2026-06-10': 'possible_duplicate' } }
    const held = await plan(typedByHand, BY_MONTH)
    expect(held.vouchers.map((v) => [v.sourceId, v.verdict, v.amount])).toEqual([['A1', 'possible_duplicate', 400], ['A2', 'new', 200]])
    expect(held.counts.toAdd).toBe(1)
    // What is told is told of what is added.
    expect(held.voucherMonths).toBeUndefined()
    const included = await plan(typedByHand, { ...BY_MONTH, includePossibleDuplicates: true })
    expect(rows(included)).toEqual(MONTHS)
    expect(included.counts).toMatchObject({ possibleDuplicates: 1, toAdd: 3 })
  })

  it('name a changed voucher once, and hold the append to the days it books on', async () => {
    const changed = await plan({ ...EITHER, verdicts: { A1: 'conflict', '2026-05-31': 'conflict' } })
    expect(changed.refusal?.details).toEqual({ conflicts: [{ sourceId: 'A1', voucher: 'A1' }] })
    vi.mocked(listVatFilings).mockResolvedValue([{ tax_period: '2026-06', period_start: '2026-06-01', period_end: '2026-06-30' }] as never)
    expect((await plan({}, BY_MONTH)).warnings).toEqual([expect.stringContaining('Momsdeklarationen för 2026-06 är redan inlämnad, och 1 av')])
    expect((await plan({})).warnings).toEqual([])
  })

  it('bring a voucher dated in another year in when they are chosen, and refuse it when it is new and they are not', async () => {
    const from2025 = [MAY_AND_JUNE[0].replace('20260531', '20251231'), ...MAY_AND_JUNE.slice(1)]
    const lastYear = parseSIEFile(sie(from2025, A2))
    const added = (config: Books, options: SIEAppendOptions = {}) => planSIEAppend(books(config), 'company-1', lastYear, mappings, options)
    expect((await added({})).refusal).toEqual({ code: 'VALIDATION_ERROR', details: { rows_in_year: true },
      message: 'SIE-verifikation A1 (2025-12-31) ligger utanför räkenskapsåret, men raderna är daterade i det. ' +
        'Den kommer med om du väljer att bokföra raderna i den månad de är daterade.' })
    expect((await added({}, BY_MONTH)).refusal).toBeNull()
    // Booked already, whichever way, it refuses nothing by its date.
    for (const verdicts of [{ A1: 'present' }, { A1: 'conflict', '2026-05-31': 'present' }] as Array<Books['verdicts']>) {
      const held = await added({ ...EITHER, verdicts }, { splitVouchersByMonth: false })
      expect([held.refusal, held.counts.present, held.counts.toAdd]).toEqual([null, 1, 1])
    }
    // Without rows in the year there is nothing to choose.
    const old = ver('A', '9', '20251231', 'Gammal', [['1930', '1.00'], ['3001', '-1.00']])
    expect((await planSIEAppend(books(), 'company-1', parseSIEFile(sie(old)), mappings, BY_MONTH)).refusal)
      .toEqual({ code: 'VALIDATION_ERROR', details: {}, message: 'SIE-verifikation A9 (2025-12-31) ligger utanför räkenskapsåret.' })
  })

  it.each([
    ['the year\'s opening balance', 'opening_balance'], ['an ordinary verifikat', 'import'],
  ])('are found when they are an ingående balans the books hold as %s', async (_as, sourceType) => {
    const opening = ['#VER A 1 20251231 "Ingående balans"', '{', row('1930', '100.00', '20260101'), row('2890', '-100.00', '20260101'), '}']
    for (const lastYear of [[], ['#UB -1 1930 100.00', '#UB -1 2890 -100.00']]) {
      const verdicts: Books['verdicts'] = { A1: 'conflict', '2026-01-01': 'conflict', [`2026-01-01 ${sourceType}`]: 'present' }
      const found = await planSIEAppend(books({ ...EITHER, verdicts }), 'company-1', parseSIEFile(sie(opening, A2, lastYear)), mappings, BY_MONTH)
      expect([found.refusal, found.counts.present, found.counts.conflicts, found.counts.toAdd]).toEqual([null, 1, 0, 1])
    }
  })

  it('say which booked verifikat a voucher without a number of its own is partly like, when it is added', async () => {
    const like: Books = { ...EITHER, verdicts: { '2026-06-10': 'possible_duplicate' } }
    const warned = async (config: Books, ...vouchers: string[][]) => (await planSIEAppend(books(config), 'company-1', parseSIEFile(sie(...vouchers)), mappings)).warnings
    const unnumbered = ['#VER "" "" 20260531 "Hyra"', ...MAY_AND_JUNE.slice(1)]
    expect(await warned(like, unnumbered, A2)).toEqual([
      '1 verifikation utan eget nummer är med i sin helhet, fast en del av den ser ut att redan vara bokförd: #1 (#3). Jämför dem, så att inget bokförs dubbelt.'])
    // Its number tells whether a voucher is booked, so a month like another's says nothing.
    expect(await warned(like, MAY_AND_JUNE, A2)).toEqual([])
    expect(await warned({ ...EITHER, verdicts: {} }, unnumbered, A2)).toEqual([])
    const eleven = Array.from({ length: 11 }, () => unnumbered)
    expect((await warned(like, ...eleven))[0]).toMatch(/^11 verifikationer utan eget nummer .* en del av dem .*: #1 \(#12\), #2 \(#13\), .*#10 \(#21\) och 1 till\. /)
  })

  it('give every part a place of its own after the file\'s vouchers, added or not, and never lose one', () => {
    const parsed = parseSIEFile(sie(MAY_AND_JUNE, A2, MAY_AND_JUNE.map((line) => line.replace('A 1', 'A 3'))))
    const accountMap = new Map(ACCOUNTS.map((n) => [n, n]))
    const prepare = (vouchers: typeof parsed.vouchers, startOrdinal: number) =>
      prepareSIEVouchers({ ...parsed, vouchers }, accountMap, 'B', 'job-1', { startOrdinal, accountIds: new Map() }).preparedEntries
    const wholes = prepare(parsed.vouchers, 10)
    const at = { mapped: accountMap, startOrdinal: 10, partOrdinal: 40 }
    const { parts, further } = prepareSIEAppendParts(parsed, wholes, at, prepare)
    expect([...parts].map(([ordinal, entries]) => [ordinal, entries.map((e) => e.sourceOrdinal)])).toEqual([[10, [10, 40]], [12, [12, 41]]])
    expect(further).toBe(2)
    // One that is left out as a whole is left out here, and its parts keep their places.
    const left = prepareSIEAppendParts(parsed, wholes.slice(1), at, prepare)
    expect([...left.parts].map(([ordinal, entries]) => [ordinal, entries.map((e) => e.sourceOrdinal)])).toEqual([[12, [12, 41]]])
    expect(left.further).toBe(2)
    expect(() => prepareSIEAppendParts(parsed, wholes, at, (vouchers, start) => prepare(vouchers, start).filter((e) => e.sourceOrdinal !== 40)))
      .toThrow('SIE voucher A1 cannot be prepared by month')
  })

  it('are sealed as they were chosen', () => {
    const base = { filename: 'f.se', createFiscalPeriod: true, importOpeningBalances: true, importTransactions: true }
    expect(appendJobOptions({ ...base, splitVouchersByMonth: true }, file()).splitVouchersByMonth).toBe(true)
    expect(appendJobOptions(base, file())).not.toHaveProperty('splitVouchersByMonth')
  })
})

describe('helpers', () => {
  it('measures a voucher\'s own balance in öre, mapped lines only', () => {
    const map = new Map([['1930', '1930'], ['3001', '3001']])
    expect(appendVoucherImbalance({ lines: [{ account: '1930', amount: 0.1 }, { account: '3001', amount: 0.2 },
      { account: '3001', amount: -0.3 }] } as never, map)).toBe(0)
    expect(appendVoucherImbalance({ lines: [{ account: '1930', amount: 100.5 }, { account: '3001', amount: -100 }] } as never, map)).toBe(0.5)
  })

  it('knows the year-end accounts: 88xx, 89xx and the form\'s result account', () => {
    expect(['8811', '8999', '2099', '1930', '2098'].map((a) => isYearEndAccount(a, '2099'))).toEqual([true, true, true, false, false])
  })

  it('keeps an unmapped or unbalanced skipped voucher, never an empty one', () => {
    expect(invalidSkippedVouchers([
      { voucherId: 'A1', date: '2026-01-01', description: '', reason: 'unmapped' },
      { voucherId: 'A2', date: '2026-01-01', description: '', reason: 'single_line' },
      { voucherId: 'A3', date: '2026-01-01', description: '', reason: 'zero_lines' },
      { voucherId: 'A4', date: '2026-01-01', description: '', reason: 'unmapped',
        leftOut: { sourceOrdinal: 3, series: 'A', sourceSeries: 'A', sourceNumber: 4 } },
    ])).toEqual([{ sourceId: 'A1', reason: 'unmapped' }, { sourceId: 'A2', reason: 'unbalanced' }])
  })

  it('names at most ten vouchers in a refusal', () => {
    const conflicts = Array.from({ length: 12 }, (_, i) => ({ sourceId: `A${i + 1}`, voucher: `A${i + 1}` }))
    expect(appendConflictRefusal(conflicts).message).toContain('A10 och 2 till')
    expect(appendConflictRefusal(conflicts).messageEn).toContain("12 of the file's vouchers have the same numbers")
    expect(appendConflictRefusal(conflicts).messageEn).toContain('A10 and 2 more.')
  })

  it('says in English what the Swedish says of a voucher the file has no amounts on', () => {
    const one = { sourceId: 'A7', voucher: 'B12', emptied: true as const }
    const { message, messageEn } = appendConflictRefusal([one])
    expect(message).toContain('A7 (bokförd som B12)')
    expect(messageEn).toBe('A booked voucher has no amounts in the file any more: A7 (booked as B12). ' +
      'If it is cancelled in the old program, reverse it in the books too and try again.')
    expect(appendConflictRefusal([one, { ...one, sourceId: 'A8' }, { sourceId: 'A9', voucher: 'A9' }]).messageEn).toMatch(
      /^1 of the file's vouchers has .* A9\. .* 2 booked vouchers have no amounts .* If they are cancelled in the old program, reverse them in the books too and try again\.$/)
  })
})

describe('class 9 in an append', () => {
  const onto = (target: string | null): AccountMapping[] => ['9010', '9091'].map((number) => ({
    sourceAccount: number, targetAccount: target ?? number, sourceName: 'Maskintid', targetName: target ? 'OBS-konto' : 'Maskintid',
    confidence: target ? 0.5 : 1, matchType: target ? 'class' : 'manual', isOverride: !target,
  }))
  const kept = [...mappings, ...onto(null)]
  const onObs = [...mappings, ...onto('2999')]
  const TIME = ver('L', '1', '20260331', 'Maskintid', [['9010', '700.00'], ['9091', '-700.00']])
  const OPEN = ver('L', '2', '20260430', 'Maskintid', [['9010', '300.00'], ['1930', '-300.00']])
  const internal = () => (planRequests.at(-1)!.p_entries as SIEPreparedEntry[])
    .flatMap((entry) => entry.lines.map((line) => line.account_number)).filter((account) => /^(9|2999)/.test(account))

  it('plans on the accounts the year is booked on, so a changed suggestion is no changed verifikat', async () => {
    const plan = await planSIEAppend(books({ imports: [{ mappings: kept }] }), 'company-1', parseSIEFile(sie(TIME)), onObs)
    expect(plan.refusal).toBeNull()
    expect(internal()).toEqual(['9010', '9091'])
    expect(plan.warnings).toEqual(['Räkenskapsåret är bokfört med konton i klass 9, så de nya verifikationerna bokförs också där.'])

    const back = await planSIEAppend(books({ imports: [{ mappings: onObs }] }), 'company-1', parseSIEFile(sie(TIME)), kept)
    expect(back.refusal).toBeNull()
    expect(internal()).toEqual(['2999', '2999'])
    expect(back.warnings[0]).toContain('2999 OBS-konto')
  })

  it('adds to a year booked on class 9 whether the file is at zero or not', async () => {
    const plan = await planSIEAppend(books({ imports: [{ mappings: kept }] }), 'company-1', parseSIEFile(sie(TIME, OPEN)), onObs)
    expect(plan.refusal).toBeNull()
    expect(internal()).toEqual(['9010', '9091', '9010'])
  })

  it('says what the year is left with on class 9, the books and the new verifikat together', async () => {
    const booked = (balance: number) => vi.mocked(generateTrialBalance).mockResolvedValueOnce({
      rows: [{ account_number: '9010', closing_debit: Math.max(balance, 0), closing_credit: Math.max(-balance, 0) },
        { account_number: '1930', closing_debit: 5000, closing_credit: 0 }],
    } as never)
    const left = async (...vouchers: string[][]) =>
      (await planSIEAppend(books({ imports: [{ mappings: kept }] }), 'company-1', parseSIEFile(sie(...vouchers)), kept)).warnings.join()

    booked(50)
    expect(await left(TIME, OPEN)).toMatch(/kontona har tillsammans saldot 350,00\skr/)
    // The new verifikat bring the year to zero.
    booked(-300)
    expect(await left(OPEN)).toBe('')
    expect(generateTrialBalance).toHaveBeenLastCalledWith(expect.anything(), 'company-1', 'period-2026', { closingEntry: 'include' })
    // Nothing new on class 9: nothing to read, nothing to say.
    vi.mocked(generateTrialBalance).mockClear()
    expect(await left(A1)).toBe('')
    expect(generateTrialBalance).not.toHaveBeenCalled()
  })

  describe('to a year whose import had none', () => {
    const half = [...mappings, ...onto(null).slice(0, 1), ...onto('2999').slice(1)]
    const plan = (rows: AccountMapping[], base: AccountMapping[], ...vouchers: string[][]) =>
      planSIEAppend(books({ imports: [{ mappings: base }] }), 'company-1', parseSIEFile(sie(...vouchers)), rows)

    it('refuses half a pair as an import does: the file has no such amount on class 9', async () => {
      const { refusal, fiscalPeriodId } = await plan(half, mappings, TIME)
      expect(refusal).toMatchObject({ code: 'SIE_IMPORT_UNSUPPORTED_ACCOUNT_CLASS',
        details: { account_numbers: ['9010'], class_9: { reason: 'partial', net: 700 } } })
      expect(refusal!.message).toMatch(/^Målkonto 9010 har saldot 700,00\skr/)
      expect(fiscalPeriodId).toBe('period-2026')
      expect(planRequests).toEqual([])
    })

    it('takes all of it, off zero too, and 2999', async () => {
      expect((await plan(kept, mappings, TIME, OPEN)).refusal).toBeNull()
      expect(internal()).toEqual(['9010', '9091', '9010'])
      expect((await plan(onObs, mappings, TIME, OPEN)).refusal).toBeNull()
      expect(internal()).toEqual(['2999', '2999', '2999'])
    })

    it('does not refuse an #IB on class 9, which an append never books', async () => {
      const withIb = sie(TIME).replace('#RAR 0 20260101 20261231', '#RAR 0 20260101 20261231\n#IB 0 9010 300.00')
      const { refusal } = await planSIEAppend(books({ imports: [{ mappings }] }), 'company-1', parseSIEFile(withIb), kept)
      expect(refusal).toBeNull()
    })

    it('leaves a year its import split alone: its verifikat are booked that way', async () => {
      expect((await plan(kept, half, TIME)).refusal).toBeNull()
      expect(internal()).toEqual(['9010', '2999'])
    })
  })

  describe('where the year has it is where its verifikat are booked', () => {
    const obs = (number: string): AccountMapping => ({ ...onObs.at(-1)!, sourceAccount: number })
    const unused = (number: string): AccountMapping => ({ ...kept.at(-1)!, sourceAccount: number, targetAccount: number, confidence: 0 })
    const own = (number: string): AccountMapping => ({ ...kept.at(-1)!, sourceAccount: number, targetAccount: number })
    const OTHER = ver('L', '3', '20260531', 'Maskintid', [['9010', '700.00'], ['9999', '-700.00']])
    const plan = async (imports: YearImport[], rows: AccountMapping[], ...vouchers: string[][]) =>
      planSIEAppend(books({ imports }), 'company-1', parseSIEFile(sie(...vouchers)), rows)

    it.each([
      ['on 2999', [...mappings, unused('9010'), obs('9999')]],
      ['on its own number', [...mappings, own('9010'), obs('9999')]],
    ])('an account the import only defines says nothing, %s too', async (_label, base) => {
      const { refusal, warnings } = await plan([{ mappings: base, uses: [] }], [...kept, own('9999')], OTHER)
      expect(refusal).toBeNull()
      expect(internal()).toEqual(['9010', '9999'])
      expect(warnings.join()).not.toContain('Räkenskapsåret är bokfört')
    })

    it('an earlier append counts when the year\'s own import has none', async () => {
      const onLaterObs = await plan([{ mappings }, { mappings: onObs }], kept, TIME)
      expect(onLaterObs.refusal).toBeNull()
      expect(internal()).toEqual(['2999', '2999'])
      // An account new to the year follows the rest of its class 9.
      await plan([{ mappings }, { mappings: kept }], [...onObs, obs('9999')], OTHER)
      expect(internal()).toEqual(['9010', '9999'])
    })

    it('each account goes where the import that booked it first put it, also one a later append brought', async () => {
      const onto9030: AccountMapping = { ...own('9999'), targetAccount: '9030' }
      // The year's own import defines 9999 and does not use it.
      const imports: YearImport[] = [{ mappings: [...mappings, own('9010'), obs('9999')], uses: ['9010'] }, { mappings: [...mappings, own('9010')] },
        { mappings: [...mappings, own('9010'), onto9030] }, { mappings: [...mappings, own('9010'), own('9999')] }]
      await plan(imports, [...onObs, obs('9999')], OTHER)
      expect(internal()).toEqual(['9010', '9030'])
      // One append a night for a year: only those that can tell are read.
      expect(mappingsRead).toEqual(['import-0', 'import-2'])
      mappingsRead = []
      await plan(imports, onObs, OPEN)
      expect(mappingsRead).toEqual(['import-0'])
    })

    it('an import from before the job sealed it answers from its file, since other accounts share 2999', async () => {
      const older = (file: string): YearImport => ({ mappings: [...onObs, { ...mappings[0], sourceAccount: '0999', targetAccount: '2999' }], file, alsoMoved: ['2999'] })
      await plan([older(sie(A1))], kept, TIME)
      expect(internal()).toEqual(['9010', '9091'])
      await plan([older(sie(A1, TIME))], kept, TIME)
      expect(internal()).toEqual(['2999', '2999'])
      // Without its file its mappings answer: an append of anything else is not stopped by it.
      expect((await plan([{ ...older(sie(A1)), unreadable: true }], kept, TIME, A2)).refusal).toBeNull()
      expect(internal()).toEqual(['2999', '2999'])
    })

    it('names the account when the year has it on another than 2999', async () => {
      const { warnings } = await plan([{ mappings: [...mappings, { ...own('9010'), targetAccount: '6110' }] }], [...mappings, obs('9010')], OPEN)
      expect(internal()).toEqual([])
      expect(warnings).toEqual(['Räkenskapsåret är bokfört med klass 9 på 6110, så de nya verifikationerna bokförs också där.'])
    })
  })

  it('hands the submit what it plans by, and asks nothing about the year for a file without class 9', async () => {
    const plan = (...vouchers: string[][]) => planSIEAppend(books({ imports: [{ mappings: kept }] }), 'company-1', parseSIEFile(sie(...vouchers)), onObs)
    const aligned = (await plan(TIME)).mappings!
    expect(aligned.filter((m) => m.sourceAccount.startsWith('9')).map((m) => m.targetAccount)).toEqual(['9010', '9091'])
    expect((await plan(A1)).mappings).toBe(onObs)
  })
})
