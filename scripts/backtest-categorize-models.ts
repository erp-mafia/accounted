/**
 * Which model picks the account and the VAT best: four models on the same
 * bank rows, scored against what was booked.
 *
 * Whose books: only the company that runs the service, named by its id in
 * BACKTEST_OWN_COMPANY_ID and checked against the org number in the legal
 * documents. Any other company is refused (scripts/backtest-categorize.ts says
 * why a customer's books are never an evaluation corpus).
 *
 * What it does: the database is only read (a request that is not a GET is
 * refused before it is sent), the model calls skip the usage meter, and the
 * output is counts, shares, prices and times: no text, account or amount of a
 * row. Calls go to Amazon Bedrock through the eu. profiles, as production's do.
 *
 *   # Count the rows and estimate the price. No model is called.
 *   BACKTEST_OWN_COMPANY_ID=<uuid> npx tsx --conditions react-server scripts/backtest-categorize-models.ts --dry-run
 *   # The run.
 *   BACKTEST_OWN_COMPANY_ID=<uuid> npx tsx --conditions react-server scripts/backtest-categorize-models.ts
 *
 * Options: --budget 20 (dollars; checked before every call, a call that could
 * pass it is not made; an answer lost on the way and asked for again can still
 * add a few cents), --rows 100 (newest first), --effort low|medium|high
 * (Sonnet 5.5 and Opus 5.5; default low), --env-file .env.local.
 *
 * The environment (or the env file) needs NEXT_PUBLIC_SUPABASE_URL,
 * SUPABASE_SERVICE_ROLE_KEY, AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY, with
 * AWS_REGION unset or in the EU.
 *
 * The candidates each model sees are the ones recorded before the row was
 * booked, never asked for today: a booking teaches the rules that propose, so
 * today's list holds the answer (slateBeforeBooking in
 * scripts/lib/categorize-model-backtest.ts). A row nothing recorded them for
 * is left out and counted.
 *
 * Reading the result: the first lines answer in words, and give no verdict when
 * the rows are too few for one. "All right" is the account, the VAT case and the
 * VAT rate; the rate follows the account or category a model chooses. Whoever
 * booked a row may have had the current model's suggestion in front of them,
 * which favours that model, so the report also counts the rows where none was
 * shown. Samples are scored on the same draws: 1, 2 (what the background read
 * takes) and 3 (what a read asked for in the review takes).
 */
import { config } from 'dotenv'
import type { SupabaseClient } from '@supabase/supabase-js'
import type { AiEffort } from '../src/lib/ai/types'
import type { SelectAccountInput } from '../src/lib/agent/categorize/select-account'
import type { BankRow, BookedLine, Entry, LoggedDecision, StoredSlate, TestRow } from './lib/categorize-model-backtest'

const SAMPLE_COUNTS = [1, 2, 3]
const EFFORTS: readonly string[] = ['low', 'medium', 'high'] satisfies AiEffort[]
/** How far back through corrections the first booking of a row is looked for. */
const MAX_CORRECTIONS = 5

function arg(name: string): string | undefined {
  const at = process.argv.indexOf(`--${name}`)
  return at === -1 ? undefined : process.argv[at + 1]
}

function positive(name: string, fallback: number): number {
  const raw = arg(name)
  const value = raw === undefined ? fallback : Number(raw)
  if (!Number.isFinite(value) || value <= 0) throw new Error(`--${name} must be a number above 0`)
  return value
}

async function main() {
  const dryRun = process.argv.includes('--dry-run')
  const budgetUsd = positive('budget', 20)
  const maxRows = Math.floor(positive('rows', 100))
  const effort = arg('effort') ?? 'low'
  if (!EFFORTS.includes(effort)) throw new Error(`--effort must be one of ${EFFORTS.join(', ')}`)

  config({ path: arg('env-file') ?? '.env.local', quiet: true })
  // After the environment is in place, as the modules below read it.
  const { createClient } = await import('@supabase/supabase-js')
  const backtest = await import('./lib/categorize-model-backtest')
  const { MODELS } = backtest

  const url = process.env.NEXT_PUBLIC_SUPABASE_URL
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY
  if (!url || !key) throw new Error('NEXT_PUBLIC_SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are needed to read the rows.')
  const supabase = createClient(url, key, {
    auth: { persistSession: false, autoRefreshToken: false },
    global: { fetch: backtest.readOnlyFetch(fetch) },
  })
  // Nothing else in this process gets a client that could write, the AI usage meter included.
  delete process.env.SUPABASE_SERVICE_ROLE_KEY

  const companyId = await backtest.ownCompanyId(supabase, process.env.BACKTEST_OWN_COMPANY_ID)
  const { isAiSwitchedOff } = await import('../src/lib/legal/data-choices-store')
  if (await isAiSwitchedOff(supabase, companyId)) throw new Error('Refused: the company has switched AI off.')

  const { rows, questionOf, leftOut, purchases } = await loadRows(supabase, companyId)
  const chosen = rows.slice(0, maxRows)
  if (dryRun) console.log(`${backtest.plannedHeader(chosen).join('\n')}\n`)
  console.log(`${purchases} booked purchases on the bank; ${rows.length} can be scored, the ${chosen.length} newest are used${rows.length > chosen.length ? ' (--rows takes more)' : ''}.`)
  for (const [why, count] of leftOut) console.log(`  left out, ${why}: ${count}`)
  if (chosen.length === 0) return

  const estimate = new Map<string, number>()
  const shape = { withDocument: 0, withCandidate: 0, fromRead: 0 }
  for (const test of chosen) {
    const question = await questionOf(test)
    if (question.underlag?.trim()) shape.withDocument++
    if (question.candidates.length > 0) shape.withCandidate++
    if (test.slate.source === 'read') shape.fromRead++
    for (const [model, usd] of await backtest.estimateRow(MODELS, question, Math.max(...SAMPLE_COUNTS))) {
      estimate.set(model, (estimate.get(model) ?? 0) + usd)
    }
  }
  const total = [...estimate.values()].reduce((sum, usd) => sum + usd, 0)
  console.log(
    `Of those: ${shape.withDocument} with a document, ${shape.withCandidate} with a candidate; ` +
      `candidates from the stored read on ${shape.fromRead}, from the decision log on ${chosen.length - shape.fromRead}.`,
  )
  console.log(`Estimated price: $${total.toFixed(2)} (${[...estimate].map(([model, usd]) => `${model} $${usd.toFixed(2)}`).join(', ')}). Stop at $${budgetUsd.toFixed(2)}.`)
  if (dryRun) return

  const { readAiConfig } = await import('../src/lib/ai/config')
  const { withCallLimit } = await import('../src/lib/ai/call-limit')
  const { createAnthropicFamilyService } = await import('../src/lib/ai/services/anthropic-family')
  const cfg = readAiConfig()
  const region = process.env.AWS_REGION || 'eu-north-1'
  if (cfg.provider !== 'bedrock' || !region.startsWith('eu-')) {
    throw new Error(`Refused: the calls must go to Amazon Bedrock in the EU, and this environment resolves to ${cfg.provider} (${region}).`)
  }
  // The service production uses, with its time limit and without its meter, one per model.
  const askers = new Map(
    MODELS.map((model) => [
      model,
      withCallLimit(
        createAnthropicFamilyService({ ...cfg, models: { assistant: model, heavy: model, extraction: model, cheap: model } }),
        cfg.callLimitMs,
      ),
    ]),
  )

  const budget = new backtest.Budget(budgetUsd)
  // One made-up purchase per model first. A model the account has no access to, or a request it
  // refuses, shows here, where the whole error can be printed: no row of the company is in it.
  for (const [model, asker] of askers) {
    const refused: unknown[] = []
    const answers = await backtest.draw(
      model,
      {
        generateStructured: (req) =>
          asker.generateStructured(req).catch((err: unknown) => {
            refused.push(err)
            throw err
          }),
      },
      TRIAL,
      1,
      budget,
      effort as AiEffort,
    )
    if (!answers) throw new Error('The budget is too small for one trial call per model.')
    if (refused.length > 0) {
      throw new Error(`${model} does not answer: ${refused[0] instanceof Error ? refused[0].message : String(refused[0])}`)
    }
  }
  console.log('All models answer a made-up purchase. Asking about the rows.')

  const run = await backtest.runModels({
    askers,
    rows: chosen,
    questionOf,
    sampleCounts: SAMPLE_COUNTS,
    budget,
    effort: effort as AiEffort,
    onRow: (done, spent) => {
      if (done % 10 === 0) console.log(`  ${done} of ${chosen.length} rows, $${spent.toFixed(2)}`)
    },
  })
  if (run.stopped === 'budget') console.log(`Stopped by the budget after ${run.rows.length} of ${chosen.length} rows.`)
  if (run.stopped === 'failures') console.log(`Stopped: a model gave no answer several rows in a row (${run.rows.length} rows asked).`)
  console.log(`Spent $${run.spentUsd.toFixed(2)}.\n`)
  for (const line of backtest.report(run, MODELS, SAMPLE_COUNTS)) console.log(line)
}

const TRIAL: SelectAccountInput = {
  transaction: { merchantName: 'Exempelbutiken', description: 'Kortköp Exempelbutiken', amount: -100, date: '2026-01-15', currency: 'SEK' },
  underlag: '',
  candidates: [],
  entityType: 'aktiebolag',
  vatRegistered: true,
}

/** The company's booked purchases as test rows, and the question each one makes. */
async function loadRows(supabase: SupabaseClient, companyId: string) {
  const { fetchAllRows } = await import('../src/lib/supabase/fetch-all')
  const { readInSlices } = await import('../src/lib/supabase/read-in-slices')
  const { fetchChartVatTreatments } = await import('../src/lib/bookkeeping/chart-vat-treatments')
  const { resolveCompanyEntityType } = await import('../src/lib/company/entity-type')
  const { gatherUnderlag } = await import('../src/lib/agent/categorize/underlag')
  const { testRows, questionFor } = await import('./lib/categorize-model-backtest')

  const bankRows = await fetchAllRows<BankRow>(({ from, to }) =>
    supabase
      .from('transactions')
      .select('id, date, amount, currency, merchant_name, description, original_description, title_edited_at, document_id, cash_account_id, journal_entry_id')
      .eq('company_id', companyId)
      .not('journal_entry_id', 'is', null)
      .lt('amount', 0)
      .order('date', { ascending: false })
      .order('id')
      .range(from, to),
  )
  const ids = bankRows.map((row) => row.id)

  /** Every row of a by-id read; a failed read ends the run rather than scoring half a company. */
  async function all<Row>(list: readonly string[], read: Parameters<typeof readInSlices<Row>>[1]): Promise<Row[]> {
    const { data, error } = await readInSlices<Row>(list, read)
    if (error) throw new Error(`Reading the rows failed: ${error.message}`)
    return data
  }

  const entries = new Map<string, Entry>()
  let wanted = [...new Set(bankRows.map((row) => row.journal_entry_id))]
  for (let step = 0; step <= MAX_CORRECTIONS && wanted.length > 0; step++) {
    const found = await all<Entry>(wanted, (slice) =>
      supabase.from('journal_entries').select('id, status, source_type, correction_of_id, created_at').eq('company_id', companyId).in('id', slice),
    )
    for (const entry of found) entries.set(entry.id, entry)
    wanted = [...new Set(found.flatMap((entry) => entry.correction_of_id ?? []))].filter((id) => !entries.has(id))
  }

  const linesByEntry = new Map<string, BookedLine[]>()
  const lines = await all<{ journal_entry_id: string; account_number: string; debit_amount: number | null; credit_amount: number | null }>(
    [...new Set(bankRows.map((row) => row.journal_entry_id))],
    (slice) =>
      fetchAllRows<Record<string, unknown>>(({ from, to }) =>
        supabase
          .from('journal_entry_lines')
          .select('id, journal_entry_id, account_number, debit_amount, credit_amount')
          .in('journal_entry_id', slice)
          .order('id')
          .range(from, to),
      ).then((data) => ({ data, error: null })),
  )
  for (const line of lines) {
    const booked = { account: line.account_number, debit: Number(line.debit_amount ?? 0), credit: Number(line.credit_amount ?? 0) }
    linesByEntry.set(line.journal_entry_id, [...(linesByEntry.get(line.journal_entry_id) ?? []), booked])
  }

  const reads = await all<StoredSlate & { transaction_id: string }>(ids, (slice) =>
    supabase.from('transaction_assistant_reads').select('transaction_id, candidates, updated_at').eq('company_id', companyId).in('transaction_id', slice),
  )
  const logged = await all<LoggedDecision & { transaction_id: string }>(ids, (slice) =>
    supabase
      .from('suggestion_log')
      .select('transaction_id, created_at, outcome, rule_version, final, suggestions')
      .eq('company_id', companyId)
      .eq('kind', 'bank_line')
      .in('transaction_id', slice),
  )
  const decisions = new Map<string, LoggedDecision[]>()
  for (const decision of logged) decisions.set(decision.transaction_id, [...(decisions.get(decision.transaction_id) ?? []), decision])

  const { data: accounts, error: accountsError } = await supabase.from('cash_accounts').select('id, ledger_account').eq('company_id', companyId)
  if (accountsError) throw new Error(`Reading the bank accounts failed: ${accountsError.message}`)
  const { data: settings, error: settingsError } = await supabase
    .from('company_settings')
    .select('vat_registered')
    .eq('company_id', companyId)
    .maybeSingle()
  if (settingsError) throw new Error(`Reading the company settings failed: ${settingsError.message}`)
  const company = { entityType: await resolveCompanyEntityType(supabase, companyId), vatRegistered: settings?.vat_registered ?? false }

  const { rows, leftOut } = testRows(bankRows, {
    entries,
    linesByEntry,
    reads: new Map(reads.map((read) => [read.transaction_id, read])),
    decisions,
    ledgers: new Map((accounts ?? []).map((account) => [account.id as string, account.ledger_account as string])),
    chart: await fetchChartVatTreatments(supabase, companyId),
  })
  /** The document's text is read once per row: the estimate and the run ask the same question. */
  const questions = new Map<string, Promise<SelectAccountInput>>()
  const questionOf = (test: TestRow): Promise<SelectAccountInput> => {
    const { id, document_id } = test.row
    const question =
      questions.get(id) ?? gatherUnderlag(supabase, companyId, id, document_id).then((underlag) => questionFor(test, underlag, company))
    questions.set(id, question)
    return question
  }
  return { rows, leftOut, questionOf, purchases: bankRows.length }
}

main().catch((err: unknown) => {
  console.error(err instanceof Error ? err.message : String(err))
  process.exit(1)
})
