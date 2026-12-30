/**
 * A year moved from a program that books a verifikat's rows in the month each
 * row is dated: one voucher holds the cost of May and of June. A verifikat has
 * one date here, so the person importing chooses: the rows by their months, as
 * one verifikat per month, or all of them on the voucher's date. The real
 * submit, job worker, writer and comparison of a later file with the books,
 * and the real attach route for the files named after those vouchers, over a
 * real PostgREST and Postgres; only the file archive and the session are
 * replaced.
 */
import { describe, expect, it, vi } from 'vitest'

const session = vi.hoisted(() => ({ userId: '', companyId: '', supabase: undefined as unknown }))
// The attach route, as the owner of the company a test names.
vi.mock('@/lib/api/with-route-context', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/api/with-route-context')>()),
  withRouteContext: (_operation: string, handler: (...args: unknown[]) => unknown) => (request: Request, params: unknown) =>
    handler(request, { supabase: session.supabase, companyId: session.companyId, user: { id: session.userId }, log, requestId: 'test' }, params),
}))
// What listens for an archived document asks for a client of its own.
vi.mock('@/lib/supabase/server', () => ({ createClient: vi.fn(), createServiceClient: () => session.supabase }))
vi.mock('@/lib/auth/api-keys', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/auth/api-keys')>()),
  createServiceClientNoCookies: () => session.supabase,
}))

import { POST as attachRoute } from '@/app/api/import/documents/attach/route'
import { attachForm } from '@/components/import/UnderlagImportWizard'
import { BAS_REFERENCE } from '@/lib/bookkeeping/bas-data'
import { createJournalEntry, reverseEntry } from '@/lib/bookkeeping/engine'
import { correctEntry } from '@/lib/core/bookkeeping/storno-service'
import { strikeDocumentLink } from '@/lib/documents/strike-link'
import { buildUnderlagPlan, type UnderlagPlanRow } from '@/lib/documents/underlag-import'
import { fetchOtherParts, vouchersById } from '@/lib/documents/voucher-ref-resolver'
import { previewSIEJob } from '@/lib/import/sie-job-preview'
import { runSIEWorker } from '@/lib/import/sie-job-worker'
import { getSIEJob, requestSIEJobAction, submitSIEJob } from '@/lib/import/sie-jobs'
import { parseSIEFile } from '@/lib/import/sie-parser'
import { suggestSIEMappings } from '@/lib/import/sie-preview-mappings'
import type { ImportResult } from '@/lib/import/types'
import { insertAuthUser, insertCompany, insertCompanyMember } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'
import { clientDyingAfter } from './lost-answer'

// The stack has no storage API: the archived files live here for the run.
const archive = new Map<string, Blob>()
const withArchive = (client: ReturnType<typeof createToolPgClient>) => Object.defineProperty(client, 'storage', { value: { from: () => ({
  upload: async (path: string, file: Blob | ArrayBuffer) => {
    if (archive.has(path)) return { data: null, error: { message: 'The resource already exists' } }
    archive.set(path, file instanceof Blob ? file : new Blob([file]))
    return { data: { path }, error: null }
  },
  download: async (path: string) => archive.has(path)
    ? { data: archive.get(path)!, error: null } : { data: null, error: { message: 'Object not found' } },
  remove: async (paths: string[]) => ({ data: paths.filter((path) => archive.delete(path)), error: null }),
}), getBucket: async () => ({ data: { name: 'documents' }, error: null }) } })
const supabase = withArchive(createToolPgClient())
session.supabase = supabase
const log = { debug() {}, info() {}, warn() {}, error() {}, child: () => log } as never

/** A voucher: its head ("T 1 20260531") and rows of account, amount and date. */
const ver = (head: string, ...rows: Array<[account: string, amount: string, date: string]>) =>
  [`#VER ${head} "Hyra"`, '{', ...rows.map(([account, amount, date]) => `#TRANS ${account} {} ${amount} ${date}`), '}']
/** The rows of such a voucher, for another head. */
const rowsOf = (voucher: string[]) => voucher.slice(2, -1).map((row) => {
  const [, account, , amount, date] = row.split(' ')
  return [account, amount, date] as [string, string, string]
})
const file = (...vouchers: string[][]) => ['#FLAGGA 0', '#PROGRAM "Kallsystem" "1.0"', '#SIETYP 4', '#RAR 0 20260101 20261231',
  '#KONTO 1790 "Ovriga forutbetalda kostnader"', '#KONTO 1930 "Bank"', '#KONTO 2081 "Aktiekapital"', '#IB 0 1930 1000.00', '#IB 0 2081 -1000.00',
  ...vouchers.flat()].join('\n')

/** The cost of May and June in one voucher. */
const mayAndJune = (june = '300.00') => ver('T 1 20260531', ['1790', '200.00', '20260531'], ['1930', '-200.00', '20260531'],
  ['1790', june, '20260610'], ['1930', `-${june}`, '20260605'])
const JULY = ver('T 2 20260701', ['1790', '-500.00', '20260701'], ['1930', '500.00', '20260701'])
const AUGUST_AND_SEPTEMBER = ver('T 3 20260831', ['1790', '7.00', '20260831'], ['1930', '-7.00', '20260831'],
  ['1790', '8.00', '20260901'], ['1930', '-8.00', '20260901'])
/** Booked in February for the year before, and in the new year for the old. */
const FEBRUARY = ver('V 1 20251231', ['1790', '90.00', '20260201'], ['1930', '-90.00', '20260201'])
const YEAR_END = ver('K 1 20261231', ['1790', '360.00', '20261231'], ['1930', '-360.00', '20261231'],
  ['1790', '-360.00', '20270101'], ['1930', '360.00', '20270101'])

interface Books { companyId: string; userId: string }

async function company(): Promise<Books> {
  vi.stubEnv('SIE_IMPORT_JOBS', 'true')
  const userId = await insertAuthUser()
  const companyId = await insertCompany({ createdBy: userId })
  await insertCompanyMember({ companyId, userId, role: 'owner' })
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, accounting_method, entity_type) VALUES ($1, $2, 'accrual', 'aktiebolag')`,
    [userId, companyId])
  return { companyId, userId }
}

const mappingsOf = (source: string) => suggestSIEMappings(parseSIEFile(source), BAS_REFERENCE, []).mappings
const OPTIONS = { filename: 'kalla.se', createFiscalPeriod: true, importOpeningBalances: true, importTransactions: true }
const BY_MONTH = { splitVouchersByMonth: true }

async function run(books: Books, source: string, options: Partial<Parameters<typeof submitSIEJob>[5]> = {}, mappings = mappingsOf(source)) {
  const job = await submitSIEJob(supabase, books.companyId, books.userId, source, mappings, { ...OPTIONS, ...options })
  await runSIEWorker({ importId: job.id, supabase })
  let done = (await getSIEJob(supabase, books.companyId, job.id))!
  // A replacement waits for the import it replaces to be undone, a pass of its own.
  for (let pass = 0; done.job_state === 'queued' && pass < 5; pass++) {
    await runSIEWorker({ importId: options.supersedesImportId ?? job.id, supabase })
    await runSIEWorker({ importId: job.id, supabase })
    done = (await getSIEJob(supabase, books.companyId, job.id))!
  }
  expect([done.job_state, done.error_message]).toEqual(['completed', null])
  return { id: job.id, result: done.job_result as unknown as ImportResult }
}

/** The posted verifikat by number: the source's number, the date, the text and what they put on 1790. */
async function verifikat({ companyId }: Books) {
  const { rows } = await getPool().query<{ id: string; voucher: string; source: string | null; date: string; text: string; amount: number }>(
    `SELECT e.id, e.voucher_series || e.voucher_number AS voucher, e.source_voucher_series || e.source_voucher_number AS source,
            e.entry_date::text AS date, e.description AS text,
            (SELECT sum(l.debit_amount - l.credit_amount)::float8 FROM public.journal_entry_lines l
              WHERE l.journal_entry_id = e.id AND l.account_number = '1790') AS amount
       FROM public.journal_entries e WHERE e.company_id = $1 AND e.status = 'posted' AND e.source_type = 'import'
      ORDER BY e.voucher_series, e.voucher_number`, [companyId])
  return rows
}
const shown = async (books: Books) => (await verifikat(books)).map(({ voucher, source, date, text, amount }) => [voucher, source, date, text, amount])

/** What 1790 moves per month, every verifikat and storno counted. */
async function perMonth({ companyId }: Books) {
  const { rows } = await getPool().query<{ month: string; amount: number }>(
    `SELECT to_char(e.entry_date, 'YYYY-MM') AS month, sum(l.debit_amount - l.credit_amount)::float8 AS amount
       FROM public.journal_entries e JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
      WHERE e.company_id = $1 AND e.status IN ('posted', 'reversed') AND l.account_number = '1790' GROUP BY 1 ORDER BY 1`, [companyId])
  return Object.fromEntries(rows.filter(({ amount }) => amount !== 0).map(({ month, amount }) => [month, amount]))
}

/** A verifikat the company typed itself: a cost and its payment per amount. */
async function typed(books: Books, date: string, ...amounts: number[]) {
  const { rows: [period] } = await getPool().query<{ id: string }>('SELECT id FROM public.fiscal_periods WHERE company_id = $1', [books.companyId])
  await createJournalEntry(supabase, books.companyId, books.userId, { fiscal_period_id: period.id, entry_date: date, description: 'Egen hyra', source_type: 'manual',
    lines: amounts.flatMap((amount) => [{ account_number: '1790', debit_amount: amount, credit_amount: 0 },
      { account_number: '1930', debit_amount: 0, credit_amount: amount }]) })
}

/** The company's own rättelse inside a verifikat: every row struck, and another cost in their place. */
async function corrected({ companyId, userId }: Books, entryId: string, amount: number) {
  const { rows } = await getPool().query<{ id: string }>('SELECT id FROM public.journal_entry_lines WHERE journal_entry_id = $1', [entryId])
  const { error } = await supabase.rpc('correct_entry_lines_inline', { p_company_id: companyId, p_entry_id: entryId, p_user_id: userId,
    p_strike_line_ids: rows.map(({ id }) => id),
    p_new_lines: [{ account_number: '1790', debit_amount: amount, credit_amount: 0 }, { account_number: '1930', debit_amount: 0, credit_amount: amount }] })
  expect(error).toBeNull()
}

const codes = (result: ImportResult) => (result.notices ?? []).map(({ code }) => code).filter((code) => code.startsWith('sie_rows'))
const IN_PARTS = [
  ['T1', 'T1', '2026-05-31', 'Hyra (del 1 av 2)', 200],
  ['T2', 'T2', '2026-07-01', 'Hyra', -500],
  ['T3', null, '2026-06-05', 'Hyra (T1 i filen, daterad 2026-05-31, del 2 av 2)', 300],
]

describe('SIE import: rows dated in another month than their voucher (tool-pg)', () => {
  it('books each month\'s rows in that month when chosen, and no other number moves', { timeout: 120_000 }, async () => {
    const books = await company()
    const { id, result } = await run(books, file(mayAndJune(), JULY), BY_MONTH)
    expect(await shown(books)).toEqual(IN_PARTS)
    expect(await perMonth(books)).toEqual({ '2026-05': 200, '2026-06': 300, '2026-07': -500 })
    expect(result.details?.voucherMonths).toMatchObject({ byMonth: true, vouchers: 1, movable: 1, split: 1, added: 1, kept: 0 })
    expect(codes(result)).toEqual(['sie_rows_by_month'])

    await requestSIEJobAction(supabase, books.companyId, books.userId, id, 'undo')
    await runSIEWorker({ importId: id, supabase })
    expect((await getSIEJob(supabase, books.companyId, id))?.job_state).toBe('undone')
    expect(await perMonth(books)).toEqual({})
  })

  it('books the voucher on its date unless chosen, says so, and takes the choice when the year is imported again', { timeout: 120_000 }, async () => {
    const books = await company()
    const first = await run(books, file(mayAndJune(), JULY))
    expect(await shown(books)).toEqual([['T1', 'T1', '2026-05-31', 'Hyra', 500], ['T2', 'T2', '2026-07-01', 'Hyra', -500]])
    expect(codes(first.result)).toEqual(['sie_rows_on_voucher_date'])
    expect(first.result.details?.voucherMonths).toMatchObject({ byMonth: false, vouchers: 1 })

    await run(books, file(mayAndJune(), JULY), { ...BY_MONTH, onExistingPeriod: 'replace', supersedesImportId: first.id })
    expect(await perMonth(books)).toEqual({ '2026-05': 200, '2026-06': 300, '2026-07': -500 })
    expect((await verifikat(books)).map(({ source, date }) => [source, date]).sort()).toEqual([[null, '2026-06-05'], ['T1', '2026-05-31'], ['T2', '2026-07-01']].sort())
  })

  it('takes a voucher dated in another year when its rows are in this one, and leaves the rows that are not', { timeout: 120_000 }, async () => {
    const books = await company()
    await expect(run(books, file(FEBRUARY, YEAR_END))).rejects.toThrow('ligger utanför räkenskapsåret, men raderna är daterade i det')
    const { result } = await run(books, file(FEBRUARY, YEAR_END), BY_MONTH)
    expect(await shown(books)).toEqual([
      ['K1', 'K1', '2026-12-31', 'Hyra (rader daterade 2027-01-01 i filen)', 0],
      ['V1', 'V1', '2026-02-01', 'Hyra (daterad 2025-12-31 i filen)', 90],
    ])
    expect(codes(result)).toEqual(['sie_rows_by_month', 'sie_rows_kept'])
  })

  it.each([
    ['whatever month its rows are dated in', '20260101', '20260201'],
    ['dated the day before the year with its rows on the first', '20251231', '20260101'],
  ])('opens the year once when its opening balance is a voucher, %s', { timeout: 120_000 }, async (_which, date, rowDate) => {
    const books = await company()
    const opening = [`#VER A 1 ${date} "Ingående balans"`, '{', `#TRANS 1930 {} 1000.00 ${rowDate}`, `#TRANS 2081 {} -1000.00 ${rowDate}`, '}']
    const withoutIB = (...vouchers: string[][]) => file(opening, ...vouchers).replaceAll('#IB 0 ', '#UB -1 ')
    const opens = async () => (await getPool().query(
      `SELECT e.entry_date::text AS date, e.source_type, (l.debit_amount - l.credit_amount)::float8 AS amount
         FROM public.journal_entries e JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id
        WHERE e.company_id = $1 AND l.account_number = '2081'`, [books.companyId])).rows
    const ONCE = [{ date: '2026-01-01', source_type: 'opening_balance', amount: -1000 }]
    await run(books, withoutIB(mayAndJune(), JULY), BY_MONTH)
    expect(await opens()).toEqual(ONCE)
    expect(await perMonth(books)).toEqual({ '2026-05': 200, '2026-06': 300, '2026-07': -500 })

    // A later file for the year knows the voucher again, and adds only what is new.
    const { result } = await run(books, withoutIB(mayAndJune(), JULY, AUGUST_AND_SEPTEMBER), { onExistingPeriod: 'append' })
    expect(result.details?.append).toMatchObject({ present: 3, added: 2 })
    expect(await opens()).toEqual(ONCE)
  })

  describe('a later file for the year', () => {
    const append = { onExistingPeriod: 'append' as const }
    const ADDED_IN_PARTS = [
      ['T4', 'T3', '2026-08-31', 'Hyra (del 1 av 2)', 7],
      ['T5', null, '2026-09-01', 'Hyra (T3 i filen, daterad 2026-08-31, del 2 av 2)', 8],
    ]

    it('adds what is new by the same months, says so, and adds nothing the books hold', { timeout: 120_000 }, async () => {
      const books = await company()
      await run(books, file(mayAndJune(), JULY), BY_MONTH)
      await expect(run(books, file(mayAndJune(), JULY), append)).rejects.toThrow('Filen innehåller inga nya verifikationer: alla 2 är redan bokförda.')
      const { result } = await run(books, file(mayAndJune(), JULY, AUGUST_AND_SEPTEMBER), { ...append, includePossibleDuplicates: true })
      expect(await shown(books)).toEqual([...IN_PARTS, ...ADDED_IN_PARTS])
      expect(result.details?.append).toMatchObject({ present: 2, possibleDuplicatesSkipped: 0, possibleDuplicatesIncluded: 0, added: 2 })
      expect(result.details?.voucherMonths).toMatchObject({ byMonth: true, vouchers: 1, split: 1, added: 1 })
      expect(codes(result)).toEqual(['sie_rows_by_month_appended'])
    })

    it('knows a voucher changed when only a later month of it now goes to another account', { timeout: 120_000 }, async () => {
      const books = await company()
      const rent = ver('T 1 20260531', ['1790', '200.00', '20260531'], ['1930', '-200.00', '20260531'], ['5010', '300.00', '20260605'], ['1930', '-300.00', '20260605'])
      const source = file(rent, JULY).replace('#KONTO 1930', '#KONTO 5010 "Lokalhyra"\n#KONTO 1930')
      await run(books, source, BY_MONTH)
      const later = file(rent, JULY, AUGUST_AND_SEPTEMBER).replace('#KONTO 1930', '#KONTO 5010 "Lokalhyra"\n#KONTO 1930')
      const elsewhere = mappingsOf(later).map((mapping) => (mapping.sourceAccount === '5010' ? { ...mapping, targetAccount: '5020', targetName: 'El', isOverride: true } : mapping))
      await expect(run(books, later, append, elsewhere)).rejects.toThrow('men annat innehåll: T1.')
      await run(books, later, append)
      expect((await perMonth(books))['2026-08']).toBe(7)
    })

    it('shows in a dry run the verifikat it then adds', { timeout: 120_000 }, async () => {
      const books = await company()
      await run(books, file(mayAndJune(), JULY), BY_MONTH)
      const source = file(mayAndJune(), JULY, AUGUST_AND_SEPTEMBER)
      const told = await previewSIEJob(supabase, books.companyId, source, mappingsOf(source), { ...OPTIONS, ...append }, { includeLines: true })
      expect(told.validation.warnings.join(' ')).toContain('1 verifikation delas upp i en per månad, och varje del får nästa lediga nummer i serien.')
      const booked = (await verifikat(books)).length
      await run(books, source, append)
      expect(told.append!.vouchers.map(({ date, amount, description }) => [date, amount, description]))
        .toEqual((await verifikat(books)).slice(booked).map(({ date, amount, text }) => [date, amount, text]))
    })

    it('takes the answer given for the file, whatever the year was imported by, and knows what is booked either way', { timeout: 120_000 }, async () => {
      const byMonth = await company()
      await run(byMonth, file(mayAndJune(), JULY), BY_MONTH)
      const onItsDate = await run(byMonth, file(mayAndJune(), JULY, AUGUST_AND_SEPTEMBER), { ...append, splitVouchersByMonth: false })
      expect(await shown(byMonth)).toEqual([...IN_PARTS, ['T4', 'T3', '2026-08-31', 'Hyra', 15]])
      expect(onItsDate.result.details?.voucherMonths).toMatchObject({ byMonth: false, vouchers: 1 })
      expect(codes(onItsDate.result)).toEqual(['sie_rows_on_voucher_date'])

      const whole = await company()
      await run(whole, file(mayAndJune(), JULY))
      await run(whole, file(mayAndJune(), JULY, AUGUST_AND_SEPTEMBER), { ...append, ...BY_MONTH })
      expect(await perMonth(whole)).toEqual({ '2026-05': 500, '2026-07': -500, '2026-08': 7, '2026-09': 8 })
      // Left out, the answer is the last one given for the same program.
      await run(whole, file(mayAndJune(), JULY, AUGUST_AND_SEPTEMBER, ver('T 4 20261031', ['1790', '1.00', '20261031'], ['1930', '-1.00', '20261031'],
        ['1790', '2.00', '20261101'], ['1930', '-2.00', '20261101'])), append)
      expect(await perMonth(whole)).toEqual({ '2026-05': 500, '2026-07': -500, '2026-08': 7, '2026-09': 8, '2026-10': 1, '2026-11': 2 })
    })

    it('does not take one program\'s answer for another\'s, nor for a year that was never asked', { timeout: 120_000 }, async () => {
      const books = await company()
      await run(books, file(mayAndJune(), JULY), BY_MONTH)
      await run(books, file(AUGUST_AND_SEPTEMBER).replace('Kallsystem', 'Lonesystem'), append)
      expect(await perMonth(books)).toEqual({ '2026-05': 200, '2026-06': 300, '2026-07': -500, '2026-08': 15 })

      const unasked = await company()
      await run(unasked, file(JULY), BY_MONTH)
      const { result } = await run(unasked, file(JULY, AUGUST_AND_SEPTEMBER), append)
      expect(await perMonth(unasked)).toEqual({ '2026-07': -500, '2026-08': 15 })
      expect(codes(result)).toEqual(['sie_rows_on_voucher_date'])
    })

    it('adds all of a voucher or none of it: a part alone can look like another voucher\'s', { timeout: 120_000 }, async () => {
      // The rent of every month in one voucher, twice. The second is another only in January.
      const months = Array.from({ length: 12 }, (_, month) => `2026${String(month + 1).padStart(2, '0')}01`)
      const everyMonth = (head: string, january: string) => ver(head, ...months.flatMap((day, month): Array<[string, string, string]> => {
        const amount = month === 0 ? january : '100.00'
        return [['1790', amount, day], ['1930', `-${amount}`, day]]
      }))
      const books = await company()
      const first = everyMonth('T 1 20260101', '100.00')
      await run(books, file(first), BY_MONTH)
      const { result } = await run(books, file(first, everyMonth('T 2 20260101', '150.00')), append)
      expect(await perMonth(books)).toEqual(Object.fromEntries(months.map((day, month) => [`${day.slice(0, 4)}-${day.slice(4, 6)}`, month === 0 ? 250 : 200])))
      expect(result.details?.append).toMatchObject({ present: 1, possibleDuplicatesSkipped: 0, added: 12 })
    })

    it('adds a voucher once when the books hold a verifikat like one of its parts', { timeout: 120_000 }, async () => {
      const books = await company()
      await run(books, file(JULY))
      await typed(books, '2026-08-31', 7)
      await run(books, file(JULY, AUGUST_AND_SEPTEMBER), { ...append, ...BY_MONTH })
      expect(await perMonth(books)).toEqual({ '2026-07': -500, '2026-08': 14, '2026-09': 8 })
      await expect(run(books, file(JULY, AUGUST_AND_SEPTEMBER), { ...append, includePossibleDuplicates: true })).rejects.toThrow('alla 2 är redan bokförda')
    })

    it('holds back a voucher that is typed by hand already, whole or month by month, until it is asked for', { timeout: 120_000 }, async () => {
      for (const byHand of [[['2026-08-31', 7, 8]], [['2026-08-31', 7], ['2026-09-01', 8]]] as Array<Array<[string, ...number[]]>>) {
        const books = await company()
        await run(books, file(JULY))
        for (const [date, ...amounts] of byHand) await typed(books, date, ...amounts)
        await expect(run(books, file(JULY, AUGUST_AND_SEPTEMBER), { ...append, ...BY_MONTH })).rejects.toThrow('1 är redan bokförda och 1 ser ut som dubbletter')
        const before = await perMonth(books)
        const { result } = await run(books, file(JULY, AUGUST_AND_SEPTEMBER), { ...append, ...BY_MONTH, includePossibleDuplicates: true })
        expect(result.details?.append).toMatchObject({ possibleDuplicatesIncluded: 1, added: 2 })
        expect(await perMonth(books)).toEqual({ ...before, '2026-08': before['2026-08'] + 7, '2026-09': (before['2026-09'] ?? 0) + 8 })
      }
    })

    it('knows a voucher without a number that is booked in parts, whatever is asked for now', { timeout: 120_000 }, async () => {
      const unnumbered = ver('"" "" 20260831', ...rowsOf(AUGUST_AND_SEPTEMBER))
      const books = await company()
      await run(books, file(JULY, unnumbered), BY_MONTH)
      for (const splitVouchersByMonth of [true, false]) {
        await expect(run(books, file(JULY, unnumbered), { ...append, splitVouchersByMonth })).rejects.toThrow('1 är redan bokförda och 1 ser ut som dubbletter')
      }
    })

    it('takes a voucher dated in another year when its rows are booked in this one', { timeout: 120_000 }, async () => {
      const books = await company()
      await run(books, file(JULY))
      await expect(run(books, file(JULY, FEBRUARY), append)).rejects.toThrow('SIE-verifikation V1 (2025-12-31) ligger utanför räkenskapsåret, men raderna är daterade i det')
      await run(books, file(JULY, FEBRUARY), { ...append, ...BY_MONTH })
      expect(await perMonth(books)).toEqual({ '2026-02': 90, '2026-07': -500 })
      // Booked, it holds back no later file, whatever is answered for the new ones.
      for (const [number, answer] of [[3, { splitVouchersByMonth: false }], [4, {}]] as const) {
        await run(books, file(JULY, FEBRUARY, ver(`T ${number} 20261031`, ['1790', `${number}.00`, '20261031'], ['1930', `-${number}.00`, '20261031'],
          ['1790', '2.00', '20261101'], ['1930', '-2.00', '20261101'])), { ...append, ...answer })
      }
      expect(await perMonth(books)).toEqual({ '2026-02': 90, '2026-07': -500, '2026-10': 11 })
    })

    it('books each part in the series the voucher is moved to, tells of the rows that stay, and undoes alone', { timeout: 120_000 }, async () => {
      const books = await company()
      await run(books, file(JULY))
      // The number twice, and rows of the next year in the second.
      const again = ver('T 3 20260930', ['1790', '11.00', '20260930'], ['1930', '-11.00', '20260930'], ['1790', '12.00', '20261001'], ['1930', '-12.00', '20261001'],
        ['1790', '4.00', '20270101'], ['1930', '-4.00', '20270101'])
      const source = file(JULY, AUGUST_AND_SEPTEMBER, again)
      const { id, result } = await run(books, source, { ...append, ...BY_MONTH, seriesMap: { T: 'X' } })
      expect((await shown(books)).slice(1)).toEqual([
        ['X1', 'T3', '2026-08-31', 'Hyra (del 1 av 2)', 7],
        ['X2', null, '2026-09-30', 'Hyra (T3 i filen, numret upprepas, del 1 av 2, rader daterade 2027-01-01)', 15],
        ['X3', null, '2026-09-01', 'Hyra (T3 i filen, daterad 2026-08-31, del 2 av 2)', 8],
        ['X4', null, '2026-10-01', 'Hyra (T3 i filen, numret upprepas, daterad 2026-09-30, del 2 av 2)', 12],
      ])
      expect(codes(result)).toEqual(['sie_rows_by_month_appended', 'sie_rows_kept'])
      await expect(run(books, source, append)).rejects.toThrow('1 ser ut som dubbletter')

      await requestSIEJobAction(supabase, books.companyId, books.userId, id, 'undo')
      await runSIEWorker({ importId: id, supabase })
      expect((await getSIEJob(supabase, books.companyId, id))?.job_state).toBe('undone')
      expect(await perMonth(books)).toEqual({ '2026-07': -500 })
    })

    it('does as the import that stands, not as one that has been undone or replaced', { timeout: 120_000 }, async () => {
      const undone = await company()
      const first = await run(undone, file(mayAndJune()), BY_MONTH)
      await requestSIEJobAction(supabase, undone.companyId, undone.userId, first.id, 'undo')
      await runSIEWorker({ importId: first.id, supabase })
      await run(undone, file(mayAndJune(), JULY))
      await run(undone, file(mayAndJune(), JULY, AUGUST_AND_SEPTEMBER), append)
      expect(await perMonth(undone)).toEqual({ '2026-05': 500, '2026-07': -500, '2026-08': 15 })

      const replaced = await company()
      const whole = await run(replaced, file(mayAndJune()))
      await run(replaced, file(mayAndJune(), JULY), { ...BY_MONTH, onExistingPeriod: 'replace', supersedesImportId: whole.id })
      await run(replaced, file(mayAndJune(), JULY, AUGUST_AND_SEPTEMBER), append)
      expect(await perMonth(replaced)).toEqual({ '2026-05': 200, '2026-06': 300, '2026-07': -500, '2026-08': 7, '2026-09': 8 })
    })

    it('says when a voucher without a number is added though a part of it looks booked', { timeout: 120_000 }, async () => {
      const unnumbered = ver('"" "" 20260831', ...rowsOf(AUGUST_AND_SEPTEMBER))
      const books = await company()
      await run(books, file(JULY, unnumbered), BY_MONTH)
      // September's part is corrected inside the verifikat, so nothing says any longer that all of the voucher is there.
      await corrected(books, (await verifikat(books)).find(({ date }) => date === '2026-09-01')!.id, 80)
      const source = file(JULY, unnumbered, ver('T 3 20261031', ['1790', '1.00', '20261031'], ['1930', '-1.00', '20261031']))
      const told = await previewSIEJob(supabase, books.companyId, source, mappingsOf(source), { ...OPTIONS, ...append })
      expect(told.validation.warnings.join(' ')).toContain('1 verifikation utan eget nummer är med i sin helhet, fast en del av den ser ut att redan vara bokförd: #2 (B1). Jämför dem, så att inget bokförs dubbelt.')
      const { result } = await run(books, source, append)
      expect(result.warnings.join(' ')).toContain('ser ut att redan vara bokförd: #2 (B1).')
    })

    it('leaves a voucher out whole when it moves no balance and an account on it has no target, here and in the import before', { timeout: 120_000 }, async () => {
      // Every account ends where it began, but not month by month.
      const leftOut = ver('T 1 20260531', ['1790', '100.00', '20260531'], ['1930', '-100.00', '20260531'], ['1790', '-100.00', '20260610'],
        ['1930', '100.00', '20260610'], ['0099', '5.00', '20260701'], ['0099', '-5.00', '20260701'])
      const onIt = ver('T 4 20260831', ['1790', '100.00', '20260831'], ['0099', '-100.00', '20260831'], ['1790', '-100.00', '20260901'], ['0099', '100.00', '20260901'])
      const books = await company()
      await run(books, file(leftOut, JULY, AUGUST_AND_SEPTEMBER), BY_MONTH)
      const first = await shown(books)
      expect(first.map(([, source, date]) => [source, date])).toEqual([['T2', '2026-07-01'], ['T3', '2026-08-31'], [null, '2026-09-01']])

      const { result } = await run(books, file(leftOut, JULY, AUGUST_AND_SEPTEMBER, onIt, ver('T 5 20261031', ['1790', '1.00', '20261031'], ['1930', '-1.00', '20261031'])), append)
      expect((await shown(books)).slice(first.length).map(([, source, date]) => [source, date])).toEqual([['T5', '2026-10-31']])
      expect(result.details?.append).toMatchObject({ present: 2, added: 1 })
    })

    it('books nothing when a voucher the plan found in the books is corrected there before the job reads them', { timeout: 120_000 }, async () => {
      const books = await company()
      // Dated in the year before, and without a number: only its content tells that it is booked.
      const february = ver('"" "" 20251231', ...rowsOf(FEBRUARY))
      await run(books, file(JULY, february), BY_MONTH)
      const source = file(JULY, february, ver('T 3 20261031', ['1790', '1.00', '20261031'], ['1930', '-1.00', '20261031']))
      const job = await submitSIEJob(supabase, books.companyId, books.userId, source, mappingsOf(source), { ...OPTIONS, ...append, splitVouchersByMonth: false })
      await corrected(books, (await verifikat(books)).find(({ date }) => date === '2026-02-01')!.id, 95)
      const before = await shown(books)
      await runSIEWorker({ importId: job.id, supabase })
      const stopped = await getSIEJob(supabase, books.companyId, job.id)
      expect([stopped?.job_state, stopped?.error_message]).toEqual(['failed', expect.stringContaining('(2025-12-31) ligger utanför räkenskapsåret')])
      expect(await shown(books)).toEqual(before)
    })

    it('is held to the lock date by the days it books on, not by the voucher\'s own', { timeout: 120_000 }, async () => {
      const books = await company()
      await run(books, file(JULY))
      await getPool().query(`UPDATE public.company_settings SET bookkeeping_locked_through = '2026-08-31' WHERE company_id = $1`, [books.companyId])
      const september = ver('T 3 20260831', ['1790', '8.00', '20260901'], ['1930', '-8.00', '20260901'])
      await expect(run(books, file(JULY, september), append)).rejects.toThrow('Bokföringen är låst t.o.m. 2026-08-31, och filens första nya verifikation skulle bokföras den 2026-08-31.')
      await run(books, file(JULY, september), { ...append, ...BY_MONTH })
      expect(await perMonth(books)).toEqual({ '2026-07': -500, '2026-09': 8 })
      // One month of a voucher behind the lock holds back all of it.
      await expect(run(books, file(JULY, september, AUGUST_AND_SEPTEMBER.map((row) => row.replace('T 3', 'T 4'))), { ...append, ...BY_MONTH }))
        .rejects.toThrow('skulle bokföras den 2026-08-31')
    })

    it('goes on where it stopped when the process dies, with every part once and in its place', { timeout: 120_000 }, async () => {
      const books = await company()
      await run(books, file(JULY))
      // More vouchers than the job reads at a time, and one in parts on either side of the break.
      const between = Array.from({ length: 200 }, (_, i) => ver(`S ${i + 1} 20260301`, ['1790', '1.00', '20260301'], ['1930', '-1.00', '20260301']))
      const source = file(JULY, AUGUST_AND_SEPTEMBER, ...between, ver('T 4 20261031', ['1790', '1.00', '20261031'], ['1930', '-1.00', '20261031'],
        ['1790', '2.00', '20261101'], ['1930', '-2.00', '20261101']))
      const job = await submitSIEJob(supabase, books.companyId, books.userId, source, mappingsOf(source), { ...OPTIONS, ...append, ...BY_MONTH })
      for (const last of ['save_sie_import_chunk', 'checkpoint_sie_preparation', 'seal_sie_import_preparation', 'import_sie_chunk']) {
        const dying = withArchive(clientDyingAfter((_method, url) => url.includes(`/rpc/${last}`)))
        await runSIEWorker({ importId: job.id, supabase: dying }).catch(() => {})
        expect((await getSIEJob(supabase, books.companyId, job.id))?.job_state).not.toBe('completed')
        await getPool().query(`UPDATE public.sie_imports SET lease_until = clock_timestamp() - interval '1 second' WHERE id = $1`, [job.id])
      }
      await runSIEWorker({ importId: job.id, supabase })
      expect((await getSIEJob(supabase, books.companyId, job.id))?.job_state).toBe('completed')
      expect(await perMonth(books)).toEqual({ '2026-03': 200, '2026-07': -500, '2026-08': 7, '2026-09': 8, '2026-10': 1, '2026-11': 2 })
      expect((await shown(books)).filter(([voucher]) => String(voucher).startsWith('T'))).toEqual([
        ['T1', 'T2', '2026-07-01', 'Hyra', -500],
        ['T2', 'T3', '2026-08-31', 'Hyra (del 1 av 2)', 7],
        ['T3', null, '2026-09-01', 'Hyra (T3 i filen, daterad 2026-08-31, del 2 av 2)', 8],
        ['T4', 'T4', '2026-10-31', 'Hyra (del 1 av 2)', 1],
        ['T5', null, '2026-11-01', 'Hyra (T4 i filen, daterad 2026-10-31, del 2 av 2)', 2],
      ])
    })

    it('is refused when a voucher has changed, also in a part that is booked without its number', { timeout: 120_000 }, async () => {
      const books = await company()
      await run(books, file(mayAndJune(), JULY), BY_MONTH)
      await expect(run(books, file(mayAndJune('301.00'), JULY, AUGUST_AND_SEPTEMBER), { ...append, includePossibleDuplicates: true }))
        .rejects.toThrow('1 av filens verifikationer har samma nummer som bokförda verifikationer men annat innehåll: T1.')
      expect(await shown(books)).toEqual(IN_PARTS)
    })

    it('is refused, and books nothing twice, when its year ends before rows that are booked', { timeout: 120_000 }, async () => {
      const books = await company()
      await run(books, file(mayAndJune(), JULY), BY_MONTH)
      await expect(run(books, file(mayAndJune()).replace('20261231', '20260531'), append)).rejects.toThrow('men annat innehåll: T1.')
    })

    it('does not book a part again that has been corrected in the books', { timeout: 120_000 }, async () => {
      const books = await company()
      await run(books, file(mayAndJune(), JULY), BY_MONTH)
      const june = (await verifikat(books)).find(({ date }) => date === '2026-06-05')!
      await reverseEntry(supabase, books.companyId, books.userId, june.id)
      await run(books, file(mayAndJune(), JULY, AUGUST_AND_SEPTEMBER), append)
      expect(await perMonth(books)).toEqual({ '2026-05': 200, '2026-07': -500, '2026-08': 7, '2026-09': 8 })
    })
  })

  describe('a document named after a voucher', () => {
    const yearOf = async ({ companyId }: Books) =>
      (await getPool().query<{ id: string }>('SELECT id FROM public.fiscal_periods WHERE company_id = $1', [companyId])).rows[0].id
    const preview = async (books: Books, ...names: string[]) =>
      (await buildUnderlagPlan(supabase, books.companyId, names, await yearOf(books))).rows
    /** What the preview shows of a file: the verifikat it could go on, each with the other parts and how many it did not find. */
    const told = ({ candidates }: UnderlagPlanRow) => candidates.map((candidate) =>
      [candidate.voucher_label, (candidate.other_parts ?? []).map((part) => part.voucher_label), candidate.parts_not_found ?? 0])

    /** Approves a previewed file as it was shown, and sends it as the wizard does. */
    async function attach(books: Books, { candidates, file_name }: UnderlagPlanRow, { manual = false, name = file_name } = {}) {
      Object.assign(session, books)
      const form = attachForm({ candidates, targetId: candidates[0].journal_entry_id, manual }, await yearOf(books))
      form.append('file', new File([`%PDF-1.4 ${file_name}`], name, { type: 'application/pdf' }))
      const response: Response = await attachRoute(new Request('http://localhost/api/import/documents/attach', { method: 'POST', body: form }),
        { params: Promise.resolve({}) })
      const body = await response.json()
      return [response.status, body.error?.code ?? body.struck_on ?? 'attached']
    }
    /** What is underlag on each verifikat. */
    async function underlag({ companyId }: Books) {
      const { rows } = await getPool().query<{ on: string }>(
        `SELECT e.voucher_series || e.voucher_number || ' ' || d.file_name AS on
           FROM public.document_attachments d JOIN public.journal_entries e ON e.id = d.journal_entry_id
          WHERE d.company_id = $1 AND d.link_struck_at IS NULL ORDER BY e.voucher_series, e.voucher_number, d.file_name`, [companyId])
      return rows.map(({ on }) => on)
    }
    const numbered = async (books: Books, voucher: string) => (await verifikat(books)).find((entry) => entry.voucher === voucher)!.id
    async function reworded({ companyId, userId }: Books, entryId: string, text: string) {
      const { error } = await supabase.rpc('correct_entry_metadata', { p_company_id: companyId, p_entry_id: entryId, p_user_id: userId, p_description: text })
      expect(error).toBeNull()
    }

    it('goes on every part of it, once, also of a voucher a later file added', { timeout: 120_000 }, async () => {
      const books = await company()
      await run(books, file(mayAndJune(), JULY, YEAR_END), BY_MONTH)
      await run(books, file(mayAndJune(), JULY, AUGUST_AND_SEPTEMBER, YEAR_END), { onExistingPeriod: 'append' })
      const rows = await preview(books, 'T1.pdf', 'T2.pdf', 'T3.pdf', 'K1.pdf')
      expect(rows.map(told)).toEqual([[['T1', ['T3'], 0]], [['T2', [], 0]], [['T4', ['T5'], 0]], [['K1', [], 0]]])
      for (const _run of ['first', 'again']) {
        for (const row of rows) expect(await attach(books, row)).toEqual([200, 'attached'])
        expect(await underlag(books)).toEqual(['K1 K1.pdf', 'T1 T1.pdf', 'T2 T2.pdf', 'T3 T1.pdf', 'T4 T3.pdf', 'T5 T3.pdf'])
      }
    })

    it('goes on no part of another voucher, though it has the same number or reads the same', { timeout: 120_000 }, async () => {
      const books = await company()
      const other = (head: string, amount: string) => ver(`${head} 20260531`, ...rowsOf(mayAndJune(amount)))
      await run(books, file(mayAndJune(), mayAndJune('301.00'), other('TR1 11', '302.00'), other('TR11 1', '303.00')), BY_MONTH)
      const [t1, tr1, tr11] = await preview(books, 'T1.pdf', 'TR1-11.pdf', 'TR11-1.pdf')
      expect([t1, tr1, tr11].map(told)).toEqual([[['T1', ['T3'], 0]], [['TR1-1', ['TR1-2'], 0]], [['TR11-1', ['TR11-2'], 0]]])

      // With a new text on both it is still told from the other T1, and is not made another voucher's by it.
      await reworded(books, await numbered(books, 'T1'), 'Lokalhyra maj')
      await reworded(books, await numbered(books, 'T3'), 'Hyra (T4711 i filen, daterad 2026-05-31, del 2 av 2)')
      await reworded(books, await numbered(books, 'T3'), 'Lokalhyra juni')
      expect((await preview(books, 'T1.pdf')).map(told)).toEqual([[['T1', ['T3'], 0]]])
      expect((await preview(books, 'T1.pdf', 'TR1-11.pdf')).map(told)).toEqual([[['T1', ['T3'], 0]], [['TR1-1', ['TR1-2'], 0]]])
      expect(await attach(books, t1)).toEqual([200, 'attached'])
      expect(await attach(books, tr1)).toEqual([200, 'attached'])
      const { rows: amounts } = await getPool().query<{ amount: number }>(
        `SELECT sum(l.debit_amount)::float8 AS amount FROM public.document_attachments d JOIN public.journal_entry_lines l ON l.journal_entry_id = d.journal_entry_id
          WHERE d.company_id = $1 GROUP BY d.id ORDER BY 1`, [books.companyId])
      expect(amounts.map(({ amount }) => amount)).toEqual([200, 200, 300, 302])
    })

    it('goes on to the parts that lack it after a run that stopped, also when one has been corrected since', { timeout: 120_000 }, async () => {
      const books = await company()
      const correct = async (voucher: string, amount: number) => {
        const { rows: [{ id }] } = await getPool().query<{ id: string }>(
          'SELECT id FROM public.journal_entries WHERE company_id = $1 AND voucher_series || voucher_number = $2', [books.companyId, voucher])
        await correctEntry(supabase, books.companyId, books.userId, id,
          [{ account_number: '1790', debit_amount: amount, credit_amount: 0 }, { account_number: '1930', debit_amount: 0, credit_amount: amount }])
      }
      await run(books, file(ver('T 1 20260531', ...rowsOf(mayAndJune()), ['1790', '400.00', '20260715'], ['1930', '-400.00', '20260715']), JULY), BY_MONTH)
      const [row] = await preview(books, 'T1.pdf')
      expect(told(row)).toEqual([['T1', ['T3', 'T4'], 0]])

      const store = archive.set.bind(archive)
      const stopped = vi.spyOn(archive, 'set').mockImplementationOnce(store).mockImplementationOnce(store)
        .mockImplementationOnce(() => { throw new Error('the archive is away') })
      expect(await attach(books, row)).toEqual([500, 'UNDERLAG_PARTS_INCOMPLETE'])
      stopped.mockRestore()
      expect(await underlag(books)).toEqual(['T1 T1.pdf', 'T3 T1.pdf'])

      // Its storno is T5, and T6 has the file now.
      await correct('T3', 301)
      expect(await underlag(books)).toEqual(['T1 T1.pdf', 'T6 T1.pdf'])
      for (const _run of ['the rest', 'again']) {
        expect(await attach(books, row)).toEqual([200, 'attached'])
        expect(await underlag(books)).toEqual(['T1 T1.pdf', 'T4 T1.pdf', 'T6 T1.pdf'])
      }
      // The first part too, and a correction of the correction.
      await correct('T1', 201)
      await correct('T6', 302)
      const corrected = await underlag(books)
      expect(corrected).toEqual(['T4 T1.pdf', 'T8 T1.pdf', 'T10 T1.pdf'])
      for (const manual of [false, true]) {
        expect(await attach(books, (await preview(books, 'T1.pdf'))[0], { manual })).toEqual([200, 'attached'])
        expect(await underlag(books)).toEqual(corrected)
      }
    })

    it('goes on the parts of its own voucher whatever the series is called', { timeout: 120_000 }, async () => {
      const books = await company()
      const names = ['A(', 'B_', 'B%', 'C*', 'D|T', 'E.', 'F+', 'G[a]', 'H{2}', '^I$', 'J?', 'K\\d', 'Å Ä', 'L,M', 'T']
      await run(books, file(...names.map((series, index) => ver(`"${series}" 1 20260531`, ...rowsOf(mayAndJune(`${300 + index}.00`))))), BY_MONTH)
      const { rows: booked } = await getPool().query<{ id: string; series: string; number: number | null; amount: number }>(
        `SELECT e.id, e.source_voucher_series AS series, e.source_voucher_number AS number, sum(l.debit_amount)::float8 AS amount
           FROM public.journal_entries e JOIN public.journal_entry_lines l ON l.journal_entry_id = e.id WHERE e.company_id = $1 GROUP BY e.id`, [books.companyId])
      const firsts = booked.filter(({ number }) => number !== null)
      expect(firsts.map(({ series }) => series).sort()).toEqual([...names].sort())
      const amountOf = new Map(booked.map(({ id, amount }) => [id, amount]))
      const { data: vouchers } = await vouchersById(supabase, books.companyId, firsts.map(({ id }) => id))
      for (const asked of [vouchers, ...vouchers.map((voucher) => [voucher])]) {
        const parts = await fetchOtherParts(supabase, books.companyId, asked)
        expect(asked.map(({ id, source_voucher_series: series }) => [series, parts.get(id)?.parts.map((part) => amountOf.get(part.id)), parts.get(id)?.notFound]))
          .toEqual(asked.map(({ source_voucher_series: series }) => [series, [300 + names.indexOf(series!)], 0]))
      }
    })

    it('counts no part as missing of a voucher whose own text is that it is one of several', { timeout: 120_000 }, async () => {
      const books = await company()
      await run(books, file(mayAndJune(), ver('T 2 20260701', ...rowsOf(JULY)).map((row) => row.replace('"Hyra"', '"Försäkring (del 1 av 3)"'))), BY_MONTH)
      expect((await preview(books, 'T1.pdf', 'T2.pdf')).map(told)).toEqual([[['T1', ['T3'], 0]], [['T2', [], 0]]])
    })

    it('goes on a part whatever has been done to it or the first, but not back where a person struck it unless placed there by hand', { timeout: 120_000 }, async () => {
      const books = await company()
      await run(books, file(mayAndJune(), JULY, AUGUST_AND_SEPTEMBER), BY_MONTH)
      await reverseEntry(supabase, books.companyId, books.userId, await numbered(books, 'T5'))
      await reworded(books, await numbered(books, 'T3'), 'Lokalhyra')
      // A row struck inside the verifikat is in the log of the changes too, without a text.
      const { rows: [line] } = await getPool().query<{ id: string }>(
        `SELECT id FROM public.journal_entry_lines WHERE journal_entry_id = $1 AND account_number = '1790'`, [await numbered(books, 'T4')])
      expect((await supabase.rpc('correct_entry_lines_inline', { p_company_id: books.companyId, p_entry_id: await numbered(books, 'T4'), p_user_id: books.userId,
        p_strike_line_ids: [line.id], p_new_lines: [{ account_number: '1790', debit_amount: 300, credit_amount: 0, line_description: 'Juni' }] })).error).toBeNull()
      const [t1, t3] = await preview(books, 'T1.pdf', 'T3.pdf')
      expect([t1, t3].map(told)).toEqual([[['T1', ['T4'], 0]], [['T3', ['T5'], 0]]])
      for (const row of [t1, t3]) expect(await attach(books, row)).toEqual([200, 'attached'])
      expect(await underlag(books)).toEqual(['T1 T1.pdf', 'T3 T3.pdf', 'T4 T1.pdf', 'T5 T3.pdf'])

      const { rows: [{ id }] } = await getPool().query<{ id: string }>('SELECT id FROM public.document_attachments WHERE journal_entry_id = $1', [await numbered(books, 'T4')])
      expect(await strikeDocumentLink(supabase, books.companyId, books.userId, { document_id: id, journal_entry_id: await numbered(books, 'T1'), reason: 'Hör bara till maj' }))
        .toMatchObject({ ok: true })
      expect(await attach(books, t1)).toEqual([200, ['T4']])
      expect(await underlag(books)).toEqual(['T1 T1.pdf', 'T3 T3.pdf', 'T5 T3.pdf'])
      expect(await attach(books, t1, { manual: true, name: 'kvitto.pdf' })).toEqual([200, 'attached'])
      expect(await underlag(books)).toEqual(['T1 T1.pdf', 'T3 T3.pdf', 'T4 kvitto.pdf', 'T5 T3.pdf'])
    })

    it('goes on the voucher alone in a year booked on the vouchers\' dates, and by the import that stands', { timeout: 120_000 }, async () => {
      const books = await company()
      // The old program's own words for a rent paid in two.
      const whole = await run(books, file(mayAndJune(), JULY).replace('"Hyra"', '"Hyra (del 1 av 2)"'))
      expect((await verifikat(books))[0]).toMatchObject({ voucher: 'T1', text: 'Hyra (del 1 av 2)' })
      expect((await preview(books, 'T1.pdf')).map(told)).toEqual([[['T1', [], 0]]])
      await run(books, file(mayAndJune(), JULY), { ...BY_MONTH, onExistingPeriod: 'replace', supersedesImportId: whole.id })
      const standing = (await verifikat(books)).map(({ voucher, date }) => [voucher, date])
      const [row] = await preview(books, 'T1.pdf')
      const named = row.candidates.filter((candidate) => standing.some(([voucher]) => voucher === candidate.voucher_label))
      expect(named.map((candidate) => [candidate.entry_date, candidate.other_parts?.map((part) => part.entry_date)])).toEqual([['2026-05-31', ['2026-06-05']]])
      expect(row.candidates.filter((candidate) => !named.includes(candidate)).every((candidate) => !candidate.other_parts && !candidate.parts_not_found)).toBe(true)
    })
  })

  it('shows in a dry run what the import then books', { timeout: 120_000 }, async () => {
    const books = await company()
    const source = file(mayAndJune(), JULY)
    const preview = (options: object) => previewSIEJob(supabase, books.companyId, source, mappingsOf(source), { ...OPTIONS, ...options }, { includeLines: true })
    const imported = (told: Awaited<ReturnType<typeof preview>>) => told.vouchers!.filter(({ source_type }) => source_type === 'import')
    const asked = await preview(BY_MONTH)
    expect(imported(asked).map(({ date, amount, description }) => [date, amount, description])).toEqual([
      ['2026-05-31', 200, 'Hyra (del 1 av 2)'], ['2026-07-01', 500, 'Hyra'], ['2026-06-05', 300, 'Hyra (T1 i filen, daterad 2026-05-31, del 2 av 2)'],
    ])
    expect(asked.validation.warnings.join(' ')).toContain('1 verifikation delas upp i en per månad: den första delen behåller numret')
    const not = await preview({})
    expect(imported(not).map(({ date, amount }) => [date, amount])).toEqual([['2026-05-31', 500], ['2026-07-01', 500]])
    expect(not.validation.warnings.join(' ')).toContain('1 verifikation har rader daterade i en annan månad än verifikationen (T1). De bokförs på verifikationens datum.')
    expect(await verifikat(books)).toEqual([])
  })
})
