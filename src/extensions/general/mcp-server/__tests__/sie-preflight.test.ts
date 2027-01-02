/**
 * gnubok_sie_preflight: the read-only "does this file look correct" scan
 * that runs before gnubok_import_sie. Uses the real SIE parser on inline
 * fixture files; only the Supabase lookups (company orgnr, duplicate
 * imports, stored mappings) are mocked.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest'

// The append planner reads the books (sie-append.test.ts covers it); here
// only what the preflight does with its answer.
const appendPlan: { mappings?: unknown[]; [key: string]: unknown } = vi.hoisted(() => ({
  fiscalPeriodId: 'period-1', baseImportId: 'imp-2', fiscalYear: null,
  counts: { total: 1, present: 0, conflicts: 0, possibleDuplicates: 0, new: 1, toAdd: 1 },
  vouchers: [], vouchersTruncated: false, series: [], yearSeries: [], warnings: [], refusal: null as null | { code: string; message: string },
}))
vi.mock('@/lib/import/sie-append', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/import/sie-append')>()), planSIEAppend: vi.fn(async () => appendPlan),
}))

import { tools } from '../server'

const tool = tools.find((t) => t.name === 'gnubok_sie_preflight')!
const COMPANY_ID = '11111111-1111-4111-8111-111111111111'

// Current-year fiscal year: a past year would trigger the (correct)
// "omföring av årets resultat saknas" warning and turn verdict ok into
// ok_with_warnings.
const YEAR = new Date().getFullYear()
const VALID_SIE = [
  '#FLAGGA 0',
  '#FORMAT PC8',
  '#SIETYP 4',
  '#FNAMN "Testbolaget AB"',
  '#ORGNR 556000-0001',
  `#RAR 0 ${YEAR}0101 ${YEAR}1231`,
  '#KONTO 1930 "Bank"',
  '#KONTO 3001 "Försäljning"',
  `#VER A 1 ${YEAR}0115 "Faktura 1"`,
  '{',
  '#TRANS 1930 {} 1000.00',
  '#TRANS 3001 {} -1000.00',
  '}',
].join('\n')

const UNBALANCED_SIE = VALID_SIE.replace('#TRANS 3001 {} -1000.00', '#TRANS 3001 {} -900.00')

// A whole-year export: the same verifikat with the year's #UB and #RES.
// VALID_SIE alone carries verifikat and no balances, the shape of a card
// provider's or payroll's file (crm#1049).
const WHOLE_YEAR_SIE = VALID_SIE.replace(
  '#KONTO 3001 "Försäljning"',
  '#KONTO 3001 "Försäljning"\n#UB 0 1930 1000.00\n#RES 0 3001 -1000.00',
)

type MockConfig = {
  storedMappings?: unknown[]
  companyOrg?: string | null
  settingsOrg?: string | null
  duplicateFile?: { id: string; imported_at: string } | null
  duplicatePeriod?: Record<string, unknown> | null
  /** Posted bookkeeping up to the file year's end: the import carries the prior year forward. */
  priorActivity?: boolean
  /** compute_prior_opening_balances rows: the balance carried to the file year's first day. */
  carried?: Array<{ account_number: string; debit: number; credit: number }>
  /** The company year containing the file's dates (precheckFiscalPeriod); null when none does. */
  period?: Record<string, unknown> | null
  /** The year's posted IB verifikat, read by the continuity check. */
  bookedIbEntry?: Record<string, unknown> | null
  /** sie_import_admission_refusal's answer: the import's own admission rule (crm#1272). */
  admission?: Record<string, unknown> | null
  /** The lines of the verifikat duplicatePeriod booked for the difference from its file's #IB. */
  bookedDifference?: Array<{ id: string; journal_entry_id: string; account_number: string; debit_amount: number; credit_amount: number }>
  /** The import that booked the year's IB verifikat. */
  openingBookedBy?: string
}

const rpcCalls: Array<[string, unknown]> = []

function mockSupabase(config: MockConfig = {}) {
  const makeChain = (table: string) => {
    const called: string[] = []
    // PostgREST's max-rows: a read answers at most 1,000 rows, `.range()` picks the window.
    let window: [number, number] = [0, 999]
    let leftOut: unknown = null
    let batch: unknown = null
    const chain: Record<string | symbol, unknown> = new Proxy(
      {},
      {
        get(_t, prop: string | symbol) {
          if (prop === 'then') {
            return (resolve: (v: unknown) => void) => {
              if (table === 'companies') {
                resolve({
                  data: {
                    org_number: 'companyOrg' in config ? config.companyOrg : '5560000001',
                    entity_type: 'aktiebolag',
                  },
                  error: null,
                })
              } else if (table === 'company_settings') {
                resolve({ data: { org_number: config.settingsOrg ?? null }, error: null })
              } else if (table === 'sie_imports') {
                if (called.includes('single') || called.includes('maybeSingle')) {
                  resolve({ data: config.duplicateFile ?? null, error: null })
                } else {
                  resolve({
                    data: config.duplicatePeriod && config.duplicatePeriod.id !== leftOut ? [config.duplicatePeriod] : [],
                    error: null,
                  })
                }
              } else if (table === 'journal_entry_lines') {
                resolve({ data: config.bookedDifference ?? [], error: null })
              } else if (table === 'sie_account_mappings') {
                resolve({ data: (config.storedMappings ?? []).slice(window[0], Math.min(window[1], window[0] + 999) + 1), error: null })
              } else if (table === 'journal_entries' && called.includes('maybeSingle')) {
                resolve({ data: config.bookedIbEntry ?? null, error: null })
              } else if (table === 'journal_entries' && batch !== null) {
                resolve({ data: batch === config.openingBookedBy ? [{ id: 'entry-ib' }] : [], error: null })
              } else if (table === 'journal_entries') {
                resolve({ data: config.priorActivity ? [{ id: 'entry-1' }] : [], error: null })
              } else if (table === 'fiscal_periods' && 'period' in config) {
                const period = config.period ?? null
                // The containing-year read (precheckFiscalPeriod): a date range, one row.
                if (called.includes('single') || (called.includes('maybeSingle') && called.includes('lte'))) resolve({ data: period, error: null })
                else if (called.includes('maybeSingle')) {
                  resolve({ data: period ? { opening_balance_entry_id: period.opening_balance_entry_id ?? null } : null, error: null })
                } else resolve({ data: [], error: null })
              } else if (table === 'rpc:compute_prior_opening_balances') {
                resolve({ data: config.carried ?? [], error: null })
              } else if (table === 'rpc:sie_import_admission_refusal') {
                const asked = rpcCalls.filter(([fn]) => fn === 'sie_import_admission_refusal').at(-1)![1] as { p_import_opening_balances: boolean }
                // A booked opening balance refuses only an import that books the file's #IB.
                const passes = config.admission?.reason === 'opening_balance' && !asked.p_import_opening_balances
                resolve({ data: passes ? null : config.admission ?? null, error: null })
              } else {
                resolve({ data: [], error: null })
              }
            }
          }
          return (...args: unknown[]) => {
            called.push(String(prop))
            if (prop === 'range') window = [Number(args[0]), Number(args[1])]
            if (prop === 'neq' && args[0] === 'id') leftOut = args[1]
            if (prop === 'eq' && args[0] === 'import_batch_id') batch = args[1]
            return chain
          }
        },
      }
    )
    return chain
  }
  return {
    from: (table: string) => makeChain(table),
    rpc: (fn: string, args?: unknown) => {
      rpcCalls.push([fn, args])
      return makeChain(`rpc:${fn}`)
    },
  }
}

async function run(args: Record<string, unknown>, config?: MockConfig) {
  return (await tool.execute(
    { filename: 'export.se', ...args },
    COMPANY_ID,
    'user-1',
    mockSupabase(config) as never
  )) as Record<string, unknown>
}

describe('gnubok_sie_preflight', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    rpcCalls.length = 0
  })

  it('is a read-only tool that stages nothing', () => {
    expect(tool).toBeDefined()
    expect(tool.annotations.readOnlyHint).toBe(true)
    expect(tool.annotations.destructiveHint).toBe(false)
  })

  it('passes a clean matching file with verdict ok and passthrough mappings', async () => {
    const result = await run({ file_content: VALID_SIE })

    expect(result.verdict).toBe('ok')
    const file = result.file as Record<string, unknown>
    expect(file.company_name).toBe('Testbolaget AB')
    expect(file.voucher_count).toBe(1)
    expect((result.org_number_match as Record<string, unknown>).match).toBe(true)
    expect(result.duplicate).toBeNull()
    // Mappings are shaped for direct passthrough to gnubok_import_sie.
    const mappings = result.mappings as Array<Record<string, unknown>>
    expect(mappings.length).toBeGreaterThan(0)
    expect(mappings[0]).toHaveProperty('sourceAccount')
    expect(mappings[0]).toHaveProperty('targetAccount')
  })

  // #3312: an agent passes these mappings straight to gnubok_import_sie, so
  // they must be the upload's decision, or the job refuses the import.
  it('maps a class 9 account carrying amounts to 2999, also over a stored 9xxx mapping', async () => {
    const withObs = VALID_SIE.replace('#KONTO 3001 "Försäljning"', '#KONTO 3001 "Försäljning"\n#KONTO 9999 "OBS-konto"') +
      `\n#VER A 2 ${YEAR}0120 "Okänd inbetalning"\n{\n#TRANS 1930 {} 500.00\n#TRANS 9999 {} -500.00\n}`
    for (const storedMappings of [[], [{ source_account: '9999', source_name: 'OBS-konto', target_account: '9999', confidence: 1, match_type: 'exact' }]]) {
      const result = await run({ file_content: withObs }, { storedMappings })
      const mappings = result.mappings as Array<Record<string, unknown>>
      expect(mappings.find((m) => m.sourceAccount === '9999')).toMatchObject({ targetAccount: '2999', targetName: 'OBS-konto' })
    }
  })

  it('names what is left on class 9 when a person chose to keep it there, and not on 2999', async () => {
    const internal = VALID_SIE.replace('#KONTO 3001 "Försäljning"', '#KONTO 3001 "Försäljning"\n#KONTO 9010 "Maskintid"') +
      `\n#VER A 2 ${YEAR}0120 "Maskintid"\n{\n#TRANS 9010 {} 500.00\n#TRANS 1930 {} -500.00\n}`
    const chosen = [{ source_account: '9010', source_name: 'Maskintid', target_account: '9010', confidence: 1, match_type: 'manual' }]
    const named = async (storedMappings: unknown[]) => {
      const { validation } = await run({ file_content: internal }, { storedMappings }) as
        { validation: { warnings: string[]; notices: Array<Record<string, unknown>> } }
      return [validation.warnings, validation.notices.filter((notice) => notice.code === 'sie_class9_off_zero')] as const
    }
    const [warnings, notices] = await named(chosen)
    expect(warnings).toContainEqual(expect.stringMatching(/^Klass 9 är inte noll för räkenskapsåret: .* saldot 500,00\skr/))
    expect(notices).toEqual([expect.objectContaining({ severity: 'notice', text: expect.stringContaining('Klass 9') })])
    expect((await named([]))[1]).toEqual([])
  })

  it('names the vouchers with rows dated in another month, and leaves to the user where they belong', async () => {
    const twoMonths = `\n#VER A 2 ${YEAR}0120 "Januari och februari"\n{\n#TRANS 1930 {} 100.00\n#TRANS 3001 {} -100.00\n` +
      `#TRANS 1930 {} 50.00 ${YEAR}0201\n#TRANS 3001 {} -50.00 ${YEAR}0201\n}`
    const read = async (file: string) => {
      const { validation, instructions } = await run({ file_content: file }) as unknown as
        { validation: { warnings: string[]; notices: Array<Record<string, unknown>> }; instructions: string }
      return { warnings: validation.warnings, notices: validation.notices.filter((notice) => notice.code === 'sie_rows_on_voucher_date'), instructions }
    }
    const found = await read(VALID_SIE + twoMonths)
    expect(found.warnings).toContain('1 verifikation har rader daterade i en annan månad än verifikationen (A2). De bokförs på verifikationens datum.')
    expect(found.notices).toEqual([expect.objectContaining({ severity: 'notice', text: expect.stringContaining('A2') })])
    expect(found.instructions).toMatch(/dated in another month than the voucher itself: 1\..*split_vouchers_by_month=true.*ask the user/)
    const none = await read(VALID_SIE)
    expect(none.notices).toEqual([])
    expect(none.instructions).not.toContain('split_vouchers_by_month')
  })

  it('says first that a voucher dated in another year is refused unless its rows are booked in their month', async () => {
    const lastYear = `\n#VER A 2 ${YEAR - 1}1231 "Hyra"\n{\n#TRANS 1930 {} 50.00 ${YEAR}0201\n#TRANS 3001 {} -50.00 ${YEAR}0201\n}`
    const { validation, instructions } = await run({ file_content: VALID_SIE + lastYear }) as unknown as
      { validation: { notices: Array<Record<string, unknown>> }; instructions: string }
    expect(validation.notices.filter(({ code }) => String(code).startsWith('sie_rows'))).toEqual([
      expect.objectContaining({ code: 'sie_rows_only_by_month', severity: 'action', text: expect.stringContaining('Filen kan bara importeras om du väljer') })])
    expect(instructions).toContain('with split_vouchers_by_month=false the file is refused')
  })

  it('asks the same of an append, about the vouchers it adds and from what the year\'s import did', async () => {
    const period = { duplicatePeriod: { id: 'imp-2', fiscal_year_start: `${YEAR}-01-01`, fiscal_year_end: `${YEAR}-12-31` } }
    const months = { vouchers: 2, movable: 2, split: 2, added: 2, kept: 0, outside: 0, keptVouchers: [], examples: [] }
    const { counts } = appendPlan
    try {
      const read = async (byMonth: boolean) => {
        appendPlan.voucherMonths = { ...months, byMonth }
        return await run({ file_content: VALID_SIE }, period) as unknown as { validation: { warnings: string[] }; instructions: string }
      }
      const asBefore = await read(true)
      // Vouchers of the file, and the verifikat they become.
      appendPlan.counts = { ...(counts as object), toAdd: 5 }
      expect((await read(true)).instructions).toContain('3 would be added as 5 verifikat, ')
      expect(asBefore.validation.warnings).toContain('2 verifikationer delas upp i en per månad, och varje del får nästa lediga nummer i serien.')
      expect(asBefore.instructions).toMatch(/voucher itself: 2\. Their rows are booked in the month they are dated.*split_vouchers_by_month=false books them on the voucher's date.*ask the user/)
      expect((await read(false)).instructions).toMatch(/voucher itself: 2\. They are booked on the voucher's date by default; split_vouchers_by_month=true/)
    } finally {
      delete appendPlan.voucherMonths
      appendPlan.counts = counts
    }
  })

  it('names a verifikat the import leaves out, and not one that would refuse it', async () => {
    const withSystem = (...rows: string[]) => `${VALID_SIE}\n#VER A 2 ${YEAR}0120 "System"\n{\n${rows.join('\n')}\n}`
    const said = async (file: string) => ((await run({ file_content: file })).validation as { warnings: string[]; notices: Array<{ code: string }> })
    const { warnings, notices } = await said(withSystem('#TRANS 0099 {} 50.00', '#TRANS 0099 {} -50.00'))
    expect(warnings).toContain('Verifikation A2 bokförs inte: den är på ett konto utan målkonto och ändrar inget saldo.')
    expect(notices).toContainEqual(expect.objectContaining({ code: 'sie_voucher_without_target', severity: 'notice' }))
    // Its rows are then not said to be booked on its date, in whatever month they are.
    const dated = await said(withSystem(`#TRANS 0099 {} 50.00 ${YEAR}0201`, `#TRANS 0099 {} -50.00 ${YEAR}0201`))
    expect(dated.notices.map(({ code }) => code).filter((code) => /^sie_(rows|voucher)/.test(code))).toEqual(['sie_voucher_without_target'])
    expect((await said(withSystem('#TRANS 0099 {} 50.00', '#TRANS 1930 {} -50.00'))).warnings.join()).not.toContain('bokförs inte')
  })

  // #58 (1000-row cap): the stored mappings were read unpaged, so a remembered
  // mapping past PostgREST's first 1,000 rows fell back to a suggestion, and
  // the agent passes these mappings on to gnubok_import_sie.
  it('keeps a remembered mapping that sits past the first 1,000 stored rows', async () => {
    const storedMappings = [
      ...Array.from({ length: 1200 }, (_, i) => ({
        source_account: String(100000 + i), source_name: null, target_account: '1930', confidence: 1, match_type: 'manual',
      })),
      { source_account: '3001', source_name: 'Försäljning', target_account: '3041', confidence: 1, match_type: 'manual' },
    ]
    const result = await run({ file_content: VALID_SIE }, { storedMappings })
    const mappings = result.mappings as Array<Record<string, unknown>>
    expect(mappings.find((m) => m.sourceAccount === '3001')).toMatchObject({ targetAccount: '3041', isOverride: true })
  })

  // crm#1684: a remembered mapping still applies, but the scan names every
  // account the import would book on another number than the file's.
  it('names an account a remembered mapping books on another number, as an action', async () => {
    const storedMappings = [{ source_account: '3001', source_name: 'Försäljning', target_account: '3041', confidence: 1, match_type: 'manual' }]
    const result = await run({ file_content: VALID_SIE }, { storedMappings })
    expect(result.verdict).toBe('ok_with_warnings')
    const validation = result.validation as { warnings: string[]; notices: Array<Record<string, unknown>> }
    expect(validation.warnings.join(' ')).toContain('3001 → 3041')
    expect(validation.notices).toContainEqual(expect.objectContaining({ code: 'sie_account_remapped', severity: 'action' }))
  })

  it('flags an org-number mismatch as another company\'s bookkeeping', async () => {
    const result = await run({ file_content: VALID_SIE }, { companyOrg: '5599999999' })

    expect(result.verdict).toBe('ok_with_warnings')
    expect((result.org_number_match as Record<string, unknown>).match).toBe(false)
    expect(result.instructions).toContain('STOP')
    expect(result.instructions).toContain('confirm_org_number_mismatch=true')
  })

  // The digits-only comparison counted the two forms of one number as a
  // mismatch; the shared key (orgNumberKey) makes them one.
  it('matches the 12-digit form of the company\'s own number', async () => {
    const result = await run({ file_content: VALID_SIE.replace('#ORGNR 556000-0001', '#ORGNR 16556000-0001') })

    expect(result.verdict).toBe('ok')
    expect(result.org_number_match).toMatchObject({ verified: true, match: true })
  })

  it('reports unverified instead of ok when the company has no org number', async () => {
    const result = await run({ file_content: VALID_SIE }, { companyOrg: null })
    const match = result.org_number_match as Record<string, unknown>
    expect(match.verified).toBe(false)
    expect(match.match).toBeNull()
  })

  it('compares against company_settings when companies has no org number', async () => {
    const result = await run({ file_content: VALID_SIE }, { companyOrg: null, settingsOrg: '5560000001' })

    expect(result.org_number_match).toMatchObject({ verified: true, match: true, company_org_number: '5560000001' })
  })

  it('returns verdict invalid with the balance error for an unbalanced voucher', async () => {
    const result = await run({ file_content: UNBALANCED_SIE })

    expect(result.verdict).toBe('invalid')
    const validation = result.validation as { errors: string[] }
    expect(validation.errors.length).toBeGreaterThan(0)
    expect(result.instructions).toContain('do not import')
  })

  it('returns verdict duplicate when the same file hash is already imported', async () => {
    const result = await run(
      { file_content: VALID_SIE },
      { duplicateFile: { id: 'imp-1', imported_at: '2026-08-01T00:00:00Z' } }
    )

    expect(result.verdict).toBe('duplicate')
    expect((result.duplicate as Record<string, unknown>).kind).toBe('file')
  })

  it('returns verdict duplicate when the fiscal year overlaps a completed import', async () => {
    const result = await run(
      { file_content: WHOLE_YEAR_SIE },
      {
        duplicatePeriod: {
          id: 'imp-2',
          fiscal_year_start: '2025-01-01',
          fiscal_year_end: '2025-12-31',
          imported_at: '2026-08-01T00:00:00Z',
        },
      }
    )

    expect(result.verdict).toBe('duplicate')
    expect((result.duplicate as Record<string, unknown>).kind).toBe('period')
  })

  it('offers a verifikat-only file over an imported year as an append, never the replacement (crm#1049, #108)', async () => {
    const result = await run(
      { file_content: VALID_SIE },
      {
        duplicatePeriod: {
          id: 'imp-2',
          fiscal_year_start: `${YEAR}-01-01`,
          fiscal_year_end: `${YEAR}-12-31`,
          imported_at: '2026-08-01T00:00:00Z',
        },
      }
    )

    expect(result.verdict).toBe('duplicate')
    expect(result.append).toMatchObject({ base_import_id: 'imp-2', vouchers_only_file: true, refusal: null })
    expect(result.instructions).toContain("on_existing_year='append'")
    expect(result.instructions).toContain('never replace or undo the year')
  })

  it('names a moved account from the plan, which books class 9 where the year has it', async () => {
    const internal = VALID_SIE.replace('#KONTO 3001', '#KONTO 9010 "Maskintid"\n#KONTO 3001').replace('#TRANS 1930', '#TRANS 9010')
    const period = { duplicatePeriod: { id: 'imp-2', fiscal_year_start: `${YEAR}-01-01`, fiscal_year_end: `${YEAR}-12-31` } }
    const moved = async () => ((await run({ file_content: internal }, period)).validation as { warnings: string[] }).warnings
      .filter((text) => text.includes('9010 → 2999'))
    expect(await moved()).toHaveLength(1)
    appendPlan.mappings = ['9010', '3001'].map((account) => ({ sourceAccount: account, targetAccount: account }))
    try {
      expect(await moved()).toEqual([])
    } finally {
      delete appendPlan.mappings
    }
  })

  it('says why an append would be refused instead of offering it', async () => {
    appendPlan.refusal = { code: 'SIE_IMPORT_APPEND_CONFLICT', message: '1 av filens verifikationer har samma nummer: A1.' }
    try {
      const result = await run(
        { file_content: WHOLE_YEAR_SIE },
        { duplicatePeriod: { id: 'imp-2', fiscal_year_start: `${YEAR}-01-01`, fiscal_year_end: `${YEAR}-12-31` } },
      )
      expect(result.verdict).toBe('duplicate')
      expect(result.instructions).toContain('would be refused: 1 av filens verifikationer har samma nummer: A1.')
      expect(result.instructions).not.toContain("on_existing_year='append'")
    } finally {
      appendPlan.refusal = null
    }
  })

  // crm#1099: on top of earlier bookkeeping the file's #IB is not booked, so
  // an agent must relay where the books will open on another amount.
  const WITH_IB = VALID_SIE.replace(
    '#KONTO 1930 "Bank"',
    '#KONTO 1930 "Bank"\n#KONTO 2099 "Årets resultat"\n#IB 0 1930 5000.00\n#IB 0 2099 -5000.00',
  )

  it('warns when the year will open on another balance than the file states', async () => {
    const result = await run(
      { file_content: WITH_IB },
      {
        priorActivity: true,
        carried: [
          { account_number: '1930', debit: 4000, credit: 0 },
          { account_number: '2099', debit: 0, credit: 4000 },
        ],
      },
    )

    expect(result.verdict).toBe('ok_with_warnings')
    const continuity = result.opening_balance_continuity as { carriedForward: boolean; differences: unknown[] }
    expect(continuity.carriedForward).toBe(true)
    expect(continuity.differences).toEqual([
      { account: '1930', file: 5000, books: 4000, difference: -1000 },
      { account: '2099', file: -5000, books: -4000, difference: 1000 },
    ])
    const notices = (result.validation as { notices: Array<{ code: string; severity: string; text: string }> }).notices
    expect(notices).toContainEqual(expect.objectContaining({ code: 'sie_ib_continuity', severity: 'action', text: expect.stringContaining('1930') }))
  })

  it('says nothing of what the year\'s import has booked, a difference or its IB verifikat: an append finds it in the books', async () => {
    const imported: MockConfig = {
      priorActivity: true,
      carried: [
        { account_number: '1930', debit: 4000, credit: 0 },
        { account_number: '2099', debit: 0, credit: 4000 },
      ],
      duplicatePeriod: { id: 'imp-2', fiscal_year_start: `${YEAR}-01-01`, fiscal_year_end: `${YEAR}-12-31`, entry_id: 'entry-1' },
    }
    const said = async (config: MockConfig) => {
      const result = await run({ file_content: WITH_IB }, config)
      return {
        append: Boolean(result.append),
        differences: (result.opening_balance_continuity as { differences: unknown[] }).differences.length,
        told: (result.validation as { notices: Array<{ code: string }> }).notices.some(({ code }) => code === 'sie_ib_continuity'),
      }
    }
    expect(await said(imported)).toEqual({ append: true, differences: 2, told: true })
    const bookedDifference = [
      { id: 'line-1', journal_entry_id: 'entry-1', account_number: '1930', debit_amount: 1000, credit_amount: 0 },
      { id: 'line-2', journal_entry_id: 'entry-1', account_number: '2099', debit_amount: 0, credit_amount: 1000 },
    ]
    expect(await said({ ...imported, bookedDifference })).toEqual({ append: true, differences: 0, told: false })
    expect(await said({ ...imported, openingBookedBy: 'imp-2' })).toEqual({ append: true, differences: 0, told: false })
    expect(await said({ ...imported, openingBookedBy: 'imp-1' })).toEqual({ append: true, differences: 2, told: true })
  })

  it('stays ok when the file agrees with the books', async () => {
    const result = await run(
      { file_content: WITH_IB },
      {
        priorActivity: true,
        carried: [
          { account_number: '1930', debit: 5000, credit: 0 },
          { account_number: '2099', debit: 0, credit: 5000 },
        ],
      },
    )
    expect(result.verdict).toBe('ok')
    expect((result.opening_balance_continuity as { differences: unknown[] }).differences).toEqual([])
  })

  it('decodes CP437 bytes from file_content_base64 so åäö survive', async () => {
    // 'Försäljning' and 'Testbolaget' with CP437 bytes: ö=0x94, ä=0x84.
    const cp437 = Buffer.from(
      VALID_SIE.replace(/ö/g, '\x94').replace(/ä/g, '\x84').replace(/å/g, '\x86'),
      'latin1'
    )
    const result = await run({ file_content_base64: cp437.toString('base64') })

    expect(result.verdict).toBe('ok')
    const mappings = result.mappings as Array<{ sourceName?: string }>
    expect(mappings.some((m) => m.sourceName === 'Försäljning')).toBe(true)
  })

  it('rejects a call with neither content field', async () => {
    await expect(run({})).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  })

  it('refuses oversized inline content instead of risking silent mid-verifikat truncation', async () => {
    const huge = VALID_SIE + '\n' + '#KONTO 9999 "x"\n'.repeat(10_000)
    await expect(run({ file_content: huge })).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('gnubok_create_sie_upload'),
    })
  })

  it('accepts oversized base64 WHEN a matching sha256 proves the bytes are complete', async () => {
    // The drop-card widget path: byte-exact content, hash-verified, so the
    // anti-retyping cap does not apply.
    const huge = Buffer.from(VALID_SIE + '\n' + '#KONTO 9999 "x"\n'.repeat(10_000), 'utf8')
    const { createHash } = await import('node:crypto')
    const result = await run({
      file_content_base64: huge.toString('base64'),
      sha256: createHash('sha256').update(huge).digest('hex'),
    })
    expect(result.verdict).toBeDefined()
  })

  it('verifies sha256 on the base64 path and rejects a mismatch as truncation', async () => {
    const bytes = Buffer.from(VALID_SIE, 'utf8')
    const { createHash } = await import('node:crypto')
    const good = createHash('sha256').update(bytes).digest('hex')

    const ok = await run({ file_content_base64: bytes.toString('base64'), sha256: good })
    expect(ok.verdict).toBe('ok')

    await expect(
      run({ file_content_base64: bytes.toString('base64'), sha256: 'a'.repeat(64) })
    ).rejects.toMatchObject({
      code: 'VALIDATION_ERROR',
      message: expect.stringContaining('sha256 mismatch'),
    })
  })
})

describe('gnubok_create_sie_upload', () => {
  const uploadTool = tools.find((t) => t.name === 'gnubok_create_sie_upload')!

  it('is registered with the filename-only contract', () => {
    expect(uploadTool).toBeDefined()
    expect(
      (uploadTool.inputSchema as { required: string[] }).required
    ).toEqual(['filename'])
  })

  it('rejects a filename that is not a SIE file', async () => {
    await expect(
      uploadTool.execute({ filename: 'export.xlsx' }, COMPANY_ID, 'user-1', {} as never)
    ).rejects.toMatchObject({ code: 'VALIDATION_ERROR' })
  })
})

// crm#1272: the preflight answered ok for a year whose ingående balans was
// booked by hand, and the import was refused after approval. It now reads the
// import's own admission rule, so it refuses or warns exactly where the
// import refuses.
describe('gnubok_sie_preflight: the import\'s admission rule', () => {
  const OPEN_YEAR = {
    id: 'fp-year', name: `Räkenskapsår ${YEAR}`, period_start: `${YEAR}-01-01`, period_end: `${YEAR}-12-31`,
    is_closed: false, locked_at: null, closed_externally: false, closing_entry_id: null,
    opening_balance_entry_id: 'je-ib',
  }

  beforeEach(() => {
    rpcCalls.length = 0
  })

  it('asks the rule for the year the import would use, with the import\'s default options', async () => {
    await run({ file_content: VALID_SIE }, { period: OPEN_YEAR })
    expect(rpcCalls).toContainEqual(['sie_import_admission_refusal', {
      p_company_id: COMPANY_ID, p_period_id: 'fp-year', p_period_start: `${YEAR}-01-01`, p_period_end: `${YEAR}-12-31`,
      p_supersedes_import_id: null, p_import_opening_balances: true,
    }])
  })

  it('a year with a hand-booked IB: importable without the file\'s IB, and says so', async () => {
    const result = await run({ file_content: VALID_SIE }, {
      period: OPEN_YEAR,
      bookedIbEntry: { id: 'je-ib', voucher_series: 'A', voucher_number: 1, status: 'posted', import_batch_id: null },
      admission: {
        reason: 'opening_balance', entry_id: 'je-ib', voucher: 'A1', entry_date: `${YEAR}-01-01`,
        message: 'Räkenskapsåret har redan en bokförd ingående balans (verifikation A1).',
      },
    })

    expect(result.verdict).toBe('ok_with_warnings')
    expect(result.duplicate).toBeNull()
    expect(result.import_opening_balances).toBe(false)
    const notices = (result.validation as { notices: Array<{ code: string; text: string }> }).notices
    expect(notices.find((n) => n.code === 'sie_period_has_opening_balance')?.text).toContain('verifikation A1')
    expect(result.instructions).toContain('import_opening_balances=false')
    expect(result.instructions).toContain('gnubok_correct_opening_balances')
  })

  it('a year with its own IB, and a file whose IB is a verifikat: blocked, since no option leaves the verifikat out', async () => {
    const file = VALID_SIE.replace('#VER A 1', ['#KONTO 2081 "Aktiekapital"', `#VER A 7 ${YEAR}0101 "Ingående balans"`, '{',
      '#TRANS 1930 {} 500.00', '#TRANS 2081 {} -500.00', '}', '#VER A 1'].join('\n'))
    const result = await run({ file_content: file }, {
      period: OPEN_YEAR,
      admission: { reason: 'opening_balance', entry_id: 'je-ib', voucher: 'A1', entry_date: `${YEAR}-01-01`, message: 'Har redan.' },
    })

    expect(result.verdict).toBe('blocked')
    expect(result.instructions).toContain('Filens verifikation A7')
    expect(result).not.toHaveProperty('import_opening_balances')
    const notices = (result.validation as { notices: Array<{ code: string; text: string }> }).notices
    expect(notices.find((n) => n.code === 'sie_import_refused')?.text).toContain('Filens verifikation A7')
    expect(notices.map((n) => n.code)).not.toContain('sie_period_has_opening_balance')
  })

  it('a year the rule admits as is: ok, and no import_opening_balances hint', async () => {
    const result = await run({ file_content: VALID_SIE }, { period: { ...OPEN_YEAR, opening_balance_entry_id: null } })
    expect(result.verdict).toBe('ok')
    expect(result).not.toHaveProperty('import_opening_balances')
  })

  it('another import of the company is not finished: blocked, naming it', async () => {
    const result = await run({ file_content: VALID_SIE }, {
      period: OPEN_YEAR,
      admission: { reason: 'unfinished_import', import_id: 'imp-running' },
    })
    expect(result.verdict).toBe('blocked')
    expect(result.instructions).toContain('imp-running')
    expect(result.instructions).toContain('gnubok_sie_import_status')
  })

  it('an import the overlap test cannot see (its verifikat in the year): duplicate', async () => {
    const result = await run({ file_content: WHOLE_YEAR_SIE }, {
      period: OPEN_YEAR,
      admission: { reason: 'existing_import', import_id: 'imp-legacy' },
    })
    expect(result.verdict).toBe('duplicate')
    expect(result.duplicate).toEqual({ kind: 'period', import_id: 'imp-legacy' })
  })

  it('a locked year: blocked with the fiscal-year refusal, and the rule is not read', async () => {
    const result = await run({ file_content: VALID_SIE }, { period: { ...OPEN_YEAR, locked_at: `${YEAR}-06-30T00:00:00Z` } })
    expect(result.verdict).toBe('blocked')
    expect(result.instructions).toContain('låst')
    expect(rpcCalls.map(([fn]) => fn)).not.toContain('sie_import_admission_refusal')
  })
})
