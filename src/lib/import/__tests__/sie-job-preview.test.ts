/**
 * previewSIEJob: the dry run of POST /api/v1/.../imports/sie. It refuses with
 * the import's own codes (checkSIEJob, sie_import_admission_refusal) and
 * otherwise answers what the import would read in, without writing anything.
 * The books are a scripted Supabase double.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { createTableMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/vat/filing-record-store', () => ({ listVatFilings: vi.fn(async () => []) }))
vi.mock('@/lib/company/entity-type', async (load) => ({
  ...(await load<typeof import('@/lib/company/entity-type')>()),
  resolveCompanyEntityType: vi.fn(async () => 'aktiebolag'),
}))
vi.mock('../sie-continuity', async (load) => ({
  ...(await load<typeof import('../sie-continuity')>()),
  appendOpeningBalanceDifferences: vi.fn(async () => []),
  diagnoseOpeningBalanceContinuity: vi.fn(async () => null),
  continuityWarnings: vi.fn(() => ['Ingående balans skiljer sig']),
}))

import { diagnoseOpeningBalanceContinuity } from '../sie-continuity'
import { previewSIEJob } from '../sie-job-preview'
import { checkSIEJob, sieAdmissionRefusalError, submitSIEJob, type SIEJobOptions } from '../sie-jobs'
import { getEffectiveOpeningBalances, parseSIEFile } from '../sie-parser'
import type { SIEPreparedEntry } from '../sie-job-contract'
import type { SIEAppendVerdict } from '../sie-append'
import type { AccountMapping } from '../types'

const ACCOUNTS = ['1930', '3001', '2081', '2099']
const mappings: AccountMapping[] = ACCOUNTS.map((number) => ({
  sourceAccount: number, targetAccount: number, sourceName: 'Konto', targetName: 'Konto',
  confidence: 1, matchType: 'exact', isOverride: false,
}))
const OPTIONS: SIEJobOptions = {
  filename: 'kassa.se', createFiscalPeriod: true, importOpeningBalances: true, importTransactions: true,
}
const APPEND: SIEJobOptions = { ...OPTIONS, onExistingPeriod: 'append' }

const HEAD = ['#FLAGGA 0', '#PROGRAM "Kassasystemet" "3.0"', '#SIETYP 4', '#FNAMN "Exempelbolaget AB"', '#ORGNR 556677-8899',
  '#RAR 0 20260101 20261231', '#KONTO 1930 "Bank"', '#KONTO 3001 "Försäljning"']
const ver = (number: string, date: string, amount: string) =>
  [`#VER A ${number} ${date} "Dagskassa ${number}"`, '{', `#TRANS 1930 {} ${amount}`, `#TRANS 3001 {} -${amount}`, '}']
const FILE = [...HEAD, ...ver('1', '20260304', '100.00'), ...ver('2', '20260305', '200.50')].join('\n')

const OPEN_YEAR = {
  id: 'period-2026', name: '2026', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: false,
  locked_at: null, closed_externally: null, closing_entry_id: null,
}

interface Books {
  period?: Record<string, unknown> | null
  orgNumber?: string
  /** What sie_import_admission_refusal answers. */
  admission?: Record<string, unknown> | null
  verdicts?: Record<string, SIEAppendVerdict>
  /** The year already holds an import of this very file. */
  sameFile?: boolean
  lockedThrough?: string
  /** What sie_import_prior_activity answers. */
  earlierBooks?: boolean
  /** A posted opening balance the year does not point at. */
  unlinkedOpening?: Record<string, unknown>
}

function books(config: Books = {}) {
  const period = config.period === undefined ? OPEN_YEAR : config.period
  const mock = createTableMockSupabase({
    companies: { data: { org_number: config.orgNumber ?? '5566778899', entity_type: 'aktiebolag' } },
    fiscal_periods: (calls) => calls.some((c) => c.method === 'single' || c.method === 'maybeSingle')
      ? { data: calls.some((c) => c.method === 'gt') ? null : period }
      : { data: [] },
    sie_imports: (calls) => calls.some((c) => c.method === 'eq' && c.args[0] === 'file_hash')
      ? { data: config.sameFile ? [{ id: 'same-file' }] : [] }
      : { data: { id: 'base-import' } },
    journal_entries: (calls) => calls.some((c) => c.method === 'eq' && c.args[1] === 'opening_balance')
      ? { data: config.unlinkedOpening ? [config.unlinkedOpening] : [] }
      : { data: null },
    chart_of_accounts: { data: ACCOUNTS.map((n) => ({ id: `acc-${n}`, account_number: n })) },
    voucher_sequences: { data: [{ voucher_series: 'A' }] },
    company_settings: { data: { bookkeeping_locked_through: config.lockedThrough ?? null } },
    'rpc:sie_import_admission_refusal': () => {
      const asked = mock.findCalls('rpc:sie_import_admission_refusal', 'rpc').at(-1)![0] as
        { p_import_opening_balances: boolean; p_supersedes_import_id: string | null }
      // As the rule: a booked opening balance refuses only an import that books the file's #IB, and the replaced import does not count.
      const passes = config.admission?.reason === 'opening_balance' ? !asked.p_import_opening_balances
        : !!config.admission && config.admission.import_id === asked.p_supersedes_import_id
      return { data: passes ? null : config.admission ?? null }
    },
    'rpc:sie_import_prior_activity': { data: config.earlierBooks ?? false },
    'rpc:sie_append_plan': () => {
      const args = mock.findCalls('rpc:sie_append_plan', 'rpc').at(-1)![0] as { p_entries: SIEPreparedEntry[] }
      return {
        data: args.p_entries.map((entry) => {
          const verdict = config.verdicts?.[entry.sourceId] ?? 'new'
          return {
            sourceOrdinal: entry.sourceOrdinal, verdict,
            entryId: verdict === 'new' ? null : `entry-${entry.sourceId}`,
            voucher: verdict === 'new' ? null : entry.sourceId,
          }
        }),
      }
    },
  })
  const client = mock.supabase as unknown as SupabaseClient
  const preview = (options: SIEJobOptions = OPTIONS, content = FILE) =>
    previewSIEJob(client, 'company-1', content, mappings, options)
  return { ...mock, client, preview }
}

const UNFINISHED = { reason: 'unfinished_import', import_id: 'imp-1' }
const WRITES = ['insert', 'update', 'upsert', 'delete']

beforeEach(() => {
  vi.clearAllMocks()
  vi.stubEnv('SIE_IMPORT_JOBS', 'true')
})
afterEach(() => vi.unstubAllEnvs())

describe('previewSIEJob: an import', () => {
  it('answers what the file would read in and writes nothing', async () => {
    const { preview, calls, client } = books()

    expect(await preview()).toEqual({
      mode: 'import',
      file: {
        filename: 'kassa.se',
        company_name: 'Exempelbolaget AB',
        org_number: '556677-8899',
        sie_type: 4,
        source_program: 'Kassasystemet',
        fiscal_year: { start: '2026-01-01', end: '2026-12-31' },
        account_count: 2,
        voucher_count: 2,
        transaction_line_count: 4,
        opening_balance_total: 0,
      },
      fiscal_period_id: 'period-2026',
      org_number_match: true,
      validation: { valid: true, errors: [], warnings: expect.any(Array) },
      opening_balance_difference: null,
      append: null,
    })
    expect(calls.filter((c) => WRITES.includes(c.method))).toEqual([])
    expect(calls.filter((c) => c.method === 'rpc').map((c) => c.table)).toEqual(['rpc:sie_import_admission_refusal'])
    // The double has no storage: archiving the file would throw.
    expect('storage' in client).toBe(false)
  })

  // What a page holds is previewSIEVouchers' own test.
  it('answers a page of the vouchers when the lines are asked for, and still writes nothing', async () => {
    const { client, calls } = books()
    const first = await previewSIEJob(client, 'company-1', FILE, mappings, OPTIONS, { includeLines: true, limit: 1 })
    expect(first).toMatchObject({
      mode: 'import', append: null, voucher_counts: { to_add: 2, skipped: 0, generated: 0 },
      vouchers: [{
        source_voucher: 'A1', series: 'A', amount: 100, would_add: true,
        lines: [{ account_number: '1930', debit_amount: 100 }, { account_number: '3001', credit_amount: 100 }],
      }],
    })
    const second = await previewSIEJob(client, 'company-1', FILE, mappings, OPTIONS, { includeLines: true, limit: 1, cursor: first.nextCursor })
    expect(second.vouchers!.map((v) => v.source_voucher)).toEqual(['A2'])
    expect(second).not.toHaveProperty('nextCursor')
    expect(calls.filter((c) => WRITES.includes(c.method))).toEqual([])
    expect(new Set(calls.filter((c) => c.method === 'rpc').map((c) => c.table))).toEqual(new Set(['rpc:sie_import_admission_refusal']))
  })

  it('refuses the page of a year the import would refuse', async () => {
    const { client } = books({ admission: { reason: 'existing_import', import_id: 'base-import' } })
    await expect(previewSIEJob(client, 'company-1', FILE, mappings, OPTIONS, { includeLines: true }))
      .rejects.toMatchObject({ code: 'SIE_IMPORT_PERIOD_ALREADY_IMPORTED' })
  })

  it('asks the admission rule with the import\'s own options', async () => {
    const { preview, findCall } = books()
    await preview({ ...OPTIONS, importOpeningBalances: false })
    expect(findCall('rpc:sie_import_admission_refusal', 'rpc')![0]).toMatchObject({
      p_company_id: 'company-1', p_period_id: 'period-2026', p_import_opening_balances: false,
    })
  })

  it('names no fiscal year when the import would create it', async () => {
    expect((await books({ period: null }).preview()).fiscal_period_id).toBeNull()
  })

  it('does not compare a file without #ORGNR', async () => {
    const preview = await books().preview(OPTIONS, FILE.replace('#ORGNR 556677-8899\n', ''))
    expect(preview.org_number_match).toBeNull()
  })

  it('says that a confirmed file is another organisation\'s', async () => {
    const preview = await books({ orgNumber: '5599887766' }).preview({ ...OPTIONS, confirmOrgNumberMismatch: true })
    expect(preview.org_number_match).toBe(false)
  })

  it('names what class 9 is left with, as the import does, when the vouchers are imported', async () => {
    const onClass9 = FILE.replaceAll('#TRANS 3001', '#TRANS 9010')
    const kept: AccountMapping[] = [...mappings, { sourceAccount: '9010', targetAccount: '9010', sourceName: 'Maskintid', targetName: 'Maskintid',
      confidence: 1, matchType: 'manual', isOverride: true }]
    const warnings = async (options: SIEJobOptions) =>
      (await previewSIEJob(books().client, 'company-1', onClass9, kept, options)).validation.warnings
    expect(await warnings(OPTIONS)).toContainEqual(expect.stringMatching(/^Klass 9 är inte noll för räkenskapsåret: .* saldot \u2212300,50\skr/))
    expect((await warnings({ ...OPTIONS, importTransactions: false })).join()).not.toContain('Klass 9')
    expect((await books().preview()).validation.warnings.join()).not.toContain('Klass 9')
  })

  it('lists the first hundred warnings about single rows and how many more there are, and every one about the file', async () => {
    const vouchers = [...Array.from({ length: 60 }, (_, i) => ver(String(i + 1), '20260304', '1.00')).flat(), ...ver('7', '20260304', '1.00')]
    const content = [...HEAD, ...vouchers].join('\n').replaceAll('{}', '{1 ""}')
    const onRows = parseSIEFile(content).issues.filter((issue) => issue.severity === 'warning' && issue.line > 0)
    expect(onRows.length).toBeGreaterThan(110)
    const { warnings } = (await books().preview(OPTIONS, content)).validation
    expect(warnings.filter((w) => /^Line [1-9]/.test(w))).toEqual(onRows.slice(0, 100).map(({ line, message }) => `Line ${line}: ${message}`))
    expect(warnings).toContain(`Filen har ${onRows.length - 100} varningar till om enskilda rader.`)
    // The parser says this after every row.
    expect(warnings).toContainEqual(expect.stringContaining('samma verifikationsnummer två gånger: A7'))
  })

  describe('a voucher on an account without a target, which the import leaves out', () => {
    const system = (number: string, date: string) =>
      [`#VER A ${number} ${date} "System"`, '{', '#TRANS 0099 {} 50.00', '#TRANS 0099 {} -50.00', '}']
    const say = async (content: string, options = OPTIONS, config: Books = {}) => (await books(config).preview(options, content)).validation.warnings

    it('is named', async () => {
      expect(await say([FILE, ...system('3', '20260306')].join('\n')))
        .toContain('Verifikation A3 bokförs inte: den är på ett konto utan målkonto och ändrar inget saldo.')
      expect(await say([FILE, ...system('3', '20260306'), ...system('4', '20260307')].join('\n')))
        .toContain('2 verifikationer bokförs inte: A3, A4. De är på konton utan målkonto och ändrar inga saldon.')
    })

    it('is named once, by its place in the file, when its rows are in two months', async () => {
      const twoMonths = (head: string) => [`#VER ${head} 20260306 "System"`, ...system('3', '20260306').slice(1, -1), '#TRANS 0099 {} 7.00 20260406', '#TRANS 0099 {} -7.00 20260406', '}']
      const file = [FILE, ...twoMonths('A 3'), ...twoMonths('"" ""'), ...twoMonths('A 3')].join('\n')
      const warnings = await say(file, { ...OPTIONS, splitVouchersByMonth: true })
      expect(warnings).toContain('3 verifikationer bokförs inte: A3, #4, A3#5. De är på konton utan målkonto och ändrar inga saldon.')
      expect(warnings.join()).not.toContain('delas upp')
    })

    it('is not mentioned when there is none, or when no vouchers are imported', async () => {
      expect((await say(FILE)).join()).not.toContain('bokförs inte')
      expect((await say([FILE, ...system('3', '20260306')].join('\n'), { ...OPTIONS, importTransactions: false })).join()).not.toContain('bokförs inte')
    })

    it('is not what a company lock date stops', async () => {
      const content = [...HEAD, ...system('1', '20260105'), ...ver('2', '20260304', '100.00')].join('\n')
      expect((await say(content, OPTIONS, { lockedThrough: '2026-01-31' })).join()).not.toContain('låst')
    })
  })

  it('warns when the file opens on other balances than last year closed on', async () => {
    expect((await books().preview()).validation.warnings).not.toContain('Ingående balans skiljer sig')
    vi.mocked(diagnoseOpeningBalanceContinuity).mockResolvedValueOnce({} as never)
    expect((await books().preview()).validation.warnings).toContain('Ingående balans skiljer sig')
  })
})

const OPENING = [...HEAD, '#KONTO 2081 "Aktiekapital"', '#IB 0 1930 1000.00', '#IB 0 2081 -1000.00',
  ...ver('1', '20260304', '100.00'), ...ver('2', '20260305', '200.50')].join('\n')

describe('previewSIEJob: the file\'s opening balance', () => {
  const booked = async ({ client }: ReturnType<typeof books>, options: Partial<SIEJobOptions> = {}) =>
    (await previewSIEJob(client, 'company-1', OPENING, mappings, { ...OPTIONS, ...options }, { includeLines: true }))
      .vouchers!.map((v) => v.source_type)

  it('is listed last, and not at all when the books hold earlier verifikat: the import leaves it out then', async () => {
    expect(await booked(books())).toEqual(['import', 'import', 'opening_balance'])
    const earlier = books({ earlierBooks: true, period: { ...OPEN_YEAR, period_end: '2027-06-30' } })
    expect(await booked(earlier)).toEqual(['import', 'import'])
    // Asked with the year's own last day, as start_sie_import_job asks.
    expect(earlier.findCall('rpc:sie_import_prior_activity', 'rpc')).toEqual([
      { p_company_id: 'company-1', p_period_end: '2027-06-30', p_supersedes_import_id: null }])
  })

  it('is asked about with the file\'s last day when the import creates the year, and not when it is not imported', async () => {
    const newYear = books({ period: null })
    expect(await booked(newYear)).toContain('opening_balance')
    expect(newYear.findCall('rpc:sie_import_prior_activity', 'rpc')![0]).toMatchObject({ p_period_end: '2026-12-31' })
    const without = books()
    expect(await booked(without, { importOpeningBalances: false })).toEqual(['import', 'import'])
    expect(without.findCall('rpc:sie_import_prior_activity', 'rpc')).toBeUndefined()
  })
})

describe('previewSIEJob: the company lock date', () => {
  const refused = (config: Books, options: Partial<SIEJobOptions> = {}, content?: string) =>
    books(config).preview({ ...OPTIONS, ...options }, content).then(() => null, (e: { code?: string; message: string; details?: unknown }) => e)

  it('refuses an opening balance behind it, dated the year\'s first day, before the first voucher', async () => {
    const stopsOpening = {
      code: 'SIE_IMPORT_PERIOD_LOCKED',
      message: expect.stringContaining('låst t.o.m. 2026-01-31, och filens ingående balans bokförs 2026-01-01'),
      details: { locked_through: '2026-01-31', opening_balance_date: '2026-01-01' },
    }
    const opening = (config: Books = {}, options: Partial<SIEJobOptions> = {}) => refused({ lockedThrough: '2026-01-31', ...config }, options, OPENING)
    expect(await opening()).toMatchObject(stopsOpening)
    expect(await opening({}, { importTransactions: false })).toMatchObject(stopsOpening)
    // Not one the import does not book.
    expect(await opening({}, { importOpeningBalances: false })).toBeNull()
    expect(await opening({ earlierBooks: true })).toBeNull()
    // But the vouchers of a year whose opening balance stays out.
    expect(await opening({ earlierBooks: true, lockedThrough: '2026-12-31' }))
      .toMatchObject({ code: 'SIE_IMPORT_PERIOD_LOCKED', message: expect.stringContaining('filens första verifikation bokförs') })
  })

  it('lets through a voucher without amounts behind it, which the import leaves out', async () => {
    const content = [...HEAD, ...ver('1', '20260105', '0.00'), '#VER A 2 20260106 "Tom"', '{', '}', ...ver('3', '20260304', '100.00')].join('\n')
    expect(await refused({ lockedThrough: '2026-01-31' }, {}, content)).toBeNull()
  })

  it('refuses an import with a voucher behind it, naming both dates', async () => {
    expect(await refused({ lockedThrough: '2026-03-31' })).toMatchObject({
      code: 'SIE_IMPORT_PERIOD_LOCKED',
      message: expect.stringContaining('låst t.o.m. 2026-03-31, och filens första verifikation bokförs 2026-03-04. Ingenting har importerats.'),
      details: { locked_through: '2026-03-31', first_voucher_date: '2026-03-04' },
    })
  })

  it('goes by the days the rows are booked on when they are booked in the month they are dated', async () => {
    const dated = (voucher: string, ...rows: string[]) => [...HEAD, `#VER A 1 ${voucher} "Hyra"`, '{',
      ...rows.flatMap((row) => [`#TRANS 1930 {} 5.00 ${row}`, `#TRANS 3001 {} -5.00 ${row}`]), '}'].join('\n')
    const firstDay = async (content: string, splitVouchersByMonth: boolean) =>
      ((await refused({ lockedThrough: '2026-03-31' }, { splitVouchersByMonth }, content))?.details as { first_voucher_date: string } | undefined)?.first_voucher_date
    const [allLater, partEarlier] = [dated('20260331', '20260402'), dated('20260430', '20260430', '20260320')]
    expect([await firstDay(allLater, false), await firstDay(allLater, true)]).toEqual(['2026-03-31', undefined])
    expect([await firstDay(partEarlier, false), await firstDay(partEarlier, true)]).toEqual([undefined, '2026-03-20'])
  })

  it('lets through one before the file\'s first voucher, or a file imported without its vouchers', async () => {
    expect(await refused({ lockedThrough: '2026-03-03' })).toBeNull()
    expect(await refused({ lockedThrough: '2026-03-31' }, { importTransactions: false })).toBeNull()
  })

  it('refuses an append behind it, as its plan does', async () => {
    await expect(books({ lockedThrough: '2026-03-31' }).preview(APPEND)).rejects.toMatchObject({ code: 'SIE_IMPORT_PERIOD_LOCKED' })
  })
})

describe('submitSIEJob: the company lock date', () => {
  const submit = (config: Books, options: Partial<SIEJobOptions> = {}, content = FILE) => {
    const b = books(config)
    return { ...b, sent: submitSIEJob(b.client, 'company-1', 'user-1', content, mappings, { ...OPTIONS, ...options }).catch((e: unknown) => e) }
  }

  it('refuses as the dry run does, before the file is archived, the year created or a job started', async () => {
    const { sent, calls } = submit({ lockedThrough: '2026-03-31' })
    expect(await sent).toMatchObject({
      code: 'SIE_IMPORT_PERIOD_LOCKED', details: { locked_through: '2026-03-31', first_voucher_date: '2026-03-04' },
    })
    expect(calls.filter((c) => WRITES.includes(c.method))).toEqual([])
    expect(calls.filter((c) => c.method === 'rpc').map((c) => c.table)).toEqual(['rpc:sie_import_admission_refusal'])
  })

  // The double has no storage, so a submission that goes on stops at archiving.
  it.each([
    ['a file sent again while its import runs', { admission: UNFINISHED }],
    ['a year that is already imported', { admission: { reason: 'existing_import', import_id: 'imp-1' } }],
  ] as Array<[string, Books]>)('leaves %s to the job\'s own answer', async (_what, config) => {
    const { sent } = submit({ lockedThrough: '2026-03-31', ...config })
    expect(await sent).toBeInstanceOf(TypeError)
  })

  it('leaves a replacement to its RPC, which checks the lock for the undo as well', async () => {
    const { sent } = submit({ lockedThrough: '2026-03-31' }, { onExistingPeriod: 'replace', supersedesImportId: '11111111-1111-4111-8111-111111111111' }, OPENING)
    expect(await sent).toBeInstanceOf(TypeError)
  })
})

// No #IB: the opening balance is a verifikat on the year's first day.
const OPENING_VOUCHER = [...HEAD, '#KONTO 2081 "Aktiekapital"', '#VER A 1 20260101 "Ingående balans"', '{',
  '#TRANS 1930 {} 1000.00', '#TRANS 2081 {} -1000.00', '}', ...ver('2', '20260304', '100.00')].join('\n')
const ONLY_ZERO_IB = OPENING_VOUCHER.replace('#VER', '#IB 0 1930 0.00\n#IB 0 2081 0.00\n#VER')
const yearWithOpening = (entry: Record<string, unknown> = {}) => ({
  ...OPEN_YEAR, opening_balances_set: true, opening_balance_entry_id: 'ib-1',
  opening_balance_entry: { voucher_series: 'A', voucher_number: 5, import_batch_id: null, ...entry },
})

describe('a file whose opening balance is a verifikat, into a year that has an opening balance', () => {
  const REPLACED = '11111111-1111-4111-8111-111111111111'
  const ask = (config: Books, options: Partial<SIEJobOptions> = {}, content = OPENING_VOUCHER) => {
    const b = books(config)
    const opts = { ...OPTIONS, ...options }
    return {
      calls: b.calls,
      previewed: () => b.preview(opts, content).then(() => null, (e: unknown) => e),
      sent: () => submitSIEJob(b.client, 'company-1', 'user-1', content, mappings, opts).catch((e: unknown) => e),
    }
  }
  const refusal = {
    code: 'OB_PERIOD_ALREADY_HAS_BALANCES',
    message: expect.stringMatching(/verifikation A1 .*verifikation A5/),
    messageEn: expect.stringMatching(/voucher A1 .*voucher A5/),
    details: { sourceVoucher: 'A1', existingEntryId: 'ib-1' },
  }

  it.each([
    ['one the year points at', { period: yearWithOpening() }],
    ['one it does not point at', { unlinkedOpening: { id: 'ib-1', voucher_series: 'A', voucher_number: 5, import_batch_id: null } }],
    ['one the year points at, and every #IB in the file is zero', { period: yearWithOpening() }, ONLY_ZERO_IB],
  ] as Array<[string, Books, string?]>)('is refused before anything is archived or booked: %s', async (_what, config, content) => {
    // The wizard leaves importOpeningBalances out of a file without #IB.
    const asked = ask(config, { importOpeningBalances: false }, content)
    expect(await asked.previewed()).toMatchObject(refusal)
    expect(await asked.sent()).toMatchObject(refusal)
    expect(asked.calls.filter((c) => WRITES.includes(c.method))).toEqual([])
  })

  it('is not told to leave the opening balance out, which does not leave the verifikat out', async () => {
    const admission = { reason: 'opening_balance', entry_id: 'ib-1', voucher: 'A5', entry_date: '2026-01-01', message: 'Importera filen utan ingående balanser.' }
    expect(await ask({ period: yearWithOpening(), admission }).previewed()).toMatchObject(refusal)
  })

  it.each([
    ['a year without one', {}],
    ['a year that is only marked as having one', { period: { ...OPEN_YEAR, opening_balances_set: true } }],
    ['a file with its opening balance in #IB, where such a verifikat is one of the year\'s own', { period: yearWithOpening() }, { importOpeningBalances: false },
      OPENING_VOUCHER.replace('#VER', '#IB 0 1930 5.00\n#IB 0 2081 -5.00\n#VER')],
    ['a file imported without its vouchers', { period: yearWithOpening() }, { importTransactions: false }, ONLY_ZERO_IB],
    ['another verifikat on the first day', { period: yearWithOpening() }, {}, OPENING_VOUCHER.replace('Ingående balans', 'Insättning')],
  ] as Array<[string, Books, Partial<SIEJobOptions>?, string?]>)('does not stop %s', async (_what, config, options, content) => {
    expect(await ask(config, options, content).previewed()).toBeNull()
  })

  // The double has no storage, so a submission that goes on stops at archiving.
  it.each([
    ['a file sent again while its import runs', { admission: UNFINISHED }],
    ['a year that is already imported', { admission: { reason: 'existing_import', import_id: 'imp-1' } }],
  ] as Array<[string, Books]>)('leaves %s to the job\'s own answer', async (_what, config) => {
    expect(await ask({ period: yearWithOpening(), ...config }).sent()).toBeInstanceOf(TypeError)
  })

  it('stops a replacement while the import it would undo still stands, unless that import booked the year\'s', async () => {
    const replace = (importBatchId: string | null, holds = REPLACED) => ask(
      { period: yearWithOpening({ import_batch_id: importBatchId }), admission: { reason: 'existing_import', import_id: holds } },
      { onExistingPeriod: 'replace', supersedesImportId: REPLACED }, `${OPENING_VOUCHER}\n#UB 0 1930 1100.00`).sent()
    expect(await replace(null)).toMatchObject(refusal)
    expect(await replace(REPLACED)).toBeInstanceOf(TypeError)
    // Sent again when the replacement is in the year: its RPC answers with the job it has.
    expect(await replace(null, 'the-replacement')).toBeInstanceOf(TypeError)
  })

  it('is refused in an append that would add it, and not when the year already holds it', async () => {
    const append = (verdicts: Books['verdicts']) => ask({ period: yearWithOpening(), verdicts }, { onExistingPeriod: 'append' })
    expect(await append({}).previewed()).toMatchObject(refusal)
    expect(await append({}).sent()).toMatchObject(refusal)
    expect(await append({ A1: 'present' }).previewed()).toBeNull()
  })
})

describe('previewSIEJob: the import\'s own refusals', () => {
  it.each([
    ['another organisation\'s file', { orgNumber: '5599887766' }, 'SIE_IMPORT_ORG_NUMBER_MISMATCH'],
    ['a year that is already imported', { admission: { reason: 'existing_import', import_id: 'imp-1' } }, 'SIE_IMPORT_PERIOD_ALREADY_IMPORTED'],
    ['an opening balance booked by hand', {
      admission: { reason: 'opening_balance', entry_id: 'e', voucher: 'A1', entry_date: '2026-01-01', message: 'Året har redan en ingående balans.' },
    }, 'SIE_IMPORT_PERIOD_HAS_OPENING_BALANCE'],
  ] as Array<[string, Books, string]>)('refuses %s', async (_what, config, code) => {
    await expect(books(config).preview()).rejects.toMatchObject({ code })
  })

  it('refuses while another import is not finished', async () => {
    await expect(books({ admission: UNFINISHED }).preview())
      .rejects.toMatchObject({ code: 'SIE_IMPORT_UNFINISHED' })
  })

  it('refuses a year that is closed or locked', async () => {
    await expect(books({ period: { ...OPEN_YEAR, locked_at: '2026-06-30T00:00:00Z' } }).preview())
      .rejects.toThrow('är låst')
  })

  it('refuses a missing year when it may not create it', async () => {
    await expect(books({ period: null }).preview({ ...OPTIONS, createFiscalPeriod: false }))
      .rejects.toThrow('Inget matchande räkenskapsår')
  })

  it('refuses a file with an account that is not mapped', async () => {
    await expect(books().preview(OPTIONS, FILE.replaceAll('#TRANS 3001', '#TRANS 3999')))
      .rejects.toMatchObject({ code: 'SIE_IMPORT_UNMAPPED_ACCOUNTS' })
  })
})

describe('previewSIEJob: an append', () => {
  it('answers what the year already holds and what would be added', async () => {
    const preview = await books({ verdicts: { A1: 'present' } }).preview(APPEND)
    expect(preview).toMatchObject({ mode: 'append', fiscal_period_id: 'period-2026' })
    expect(preview.append).toEqual({
      base_import_id: 'base-import',
      counts: { total: 2, already_booked: 1, possible_duplicates: 0, to_add: 1 },
      vouchers: [{
        source_voucher: 'A2', date: '2026-03-05', description: 'Dagskassa 2', amount: 200.5, series: 'A',
        verdict: 'new', would_add: true, matched_voucher: null,
      }],
      vouchers_truncated: false,
      series: [{ source: 'A', target: 'A', exists: true, vouchers: 1 }],
    })
    // An append refuses another opening balance instead of warning about it.
    expect(diagnoseOpeningBalanceContinuity).not.toHaveBeenCalled()
  })

  it('adds a possible duplicate only when asked to', async () => {
    const config: Books = { verdicts: { A2: 'possible_duplicate' } }
    const skipped = await books(config).preview(APPEND)
    expect(skipped.append!.counts).toEqual({ total: 2, already_booked: 0, possible_duplicates: 1, to_add: 1 })
    expect(skipped.append!.vouchers.map((v) => [v.source_voucher, v.would_add, v.matched_voucher]))
      .toEqual([['A1', true, null], ['A2', false, 'A2']])

    const included = await books(config).preview({ ...APPEND, includePossibleDuplicates: true })
    expect(included.append!.counts.to_add).toBe(2)
    expect(included.append!.vouchers.every((v) => v.would_add)).toBe(true)
  })

  describe('with includeLines', () => {
    const TAGGED = FILE
      .replace('#TRANS 1930 {} 200.50', '#TRANS 1930 {} 200.50 "" "Insättning"')
      .replace('#TRANS 3001 {} -200.50', '#TRANS 3001 {"1" "KS10" "6" "P7"} -150.25\n#TRANS 3001 {"1" "KS20"} -50.25')
    const withLines = (config: Books, content: string, accounts = mappings) =>
      previewSIEJob(books(config).client, 'company-1', content, accounts, APPEND, { includeLines: true })

    it('answers each voucher\'s lines with account, amounts, text and dimensions', async () => {
      const { append } = await withLines({ verdicts: { A1: 'present' } }, TAGGED)
      expect(append!.vouchers.map((v) => v.source_voucher)).toEqual(['A2'])
      expect(append!.vouchers[0].lines).toEqual([
        { account_number: '1930', debit_amount: 200.5, credit_amount: 0, line_description: 'Insättning', dimensions: {} },
        { account_number: '3001', debit_amount: 0, credit_amount: 150.25, line_description: null, dimensions: { '1': 'KS10', '6': 'P7' } },
        { account_number: '3001', debit_amount: 0, credit_amount: 50.25, line_description: null, dimensions: { '1': 'KS20' } },
      ])
      expect(append!.lines_truncated).toBe(false)
    })

    it('names the account the line is booked on, not the file\'s', async () => {
      const remapped = mappings.map((m) => m.sourceAccount === '3001' ? { ...m, targetAccount: '2081' } : m)
      const { append } = await withLines({ verdicts: { A1: 'present' } }, FILE, remapped)
      expect(append!.vouchers[0].lines!.map((line) => line.account_number)).toEqual(['1930', '2081'])
    })

    it('shows a possible duplicate\'s lines too, so it can be judged', async () => {
      const { append } = await withLines({ verdicts: { A2: 'possible_duplicate' } }, FILE)
      expect(append!.vouchers.map((v) => [v.source_voucher, v.would_add, v.lines?.length])).toEqual([['A1', true, 2], ['A2', false, 2]])
    })

    it('leaves out the lines of a voucher that does not fit the answer, and says so', async () => {
      // 10 000 pairs of rows with a long text: past the 3 MB the lines may take.
      const rows = Array.from({ length: 10_000 }, () =>
        [`#TRANS 1930 {} 1.00 "" "${'x'.repeat(100)}"`, `#TRANS 3001 {} -1.00 "" "${'x'.repeat(100)}"`]).flat()
      const large = [...HEAD, ...ver('1', '20260304', '100.00'), '#VER A 2 20260305 "Fördelning"', '{', ...rows, '}',
        ...ver('3', '20260306', '300.00')].join('\n')
      const { append } = await withLines({}, large)
      expect(append!.vouchers.map((v) => [v.source_voucher, v.amount, v.lines?.length ?? null]))
        .toEqual([['A1', 100, 2], ['A2', 10_000, null], ['A3', 300, 2]])
      expect(append!.lines_truncated).toBe(true)
      expect(Buffer.byteLength(JSON.stringify(append), 'utf8')).toBeLessThan(4_000_000)
    })

    it('counts the rest of the answer too, so long voucher texts do not push it over the limit', async () => {
      // The vouchers alone are over 2 MB and their lines under 3 MB: together past what the platform answers.
      const text = 'x'.repeat(150)
      const rows = Array.from({ length: 10 }, () => [`#TRANS 1930 {} 1.00 "" "${text}"`, `#TRANS 3001 {} -1.00 "" "${text}"`]).flat()
      const large = [...HEAD, ...Array.from({ length: 500 }, (_, i) =>
        [`#VER A ${i + 1} 20260304 "${'y'.repeat(4500)}"`, '{', ...rows, '}']).flat()].join('\n')
      const preview = await withLines({}, large)
      const { vouchers, lines_truncated } = preview.append!
      expect(vouchers).toHaveLength(500)
      expect(vouchers[0].lines).toHaveLength(20)
      expect(vouchers.at(-1)!.lines).toBeNull()
      expect(lines_truncated).toBe(true)
      expect(Buffer.byteLength(JSON.stringify(preview), 'utf8')).toBeLessThan(4_100_000)
    })

    it('warns about a dimension code the import refuses, and not about one it takes', async () => {
      const tagged = (code: string) => TAGGED.replace('"KS20"', `"${code}"`)
      const warnings = async (code: string) => (await withLines({}, tagged(code))).validation.warnings.join()
      expect(await warnings('K'.repeat(41))).toContain(`1:${'K'.repeat(41)}`)
      expect(await warnings('K'.repeat(40))).not.toContain('dimensionskoder')
    })

  })

  it.each([
    ['a changed voucher', { A1: 'conflict' }, 'SIE_IMPORT_APPEND_CONFLICT'],
    ['nothing new', { A1: 'present', A2: 'present' }, 'SIE_IMPORT_APPEND_NOTHING_NEW'],
  ] as Array<[string, Record<string, SIEAppendVerdict>, string]>)('refuses %s', async (_what, verdicts, code) => {
    await expect(books({ verdicts }).preview(APPEND)).rejects.toMatchObject({ code })
  })

  it('goes into a year that holds an import, which refuses a plain import', async () => {
    const admission = { reason: 'existing_import', import_id: 'base-import' }
    expect((await books({ admission }).preview(APPEND)).mode).toBe('append')
    await expect(books({ admission }).preview()).rejects.toMatchObject({ code: 'SIE_IMPORT_PERIOD_ALREADY_IMPORTED' })
  })

  // start_sie_append_job never books one file twice, whatever the plan finds new in it.
  it('refuses a file that already has an import in the year', async () => {
    const { preview, findCalls } = books({ sameFile: true, verdicts: { A2: 'possible_duplicate' } })
    await expect(preview({ ...APPEND, includePossibleDuplicates: true }))
      .rejects.toMatchObject({ code: 'SIE_IMPORT_PERIOD_ALREADY_IMPORTED' })
    expect(findCalls('sie_imports', 'not')).toEqual([['job_state', 'in', '(undone,failed)']])
    expect(findCalls('sie_imports', 'eq')).toContainEqual(['fiscal_period_id', 'period-2026'])
  })

  it('waits for an import that is not finished', async () => {
    await expect(books({ admission: UNFINISHED }).preview(APPEND))
      .rejects.toMatchObject({ code: 'SIE_IMPORT_UNFINISHED' })
  })
})

describe('sieAdmissionRefusalError', () => {
  it('keeps the rule\'s own sentence for an opening balance', () => {
    expect(sieAdmissionRefusalError({
      reason: 'opening_balance', entryId: 'e', voucher: 'A1', entryDate: '2026-01-01', message: 'Året har redan en ingående balans.',
    })).toMatchObject({
      code: 'SIE_IMPORT_PERIOD_HAS_OPENING_BALANCE',
      message: expect.stringContaining('Året har redan en ingående balans.'),
    })
  })
})

describe('checkSIEJob', () => {
  it.each([[true, []], [false, ['1930', '2081']]])('reads an opening balance voucher by its rows\' month only when vouchers are imported: %s', async (importTransactions, opening) => {
    const content = [...HEAD, '#UB -1 1930 100.00', '#UB -1 2081 -100.00', '#VER A 1 20251231 "Ingående balans"', '{',
      '#TRANS 1930 {} 100.00 20260101', '#TRANS 2081 {} -100.00 20260101', '}'].join('\n')
    const { parsed, options } = await checkSIEJob(books().client, 'company-1', content, mappings, { ...OPTIONS, importTransactions, splitVouchersByMonth: true })
    expect(getEffectiveOpeningBalances(parsed).balances.map(({ account }) => account)).toEqual(opening)
    expect(options.splitVouchersByMonth).toBe(importTransactions || undefined)
  })
})
