/**
 * Two years moved from a system whose class 9 (internredovisning) is not zero
 * in the first, which that system closed: the accounts keep their own numbers
 * and the reports are held against what the files themselves say (#UB, #RES and
 * the next year's #IB). Systems differ on whether årets resultat counts class
 * 9, so both kinds are moved. The real submit, job worker, writer and reports
 * over a real PostgREST and Postgres; only the file archive is replaced.
 */
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { BAS_REFERENCE } from '@/lib/bookkeeping/bas-data'
import { applyMappingOverride } from '@/lib/import/account-mapper'
import { loadMappings } from '@/lib/import/sie-import'
import { previewSIEJob } from '@/lib/import/sie-job-preview'
import { runSIEWorker } from '@/lib/import/sie-job-worker'
import { getSIEJob, submitSIEJob } from '@/lib/import/sie-jobs'
import { parseSIEFile } from '@/lib/import/sie-parser'
import { suggestSIEMappings } from '@/lib/import/sie-preview-mappings'
import { generateBalanceSheet } from '@/lib/reports/balance-sheet'
import { generateBalansrapport } from '@/lib/reports/balansrapport'
import { compareComputedResult, resultatrapportResultForBalance } from '@/lib/reports/computed-result-check'
import { validateBalanceContinuity } from '@/lib/reports/continuity-check'
import { findUntransferredResults } from '@/lib/reports/imbalance-diagnosis'
import { generateIncomeStatement } from '@/lib/reports/income-statement'
import { generateResultatrapportMonths } from '@/lib/reports/resultatrapport-months'
import { generateSIEExport } from '@/lib/reports/sie-export'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { insertAuthUser, insertCompany, insertCompanyMember } from '@/tests/pg/fixtures'
import { getPool } from '@/tests/pg/setup'
import { createToolPgClient } from './client'

const supabase = createToolPgClient()
// The stack has no storage API: the archived files live here for the run.
const archive = new Map<string, Blob>()
/** What happens once while a file is archived, between its plan and its admission. */
let meanwhile: (() => Promise<unknown>) | undefined
Object.defineProperty(supabase, 'storage', { value: { from: () => ({
  upload: async (path: string, file: Blob) => {
    const other = meanwhile
    meanwhile = undefined
    await other?.()
    if (archive.has(path)) return { data: null, error: { message: 'The resource already exists' } }
    archive.set(path, file)
    return { data: { path }, error: null }
  },
  download: async (path: string) => archive.has(path)
    ? { data: archive.get(path)!, error: null } : { data: null, error: { message: 'Object not found' } },
}) } })

const CHART = ['#KONTO 1930 "Bank"', '#KONTO 2081 "Aktiekapital"', '#KONTO 2099 "Arets resultat"', '#KONTO 3001 "Forsaljning"',
  '#KONTO 4010 "Material"', '#KONTO 8999 "Arets resultat"', '#KONTO 9010 "Maskintid"', '#KONTO 9091 "Motkonto maskintid"']
const ver = (number: number, date: string, lines: Array<[string, number]>) =>
  [`#VER A ${number} ${date} "Verifikat ${number}"`, '{', ...lines.map(([account, amount]) => `#TRANS ${account} {} ${amount.toFixed(2)}`), '}']
const file = (year: number, ...records: string[][]) => [
  '#FLAGGA 0', '#PROGRAM "Kallsystem" "1.0"', '#SIETYP 4', `#RAR 0 ${year}0101 ${year}1231`, ...CHART, ...records.flat()].join('\n')

// Sales 4000, material 1000 of which 250 was moved to 9010: classes 3-8 give
// 3250, class 9 counted 3000. The source closed the year on `closed`.
const y2024 = (closed: number) => file(2024,
  ['#IB 0 1930 5000.00', '#IB 0 2081 -5000.00', '#UB 0 1930 8000.00', '#UB 0 2081 -5000.00', `#UB 0 2099 -${closed}.00`,
    '#RES 0 3001 -4000.00', '#RES 0 4010 750.00', '#RES 0 9010 950.00', '#RES 0 9091 -700.00', `#RES 0 8999 ${closed}.00`],
  ver(1, '20240210', [['1930', 4000], ['3001', -4000]]),
  ver(2, '20240211', [['4010', 1000], ['1930', -1000]]),
  ver(3, '20240630', [['9010', 700], ['9091', -700]]),
  ver(4, '20240701', [['9010', 250], ['4010', -250]]),
  ver(5, '20241231', [['8999', closed], ['2099', -closed]]))
const y2025 = (closed: number, ...later: string[][]) => file(2025,
  ['#IB 0 1930 8000.00', '#IB 0 2081 -5000.00', `#IB 0 2099 -${closed}.00`],
  ver(1, '20250210', [['1930', 500], ['3001', -500]]),
  ver(2, '20250211', [['9010', 100], ['9091', -100]]), ...later)

let companyId: string
let userId: string

const suggested = (source: string) => suggestSIEMappings(parseSIEFile(source), BAS_REFERENCE, []).mappings
/** The accounts' own class 9 numbers, as chosen in the mapping step. */
const kept = (source: string) =>
  ['9010', '9091'].reduce((rows, account) => applyMappingOverride(rows, account, account, 'Maskintid'), suggested(source))
const OPTIONS = { filename: 'kalla.se', createFiscalPeriod: true, importOpeningBalances: true, importTransactions: true }

async function finished(job: { id: string }): Promise<string[]> {
  await runSIEWorker({ importId: job.id, supabase })
  const done = await getSIEJob(supabase, companyId, job.id)
  expect(done?.job_state).toBe('completed')
  return (done!.job_result as { warnings: string[] }).warnings
}

/** What the import said. */
const imported = async (source: string, mappings = kept(source), onExistingPeriod: 'block' | 'append' = 'block') =>
  finished(await submitSIEJob(supabase, companyId, userId, source, mappings, { ...OPTIONS, onExistingPeriod }))

/** The years in a new company; what each import said. */
async function moved(...sources: string[]): Promise<string[][]> {
  vi.stubEnv('SIE_IMPORT_JOBS', 'true')
  userId = await insertAuthUser()
  companyId = await insertCompany({ createdBy: userId })
  await insertCompanyMember({ companyId, userId, role: 'owner' })
  await getPool().query(
    `INSERT INTO public.company_settings (user_id, company_id, accounting_method, entity_type) VALUES ($1, $2, 'accrual', 'aktiebolag')`,
    [userId, companyId])
  const said: string[][] = []
  for (const source of sources) said.push(await imported(source))
  return said
}

/** The company's imports without what the job seals of their class 9, as every import from before it did. */
async function asFromBeforeTheSeal(): Promise<void> {
  const client = await getPool().connect()
  try {
    await client.query('BEGIN')
    await client.query('SET LOCAL session_replication_role = replica') // a finished job's manifest is immutable
    const { rowCount } = await client.query(
      `UPDATE public.sie_imports SET manifest = manifest - 'class9Movements' WHERE company_id = $1 AND manifest ? 'class9Movements'`, [companyId])
    expect(rowCount).toBeGreaterThan(0)
    await client.query('COMMIT')
  } catch (error) {
    await client.query('ROLLBACK')
    throw error
  } finally {
    client.release()
  }
}

const period = async (year: number) => (await getPool().query(
  `SELECT id FROM public.fiscal_periods WHERE company_id = $1 AND period_start = $2`, [companyId, `${year}-01-01`])).rows[0].id as string

/** What the file states for its year, debit-positive per account. */
const stated = (source: string) => {
  const { closingBalances, resultBalances } = parseSIEFile(source)
  return Object.fromEntries([...closingBalances, ...resultBalances].filter((b) => b.yearIndex === 0).map((b) => [b.account, b.amount]))
}

/** What the books hold for the year, debit-positive per account. */
const booked = async (year: number): Promise<Record<string, number>> => {
  const { rows } = await generateTrialBalance(supabase, companyId, await period(year), { closingEntry: 'include' })
  return Object.fromEntries(rows.map((r) => [r.account_number, r.closing_debit - r.closing_credit]))
}

describe('a year closed in the source with its class 9 in the result', () => {
  let warnings: string[][]
  beforeAll(async () => { warnings = await moved(y2024(3000), y2025(3000)) }, 60_000)

  it('has every balance the file states, class 9 included', async () => {
    expect(await booked(2024)).toEqual(stated(y2024(3000)))
  })

  it('has the source\'s balansräkning, and next year opens on it', async () => {
    const sheet = await generateBalanceSheet(supabase, companyId, await period(2024))
    expect([sheet.total_assets, sheet.total_equity_liabilities]).toEqual([8000, 8000])
    expect(sheet.equity_liability_sections.flatMap((s) => s.rows.map((r) => [r.account_number, r.amount])))
      .toEqual([['2081', 5000], ['2099', 3000]])
    expect(await validateBalanceContinuity(supabase, companyId, await period(2025))).toMatchObject({ valid: true, discrepancies: [] })
    expect(await findUntransferredResults(supabase, companyId)).toEqual([])
  })

  it('shows class 9 beside the result, which ends on what the source booked on 2099', async () => {
    const statement = await generateIncomeStatement(supabase, companyId, await period(2024))
    expect(statement.net_result).toBe(3250)
    expect(statement.internal_accounting).toEqual({ amount: -250, result: 3000 })
    // Per month it sits where the 250 was moved, and 8999 is a row of that report.
    const { internal_accounting: perMonth } = await generateResultatrapportMonths(supabase, companyId, await period(2024))
    expect(perMonth!.amount).toEqual({ months: [0, 0, 0, 0, 0, 0, -250, 0, 0, 0, 0, 0], total: -250 })
    expect(perMonth!.result.total).toBe(0)
  })

  it.each([2024, 2025])('has a balansrapport and a resultatrapport that agree on %s', async (year) => {
    const id = await period(year)
    const balans = await generateBalansrapport(supabase, companyId, id)
    expect(compareComputedResult(balans.beraknat_resultat, await resultatrapportResultForBalance(supabase, companyId, id)))
      .toEqual({ agrees: true })
  })

  it('is told of by the import, and the year at zero is not', () => {
    const named = warnings.map((year) => year.filter((warning) => warning.startsWith('Klass 9')))
    expect(named).toEqual([[expect.stringMatching(/saldot 250,00\skr\./)], []])
  })

  // Last: it adds to 2025. The file as the nightly top-up sends it, the whole year on what is suggested.
  it('takes a later verifikat on the accounts the year has, and names beforehand what class 9 is then left with', async () => {
    const source = y2025(3000, ver(3, '20250301', [['9010', 40], ['1930', -40]]))
    const append = { ...OPTIONS, onExistingPeriod: 'append' as const }
    expect(suggested(source).find((m) => m.sourceAccount === '9010')?.targetAccount).toBe('2999')
    const { validation, append: plan } = await previewSIEJob(supabase, companyId, source, suggested(source), append)
    expect(plan!.counts).toMatchObject({ already_booked: 2, to_add: 1 })
    expect(validation.warnings.filter((text) => /klass 9/i.test(text))).toEqual([
      expect.stringContaining('bokfört med konton i klass 9'), expect.stringMatching(/saldot 40,00\skr\./)])
    // The year decides before the mapping is judged: class 0 is refused anywhere else.
    const onClass0 = applyMappingOverride(suggested(source), '9010', '0999', 'Internt')
    expect((await previewSIEJob(supabase, companyId, source, onClass0, append)).append).toEqual(plan)

    await asFromBeforeTheSeal()
    expect(await imported(source, suggested(source), 'append')).toContainEqual(expect.stringMatching(/^Klass 9 .* saldot 40,00\skr\./))
    const { '9010': time, '9091': counter, '2999': obs } = await booked(2025)
    expect([time + counter, obs]).toEqual([40, undefined])
  })
})

describe('a file that states no #RES for class 9, with a verifikat the import leaves out', () => {
  // 0099 has no target and the verifikat moves no balance, so an omföringsverifikation is looked for.
  const source = [...y2024(3000).split('\n').filter((row) => !row.startsWith('#RES 0 9')),
    ...ver(6, '20241231', [['0099', 50], ['0099', -50]])].join('\n')
  const mapped = (rows: ReturnType<typeof suggested>) => rows.map((m) => (m.sourceAccount === '0099' ? { ...m, targetAccount: '' } : m))

  it('is booked as the source had it', async () => {
    await moved()
    await imported(source, mapped(kept(source)))
    expect(await booked(2024)).toEqual(stated(y2024(3000)))
    const { net_result, internal_accounting } = await generateIncomeStatement(supabase, companyId, await period(2024))
    expect([net_result, internal_accounting]).toEqual([3250, { amount: -250, result: 3000 }])
  }, 60_000)

  it('keeps its class 9 on 2999 where nobody chose otherwise', async () => {
    await moved()
    await imported(source, mapped(suggested(source)))
    const { '9010': _time, '9091': _counter, ...others } = stated(y2024(3000))
    expect(await booked(2024)).toEqual({ ...others, 2999: 250 })
  }, 60_000)
})

describe('a year the source closed account by account, class 9 too', () => {
  // The same year as y2024(3000), closed without 8999: the closing zeroes every account from 3 to 9.
  const closing = ver(5, '20241231', [['3001', 4000], ['4010', -750], ['9010', -950], ['9091', 700], ['2099', -3000]])
  const [untilClosing] = y2024(3000).split('#VER A 5 ')
  const source = `${untilClosing.replace('#RES 0 8999 3000.00\n', '')}${closing.join('\n')}`
  // The import leaves it out, so an omföringsverifikation is looked for: it would book the result again.
  const LEFT_OUT = ver(6, '20241231', [['0099', 50], ['0099', -50]]).join('\n')
  const CLOSED = { 1930: 8000, 2081: -5000, 2099: -3000, 3001: 0, 4010: 0 }

  const read = (content: string, mapped = kept) =>
    imported(content, mapped(content).map((m) => (m.sourceAccount === '0099' ? { ...m, targetAccount: '' } : m)))

  /** The books as the source closed them, and the reports from before that closing. */
  async function isRight(): Promise<void> {
    const id = await period(2024)
    expect(await booked(2024)).toEqual({ ...CLOSED, 9010: 0, 9091: 0 })
    const { net_result, internal_accounting } = await generateIncomeStatement(supabase, companyId, id)
    expect([net_result, internal_accounting]).toEqual([3250, { amount: -250, result: 3000 }])
    const sheet = await generateBalanceSheet(supabase, companyId, id)
    expect([sheet.total_assets, sheet.total_equity_liabilities]).toEqual([8000, 8000])
    const before = await generateTrialBalance(supabase, companyId, id, { closingEntry: 'exclude-final' })
    expect(Object.fromEntries(before.rows.map((r) => [r.account_number, r.closing_debit - r.closing_credit])))
      .toEqual({ 1930: 8000, 2081: -5000, 3001: -4000, 4010: 750, 9010: 950, 9091: -700 })
  }

  it.each([
    ['', source],
    [', with a verifikat the import leaves out', `${source}\n${LEFT_OUT}`],
  ])('has the resultaträkning from before that closing%s', async (_with, content) => {
    await moved()
    await read(content)
    await isRight()
  }, 60_000)

  it('has it too when our own export of that year is read in, with a verifikat left out', async () => {
    await moved()
    await read(source)
    const exported = await generateSIEExport(supabase, companyId, {
      fiscal_period_id: await period(2024), company_name: 'Test AB', org_number: '556677-8899', program_name: 'Accounted' })
    expect(exported).toContain('#RES 0 3001 -4000.00')
    await moved()
    await read(`${exported}${LEFT_OUT}`)
    await isRight()
  }, 60_000)

  it('has the books the source closed also with class 9 on 2999, as suggested, and a verifikat left out', async () => {
    await moved()
    await read(`${source}\n${LEFT_OUT}`, suggested)
    expect(await booked(2024)).toEqual({ ...CLOSED, 2999: 0 })
  }, 60_000)
})

describe('class 9 in an append', () => {
  const sales = ver(1, '20240210', [['1930', 4000], ['3001', -4000]])
  const time = ver(2, '20240630', [['9010', 700], ['9091', -700]])
  const share = ver(3, '20240701', [['9010', 250], ['4010', -250]])
  const remembered = async () => (await getPool().query(
    `SELECT target_account FROM public.sie_account_mappings WHERE company_id = $1 AND source_account = '9010'`, [companyId])).rows[0].target_account

  it('goes where the person chose in a year that has none, and the next append knows it there', async () => {
    await moved()
    // The first import only defines 9010, whatever it maps it to.
    await imported(file(2024, sales), applyMappingOverride(kept(file(2024, sales)), '9010', '2999', 'OBS-konto'))
    const first = file(2024, sales, time)
    await imported(first, kept(first), 'append')
    expect(await booked(2024)).toMatchObject({ 9010: 700, 9091: -700 })

    // The whole year again on what is suggested, as the nightly top-up sends it.
    const next = file(2024, sales, time, share)
    expect(await imported(next, suggested(next), 'append')).toContainEqual(expect.stringMatching(/^Klass 9 .* saldot 250,00\skr\./))
    expect(await booked(2024)).toEqual({ 1930: 4000, 3001: -4000, 4010: -250, 9010: 950, 9091: -700 })
  }, 60_000)

  it('goes to 2999 in a year that has it there, and the choice for other years is still remembered', async () => {
    await moved()
    const first = file(2024, sales, time)
    await imported(first, suggested(first))
    await imported(y2025(4000))
    expect(await remembered()).toBe('9010')

    const next = file(2024, sales, time, share)
    await imported(next, kept(next), 'append')
    expect(await booked(2024)).toEqual({ 1930: 4000, 3001: -4000, 4010: -250, 2999: 250 })
    expect(await remembered()).toBe('9010')
  }, 60_000)
})

describe('a class 9 account that is new to the year in an append', () => {
  const sales = [['#KONTO 9050 "Frakttid"'], ver(1, '20240210', [['1930', 4000], ['3001', -4000]]), ver(2, '20240630', [['9010', 700], ['9091', -700]])]

  it('is remembered with the rest, so the next year keeps all of it too', async () => {
    await moved()
    await imported(file(2024, ...sales))
    const next = file(2024, ...sales, ver(3, '20240701', [['9050', 250], ['9091', -250]]))
    await imported(next, suggested(next), 'append')
    expect(await booked(2024)).toEqual({ 1930: 4000, 3001: -4000, 9010: 700, 9050: 250, 9091: -950 })

    const later = parseSIEFile(file(2025, ['#KONTO 9050 "Frakttid"'], ver(1, '20250210', [['9010', 10], ['9050', 5], ['9091', -15]])))
    const { mappings } = suggestSIEMappings(later, BAS_REFERENCE, await loadMappings(supabase, companyId))
    expect(mappings.map((m) => m.targetAccount).filter((account) => /^(9|2999)/.test(account)).sort()).toEqual(['9010', '9050', '9091'])
  }, 60_000)

  it('stays where a person put it, also when the next append suggests otherwise', async () => {
    await moved()
    const first = file(2024, ...sales)
    await imported(first, suggested(first))
    const freight = ver(3, '20240701', [['9050', 250], ['1930', -250]])
    const second = file(2024, ...sales, freight)
    await imported(second, applyMappingOverride(suggested(second), '9050', '6990', 'Övriga externa kostnader'), 'append')
    const third = file(2024, ...sales, freight, ver(4, '20240801', [['9050', 10], ['1930', -10]]))
    await imported(third, suggested(third), 'append')
    expect(await booked(2024)).toMatchObject({ 1930: 3740, 6990: 260 })
  }, 60_000)
})

describe('two appends at the same time', () => {
  it('the second stops when the first has put the year\'s class 9 on other accounts since it was planned', async () => {
    const sales = ver(1, '20240210', [['1930', 4000], ['3001', -4000]])
    const first = file(2024, sales, ver(2, '20240630', [['9010', 700], ['9091', -700]]))
    const second = file(2024, sales, ver(3, '20240701', [['9010', 250], ['4010', -250]]))
    await moved()
    await imported(file(2024, sales))

    meanwhile = () => imported(first, kept(first), 'append')
    const job = await submitSIEJob(supabase, companyId, userId, second, suggested(second), { ...OPTIONS, onExistingPeriod: 'append' })
    await runSIEWorker({ importId: job.id, supabase })
    expect(await getSIEJob(supabase, companyId, job.id)).toMatchObject({ job_state: 'failed',
      error_message: expect.stringContaining('har bokfört klass 9 på andra konton') })
    expect(await booked(2024)).toEqual({ 1930: 4000, 3001: -4000, 9010: 700, 9091: -700 })

    // Sent again it goes where the year has it.
    await imported(second, suggested(second), 'append')
    expect(await booked(2024)).toEqual({ 1930: 4000, 3001: -4000, 4010: -250, 9010: 950, 9091: -700 })
  }, 60_000)
})

describe('a year closed in the source without its class 9', () => {
  let warnings: string[][]
  beforeAll(async () => { warnings = await moved(y2024(3250), y2025(3250)) }, 60_000)

  it('is booked as the source had it, in books that balance both years', async () => {
    expect(await booked(2024)).toEqual(stated(y2024(3250)))
    for (const [year, total] of [[2024, 8000], [2025, 8500]] as const) {
      const sheet = await generateBalanceSheet(supabase, companyId, await period(year))
      expect([sheet.total_assets, sheet.total_equity_liabilities]).toEqual([total, total])
    }
  })

  it('names the amount the source left outside its result, and never calls the result untransferred', async () => {
    expect(await findUntransferredResults(supabase, companyId)).toMatchObject([{ pl_net: -250, class_9_only: true }])
    const next = warnings[1].join('\n')
    expect(next).toMatch(/Klass 9 har saldot 250,00\skr i Räkenskapsår 2024, som inte ingår i årets resultat/)
    expect(next).not.toContain('inte förts om')
    // The source's own #IB lacks the 250 its class 9 holds, and that is said too.
    expect(next).toMatch(/skiljer sig från filens ingående balans på 1 konto \(sammanlagt 250,00\skr\)/)
  })
})
