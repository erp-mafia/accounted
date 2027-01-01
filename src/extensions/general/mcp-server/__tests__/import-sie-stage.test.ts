/**
 * Stage-time validation for gnubok_import_sie.
 *
 * The tool now parses + validates the SIE file when it STAGES (not only at
 * commit), so the approver sees real content (company, fiscal year, voucher
 * count, balance) and a broken/unbalanced file is rejected before anyone
 * approves a blind byte count.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest'
import { createQueuedMockSupabase } from '@/tests/helpers'
import { tools } from '../server'
// The filed-momsperiod note (lib/pending-operations/filed-vat-note.ts, tested
// there) reads the filing record at staging: stubbed, so the queued reads stay
// the tool's own.
vi.mock('@/lib/pending-operations/filed-vat-note', () => ({ stagedFiledVatNote: async () => null }))

const importSie = tools.find((t) => t.name === 'gnubok_import_sie')!

const VALID_SIE = [
  '#FLAGGA 0',
  '#SIETYP 4',
  '#FNAMN "Import AB"',
  '#ORGNR 5566778899',
  '#RAR 0 20240101 20241231',
  '#KONTO 1930 "Företagskonto"',
  '#KONTO 2081 "Aktiekapital"',
  '#KONTO 6110 "Kontorsmaterial"',
  '#IB 0 1930 50000.00',
  '#IB 0 2081 -50000.00',
  '#VER A 1 20240115 "Inköp"',
  '{',
  '#TRANS 6110 {} 1000.00',
  '#TRANS 1930 {} -1000.00',
  '}',
].join('\n')

// Same file but the verification does not balance (1000 vs -900).
const UNBALANCED_SIE = [
  '#FLAGGA 0',
  '#SIETYP 4',
  '#FNAMN "Trasig AB"',
  '#RAR 0 20240101 20241231',
  '#KONTO 1930 "Företagskonto"',
  '#KONTO 6110 "Kontorsmaterial"',
  '#VER A 1 20240115 "Obalanserad"',
  '{',
  '#TRANS 6110 {} 1000.00',
  '#TRANS 1930 {} -900.00',
  '}',
].join('\n')

const COVER_VALID_SIE = [
  { sourceAccount: '6110', sourceName: 'Kontorsmaterial', targetAccount: '6110', targetName: 'Kontorsmaterial', confidence: 1, matchType: 'exact', isOverride: false },
  { sourceAccount: '1930', sourceName: 'Företagskonto', targetAccount: '1930', targetName: 'Företagskonto', confidence: 1, matchType: 'exact', isOverride: false },
  { sourceAccount: '2081', sourceName: 'Aktiekapital', targetAccount: '2081', targetName: 'Aktiekapital', confidence: 1, matchType: 'exact', isOverride: false },
]

beforeEach(() => {
  vi.clearAllMocks()
})

describe('gnubok_import_sie: stage-time validation', () => {
  it('stages a valid file with a parsed, content-rich preview', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { org_number: '5566778899' }, error: null }) // company_settings: the file's own number
    enqueue({ data: { id: 'op-sie' }, error: null }) // pending_operations insert

    const result = (await importSie.execute(
      { file_content: VALID_SIE, filename: 'bok.se', mappings: COVER_VALID_SIE },
      'company-1',
      'user-1',
      supabase as never,
      { type: 'api_key' },
    )) as { staged: boolean; operation_id?: string; preview: Record<string, unknown> }

    expect(result.staged).toBe(true)
    expect(result.operation_id).toBe('op-sie')
    // Preview now carries real parsed content, not just a byte count.
    expect(result.preview.company_name).toBe('Import AB')
    expect(result.preview.voucher_count).toBe(1)
    expect(result.preview.account_count).toBe(3)
    expect(result.preview.fiscal_year).toMatchObject({ start: '2024-01-01', end: '2024-12-31' })
    expect(result.preview.opening_balance).toMatchObject({ total: 0, is_balanced: true })
    // The IB is imported by default, so its 2081 counts (unmapped here).
    expect(result.preview.accounts_mapped).toMatchObject({ covered: 3, total: 3 })
    expect(result.preview.would_skip_all_vouchers).toBe(false)
  })

  // Omitted flags take the job's defaults (import everything), as on the
  // dashboard and v1. They used to stage Boolean(undefined) = false, so an
  // omitted set imported nothing (refused after approval) or a first year
  // without its IB (decision 5, 2026-10-13).
  // crm#1684: the approver signed off on a mapping count; an account the
  // agent's mappings move to another number now shows on the approval card.
  it('names an account the mappings book on another number on the approval card', async () => {
    const { supabase, enqueue, findCall } = createQueuedMockSupabase()
    enqueue({ data: { org_number: '5566778899' }, error: null })
    enqueue({ data: { id: 'op-sie' }, error: null })
    const remapped = COVER_VALID_SIE.map((m) => (m.sourceAccount === '6110' ? { ...m, targetAccount: '6100', matchType: 'manual', isOverride: true } : m))

    const result = (await importSie.execute(
      { file_content: VALID_SIE, filename: 'bok.se', mappings: remapped },
      'company-1',
      'user-1',
      supabase as never,
      { type: 'api_key' },
    )) as { preview: Record<string, unknown> }

    expect(result.preview.remapped_accounts).toEqual([{ source: '6110', target: '6100' }])
    expect(result.preview.compliance_warning).toContain('6110 → 6100')
    const insert = findCall('pending_operations', 'insert')?.[0] as { preview_data: Record<string, unknown> }
    expect(insert.preview_data.compliance_warning).toContain('6110 → 6100')
  })

  it('names what the file leaves on class 9 on the approval card, unless its vouchers stay out', async () => {
    const internal = VALID_SIE.replaceAll('6110', '9010').replace('"Kontorsmaterial"', '"Maskintid"')
    const kept = COVER_VALID_SIE.map((m) => (m.sourceAccount === '6110'
      ? { ...m, sourceAccount: '9010', targetAccount: '9010', sourceName: 'Maskintid', targetName: 'Maskintid', matchType: 'manual', isOverride: true } : m))
    const warning = async (flags: Record<string, unknown>) => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: { org_number: '5566778899' }, error: null })
      enqueue({ data: { id: 'op-sie' }, error: null })
      const result = (await importSie.execute(
        { file_content: internal, filename: 'bok.se', mappings: kept, ...flags },
        'company-1',
        'user-1',
        supabase as never,
        { type: 'api_key' },
      )) as { preview: Record<string, unknown> }
      return result.preview.compliance_warning
    }
    expect(await warning({})).toMatch(/^Klass 9 är inte noll för räkenskapsåret: .* saldot 1\s000,00\skr/)
    expect(await warning({ import_transactions: false })).toBeUndefined()
  })

  it('names a verifikat the import leaves out on the approval card, unless the vouchers stay out', async () => {
    let file = `${VALID_SIE}\n#VER A 99 ${VALID_SIE.match(/#RAR 0 (\d+)/)![1]} "System"\n{\n#TRANS 0099 {} 50.00\n#TRANS 0099 {} -50.00\n}`
    const warning = async (flags: Record<string, unknown>) => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: { org_number: '5566778899' }, error: null })
      enqueue({ data: { id: 'op-sie' }, error: null })
      const result = (await importSie.execute(
        { file_content: file, filename: 'bok.se', mappings: COVER_VALID_SIE, ...flags },
        'company-1', 'user-1', supabase as never, { type: 'api_key' },
      )) as { preview: Record<string, unknown> }
      return result.preview.compliance_warning
    }
    expect(await warning({})).toBe('Verifikation A99 bokförs inte: den är på ett konto utan målkonto och ändrar inget saldo.')
    expect(await warning({ import_transactions: false })).toBeUndefined()
    // Left out, it is not told to be booked month by month either.
    file = file.replace('#TRANS 0099 {} 50.00', '#TRANS 0099 {} 50.00 20991231').replace('#TRANS 0099 {} -50.00', '#TRANS 0099 {} -50.00 20991231')
    expect(await warning({ split_vouchers_by_month: true })).toBe('Verifikation A99 bokförs inte: den är på ett konto utan målkonto och ändrar inget saldo.')
  })

  it('adds no remap note when every account keeps its own number', async () => {
    const { supabase, enqueue } = createQueuedMockSupabase()
    enqueue({ data: { org_number: '5566778899' }, error: null })
    enqueue({ data: { id: 'op-sie' }, error: null })
    const result = (await importSie.execute(
      { file_content: VALID_SIE, filename: 'bok.se', mappings: COVER_VALID_SIE },
      'company-1',
      'user-1',
      supabase as never,
      { type: 'api_key' },
    )) as { preview: Record<string, unknown> }
    expect(result.preview).not.toHaveProperty('remapped_accounts')
    expect(result.preview).not.toHaveProperty('compliance_warning')
  })

  it('stages the job\'s defaults for omitted flags, and explicit ones as given', async () => {
    const omitted = createQueuedMockSupabase()
    omitted.enqueue({ data: { org_number: '5566778899' }, error: null })
    omitted.enqueue({ data: { id: 'op-sie' }, error: null })
    const staged = (await importSie.execute(
      { file_content: VALID_SIE, filename: 'bok.se', mappings: COVER_VALID_SIE },
      'company-1',
      'user-1',
      omitted.supabase as never,
      { type: 'api_key' },
    )) as { preview: Record<string, unknown> }
    const params = (omitted.findCall('pending_operations', 'insert')?.[0] as { params: Record<string, unknown> }).params
    expect(params).toMatchObject({ create_fiscal_period: true, import_opening_balances: true, import_transactions: true, update_account_names: true })
    expect(staged.preview).toMatchObject({ create_fiscal_period: true, import_opening_balances: true, import_transactions: true })

    const explicit = createQueuedMockSupabase()
    explicit.enqueue({ data: { org_number: '5566778899' }, error: null })
    explicit.enqueue({ data: { id: 'op-sie-2' }, error: null })
    await importSie.execute(
      { file_content: VALID_SIE, filename: 'bok.se', mappings: COVER_VALID_SIE, import_opening_balances: false },
      'company-1',
      'user-1',
      explicit.supabase as never,
      { type: 'api_key' },
    )
    expect((explicit.findCall('pending_operations', 'insert')?.[0] as { params: Record<string, unknown> }).params).toMatchObject({
      import_opening_balances: false,
      import_transactions: true,
    })
  })

  // crm#1294: with import_opening_balances=false the approval card still said
  // the import books opening balances, and warned about an IB adjustment entry
  // the job never books.
  it('describes an import without its IB as one: no IB in will, no IB warnings', async () => {
    const unbalancedIb = VALID_SIE.replace('#IB 0 2081 -50000.00', '#IB 0 2081 -49000.00')
    const stageWith = async (flags: Record<string, unknown>) => {
      const { supabase, enqueue } = createQueuedMockSupabase()
      enqueue({ data: { org_number: '5566778899' }, error: null })
      enqueue({ data: { id: 'op-sie' }, error: null })
      return (await importSie.execute(
        { file_content: unbalancedIb, filename: 'bok.se', mappings: COVER_VALID_SIE, ...flags },
        'company-1',
        'user-1',
        supabase as never,
        { type: 'api_key' },
      )) as { preview: { will: string; warnings: string[] } }
    }

    const withIb = await stageWith({})
    expect(withIb.preview.will).toBe('create fiscal period + opening balances + journal entries from the parsed SIE')
    expect(withIb.preview.warnings.join(' ')).toContain('Ingående balanser balanserar inte')

    const withoutIb = await stageWith({ import_opening_balances: false })
    expect(withoutIb.preview.will).toBe(
      'create fiscal period + journal entries from the parsed SIE; the file\'s opening balances are not imported (import_opening_balances=false)',
    )
    expect(withoutIb.preview.warnings.join(' ')).not.toMatch(/Ingående balanser|ingående balanser/)
  })

  it('refuses at staging what the job would refuse after approval: nothing to import', async () => {
    const { supabase, findCall } = createQueuedMockSupabase()
    await expect(
      importSie.execute(
        {
          file_content: VALID_SIE,
          filename: 'bok.se',
          mappings: COVER_VALID_SIE,
          import_opening_balances: false,
          import_transactions: false,
        },
        'company-1',
        'user-1',
        supabase as never,
        { type: 'api_key' },
      ),
    ).rejects.toThrow(/Välj vad som ska importeras/)
    expect(findCall('pending_operations', 'insert')).toBeUndefined()
  })

  it('rejects an unbalanced file at stage time (no blind staging)', async () => {
    const { supabase } = createQueuedMockSupabase()

    await expect(
      importSie.execute(
        { file_content: UNBALANCED_SIE, filename: 'trasig.se', mappings: COVER_VALID_SIE },
        'company-1',
        'user-1',
        supabase as never,
        { type: 'api_key' },
      ),
    ).rejects.toMatchObject({ code: 'SIE_PARSE_VALIDATION_FAILED', message: expect.stringMatching(/invalid/i) })
  })

  it('rejects required-field gaps before parsing', async () => {
    const { supabase } = createQueuedMockSupabase()
    await expect(
      importSie.execute(
        { filename: 'x.se', mappings: [] },
        'company-1',
        'user-1',
        supabase as never,
        { type: 'api_key' },
      ),
    ).rejects.toThrow(/file_content/)
  })

  // Regression (support case 2026-05-28): staging with mappings=[]
  // committed a 0-entry 'completed' sie_imports row that then blocked retry.
  // The fix refuses to stage when the mappings can't cover the file.
  it('rejects when mappings is empty and the file has vouchers', async () => {
    const { supabase } = createQueuedMockSupabase()
    await expect(
      importSie.execute(
        { file_content: VALID_SIE, filename: 'empty-mappings.se', mappings: [] },
        'company-1',
        'user-1',
        supabase as never,
        { type: 'api_key' },
      ),
    ).rejects.toThrow(/täcker inga konton|skulle hoppas över/i)
  })

  it('rejects when mappings don\'t overlap the file\'s accounts', async () => {
    const { supabase } = createQueuedMockSupabase()
    const wrongMappings = [
      { sourceAccount: '9999', sourceName: 'Fantasi', targetAccount: '9999', targetName: 'Fantasi', confidence: 1, matchType: 'exact', isOverride: false },
    ]
    await expect(
      importSie.execute(
        { file_content: VALID_SIE, filename: 'wrong.se', mappings: wrongMappings },
        'company-1',
        'user-1',
        supabase as never,
        { type: 'api_key' },
      ),
    ).rejects.toThrow(/täcker inga konton/i)
  })

  it('rejects when targetAccount is null on every mapping (support-case shape)', async () => {
    const { supabase } = createQueuedMockSupabase()
    // The original agent sent #KONTO rows formatted as mapping objects
    // but with no targetAccount resolved. The job's mapping schema refuses
    // them at staging, as submitSIEJob would after approval.
    const halfBakedMappings = [
      { sourceAccount: '6110', sourceName: 'Kontorsmaterial', targetAccount: null, targetName: '', confidence: 0, matchType: 'manual', isOverride: false },
      { sourceAccount: '1930', sourceName: 'Företagskonto', targetAccount: null, targetName: '', confidence: 0, matchType: 'manual', isOverride: false },
    ]
    await expect(
      importSie.execute(
        { file_content: VALID_SIE, filename: 'half.se', mappings: halfBakedMappings },
        'company-1',
        'user-1',
        supabase as never,
        { type: 'api_key' },
      ),
    ).rejects.toThrow(/targetAccount/)
  })

  // 2026-11-11: an agent sent 14 of the 47 mappings a file needed. It was
  // staged (the card showed "accounts_mapped 14 of 47"), approved, and the
  // job skipped 410 of 411 vouchers and finished as completed.
  it('refuses a list that leaves out accounts with amounts, naming them, before anything is staged', async () => {
    const { supabase } = createQueuedMockSupabase()
    const partial = [
      { sourceAccount: '6110', sourceName: 'Kontorsmaterial', targetAccount: '6110', targetName: 'Kontorsmaterial', confidence: 1, matchType: 'exact', isOverride: false },
    ]
    const staging = importSie.execute(
      { file_content: VALID_SIE, filename: 'bok.se', mappings: partial },
      'company-1',
      'user-1',
      supabase as never,
      { type: 'api_key' },
    )
    await expect(staging).rejects.toMatchObject({
      code: 'SIE_IMPORT_UNMAPPED_ACCOUNTS',
      details: { accounts_without_target_count: 2 },
    })
    await expect(staging).rejects.toThrow(/2 konton med belopp i SIE-filen saknar målkonto: 1930 Företagskonto \(1 verifikation, till exempel A1; ingående balans .*\), 2081 Aktiekapital/)
  })
})

describe('gnubok_import_sie: update_account_names staging', () => {
  // Captures the pending_operations insert payload so the staged params can
  // be asserted (createQueuedMockSupabase cannot inspect arguments).
  function buildCapturingSupabase(companyOrg = '5566778899') {
    const staged: Array<Record<string, unknown>> = []
    const supabase = {
      from: (table: string) => {
        if (table === 'company_settings') {
          return { select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: { org_number: companyOrg }, error: null }) }) }) }
        }
        if (table !== 'pending_operations') throw new Error(`Unexpected table: ${table}`)
        return {
          insert: (row: Record<string, unknown>) => {
            staged.push(row)
            return {
              select: () => ({
                single: () => Promise.resolve({ data: { id: 'op-sie' }, error: null }),
              }),
            }
          },
        }
      },
    }
    return { supabase, staged }
  }

  it('defaults update_account_names to true in the staged params', async () => {
    const { supabase, staged } = buildCapturingSupabase()

    await importSie.execute(
      { file_content: VALID_SIE, filename: 'bok.se', mappings: COVER_VALID_SIE },
      'company-1',
      'user-1',
      supabase as never,
      { type: 'api_key' },
    )

    expect(staged).toHaveLength(1)
    expect((staged[0].params as Record<string, unknown>).update_account_names).toBe(true)
  })

  it('stages update_account_names: false when the caller opts out', async () => {
    const { supabase, staged } = buildCapturingSupabase()

    await importSie.execute(
      {
        file_content: VALID_SIE,
        filename: 'bok.se',
        mappings: COVER_VALID_SIE,
        update_account_names: false,
      },
      'company-1',
      'user-1',
      supabase as never,
      { type: 'api_key' },
    )

    expect((staged[0].params as Record<string, unknown>).update_account_names).toBe(false)
  })

  // #63: submitSIEJob drops the unused definitions' mappings at approval;
  // the approver sees how many are left out.
  it('stages only_used_accounts when asked and shows how many mappings it leaves out', async () => {
    const { supabase, staged } = buildCapturingSupabase()
    const unused = { sourceAccount: '2440', sourceName: 'Leverantörsskulder', targetAccount: '2440', targetName: 'Leverantörsskulder', confidence: 1, matchType: 'exact', isOverride: false }

    const result = (await importSie.execute(
      {
        file_content: VALID_SIE.replace('#KONTO 6110', '#KONTO 2440 "Leverantörsskulder"\n#KONTO 6110'),
        filename: 'bok.se',
        mappings: [...COVER_VALID_SIE, unused],
        only_used_accounts: true,
      },
      'company-1',
      'user-1',
      supabase as never,
      { type: 'api_key' },
    )) as { preview: Record<string, unknown> }

    expect((staged[0].params as Record<string, unknown>).only_used_accounts).toBe(true)
    expect(result.preview.only_used_accounts).toEqual({ mappings_kept: 3, mappings_left_out: 1 })
  })

  it('leaves only_used_accounts out of the staged params by default', async () => {
    const { supabase, staged } = buildCapturingSupabase()

    const result = (await importSie.execute(
      { file_content: VALID_SIE, filename: 'bok.se', mappings: COVER_VALID_SIE },
      'company-1',
      'user-1',
      supabase as never,
      { type: 'api_key' },
    )) as { preview: Record<string, unknown> }

    expect(staged[0].params as Record<string, unknown>).not.toHaveProperty('only_used_accounts')
    expect(result.preview).not.toHaveProperty('only_used_accounts')
  })

  it('says on the approval card where rows dated in another month are booked, and moves them only on a literal true', async () => {
    const file = VALID_SIE + '\n#VER A 2 20240531 "Hyra maj och juni"\n{\n#TRANS 6110 {} 100.00 20240531\n#TRANS 1930 {} -100.00 20240531\n' +
      '#TRANS 6110 {} 200.00 20240601\n#TRANS 1930 {} -200.00 20240601\n}'
    const stage = async (args: Record<string, unknown>) => {
      const { supabase, staged } = buildCapturingSupabase()
      const { preview } = (await importSie.execute(
        { file_content: file, filename: 'bok.se', mappings: COVER_VALID_SIE, ...args },
        'company-1',
        'user-1',
        supabase as never,
        { type: 'api_key' },
      )) as { preview: Record<string, unknown> }
      return { params: staged[0].params as Record<string, unknown>, warning: preview.compliance_warning, vouchers: preview.voucher_count }
    }
    for (const args of [{}, { split_vouchers_by_month: 'true' }]) {
      const { params, warning } = await stage(args)
      expect(params).not.toHaveProperty('split_vouchers_by_month')
      expect(warning).toBe('1 verifikation har rader daterade i en annan månad än verifikationen (A2). De bokförs på verifikationens datum.')
    }
    const chosen = await stage({ split_vouchers_by_month: true })
    expect(chosen.params.split_vouchers_by_month).toBe(true)
    expect(chosen.warning).toMatch(/^1 verifikation delas upp i en per månad: den första delen behåller numret/)
    // The file's own number of vouchers, as before: the sentence says what becomes of them.
    expect(chosen.vouchers).toBe(2)
    expect((await stage({ split_vouchers_by_month: true, import_transactions: false })).warning).toBeUndefined()
  })

  it('passes opening_balance_series through to the staged params (issue #1882)', async () => {
    const { supabase, staged } = buildCapturingSupabase()

    await importSie.execute(
      {
        file_content: VALID_SIE,
        filename: 'bok.se',
        mappings: COVER_VALID_SIE,
        import_opening_balances: true,
        opening_balance_series: 'K',
      },
      'company-1',
      'user-1',
      supabase as never,
      { type: 'api_key' },
    )

    expect((staged[0].params as Record<string, unknown>).opening_balance_series).toBe('K')
  })

  it('drops a non-string opening_balance_series instead of staging it (hosts do not always enforce inputSchema)', async () => {
    const { supabase, staged } = buildCapturingSupabase()

    await importSie.execute(
      {
        file_content: VALID_SIE,
        filename: 'bok.se',
        mappings: COVER_VALID_SIE,
        opening_balance_series: 123,
      },
      'company-1',
      'user-1',
      supabase as never,
      { type: 'api_key' },
    )

    expect((staged[0].params as Record<string, unknown>).opening_balance_series).toBeUndefined()
  })

  it('leaves opening_balance_series unset when omitted so the engine picks a non-colliding default', async () => {
    const { supabase, staged } = buildCapturingSupabase()

    await importSie.execute(
      { file_content: VALID_SIE, filename: 'bok.se', mappings: COVER_VALID_SIE },
      'company-1',
      'user-1',
      supabase as never,
      { type: 'api_key' },
    )

    expect((staged[0].params as Record<string, unknown>).opening_balance_series).toBeUndefined()
  })
})

describe('gnubok_import_sie: the file\'s #ORGNR against the company', () => {
  function buildCapturingSupabase(companyOrg: string) {
    const staged: Array<Record<string, unknown>> = []
    const supabase = {
      from: (table: string) => table === 'company_settings'
        ? { select: () => ({ eq: () => ({ maybeSingle: () => Promise.resolve({ data: { org_number: companyOrg }, error: null }) }) }) }
        : { insert: (row: Record<string, unknown>) => {
            staged.push(row)
            return { select: () => ({ single: () => Promise.resolve({ data: { id: 'op-sie' }, error: null }) }) }
          } },
    }
    return { supabase, staged }
  }
  const stage = (supabase: unknown, extra: Record<string, unknown> = {}) => importSie.execute(
    { file_content: VALID_SIE, filename: 'bok.se', mappings: COVER_VALID_SIE, ...extra },
    'company-1', 'user-1', supabase as never, { type: 'api_key' },
  )

  it('refuses to stage another organisation\'s file without a confirmation', async () => {
    const { supabase, staged } = buildCapturingSupabase('5599887766')

    await expect(stage(supabase)).rejects.toMatchObject({ code: 'SIE_IMPORT_ORG_NUMBER_MISMATCH' })
    expect(staged).toHaveLength(0)
  })

  it('stages it on confirm_org_number_mismatch=true and shows the approver both numbers', async () => {
    const { supabase, staged } = buildCapturingSupabase('5599887766')

    const result = (await stage(supabase, { confirm_org_number_mismatch: true })) as { preview: Record<string, unknown> }

    expect((staged[0].params as Record<string, unknown>).confirm_org_number_mismatch).toBe(true)
    expect(result.preview).toMatchObject({ org_number: '5566778899', org_number_mismatch: true, company_org_number: '5599887766' })
    expect(result.preview.compliance_warning).toContain('SIE-filen har ett annat organisationsnummer än det här företaget.')
  })

  it('stages the company\'s own number in its 12-digit form without a confirmation', async () => {
    const { supabase, staged } = buildCapturingSupabase('165566778899')

    const result = (await stage(supabase)) as { preview: Record<string, unknown> }

    expect(staged[0].params as Record<string, unknown>).not.toHaveProperty('confirm_org_number_mismatch')
    expect(result.preview.org_number_mismatch).toBe(false)
  })
})

describe('gnubok_import_sie: voucher series guidance', () => {
  it('says the override applies only when the source voucher has no series', () => {
    const schema = importSie.inputSchema as { properties: { voucher_series: { description: string } } }
    expect(schema.properties.voucher_series.description).toContain('without one in the file')
    expect(schema.properties.voucher_series.description).toContain('with a series keep it')
  })
})
