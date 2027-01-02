/**
 * An SIE file mailed to the inbox address becomes an import_sie proposal in
 * Att godkänna, or is refused with the reason. The books are a scripted
 * Supabase double; the parser, the mappings, the job's checks and the append
 * planner are the real ones.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { SupabaseClient } from '@supabase/supabase-js'
import { isOutage } from '@/lib/errors/outage'
import { createTableMockSupabase } from '@/tests/helpers'

vi.mock('@/lib/vat/filing-record-store', () => ({ listVatFilings: vi.fn(async () => []) }))
vi.mock('@/lib/company/entity-type', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/company/entity-type')>()),
  resolveCompanyEntityType: vi.fn(async () => 'aktiebolag'),
}))
vi.mock('../sie-continuity', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../sie-continuity')>()),
  appendOpeningBalanceDifferences: vi.fn(async () => []),
}))
vi.mock('@/lib/pending-operations/stage', () => ({
  insertStagedOperation: vi.fn(async () => ({ row: { id: 'op-new' } })),
}))

import { insertStagedOperation } from '@/lib/pending-operations/stage'
import { isInboxMailProposal } from '@/lib/pending-operations/inbox-proposal-actor'
import type { SIEPreparedEntry } from '../sie-job-contract'
import type { SIEAppendNumberHolder, SIEAppendVerdict } from '../sie-append'
import {
  MAILED_SIE_MAX_BYTES, MAILED_SIE_MAX_SHOWN_BYTES, MAILED_SIE_MAX_VOUCHERS, MAILED_SIE_MAX_WAITING, mailedSIEFileOf, mailedSIETopsUp, proposeMailedSIEFile, uploadedMailSIERefusal,
} from '../sie-mail-proposal'
import type { AccountMapping } from '../types'

const ACCOUNTS = ['1910', '1930', '2611', '3001', '6110']

function ver(number: string, date: string, text: string, lines: Array<[string, string]>, series = 'Z'): string[] {
  return [`#VER "${series}" "${number}" ${date} "${text}"`, '{', ...lines.map(([account, amount]) => `#TRANS ${account} {} ${amount}`), '}']
}

/** The account choices a proposal carries. */
const CHOSEN: AccountMapping[] = ACCOUNTS.map((number) => ({
  sourceAccount: number, sourceName: 'Konto', targetAccount: number, targetName: 'Konto', confidence: 1, matchType: 'exact', isOverride: false,
}))

const DAY = ver('17', '20260310', 'Dagskassa', [['1910', '1250.00'], ['3001', '-1000.00'], ['2611', '-250.00']])

/** A cash register's file: verifikat only, no #RAR and no balances. */
function register(vouchers: string[][] = [DAY], header: string[] = []): string {
  return ['#FLAGGA 0', '#PROGRAM "Kassan" "1.0"', '#FORMAT PC8', '#GEN 20260310', '#SIETYP 4', ...header, ...vouchers.flat()].join('\r\n')
}

interface Books {
  /** What sie_import_admission_refusal answers for the year. */
  holds?: { reason: string; import_id?: string | null } | null
  base?: string | null
  closed?: boolean
  /** The year is locked (Lås), not closed. */
  locked?: boolean
  noYear?: boolean
  lockedThrough?: string | null
  verdicts?: Record<string, SIEAppendVerdict>
  /** Who has a voucher's number in the year, when it is another program's file. */
  held?: Record<string, SIEAppendNumberHolder>
  /** The proposal a lookup finds, by what it asks for. */
  byMail?: string
  bySha?: string
  /** How many mailed files wait for an approval. */
  waiting?: number
  /** The account choices an earlier import remembered. */
  remembered?: Record<string, unknown>[]
  /** The year's imports that had rows dated in another month, newest first. */
  rowMonths?: Array<{ program: string; by_month: boolean }>
}

function books(config: Books = {}) {
  const year = {
    id: 'period-2026', name: '2026', period_start: '2026-01-01', period_end: '2026-12-31', is_closed: config.closed ?? false,
    locked_at: config.locked ? '2026-06-01T08:00:00Z' : null, closed_externally: null, closing_entry_id: config.closed ? 'closing' : null,
  }
  const mock = createTableMockSupabase({
    fiscal_periods: (calls) => {
      const one = calls.some((c) => c.method === 'single' || c.method === 'maybeSingle')
      if (config.noYear || calls.some((c) => c.method === 'gt')) return { data: one ? null : [] }
      return { data: one ? year : [year] }
    },
    sie_imports: (calls) => calls.some((c) => c.method === 'or') ? { data: [] }
      : calls.some((c) => c.method === 'not') ? { data: config.rowMonths ?? [] }
      : { data: config.base === null ? null : { id: config.base ?? 'base-import' } },
    sie_account_mappings: { data: config.remembered ?? [] },
    chart_of_accounts: { data: ACCOUNTS.map((n) => ({ id: `acc-${n}`, account_number: n })) },
    voucher_sequences: { data: [{ voucher_series: 'A' }] },
    companies: { data: { org_number: '5560125790' } },
    company_settings: { data: { org_number: '5560125790', bookkeeping_locked_through: config.lockedThrough ?? null } },
    // The verifikat a verdict names, posted and with nothing booked against them.
    journal_entries: (calls) => ({ data: (calls.find((c) => c.method === 'in' && c.args[0] === 'id')?.args[1] as string[] ?? [])
      .map((id) => ({ id, status: 'posted', voucher_series: 'Z', voucher_number: Number(id.replace(/\D/g, '')) })) }),
    pending_operations: (calls) => {
      const asked = calls.find((c) => c.method === 'contains')?.args[1] as Record<string, unknown> | undefined
      if (!asked) return { data: null, count: config.waiting ?? 0 }
      const found = asked && 'mail' in asked ? config.byMail : config.bySha
      return { data: found ? [{ id: found }] : [] }
    },
    'rpc:sie_import_admission_refusal': {
      data: config.holds === undefined ? { reason: 'existing_import', import_id: 'base-import' } : config.holds,
    },
    'rpc:sie_append_plan': () => {
      const args = mock.findCalls('rpc:sie_append_plan', 'rpc').at(-1)![0] as { p_entries: SIEPreparedEntry[] }
      return {
        data: args.p_entries.map((entry) => {
          const verdict = config.verdicts?.[entry.sourceId] ?? 'new'
          return { sourceOrdinal: entry.sourceOrdinal, verdict, entryId: verdict === 'new' ? null : `entry-${entry.sourceId}`,
            voucher: verdict === 'new' ? null : entry.sourceId,
            ...(config.held?.[entry.sourceId] ? { numberHeld: config.held[entry.sourceId] } : {}) }
        }),
      }
    },
  })
  return { ...mock, db: mock.supabase as unknown as SupabaseClient }
}

const bytesOf = (content: string): ArrayBuffer => new TextEncoder().encode(content).buffer as ArrayBuffer

function propose(mock: ReturnType<typeof books>, content: string, filename = 'kassa.si') {
  return proposeMailedSIEFile(mock.db, 'company-1', 'owner-1', {
    filename, bytes: bytesOf(content), emailId: 'em_1', attachmentId: 'att_1',
    from: 'kassa@register.example', subject: 'Dagsrapport',
  })
}

const staged = () => vi.mocked(insertStagedOperation).mock.calls[0][1]

beforeEach(() => {
  vi.clearAllMocks()
  // Import jobs are admitted, as hosted runs them.
  vi.stubEnv('SIE_IMPORT_JOBS', 'true')
})

afterEach(() => vi.unstubAllEnvs())

describe('proposeMailedSIEFile: what it stages', () => {
  it('stages a register file as a top-up of the imported year, for a person to approve', async () => {
    const mock = books()
    expect(await propose(mock, register())).toEqual({ outcome: 'proposed', operationId: 'op-new' })

    const input = staged()
    expect(input).toMatchObject({
      companyId: 'company-1', userId: 'owner-1', operationType: 'import_sie', dateForPeriodCheck: '2026-03-10',
      params: {
        filename: 'kassa.si', on_existing_year: 'append_if_imported', mail: { email_id: 'em_1', attachment_id: 'att_1' },
        // Verifikat only: no year, no opening balance, no renamed account, no account the file does not use.
        create_fiscal_period: false, import_opening_balances: false, update_account_names: false, only_used_accounts: true,
      },
    })
    // The file itself, byte for byte (BFL 7 kap 1 §), which the approval decodes.
    expect(Buffer.from((input.params as { file_base64: string }).file_base64, 'base64').equals(Buffer.from(bytesOf(register())))).toBe(true)
    expect(mailedSIEFileOf(input.params as Record<string, unknown>)?.content).toBe(register())
    expect(isInboxMailProposal({ actor_type: input.actor.type, actor_label: input.actor.label })).toBe(true)
  })

  it('shows the sender, the file and each verifikat it would add', async () => {
    await propose(books(), register())
    expect(staged().previewData).toMatchObject({
      file_name: 'kassa.si', email_from: 'kassa@register.example', email_subject: 'Dagsrapport', voucher_count: 1,
      journal_entries: [{
        entry_date: '2026-03-10', description: 'Dagskassa', voucher_series: 'Z', total_debit: 1250, total_credit: 1250, balanced: true,
        lines: [
          { account_number: '1910', debit_amount: 1250, credit_amount: 0 },
          { account_number: '3001', debit_amount: 0, credit_amount: 1000 },
          { account_number: '2611', debit_amount: 0, credit_amount: 250 },
        ],
      }],
    })
    expect(staged().complianceNote).toContain('avsändaren i ett mejl går att förfalska')
    // A top-up is compared with the books, so nothing says that it was not.
    expect(staged().complianceNote).not.toContain('inte jämförts')
  })

  it('names the intake address on its own proposal, and another mail door on its, with the door kept by the mail ids', async () => {
    await propose(books(), register())
    expect(staged().complianceNote).toMatch(/^Filen kom i ett mejl till bolagets inkorgsadress/)
    expect((staged().params as { mail: unknown }).mail).toEqual({ email_id: 'em_1', attachment_id: 'att_1' })

    vi.mocked(insertStagedOperation).mockClear()
    await proposeMailedSIEFile(books().db, 'company-1', 'owner-1', {
      filename: 'kassa.si', bytes: bytesOf(register()), emailId: 'mailbox:msg-1', attachmentId: 'part-1',
      from: 'kassa@register.example', subject: 'Dagsrapport', door: 'mailbox',
    })
    expect(staged().complianceNote).toMatch(/^Filen kom i ett mejl i en ansluten brevlåda/)
    expect((staged().params as { mail: unknown }).mail).toEqual({ email_id: 'mailbox:msg-1', attachment_id: 'part-1', door: 'mailbox' })
  })

  it('tells an SIE file in an uploaded mail to be read in under Import och flytt, and a file only named so apart', () => {
    expect(uploadedMailSIERefusal(bytesOf(register()))).toBe('SIE-filen lästes inte in. Läs in den under Bokföring > Import och flytt > SIE-fil.')
    expect(uploadedMailSIERefusal(bytesOf('%PDF-1.4 inte en SIE-fil'))).toBeNull()
  })

  it('stages a file for a year with no import as its first, held to the same bar', async () => {
    const mock = books({ holds: null })
    expect(await propose(mock, register())).toMatchObject({ outcome: 'proposed' })
    expect(staged().previewData).toMatchObject({ voucher_count: 1 })
    expect(mock.findCalls('rpc:sie_append_plan', 'rpc')).toEqual([])
    expect(staged().complianceNote).toContain('filen har inte jämförts med det som redan är bokfört: kontrollera att beloppen inte redan är bokförda')
  })

  it('says how many numbers a first import holds empty, where the file skips some', async () => {
    const later = ver('20', '20260311', 'Dagskassa 2', [['1910', '100.00'], ['3001', '-100.00']])
    await propose(books({ holds: null }), register([DAY, later]))
    expect(staged().complianceNote).toContain('2 nummer som saknas i filen eller inte bokförs hålls tomma')
  })

  it('names a verifikat it leaves out, as a top-up and as a first file: Fortnox 0099 in both debit and credit', async () => {
    const system = ver('18', '20260311', 'System', [['0099', '50.00'], ['0099', '-50.00']])
    for (const holds of [undefined, null]) {
      vi.mocked(insertStagedOperation).mockClear()
      expect(await propose(books({ holds }), register([DAY, system]))).toMatchObject({ outcome: 'proposed' })
      expect(staged().previewData).toMatchObject({ voucher_count: 1 })
      expect(staged().complianceNote).toContain('Verifikation Z18 bokförs inte: den är på ett konto utan målkonto och ändrar inget saldo.')
    }
  })

  it('names what a first import leaves on class 9 when a person has chosen to keep it there', async () => {
    const time = ver('21', '20260311', 'Maskintid', [['9010', '250.00'], ['6110', '-250.00']])
    const noteWith = async (remembered: Record<string, unknown>[]) => {
      vi.mocked(insertStagedOperation).mockClear()
      expect(await propose(books({ holds: null, remembered }), register([DAY, time]))).toMatchObject({ outcome: 'proposed' })
      return staged().complianceNote
    }
    const chosen = { source_account: '9010', source_name: 'Maskintid', target_account: '9010', confidence: 1, match_type: 'manual' }
    expect(await noteWith([chosen])).toMatch(/Klass 9 är inte noll för räkenskapsåret: .* saldot 250,00\skr\./)
    expect(await noteWith([])).not.toContain('Klass 9')
  })

  it('lists every verifikat of a full file, in what a page of proposals can carry', async () => {
    const many = Array.from({ length: 80 }, (_, i) => ver(String(i + 1), '20260310', `Köp ${i + 1}`, [['1910', '12.50'], ['3001', '-10.00'], ['2611', '-2.50']]))
    expect(await propose(books(), register(many))).toMatchObject({ outcome: 'proposed' })
    const { previewData, complianceNote } = staged()
    expect((previewData as { journal_entries: unknown[] }).journal_entries).toHaveLength(80)
    expect(Buffer.byteLength(JSON.stringify({ previewData, complianceNote }))).toBeLessThanOrEqual(MAILED_SIE_MAX_SHOWN_BYTES)
  })

  it("cuts what the mail's sender chose to write in From and Subject", async () => {
    await proposeMailedSIEFile(books().db, 'company-1', 'owner-1', {
      filename: 'kassa.si', bytes: bytesOf(register()), emailId: 'em_1', attachmentId: 'att_1', from: 'f'.repeat(5000), subject: 's'.repeat(5000),
    })
    expect(staged().previewData).toMatchObject({ email_from: 'f'.repeat(200), email_subject: 's'.repeat(200) })
  })

  it('leaves no half emoji where it cuts: the database refuses one, and the proposal with it', async () => {
    await proposeMailedSIEFile(books().db, 'company-1', 'owner-1', {
      filename: 'kassa.si', bytes: bytesOf(register()), emailId: 'em_1', attachmentId: 'att_1', from: 'kassa@register.example', subject: `${'s'.repeat(199)}\u{1F600}`,
    })
    expect(staged().previewData).toMatchObject({ email_from: 'kassa@register.example', email_subject: `${'s'.repeat(199)}\uFFFD` })
  })

  it('takes a file whose verifikat has neither series nor number', async () => {
    const loose = ver('', '20260311', 'Kortköp', [['6110', '80.00'], ['1930', '-80.00']], '')
    expect(await propose(books(), register([loose]))).toMatchObject({ outcome: 'proposed' })
    expect(staged().previewData).toMatchObject({ journal_entries: [{ voucher_series: 'B', description: 'Kortköp' }] })
  })

  it('lists only the verifikat the books do not hold, and says which were left out', async () => {
    const next = ver('18', '20260311', 'Dagskassa 2', [['1910', '100.00'], ['3001', '-100.00']])
    const card = ver('19', '20260312', 'Dagskassa 3', [['1910', '60.00'], ['3001', '-60.00']])
    await propose(books({ verdicts: { Z17: 'present', Z19: 'possible_duplicate' } }), register([DAY, next, card]))
    expect(staged().previewData).toMatchObject({ voucher_count: 1, journal_entries: [{ description: 'Dagskassa 2' }] })
    expect(staged().complianceNote).toContain('1 av filens verifikationer ser redan ut att vara bokförda')
  })

  it('books rows dated in another month as the year\'s last file from the program did, and keeps to what it shows', async () => {
    const rent = ver('18', '20260331', 'Hyra', [['6110', '100.00'], ['1930', '-100.00'], ['6110', '50.00 20260401'], ['1930', '-50.00 20260401']])
    const proposed = async (config: Books, ...vouchers: string[][]) => {
      vi.mocked(insertStagedOperation).mockClear()
      await propose(books(config), register(vouchers))
      const { params, previewData, complianceNote } = staged()
      return { choice: params.split_vouchers_by_month, note: complianceNote,
        dates: (previewData.journal_entries as Array<{ entry_date: string }>).map((entry) => entry.entry_date) }
    }
    const byMonth = await proposed({ rowMonths: [{ program: 'Kassan', by_month: true }] }, DAY, rent)
    expect(byMonth).toMatchObject({ choice: true, dates: ['2026-03-10', '2026-03-31', '2026-04-01'] })
    expect(byMonth.note).toContain('1 verifikation delas upp i en per månad, och varje del får nästa lediga nummer i serien.')
    for (const config of [{ rowMonths: [{ program: 'Kassan', by_month: false }] }, { rowMonths: [{ program: 'Annat', by_month: true }] }, { holds: null }]) {
      const onItsDate = await proposed(config, DAY, rent)
      expect(onItsDate).toMatchObject({ choice: false, dates: ['2026-03-10', '2026-03-31'] })
      expect(onItsDate.note).toContain('(Z18). De bokförs på verifikationens datum.')
    }
    expect((await proposed({}, DAY)).choice).toBeUndefined()
  })

  it('stages while another import runs: the approval decides which way it goes', async () => {
    expect(await propose(books({ holds: { reason: 'unfinished_import', import_id: 'running' } }), register()))
      .toMatchObject({ outcome: 'proposed' })
    expect(staged().complianceNote).toContain('En annan SIE-import är inte klar, så filen har inte jämförts')
  })
})

describe('proposeMailedSIEFile: the same file again', () => {
  it('answers a redelivered mail with the proposal it already made, whatever was decided on it', async () => {
    const mock = books({ byMail: 'op-1' })
    expect(await propose(mock, register())).toEqual({ outcome: 'duplicate', operationId: 'op-1' })
    expect(mock.findCalls('pending_operations', 'in')).toEqual([])
    expect(insertStagedOperation).not.toHaveBeenCalled()
  })

  it('answers the same file in another mail with the proposal that waits', async () => {
    const mock = books({ bySha: 'op-2' })
    expect(await propose(mock, register())).toEqual({ outcome: 'duplicate', operationId: 'op-2' })
    expect(mock.findCalls('pending_operations', 'in')).toEqual([['status', ['pending', 'committing']]])
    expect(mock.findCalls('pending_operations', 'eq')).toContainEqual(['company_id', 'company-1'])
  })
})

describe('proposeMailedSIEFile: what it refuses, in Swedish', () => {
  async function refusal(mock: ReturnType<typeof books>, content: string): Promise<string> {
    const result = await propose(mock, content)
    expect(insertStagedOperation).not.toHaveBeenCalled()
    if (result.outcome !== 'refused') throw new Error(`expected a refusal, got ${result.outcome}`)
    return result.message
  }

  it('is not the reader of a file that holds no SIE records', async () => {
    expect(await propose(books(), 'Hej! Se bifogad faktura.')).toEqual({ outcome: 'not_sie' })
    expect(await propose(books(), '#FLAGGA 0\u0000')).toEqual({ outcome: 'not_sie' })
  })

  it('a file with no verifikat', async () => {
    expect(await refusal(books(), register([]))).toBe('Filen innehåller inga verifikationer.')
  })

  it('a file past the size a mail may bring', async () => {
    const big = `${register()}\r\n#PROSA "${'x'.repeat(MAILED_SIE_MAX_BYTES)}"`
    expect(await refusal(books(), big)).toContain('Filen är för stor')
  })

  it('a file with more verifikat than one approval can read', async () => {
    const many = Array.from({ length: MAILED_SIE_MAX_VOUCHERS + 1 }, (_, i) => ver(String(i + 1), '20260310', 'Köp', [['1910', '10.00'], ['3001', '-10.00']]))
    expect(await refusal(books(), register(many))).toContain(`Filen innehåller ${MAILED_SIE_MAX_VOUCHERS + 1} verifikationer`)
  })

  // Anyone can mail one: a page of such proposals would be more than the platform sends.
  it('a file that shows more than a page of proposals can carry, in rows or in texts', async () => {
    const rows = ver('1', '20260310', 'Dagskassa', Array.from({ length: 500 }, () => [['1910', '10.00'], ['3001', '-10.00']] as Array<[string, string]>).flat())
    expect(await refusal(books(), register([rows]))).toContain('mer än vad som går att granska i ett förslag')
    const text = ver('1', '20260310', 'x'.repeat(MAILED_SIE_MAX_SHOWN_BYTES), [['1910', '10.00'], ['3001', '-10.00']])
    expect(await refusal(books({ holds: null }), register([text]))).toContain('mer än vad som går att granska i ett förslag')
  })

  it('a file past what a company may have waiting, counted over mailed files only', async () => {
    const mock = books({ waiting: MAILED_SIE_MAX_WAITING })
    expect(await refusal(mock, register())).toContain(`${MAILED_SIE_MAX_WAITING} SIE-filer från mejl väntar redan`)
    expect(mock.findCalls('pending_operations', 'eq')).toContainEqual(['actor_label', 'Mejl till Inkorgen'])
  })

  it('a number the books cannot hold or recognise again', async () => {
    const long = ver('20260310001', '20260310', 'Dagskassa', [['1910', '10.00'], ['3001', '-10.00']])
    expect(await refusal(books(), register([long]))).toContain('för stora för att läsas in från ett mejl: Z20260310001')
    const far = ver('20260310', '20260310', 'Dagskassa', [['1910', '10.00'], ['3001', '-10.00']])
    expect(await refusal(books({ holds: null }), register([DAY, far]))).toContain('ligger för långt ifrån varandra')
  })

  it('a register that starts its numbers over: the books hold another verifikat with that number', async () => {
    const message = await refusal(books({ verdicts: { Z17: 'conflict' } }), register())
    expect(message).toContain('Z17')
    expect(message).toContain('börjar om sin numrering')
  })

  it('a number a file from another program has in the year: that file is named, and no numbering that starts over is blamed', async () => {
    const held = { Z17: { entryId: 'entry-Z17', voucher: 'Z17', importId: 'import-9', filename: 'komplettering.se' } }
    const message = await refusal(books({ held }), register())
    expect(message).toMatch(/^1 av filens verifikationer har samma nummer som en verifikation från en annan fil, komplettering\.se: Z17\. Ett nummer/)
    expect(message).not.toContain('börjar om sin numrering')
  })

  it('a verifikat the register has cancelled since, on its own and beside another it has changed', async () => {
    const cancelled = ver('16', '20260309', 'Dagskassa', [['1910', '0.00'], ['3001', '0.00']])
    const advice = 'En bokförd verifikation har inga belopp längre i filen: Z16. ' +
      'Är den makulerad i det gamla programmet: återför den i bokföringen också och försök igen.'
    expect(await refusal(books({ verdicts: { Z16: 'conflict' } }), register([cancelled, DAY]))).toBe(advice)
    const both = await refusal(books({ verdicts: { Z16: 'conflict', Z17: 'conflict' } }), register([cancelled, DAY]))
    expect(both).toMatch(/annat innehåll: Z17\. .*börjar om sin numrering/)
    expect(both.endsWith(advice)).toBe(true)
  })

  it('a file whose every verifikat is booked already', async () => {
    expect(await refusal(books({ verdicts: { Z17: 'present' } }), register())).toBe('Filens verifikationer är redan bokförda.')
    expect(await refusal(books({ verdicts: { Z17: 'possible_duplicate' } }), register())).toContain('ser redan ut att vara bokförda')
  })

  it('a year that is closed', async () => {
    expect(await refusal(books({ closed: true }), register())).toMatch(/stängt|låst|avslutat/i)
  })

  it('a year that is closed or locked, also as the year\'s first file', async () => {
    expect(await refusal(books({ closed: true, holds: null }), register())).toMatch(/stängt med ett årsbokslut/)
    expect(await refusal(books({ locked: true, holds: null }), register())).toContain('är låst. Lås upp det under Inställningar > Bokföring och skatt > Räkenskapsår')
    expect(await refusal(books({ locked: true }), register())).toContain('är låst')
  })

  it('dates behind the company lock date, as a top-up and as a first file', async () => {
    const locked = { lockedThrough: '2026-03-31' }
    expect(await refusal(books(locked), register())).toContain('Bokföringen är låst t.o.m. 2026-03-31')
    expect(await refusal(books({ ...locked, holds: null }), register())).toContain('Bokföringen är låst t.o.m. 2026-03-31')
  })

  it('dates in no fiscal year', async () => {
    expect(await refusal(books({ noYear: true }), register())).toContain('räkenskapsår')
  })

  it("another organisation's file, without repeating either number", async () => {
    const message = await refusal(books(), register([DAY], ['#ORGNR 559999-9995']))
    expect(message).toContain('Filen är märkt med ett annat organisationsnummer än bolagets.')
    expect(message).not.toMatch(/\d{6}/)
  })

  it('an unbalanced verifikat, as a top-up and as a first file', async () => {
    const off = ver('20', '20260310', 'Fel', [['1910', '100.00'], ['3001', '-90.00']])
    expect(await refusal(books(), register([DAY, off]))).toContain('Z20')
    expect(await refusal(books({ holds: null }), register([DAY, off]))).toContain('Z20')
  })

  it('an account with no target: chosen once on the import page', async () => {
    const odd = ver('21', '20260310', 'Dagskassa', [['19100', '100.00'], ['3001', '-100.00']])
    for (const holds of [undefined, null]) {
      const message = await refusal(books({ holds }), register([odd]))
      expect(message).toContain('saknar målkonto: 19100')
      expect(message).toContain('välj målkonton där')
    }
  })

  it("a whole year's export for a year with no import: the import page is where that is read in", async () => {
    const full = register([DAY], ['#RAR 0 20260101 20261231', '#KONTO 1910 "Kassa"', '#IB 0 1910 500.00', '#UB 0 1910 1750.00'])
    const message = await refusal(books({ holds: null, base: null }), full)
    expect(message).toContain('Bokföring > Import och flytt > SIE-fil')
  })
})

it('throws on a failure on our side, so the mail can be sent again', async () => {
  const mock = books()
  mock.setTable('rpc:sie_import_admission_refusal', { error: { message: 'connection reset' } })
  await expect(propose(mock, register())).rejects.toThrow('connection reset')
})

it('reads a lock date it could not read as an outage, so the mail is delivered again', async () => {
  const mock = books({ holds: null })
  mock.setTable('company_settings', { data: null, error: { message: 'TypeError: fetch failed', code: '' } })
  const thrown = await mailedSIETopsUp(mock.db, 'company-1', register(), CHOSEN).catch((error: unknown) => error)
  expect((thrown as Error).message).toContain('lock date')
  expect(isOutage(thrown)).toBe(true)
})

it('throws while new imports are paused: the mail can be sent again when they are not', async () => {
  vi.stubEnv('SIE_IMPORT_JOBS', 'false')
  await expect(propose(books(), register())).rejects.toThrow('paused')
})

it('reads a file built to be slow in no time: anyone can mail one', async () => {
  const size = MAILED_SIE_MAX_BYTES - 64
  for (const filler of ['\n', ' ', '\t', '\r\n', '#', '"', '{', '\n \n']) {
    const started = performance.now()
    await propose(books(), filler.repeat(Math.floor(size / filler.length)))
    await propose(books(), `#FLAGGA 0\n${filler.repeat(Math.floor(size / filler.length))}`)
    expect(performance.now() - started, JSON.stringify(filler)).toBeLessThan(2000)
  }
})

describe('mailedSIETopsUp: decided at approval', () => {
  it('does not ask the lock date about a verifikat that is left out, as staging does not', async () => {
    const system = ver('1', '20260301', 'System', [['0099', '50.00'], ['0099', '-50.00']])
    const file = register([system, DAY])
    const locked = (lockedThrough: string) => books({ holds: null, lockedThrough })
    expect(await propose(locked('2026-03-05'), file)).toMatchObject({ outcome: 'proposed' })
    expect(await mailedSIETopsUp(locked('2026-03-05').db, 'company-1', file, CHOSEN)).toBe(false)
    await expect(mailedSIETopsUp(locked('2026-03-10').db, 'company-1', file, CHOSEN)).rejects.toMatchObject({ code: 'SIE_IMPORT_PERIOD_LOCKED' })
  })

  it('tops up a year that holds an import and imports first into one that holds none', async () => {
    expect(await mailedSIETopsUp(books().db, 'company-1', register(), CHOSEN)).toBe(true)
    expect(await mailedSIETopsUp(books({ holds: null }).db, 'company-1', register(), CHOSEN)).toBe(false)
  })

  it('refuses a year\'s first file into books closed or locked since it was staged, so the proposal waits', async () => {
    // A top-up's plan asks this at the approval; a year's first file has none.
    for (const config of [{ closed: true }, { locked: true }, { lockedThrough: '2026-03-31' }]) {
      await expect(mailedSIETopsUp(books({ ...config, holds: null }).db, 'company-1', register(), CHOSEN))
        .rejects.toMatchObject({ code: 'SIE_IMPORT_PERIOD_LOCKED' })
    }
    // A top-up into a year closed or locked since: the same wait, not a validation error that uses it up.
    for (const config of [{ closed: true }, { locked: true }]) {
      await expect(mailedSIETopsUp(books(config).db, 'company-1', register(), CHOSEN))
        .rejects.toMatchObject({ code: 'SIE_IMPORT_PERIOD_LOCKED' })
    }
  })

  it('answers an import still running as the job would: wait for it', async () => {
    await expect(mailedSIETopsUp(books({ holds: { reason: 'unfinished_import' } }).db, 'company-1', register(), CHOSEN))
      .rejects.toMatchObject({ code: 'SIE_IMPORT_UNFINISHED' })
  })
})
