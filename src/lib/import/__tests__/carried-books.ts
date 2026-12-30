/**
 * One company's books in memory, to follow a year's opening balance through
 * several SIE imports. A test says what happened (a year imported, a verifikat
 * typed, a lock set) and reads what the accounts hold; every read of the
 * comparison and of the job is answered from the same rows, so nothing a test
 * expects is also what it was told.
 *
 * The rows are what the database would hold. compute_prior_opening_balances is
 * worked out from them as it does (class 1-2 before the day, and each ended
 * year's result on the form's closing account), and the job's RPCs do what
 * their names say: import() runs the real worker on them.
 */
import { createHash } from 'node:crypto'
import type { SupabaseClient } from '@supabase/supabase-js'
import { roundOre } from '@/lib/money'
import { createRowsMockSupabase } from '@/tests/helpers'
import { diagnoseOpeningBalanceContinuity } from '../sie-continuity'
import { previewSIEJob } from '../sie-job-preview'
import type { SIEJob, SIEPreparedEntry } from '../sie-job-contract'
import { runSIEWorker } from '../sie-job-worker'
import { submitSIEJob, type SIEJobOptions } from '../sie-jobs'
import { parseSIEFile } from '../sie-parser'
import type { AccountMapping, ImportResult } from '../types'

type Row = Record<string, unknown>
/** Account to amount, debit positive. */
export type Amounts = Record<string, number>

export const COMPANY = 'company-1'
const BOOKED = 'job_result->details->openingBalanceBooked'

export interface SieFile { year: number; end: string; text: string; opening: Amounts; mappings: AccountMapping[] }

/**
 * A year's SIE file: its #IB, the #UB -1 when it is told what `lastYear` closed
 * on, and one voucher of 100 kr unless told otherwise. Mapped onto itself but
 * for `mapped`. A file made during the year may say it ends before the year does.
 */
export function sieFile(year: number, opening: Amounts,
  more: { lastYear?: Amounts; vouchers?: Array<{ date: string; amounts: Amounts }>; mapped?: Record<string, string>; end?: string } = {}): SieFile {
  const vouchers = more.vouchers ?? [{ date: `${year}-03-15`, amounts: { 1930: 100, 3001: -100 } }]
  const lastYear = more.lastYear ?? {}
  const end = more.end ?? `${year}-12-31`
  const accounts = [...new Set([opening, lastYear, ...vouchers.map((voucher) => voucher.amounts)].flatMap((amounts) => Object.keys(amounts)))]
  return {
    year,
    end,
    opening,
    text: [
      '#FLAGGA 0', '#SIETYP 4', '#PROGRAM "Testprogram" 1.0', '#FNAMN "Testbolaget AB"', `#RAR 0 ${year}0101 ${end.replaceAll('-', '')}`,
      ...accounts.map((account) => `#KONTO ${account} "Konto ${account}"`),
      ...Object.entries(opening).map(([account, amount]) => `#IB 0 ${account} ${amount}`),
      ...Object.entries(lastYear).map(([account, amount]) => `#UB -1 ${account} ${amount}`),
      ...vouchers.flatMap(({ date, amounts }, index) => [`#VER A ${index + 1} ${date.replaceAll('-', '')} "Verifikat"`, '{',
        ...Object.entries(amounts).map(([account, amount]) => `#TRANS ${account} {} ${amount}`), '}']),
    ].join('\n'),
    mappings: accounts.map((account) => ({
      sourceAccount: account, sourceName: account, targetAccount: more.mapped?.[account] ?? account, targetName: account,
      confidence: 1, matchType: 'exact', isOverride: false,
    })),
  }
}

export function carriedBooks(entityType: 'aktiebolag' | 'enskild_firma' = 'aktiebolag') {
  const settings: Row = { company_id: COMPANY, bookkeeping_locked_through: null }
  const tables: Record<string, Row[]> = {
    companies: [{ id: COMPANY, entity_type: entityType }], company_settings: [settings], fiscal_periods: [], annual_report_versions: [],
    journal_entries: [], journal_entry_lines: [], sie_imports: [], sie_import_chunks: [], chart_of_accounts: [],
  }
  const files = new Map<string, string>()
  const closingAccount = entityType === 'aktiebolag' ? '2099' : '2010'
  const net = (into: Map<string, number>, account: string, amount: number) => into.set(account, roundOre((into.get(account) ?? 0) + amount))
  const amountOf = (line: Row) => Number(line.debit_amount) - Number(line.credit_amount)
  const linesOf = (counts: (entry: Row) => boolean) => {
    const ids = new Set(tables.journal_entries.filter((entry) => entry.status !== 'draft' && counts(entry)).map((entry) => entry.id))
    return tables.journal_entry_lines.filter((line) => ids.has(line.journal_entry_id))
  }

  function carried(start: string): Map<string, number> {
    const balances = new Map<string, number>()
    for (const line of linesOf((entry) => String(entry.entry_date) < start)) {
      if (/^[12]/.test(String(line.account_number))) net(balances, String(line.account_number), amountOf(line))
    }
    for (const period of tables.fiscal_periods) {
      if (String(period.period_end) >= start) continue
      const year = linesOf((entry) => String(entry.entry_date) >= String(period.period_start) && String(entry.entry_date) <= String(period.period_end))
      for (const line of year) if (/^[3-8]/.test(String(line.account_number))) net(balances, closingAccount, amountOf(line))
    }
    return balances
  }

  function post(date: string, amounts: Amounts, more: Partial<Row> = {}): Row {
    const lines = Object.entries(amounts)
    if (roundOre(lines.reduce((sum, [, amount]) => sum + amount, 0)) !== 0) throw new Error(`the test's verifikat of ${date} does not balance`)
    const voucher_number = tables.journal_entries.length + 1
    const period = tables.fiscal_periods.find(({ period_start, period_end }) => String(period_start) <= date && date <= String(period_end))
    const entry: Row = { id: `entry-${voucher_number}`, company_id: COMPANY, fiscal_period_id: period?.id ?? null, entry_date: date, status: 'posted',
      source_type: 'manual', import_batch_id: null, voucher_series: 'A', voucher_number, ...more }
    tables.journal_entries.push(entry)
    lines.forEach(([account_number, amount], index) => tables.journal_entry_lines.push({ id: `${entry.id}-${index}`, journal_entry_id: entry.id,
      account_number, debit_amount: Math.max(amount, 0), credit_amount: Math.max(-amount, 0) }))
    return entry
  }

  /** Reverses a verifikat the way the app does: the original stays, marked, and a storno mirrors it. */
  function reverse(entry: Row): void {
    const amounts = Object.fromEntries(tables.journal_entry_lines.filter((line) => line.journal_entry_id === entry.id)
      .map((line) => [String(line.account_number), -amountOf(line)]))
    entry.status = 'reversed'
    post(String(entry.entry_date), amounts, { source_type: 'storno', import_batch_id: entry.import_batch_id ?? null })
  }

  function year(year: number, more: Partial<Row> = {}): Row {
    const known = tables.fiscal_periods.find((period) => period.period_start === `${year}-01-01`)
    if (known) return known
    const period: Row = { id: `period-${year}`, company_id: COMPANY, name: String(year), period_start: `${year}-01-01`, period_end: `${year}-12-31`,
      opening_balance_entry_id: null, is_closed: false, locked_at: null, ...more }
    tables.fiscal_periods.push(period)
    return period
  }

  const { supabase, setTable } = createRowsMockSupabase(tables)
  const client = Object.assign(supabase, { storage: { from: () => ({
    upload: async () => ({ error: null }),
    download: async (path: string) => ({ data: new Blob([files.get(path)!]), error: null }),
  }) } }) as unknown as SupabaseClient

  /** Runs once, between the file's vouchers and the entries the job writes after them. */
  let whenVouchersAreIn: (() => void) | null = null

  // ── The database's functions ────────────────────────────────────────────
  type Answer = (chain: { args: unknown[] }[]) => { data?: unknown; error?: { message: string } }
  const functions = new Map<string, Answer>()
  const rpc = (name: string, does: (args: Row) => { data?: unknown; error?: { message: string } }) => {
    functions.set(`rpc:${name}`, (chain) => does((chain[0].args[0] ?? {}) as Row))
    setTable(`rpc:${name}`, functions.get(`rpc:${name}`)!)
  }
  const hasVerifikatThrough = (day: string) => tables.journal_entries.some((entry) => entry.status === 'posted' &&
    !['opening_balance', 'storno'].includes(String(entry.source_type)) && String(entry.entry_date) <= day)
  const jobOf = (args: Row) => tables.sie_imports.find((job) => job.id === args.p_import_id)!
  const chunk = (args: Row, more: Row) => tables.sie_import_chunks.push({ company_id: COMPANY, import_id: args.p_import_id, chunk_no: args.p_chunk_no, payload_hash: '', ...more })
  rpc('compute_prior_opening_balances', (args) => ({ data: [...carried(String(args.p_period_start))].filter(([, amount]) => amount !== 0)
    .map(([account_number, amount]) => ({ account_number, debit: Math.max(amount, 0), credit: Math.max(-amount, 0) })) }))
  rpc('sie_import_prior_activity', (args) => ({ data: hasVerifikatThrough(String(args.p_period_end)) }))
  rpc('get_entries_with_account_lines', (args) => {
    const [accounts, statuses] = [args.p_accounts as string[], args.p_statuses as unknown[]]
    return { data: tables.journal_entries
      .filter(({ entry_date, status }) => statuses.includes(status) && String(entry_date) >= String(args.p_start) && String(entry_date) <= String(args.p_end))
      .map(({ id, voucher_series, voucher_number, entry_date, status, source_type }) => ({ id, voucher_series, voucher_number, entry_date, status, source_type,
        lines: tables.journal_entry_lines.filter((line) => line.journal_entry_id === id && accounts.includes(String(line.account_number))) }))
      .filter(({ lines }) => lines.length > 0) }
  })
  rpc('claim_sie_import_job', (args) => {
    const job = jobOf(args)
    if (['completed', 'failed', 'undone'].includes(String(job.job_state)) || job.claimed) return { data: null }
    // A copy, as the worker gets it: what the database changes in the row later is not in it.
    return { data: { ...Object.assign(job, { claimed: true, worker_id: args.p_worker_id }) } }
  })
  rpc('save_sie_import_chunk', (args) => {
    chunk(args, { phase: args.p_phase, payload: args.p_payload, state: args.p_phase === 'prepare' ? 'completed' : 'pending' })
    return { data: null }
  })
  /** What lock_sie_execution, which every step of a job goes through, answers a run that no longer holds it. */
  const STALE = { error: { message: 'SIE worker lease or attempt is stale' } }
  rpc('apply_sie_import_metadata', (args) => {
    if (jobOf(args).worker_id !== args.p_worker_id) return STALE
    if (['accounts', 'dimensions', 'dimension_values'].includes(String(args.p_kind)) !== (jobOf(args).job_phase === 'prepare')) {
      return { error: { message: 'SIE metadata in wrong phase' } }
    }
    const saved = tables.sie_import_chunks.find((row) => row.import_id === args.p_import_id && row.phase === 'prepare' && row.chunk_no === args.p_chunk_no)
    if (saved) {
      return JSON.stringify(saved.payload) === JSON.stringify(args.p_payload) ? { data: saved.result }
        : { error: { message: 'SIE metadata retry changed payload' } }
    }
    chunk(args, { phase: 'prepare', payload: args.p_payload, state: 'completed', result: { created: 0, renamed: [] } })
    return { data: {} }
  })
  rpc('checkpoint_sie_preparation', (args) => ({ data: void Object.assign(jobOf(args), { manifest: args.p_manifest, prepared_through: args.p_position }) }))
  rpc('seal_sie_import_preparation', (args) => ({ data: void Object.assign(jobOf(args), { manifest: args.p_manifest, chunks_total: args.p_chunks_total,
    job_state: 'importing', job_phase: args.p_chunks_total ? 'vouchers' : 'finalize' }) }))
  // Every voucher of an append's file is news here: what it finds in the books has tests of its own.
  rpc('sie_append_plan', (args) => ({ data: (args.p_entries as SIEPreparedEntry[]).map(({ sourceOrdinal }) => ({ sourceOrdinal, verdict: 'new', voucher: null })) }))
  rpc('import_sie_chunk', (args) => {
    const job = jobOf(args)
    const saved = tables.sie_import_chunks.find((row) => row.import_id === job.id && row.phase === args.p_phase && row.chunk_no === args.p_chunk_no)!
    const inserted_entries = (saved.payload as SIEPreparedEntry[]).map((prepared) => {
      // enforce_company_lock_date: a trigger on every posted verifikat.
      if (settings.bookkeeping_locked_through && prepared.date <= String(settings.bookkeeping_locked_through)) return null
      const entry = post(prepared.date, Object.fromEntries(prepared.lines.map((line) => [line.account_number, amountOf(line as unknown as Row)])),
        { source_type: prepared.sourceType, import_batch_id: job.id, voucher_series: prepared.series, description: prepared.description })
      return { id: entry.id, sourceId: prepared.sourceId, sourceOrdinal: prepared.sourceOrdinal, series: prepared.series,
        voucherNumber: entry.voucher_number, sourceType: prepared.sourceType }
    })
    if (inserted_entries.includes(null)) return { error: { message: 'Cannot write to a locked period' } }
    Object.assign(saved, { state: 'completed', result: { inserted_entries } })
    job.consecutive_failures = 0
    if (args.p_phase === 'vouchers') {
      job.chunks_done = Number(job.chunks_done) + 1
      if (job.chunks_done === job.chunks_total) {
        job.job_phase = 'finalize'
        whenVouchersAreIn?.()
        whenVouchersAreIn = null
      }
    }
    return { data: saved.result }
  })
  rpc('complete_sie_import_job', (args) => {
    if (jobOf(args).worker_id !== args.p_worker_id) return STALE
    const result = args.p_result as ImportResult
    const booked = result.details?.openingBalanceBooked
    return { data: void Object.assign(jobOf(args), { job_state: 'completed', status: 'completed', job_result: result, migration_documentation: args.p_documentation,
      // The JSON paths the later reads filter on and select, as columns of the row.
      [BOOKED]: booked ?? null, entry_id: booked?.entryId ?? null }) }
  })
  rpc('fail_sie_preparation', (args) => ({ data: void Object.assign(jobOf(args), { job_state: 'failed', status: 'failed', error_message: args.p_reason }) }))
  // Something is booked by then: paused for Ångra, with what the database adds to the reason.
  rpc('stop_sie_import_job', (args) => ({ data: void Object.assign(jobOf(args), { job_state: 'paused',
    error_message: `${args.p_reason} Det som bokfördes tas bort med Ångra import.` }) }))
  // The lease is given back, and the cron claims the job again. The third failure in a row pauses it for review.
  rpc('record_sie_job_failure', (args) => {
    const job = jobOf(args)
    const before = Number(job.consecutive_failures)
    return { data: void Object.assign(job, { consecutive_failures: before + 1, job_state: before >= 2 ? 'paused' : 'reconciling',
      error_message: args.p_error, claimed: false, worker_id: null }) }
  })

  /** Undoes an import: every verifikat it booked is reversed, and it is no longer in place. */
  function undo(importId: string): void {
    for (const entry of tables.journal_entries.filter((row) => row.import_batch_id === importId && row.status === 'posted' && row.source_type !== 'storno')) reverse(entry)
    Object.assign(tables.sie_imports.find((job) => job.id === importId)!, { job_state: 'undone', status: 'undone' })
  }

  // Undoes the import it replaces before the new job reads anything, unless that has been done already.
  rpc('replace_sie_import_job', (args) => {
    const replaced = tables.sie_imports.find((job) => job.id === args.p_supersedes_import_id)!
    if (replaced.job_state === 'completed') undo(String(replaced.id))
    return { data: { id: 'the-replacement' } }
  })

  const jobOptions = (file: SieFile, chosen: Partial<SIEJobOptions>): SIEJobOptions =>
    ({ filename: `${file.year}.se`, createFiscalPeriod: true, importOpeningBalances: true, importTransactions: true, ...chosen })

  /** Submits the file and lets the worker run it to its end. `replaces` is undone first, as a replacement does. */
  async function importFile(file: SieFile, options: Partial<SIEJobOptions> & { replaces?: string } = {}) {
    const { replaces, ...chosen } = options
    if (replaces) undo(replaces)
    const period = year(file.year)
    const fileHash = createHash('sha256').update(file.text).digest('hex')
    const path = `${COMPANY}/sie-jobs/${fileHash}.se`
    files.set(path, file.text)
    const id = `00000000-0000-4000-8000-${String(tables.sie_imports.length + 1).padStart(12, '0')}`
    const input = { version: 1, sourceHash: fileHash, mappings: file.mappings, options: jobOptions(file, chosen),
      fiscalYear: { start: `${file.year}-01-01`, end: file.end } }
    const job: Row = { id, company_id: COMPANY, user_id: 'user-1', fiscal_period_id: period.id, fiscal_year_start: period.period_start,
      fiscal_year_end: period.period_end, status: 'pending', job_state: 'preparing', job_kind: 'import', job_phase: 'prepare', job_attempt: 1,
      chunks_total: 0, chunks_done: 0, prepared_through: 0, consecutive_failures: 0, file_hash: fileHash, file_storage_path: path,
      manifest: { prior_activity: hasVerifikatThrough(String(period.period_end)), input }, mappings: file.mappings, [BOOKED]: null, mailed_file: false, filename: `${file.year}.se` }
    tables.sie_imports.push(job)
    const before = tables.journal_entries.length
    return work(id, before)
  }

  /** One run of the worker on the job: the first one, or the next after a failure was recorded. */
  async function work(id: string, before: number) {
    const job = tables.sie_imports.find((row) => row.id === id)!
    await runSIEWorker({ supabase: client, importId: id })
    job.file_balances = (job.manifest as Row).effectiveOpeningBalances
    return {
      id,
      job: job as unknown as SIEJob,
      state: job.job_state as string,
      error: (job.error_message ?? null) as string | null,
      result: (job.job_result ?? null) as ImportResult | null,
      booked: tables.journal_entries.slice(before),
      /** The cron's next claim of a job that waits for another try. */
      retried: () => work(id, before),
    }
  }

  return {
    supabase: client, tables, settings, year, post, reverse, undo, import: importFile,
    /** Submits a replacement of a standing import through the real door, and leaves it in the queue. */
    replace: (importId: string, file: SieFile, options: Partial<SIEJobOptions> = {}) =>
      submitSIEJob(client, COMPANY, 'user-1', file.text, file.mappings,
        jobOptions(file, { ...options, onExistingPeriod: 'replace', supersedesImportId: importId })),
    /**
     * From now on the database answers every read of the table (or 'rpc:<name>') with an error; told how many `times`,
     * a function of the database answers as before after that many.
     */
    failing: (table: string, times = Infinity) => {
      let left = times
      setTable(table, (chain) => (left-- > 0 ? { error: { message: 'down' } } : functions.get(table)!(chain)))
    },
    /** Another run claims the import whose run now stands still past its lease, and carries it to its end. */
    overtaken: async () => {
      const job = tables.sie_imports.at(-1)!
      job.claimed = false
      await runSIEWorker({ supabase: client, importId: String(job.id) })
    },
    /** What happens in the books while the next import runs, after the file's vouchers are posted. */
    whenVouchersAreIn: (happens: () => void) => { whenVouchersAreIn = happens },
    /** What the import shows before it starts (the comparison of the preview). */
    shown: (file: SieFile, replacesImportId?: string) =>
      diagnoseOpeningBalanceContinuity(client, COMPANY, parseSIEFile(file.text), file.mappings, { replacesImportId }),
    dryRun: (file: SieFile, options: Partial<SIEJobOptions> = {}, shown: Parameters<typeof previewSIEJob>[5] = {}) =>
      previewSIEJob(client, COMPANY, file.text, file.mappings, jobOptions(file, options), shown),
    /** What every balance account holds at the end of the year's first day. */
    opens(year: number): Amounts {
      const start = `${year}-01-01`
      const balances = carried(start)
      for (const line of linesOf((entry) => entry.entry_date === start)) {
        if (/^[12]/.test(String(line.account_number))) net(balances, String(line.account_number), amountOf(line))
      }
      return Object.fromEntries([...balances].filter(([, amount]) => amount !== 0).sort(([a], [b]) => a.localeCompare(b)))
    },
    linesOf: (entry: Row): Amounts => Object.fromEntries(tables.journal_entry_lines.filter((line) => line.journal_entry_id === entry.id)
      .map((line) => [String(line.account_number), amountOf(line)])),
  }
}
