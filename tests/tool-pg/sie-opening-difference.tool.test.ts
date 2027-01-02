/**
 * Two years moved from a system that splits a loan over other accounts at the
 * turn of the year: last year closes with it on 2350, and the next file's #IB
 * has part of it on 2390 and 2391. The year opens on last year's closing
 * balance either way. When the person importing approves the difference, the
 * import books it as a verifikat on the year's first day, and the accounts
 * have the file's amounts from there. The real submit, job worker, writer and
 * reports over a real PostgREST and Postgres; only the file archive and what
 * day it is are replaced.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

const clock = vi.hoisted(() => ({ today: '' }))
vi.mock('@/lib/dates/iso', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/dates/iso')>()), todayIsoStockholm: () => clock.today,
}))

import { BAS_REFERENCE } from '@/lib/bookkeeping/bas-data'
import { createJournalEntry } from '@/lib/bookkeeping/engine'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { priorResultCarry } from '@/lib/core/bookkeeping/prior-result-carry'
import { setOpeningBalances } from '@/lib/import/opening-balance/service'
import { diagnoseOpeningBalanceContinuity } from '@/lib/import/sie-continuity'
import { previewSIEJob } from '@/lib/import/sie-job-preview'
import { runSIEWorker } from '@/lib/import/sie-job-worker'
import { getSIEJob, requestSIEJobAction, submitSIEJob } from '@/lib/import/sie-jobs'
import { parseSIEFile } from '@/lib/import/sie-parser'
import { suggestSIEMappings } from '@/lib/import/sie-preview-mappings'
import type { ImportResult } from '@/lib/import/types'
import { createLogger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { validateBalanceContinuity } from '@/lib/reports/continuity-check'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { insertAuthUser, insertCompany, insertCompanyMember, insertFiscalPeriod } from '@/tests/pg/fixtures'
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

const CHART = ['#KONTO 1930 "Bank"', '#KONTO 2081 "Aktiekapital"', '#KONTO 2091 "Balanserat resultat"', '#KONTO 2099 "Arets resultat"',
  '#KONTO 2350 "Lan"', '#KONTO 2390 "Lan, amortering"', '#KONTO 2391 "Lan, sista aret"', '#KONTO 2611 "Utgaende moms"',
  '#KONTO 3001 "Forsaljning"', '#KONTO 8999 "Arets resultat"']
const ver = (number: number, date: string, lines: Array<[string, number]>) =>
  [`#VER A ${number} ${date} "Verifikat ${number}"`, '{', ...lines.map(([account, amount]) => `#TRANS ${account} {} ${amount.toFixed(2)}`), '}']
const balances = (tag: string, amounts: Record<string, number>) =>
  Object.entries(amounts).map(([account, amount]) => `${tag} ${account} ${amount.toFixed(2)}`)
const file = (year: number, ...records: string[][]) => [
  '#FLAGGA 0', '#PROGRAM "Kallsystem" "1.0"', '#SIETYP 4', `#RAR 0 ${year}0101 ${year}1231`,
  `#RAR -1 ${year - 1}0101 ${year - 1}1231`, ...CHART, ...records.flat()].join('\n')

/** Closes with the whole loan on 2350 and the year's profit on 2099. */
const CLOSED = { 1930: 1700, 2081: -500, 2099: -200, 2350: -1000 }
const Y2013 = file(2013, balances('#IB 0', { 1930: 1500, 2081: -500, 2350: -1000 }), balances('#UB 0', CLOSED),
  balances('#RES 0', { 3001: -200, 8999: 200 }),
  ver(1, '20130310', [['1930', 200], ['3001', -200]]), ver(2, '20131231', [['8999', 200], ['2099', -200]]))
const y2014 = (opening: Record<string, number>, ...later: string[][]) => file(2014, balances('#IB 0', opening), balances('#UB -1', CLOSED),
  ver(1, '20140210', [['1930', 50], ['3001', -50]]), ...later)
/** The loan split over the instalments, last year's result left where it closed. */
const SPLIT = { 1930: 1700, 2081: -500, 2099: -200, 2350: -600, 2390: -300, 2391: -100 }

const OPTIONS = { filename: 'kalla.se', createFiscalPeriod: true, importOpeningBalances: true, importTransactions: true }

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

async function run(books: Books, source: string, options: Partial<Parameters<typeof submitSIEJob>[5]> = {}) {
  const job = await submitSIEJob(supabase, books.companyId, books.userId, source, mappingsOf(source), { ...OPTIONS, ...options })
  await runSIEWorker({ importId: job.id, supabase })
  let done = (await getSIEJob(supabase, books.companyId, job.id))!
  // A replacement waits for the import it replaces to be undone, a pass of its own.
  for (let pass = 0; done.job_state === 'queued' && pass < 5; pass++) {
    await runSIEWorker({ importId: options.supersedesImportId ?? job.id, supabase })
    await runSIEWorker({ importId: job.id, supabase })
    done = (await getSIEJob(supabase, books.companyId, job.id))!
  }
  return { id: job.id, state: done.job_state, error: done.error_message, result: done.job_result as unknown as ImportResult | null }
}

/** The file's #IB against the books, as the review shows it. */
const compared = async ({ companyId }: Books, source: string, replacesImportId: string | null = null) =>
  (await diagnoseOpeningBalanceContinuity(supabase, companyId, parseSIEFile(source), mappingsOf(source), { replacesImportId }))!

/** The option of a person who approves what the review shows. */
const approved = async (...shown: Parameters<typeof compared>) =>
  ({ bookOpeningBalanceDifference: (await compared(...shown)).differences.map(({ account, difference }) => ({ account, difference })) })

/** Last year in the books, then this year's file with the difference booked or not. */
async function moved(source: string, book: boolean) {
  const books = await company()
  const first = await run(books, Y2013)
  expect(first.state).toBe('completed')
  return { books, first, second: await run(books, source, book ? await approved(books, source) : {}) }
}

async function undo(books: Books, importId: string) {
  await requestSIEJobAction(supabase, books.companyId, books.userId, importId, 'undo')
  await runSIEWorker({ importId, supabase })
  expect((await getSIEJob(supabase, books.companyId, importId))?.job_state).toBe('undone')
}

const periodOf = async ({ companyId }: Books, year: number) => (await getPool().query<{ id: string; period_start: string; opening_balance_entry_id: string | null }>(
  `SELECT id, period_start::text, opening_balance_entry_id FROM public.fiscal_periods WHERE company_id = $1 AND period_start = $2`,
  [companyId, `${year}-01-01`])).rows[0]

/** The year's posted verifikat, by date and number. */
async function verifikat({ companyId }: Books, year: number) {
  const { rows } = await getPool().query<{ id: string; voucher: string; date: string; source_type: string; lines: Array<[string, number]> }>(
    `SELECT e.id, e.voucher_series || e.voucher_number AS voucher, e.entry_date::text AS date, e.source_type,
            (SELECT jsonb_agg(jsonb_build_array(l.account_number, (l.debit_amount - l.credit_amount)::float8) ORDER BY l.account_number)
               FROM public.journal_entry_lines l WHERE l.journal_entry_id = e.id) AS lines
       FROM public.journal_entries e JOIN public.fiscal_periods p ON p.id = e.fiscal_period_id
      WHERE e.company_id = $1 AND p.period_start = $2 AND e.status = 'posted' ORDER BY e.entry_date, e.voucher_series, e.voucher_number`,
    [companyId, `${year}-01-01`])
  return rows
}

/** What each balance account opens and closes on, debit-positive. */
async function balancesIn(books: Books, year: number) {
  const { rows } = await generateTrialBalance(supabase, books.companyId, (await periodOf(books, year)).id, { closingEntry: 'include' })
  const net = (side: 'opening' | 'closing') => Object.fromEntries(rows
    .filter((r) => /^[12]/.test(r.account_number) && r[`${side}_debit`] !== r[`${side}_credit`])
    .map((r) => [r.account_number, roundOre(r[`${side}_debit`] - r[`${side}_credit`])]))
  return { opening: net('opening'), closing: net('closing') }
}

const codes = (result: ImportResult | null) => (result?.notices ?? []).map((n) => n.code)

/** The split, typed by hand on another day than the import would book it. */
const typeSplit = async (books: Books, date: string) => createJournalEntry(supabase, books.companyId, books.userId, {
  fiscal_period_id: (await periodOf(books, Number(date.slice(0, 4)))).id, entry_date: date, description: 'Lanets uppdelning', source_type: 'manual',
  lines: [
    { account_number: '2350', debit_amount: 400, credit_amount: 0 },
    { account_number: '2390', debit_amount: 0, credit_amount: 300 },
    { account_number: '2391', debit_amount: 0, credit_amount: 100 },
  ],
})

/** 2014 has ended, and its last month may still be booked. */
beforeEach(() => { clock.today = '2015-02-15' })

describe('SIE import: the opening balance split over other accounts in the file (tool-pg)', () => {
  it('books the difference on the first day when chosen, and the year still opens on last year\'s closing balance', async () => {
    const { books, second } = await moved(y2014(SPLIT), true)
    expect(second.state).toBe('completed')

    const [difference, ...rest] = await verifikat(books, 2014)
    expect(difference).toMatchObject({ date: '2014-01-01', source_type: 'import',
      lines: [['2350', 400], ['2390', -300], ['2391', -100]] })
    expect(rest.map((v) => v.voucher)).toEqual(['A1'])
    expect(second.result?.details?.openingBalanceBooked).toEqual(
      { entryId: difference.id, voucher: difference.voucher, date: '2014-01-01', accounts: 3, amount: 400 })
    expect(second.result?.details?.openingBalanceDifferences).toBeUndefined()
    expect(codes(second.result)).toContain('sie_opening_difference_booked')
    expect(codes(second.result)).not.toContain('sie_ib_differs_from_file')
    expect(codes(second.result)).not.toContain('sie_ib_file_differs_from_previous_year')

    const { opening, closing } = await balancesIn(books, 2014)
    expect(opening).toEqual(CLOSED)
    expect(closing).toEqual({ ...SPLIT, 1930: 1750 })
    const period = await periodOf(books, 2014)
    expect(period.opening_balance_entry_id).toBeNull()
    expect(await validateBalanceContinuity(supabase, books.companyId, period.id)).toMatchObject({ valid: true })
  })

  it('books nothing unless chosen, and says what differs', async () => {
    const { books, second } = await moved(y2014(SPLIT), false)
    expect(second.state).toBe('completed')
    expect((await verifikat(books, 2014)).map((v) => v.voucher)).toEqual(['A1'])
    expect(second.result?.details?.openingBalanceBooked).toBeUndefined()
    expect(second.result?.details?.openingBalanceDifferences?.map((row) => row.account)).toEqual(['2350', '2390', '2391'])
    expect((await balancesIn(books, 2014)).closing).toEqual({ ...CLOSED, 1930: 1750 })
  })

  it('is not offered when it was typed by hand the year after, once the import had told of it', { timeout: 120_000 }, async () => {
    const { books, second } = await moved(y2014(SPLIT), false)
    const y2015 = file(2015, balances('#IB 0', { ...CLOSED, 1930: 1750, 2099: -250 }), ver(1, '20150210', [['1930', 10], ['3001', -10]]))
    expect((await run(books, y2015)).state).toBe('completed')
    expect((await compared(books, y2014(SPLIT), second.id)).booking).toBe('offered')
    const typed = await typeSplit(books, '2015-02-12')
    expect(await compared(books, y2014(SPLIT), second.id)).toMatchObject(
      { booking: 'already_moved', movedBy: { voucher: formatVoucher(typed), date: '2015-02-12' } })
  })

  it('is not booked on top of a split typed by hand while the file\'s vouchers went in, and the import can be undone from there', { timeout: 120_000 }, async () => {
    const books = await company()
    expect((await run(books, Y2013)).state).toBe('completed')
    const approval = await approved(books, y2014(SPLIT))
    const rpc = supabase.rpc.bind(supabase) as (name: string, args?: Record<string, unknown>) => PromiseLike<unknown>
    let typed: Awaited<ReturnType<typeof typeSplit>> | undefined
    const calls = vi.spyOn(supabase, 'rpc').mockImplementation(((name: string, args?: Record<string, unknown>) => {
      const answer = rpc(name, args)
      if (name !== 'import_sie_chunk' || args?.p_phase !== 'vouchers') return answer
      return answer.then(async (posted) => {
        typed = await typeSplit(books, '2014-02-01')
        return posted
      })
    }) as never)
    const second = await run(books, y2014(SPLIT), approval)
    calls.mockRestore()

    expect(second.state).toBe('paused')
    expect(second.error).toBe(`Skillnaden mot filens ingående balans är inte bokförd: verifikation ${formatVoucher(typed!)} den 2014-02-01 har flyttat ` +
      'saldo på minst ett av kontona sedan importen startade. Ångra importen och läs in filen igen. Det som bokfördes tas bort med Ångra import.')
    expect((await balancesIn(books, 2014)).closing).toEqual({ ...SPLIT, 1930: 1750 })

    await undo(books, second.id)
    expect((await balancesIn(books, 2014)).closing).toEqual(SPLIT)
  })

  it('goes with the import when it is undone, and is booked once when the year is imported again', async () => {
    const { books, second } = await moved(y2014(SPLIT), true)
    await undo(books, second.id)
    expect((await balancesIn(books, 2014)).closing).toEqual(CLOSED)

    const again = await run(books, y2014(SPLIT), await approved(books, y2014(SPLIT)))
    expect(again.state).toBe('completed')
    expect((await balancesIn(books, 2014)).closing).toEqual({ ...SPLIT, 1930: 1750 })
  })

  it.each([true, false])('is what the file that replaces the year says, not what the replaced one booked (chosen again: %s)', async (chosen) => {
    const { books, second } = await moved(y2014(SPLIT), true)
    const source = y2014({ ...SPLIT, 2350: -700, 2390: -200 })
    const third = await run(books, source,
      { onExistingPeriod: 'replace', supersedesImportId: second.id, ...(chosen ? await approved(books, source, second.id) : {}) })
    expect(third.state).toBe('completed')
    const { closing } = await balancesIn(books, 2014)
    expect(closing).toEqual(chosen ? { ...SPLIT, 1930: 1750, 2350: -700, 2390: -200 } : { ...CLOSED, 1930: 1750 })
    expect(third.result?.details?.openingBalanceBooked?.amount).toBe(chosen ? 300 : undefined)
    expect(third.result?.details?.openingBalanceDifferences?.length).toBe(chosen ? undefined : 3)
  })

  it('is part of what the year opens on when a later file adds verifikat to it', async () => {
    const { books } = await moved(y2014(SPLIT), true)
    // A later export of the year without #UB -1: nothing but the booked verifikat explains its #IB.
    const later = y2014(SPLIT, ver(2, '20140301', [['1930', 25], ['3001', -25]])).split('\n').filter((line) => !line.startsWith('#UB -1')).join('\n')
    const added = await run(books, later, { onExistingPeriod: 'append' })
    expect(added.state).toBe('completed')
    expect((await verifikat(books, 2014)).map((v) => v.date)).toEqual(['2014-01-01', '2014-02-10', '2014-03-01'])
    expect((await compared(books, later)).differences).toEqual([])
  })

  it('is told of nothing when files are added to a year that opens on its own import\'s #IB: only a replacement would open on another', async () => {
    const books = await company()
    const later = (...vers: string[][]) => y2014(SPLIT, ...vers)
    const MAY = ver(2, '20140520', [['1930', -40], ['6570', 40]])
    const base = await run(books, later())
    expect((await compared(books, later(MAY), base.id)).differences).toEqual([])
    expect((await run(books, later(MAY), { onExistingPeriod: 'append' })).state).toBe('completed')

    const next = later(MAY, ver(3, '20140620', [['1930', -60], ['6570', 60]]))
    expect(await compared(books, next, base.id)).toMatchObject({ carriedForward: true, bookedByReplacedImport: 'opening_balance' })
    expect((await compared(books, next)).differences).toEqual([])
  })

  it('carries the new split into the year after, whose file then agrees', async () => {
    const { books } = await moved(y2014(SPLIT), true)
    // 2014 is not closed: its result of 50 is carried on 2099 with 2013's.
    const y2015 = file(2015, balances('#IB 0', { ...SPLIT, 1930: 1750, 2099: -250 }), ver(1, '20150210', [['1930', 10], ['3001', -10]]))
    const third = await run(books, y2015)
    expect(third.state).toBe('completed')
    expect(third.result?.details?.openingBalanceDifferences).toBeUndefined()
  })

  it('takes last year\'s result with it when the file moved that too, and leaves the close nothing to move', async () => {
    const { 2099: _moved, ...split } = SPLIT
    const { books, second } = await moved(y2014({ ...split, 2091: -200 }), true)
    expect(second.state).toBe('completed')
    expect((await verifikat(books, 2014))[0].lines).toEqual([['2091', -200], ['2099', 200], ['2350', 400], ['2390', -300], ['2391', -100]])
    expect(await priorResultCarry(supabase, books.companyId, await periodOf(books, 2014), 'aktiebolag')).toMatchObject({ remaining: 0 })
  })

  // The omföring is the first posting here that emits an event: that loads every handler, past the default timeout on a busy machine.
  it('leaves a moved result alone to the omföring, also when approved, and does not move it again once the import is undone', { timeout: 120_000 }, async () => {
    const { 2099: _moved, ...closed } = CLOSED
    const { books, second } = await moved(y2014({ ...closed, 2091: -200 }), true)
    expect(second.state).toBe('completed')
    expect((await verifikat(books, 2014)).map((v) => v.source_type)).toEqual(['result_appropriation', 'import'])
    expect(second.result?.details?.openingBalanceBooked).toBeUndefined()
    expect(second.result?.details?.resultTransfer).toMatchObject({ from: '2099', to: '2091', amount: 200 })

    // The omföring is not the import's own, so it stands: a file that splits the loan too cannot have both booked.
    const [omforing] = await verifikat(books, 2014)
    await undo(books, second.id)
    const { 2099: _also, ...split } = SPLIT
    expect(await compared(books, y2014({ ...split, 2091: -200 }))).toMatchObject({ booking: 'already_moved', movedBy: { voucher: omforing.voucher, date: '2014-01-01' } })
  })

  it('stops before it books anything when the first day has been locked, though every verifikat in the file is later', async () => {
    const books = await company()
    await run(books, Y2013)
    const source = y2014(SPLIT)
    const option = await approved(books, source)
    await getPool().query(`UPDATE public.company_settings SET bookkeeping_locked_through = '2014-01-31' WHERE company_id = $1`, [books.companyId])
    const second = await run(books, source, option)
    expect(second.state).not.toBe('completed')
    expect(second.error).toMatch(/bokföringen är låst den 2014-01-01/)
    expect(await verifikat(books, 2014)).toEqual([])
    expect((await compared(books, source)).booking).toBe('locked')
  })

  it('leaves a finished year as it is: a list approved in time is refused after the last day, and the file is imported without it', async () => {
    const books = await company()
    await run(books, Y2013)
    const source = y2014(SPLIT)
    clock.today = '2015-02-19'
    const option = await approved(books, source)
    expect((await compared(books, source)).booking).toBe('offered')
    clock.today = '2015-02-20'
    expect((await compared(books, source)).booking).toBe('finished_year')
    const refused = await run(books, source, option)
    expect(refused.state).toBe('failed')
    expect(refused.error).toMatch(/ett räkenskapsår som är avslutat, .*lämnas som det är\. .*Ingenting från filen är bokfört\./)
    expect(await verifikat(books, 2014)).toEqual([])

    const second = await run(books, source)
    expect(second.state).toBe('completed')
    expect((await verifikat(books, 2014)).map((v) => v.voucher)).toEqual(['A1'])
    expect(second.result?.details?.openingBalanceDifferences?.map((row) => row.account)).toEqual(['2350', '2390', '2391'])
  })

  it('refuses to replace its import with an old list while that import stands, and without the list the difference goes with it', async () => {
    const { books, second } = await moved(y2014(SPLIT), true)
    const replacing = { onExistingPeriod: 'replace' as const, supersedesImportId: second.id }
    const old = await approved(books, y2014(SPLIT), second.id)
    clock.today = '2015-02-20'
    await expect(run(books, y2014(SPLIT), { ...replacing, ...old })).rejects.toThrow(
      /lämnas som det är\. Importen som skulle ersättas står kvar\. Den har bokfört en skillnad i ingående balans/)
    expect((await getSIEJob(supabase, books.companyId, second.id))?.job_state).toBe('completed')
    expect((await balancesIn(books, 2014)).closing).toEqual({ ...SPLIT, 1930: 1750 })

    const third = await run(books, y2014(SPLIT), replacing)
    expect(third.state).toBe('completed')
    expect((await balancesIn(books, 2014)).closing).toEqual({ ...CLOSED, 1930: 1750 })
    expect(third.result?.details?.openingBalanceBooked).toBeUndefined()
    expect(third.result?.details?.openingBalanceDifferences?.map((row) => row.account)).toEqual(['2350', '2390', '2391'])
  })

  it('gives a replacement its job back when it is sent again after the last day', async () => {
    const { books, second } = await moved(y2014(SPLIT), true)
    const again = { onExistingPeriod: 'replace' as const, supersedesImportId: second.id, ...(await approved(books, y2014(SPLIT), second.id)) }
    const third = await run(books, y2014(SPLIT), again)
    expect(third.state).toBe('completed')
    clock.today = '2015-02-20'
    expect((await run(books, y2014(SPLIT), again)).id).toBe(third.id)
    expect((await balancesIn(books, 2014)).closing).toEqual({ ...SPLIT, 1930: 1750 })
  })

  it.each([
    ['signed here', async ({ companyId, userId }: Books, periodId: string) => {
      await getPool().query(
        `INSERT INTO public.annual_report_versions (company_id, fiscal_period_id, user_id, version_number, schema_version, framework, status,
           report_data, content_hash, finalized_at, finalized_by) VALUES ($1, $2, $3, 1, '1.0', 'k2', 'signed', '{}'::jsonb, repeat('1', 64), now(), $3)`,
        [companyId, periodId, userId])
    }],
    ['registered at Bolagsverket', async ({ companyId }: Books) => {
      await getPool().query(`UPDATE public.companies SET tic_snapshot = $2::jsonb WHERE id = $1`,
        [companyId, JSON.stringify({ financialReports: [{ periodEnd: '2014-12-31', isInterimReport: false }] })])
    }],
  ] as const)('is not offered once the annual report is %s', async (_what, report) => {
    const { books, second } = await moved(y2014(SPLIT), false)
    expect((await compared(books, y2014(SPLIT), second.id)).booking).toBe('offered')
    await report(books, (await periodOf(books, 2014)).id)
    expect((await compared(books, y2014(SPLIT), second.id)).booking).toBe('finished_year')
  })

  it('is named by the import that puts the split in last year too, where it would count twice', async () => {
    const { books, first } = await moved(y2014(SPLIT), true)
    const [difference] = await verifikat(books, 2014)
    const { 2350: _whole, ...others } = CLOSED
    const lastYear = file(2013, balances('#IB 0', { 1930: 1500, 2081: -500, 2350: -1000 }),
      balances('#UB 0', { ...others, 2350: -600, 2390: -300, 2391: -100 }), balances('#RES 0', { 3001: -200, 8999: 200 }),
      ver(1, '20130310', [['1930', 200], ['3001', -200]]), ver(2, '20131231', [['8999', 200], ['2099', -200]]),
      ver(3, '20131231', [['2350', 400], ['2390', -300], ['2391', -100]]))
    const again = await run(books, lastYear, { onExistingPeriod: 'replace', supersedesImportId: first.id })
    expect(again.state).toBe('completed')
    expect(again.result?.notices).toContainEqual(expect.objectContaining(
      { code: 'sie_opening_difference_outdated', params: { voucher: difference.voucher, date: '2014-01-01' } }))
    expect((await balancesIn(books, 2014)).closing).toMatchObject({ 2350: -200, 2390: -600, 2391: -200 })
  })

  it.each([
    ['moms accounts', y2014({ 1930: 1700, 2081: -500, 2099: -200, 2350: -600, 2611: -400 }), 'declared_accounts', /momskonton/],
    ['an #IB that does not balance', y2014({ 1930: 1700, 2081: -500, 2099: -200, 2350: -600, 2390: -300 }), 'unbalanced', /går inte jämnt upp/],
    ['a payment', y2014({ ...CLOSED, 1930: 1600, 2350: -900 }), 'not_a_split', /mer än en ny uppdelning/],
    ['a split that last year closes on in the file too', file(2014, balances('#IB 0', SPLIT), balances('#UB -1', SPLIT)), 'last_year_differs', /föregående år slutar på andra saldon/],
  ] as const)('stops before it books anything when told to book %s', async (_what, source, booking, reason) => {
    const { books, second } = await moved(source, true)
    expect(second.state).not.toBe('completed')
    expect(second.error).toMatch(reason)
    expect(await verifikat(books, 2014)).toEqual([])
    // The review says so before that.
    expect((await compared(books, source)).booking).toBe(booking)
  })

  it('does not take a year\'s first opening balance for a difference', async () => {
    // Only a bank row of the year itself is in the books: the whole #IB "differs".
    const books = await company()
    const bank = file(2014, ver(7, '20140105', [['1930', 5], ['3001', -5]])).replace('"Kallsystem"', '"Banken"')
    expect((await run(books, bank, { importOpeningBalances: false })).state).toBe('completed')
    expect(await compared(books, y2014(SPLIT))).toMatchObject({ carriedForward: true, opensOnZero: true, booking: 'no_earlier_books' })
  })

  const linesOf = (amounts: Record<string, number>) => Object.entries(amounts).map(([account, amount]) => (
    { account_number: account, debit_amount: Math.max(amount, 0), credit_amount: Math.max(-amount, 0) }))
  /** 2014 with a verifikat of its own in it, and nothing before it. */
  async function firstYear() {
    const books = await company()
    const fiscalPeriodId = await insertFiscalPeriod({ ...books, name: '2014', periodStart: '2014-01-01', periodEnd: '2014-12-31' })
    const type = (date: string, amounts: Record<string, number>) => createJournalEntry(supabase, books.companyId, books.userId, {
      fiscal_period_id: fiscalPeriodId, entry_date: date, description: 'For hand', source_type: 'manual', lines: linesOf(amounts) })
    await type('2014-01-05', { 1930: 5, 3001: -5 })
    /** The guide Ingående balanser, which takes a year that holds verifikat already. */
    const guide = () => setOpeningBalances({ supabase, ...books, log: createLogger('tool-pg') }, { fiscal_period_id: fiscalPeriodId, lines: linesOf(SPLIT) })
    return { books, type, guide }
  }
  const toldOfOpening = (result: ImportResult | null) => result?.notices?.filter((notice) => notice.code.startsWith('sie_ib'))

  it('says that a year with nothing before it opens on zero, and agrees once its opening balance is booked as advised', async () => {
    const { books, guide } = await firstYear()
    const { state, error, result } = await run(books, y2014(SPLIT))
    expect([state, error]).toEqual(['completed', null])
    expect((await balancesIn(books, 2014)).opening).toEqual({})
    expect(toldOfOpening(result)).toEqual([{ code: 'sie_ib_opens_on_zero', severity: 'action', params: { count: Object.keys(SPLIT).length } }])
    expect(result?.details?.openingBalanceSkipped).toBe('nothing_before')

    expect(await guide()).toMatchObject({ ok: true })
    expect((await balancesIn(books, 2014)).opening).toEqual(SPLIT)
    expect(await compared(books, y2014(SPLIT))).toMatchObject({ differences: [], bookedOpeningBalance: expect.anything() })
  })

  it('finds the opening balance of such a year when it is booked before the import, in the guide or as an ordinary verifikat', async () => {
    const guided = await firstYear()
    expect(await guided.guide()).toMatchObject({ ok: true })
    // As the review sends it: the switch is off for a year that has its own.
    const { state, result } = await run(guided.books, y2014(SPLIT), { importOpeningBalances: false })
    expect(state).toBe('completed')
    expect(toldOfOpening(result)).toEqual([])
    expect(result?.details?.openingBalanceSkipped).toBe('own_opening_balance')

    const typed = await firstYear()
    const entry = await typed.type('2014-01-01', SPLIT)
    expect(await compared(typed.books, y2014(SPLIT))).toMatchObject({
      opensOnZero: true, booking: 'already_moved', movedBy: { voucher: formatVoucher(entry), date: '2014-01-01' } })
    expect(toldOfOpening((await run(typed.books, y2014(SPLIT))).result)).toEqual([{ code: 'sie_ib_already_typed', severity: 'action',
      params: { count: Object.keys(SPLIT).length, voucher: formatVoucher(entry), date: '2014-01-01' } }])
    // Why it is named: nothing else stops the guide from booking it once more. The file's own verifikat is the 50.
    expect(await typed.guide()).toMatchObject({ ok: true })
    expect((await balancesIn(typed.books, 2014)).closing).toMatchObject({ 1930: 2 * SPLIT[1930] + 5 + 50 })
  })

  it('says that the first day of such a year is locked, where the guide books nothing either', async () => {
    const { books, guide } = await firstYear()
    await getPool().query(`UPDATE public.company_settings SET bookkeeping_locked_through = '2014-01-01' WHERE company_id = $1`, [books.companyId])
    expect(await compared(books, y2014(SPLIT))).toMatchObject({ opensOnZero: true, booking: 'locked' })
    expect(await guide()).toMatchObject({ ok: false })
  })

  it('answers in a dry run every account to approve, and refuses there what the import refuses', async () => {
    const books = await company()
    await run(books, Y2013)
    const preview = (source: string, options: object = {}) => previewSIEJob(supabase, books.companyId, source, mappingsOf(source),
      { ...OPTIONS, ...options }, { includeLines: true })

    const shown = await preview(y2014(SPLIT))
    expect(shown.validation.warnings.join(' ')).not.toContain('Skillnaden bokförs')
    expect(shown.vouchers!.map((v) => v.source_voucher)).toEqual(['A1'])
    expect(shown.opening_balance_difference).toEqual({ can_book: true, reason: null, accounts: [
      { account: '2350', file: -600, books: -1000, difference: -400 },
      { account: '2390', file: -300, books: 0, difference: 300 },
      { account: '2391', file: -100, books: 0, difference: 100 },
    ] })

    const option = { bookOpeningBalanceDifference: shown.opening_balance_difference!.accounts }
    const told = await preview(y2014(SPLIT), option)
    expect(told.validation.warnings).toContain('Skillnaden bokförs med en egen verifikation den 2014-01-01.')
    expect(told.vouchers!.map((v) => v.source_voucher)).toEqual(['A1', null])
    expect(told.vouchers![1]).toMatchObject({ date: '2014-01-01', source_type: 'import', amount: 400, lines: [
      { account_number: '2350', debit_amount: 400 }, { account_number: '2390', credit_amount: 300 }, { account_number: '2391', credit_amount: 100 }] })
    await expect(preview(y2014({ ...SPLIT, 2350: -700, 2390: -200 }), option)).rejects.toThrow(/har ändrats sedan den visades/)
    const moms = y2014({ ...CLOSED, 2350: -600, 2611: -400 })
    await expect(preview(moms, await approved(books, moms))).rejects.toThrow(/momskonton/)
    await expect(submitSIEJob(supabase, books.companyId, books.userId, y2014(SPLIT), mappingsOf(y2014(SPLIT)),
      { ...OPTIONS, importOpeningBalances: false, ...option })).rejects.toThrow(/bara bokföras när ingående balanser importeras/)
  })
})
