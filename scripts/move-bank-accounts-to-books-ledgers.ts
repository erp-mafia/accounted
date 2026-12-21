#!/usr/bin/env -S npx tsx --conditions react-server
/**
 * Move connected bank accounts onto the ledger accounts their imported books
 * keep them on, then match their rows, for a company whose sync or import
 * sweep ran before that move did (lib/bank-sync/ledger-from-books.ts) or no
 * longer runs. The rule and the save are the sweeps' own: only a sure
 * suggestion (one save, the rows' own evidence, no booked bank row on any
 * account in it), through the bank picker's save, then the unattended sweep
 * over the moved accounts' whole history: same-day exact matches are linked,
 * weaker ones proposed. No journal entry is written and no verifikat changes.
 *
 * Dry run by default: every company with a completed import and a connected
 * bank account, or one company. It lists the moves made first; they can free
 * the ledger account another account needs, and a write then moves that one
 * as well:
 *
 *   npx tsx --conditions react-server scripts/move-bank-accounts-to-books-ledgers.ts --env <file>
 *   npx tsx --conditions react-server scripts/move-bank-accounts-to-books-ledgers.ts --env <file> --company <uuid>
 *
 * A write is one company at a time. The change is recorded as the person who
 * connected the bank, unless --actor-user-id names another member. When the
 * primary account on 1930 only makes room, a write also hands the primary
 * flag to the account that takes 1930 (lib/bank-sync/ledger-from-books.ts):
 *
 *   npx tsx --conditions react-server scripts/move-bank-accounts-to-books-ledgers.ts --env <file> --company <uuid> --execute
 *
 * Never run by a loop: an operator decides per company.
 */

import { config } from 'dotenv'
import { createClient, type SupabaseClient } from '@supabase/supabase-js'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { moveBankAccountsToBooksLedgers } from '@/lib/bank-sync/ledger-from-books'
import { runUnattendedReconciliationSweep } from '@/lib/reconciliation/unattended-sweep'
import { registerScriptInitLoader } from './lib/register-init-loader'

registerScriptInitLoader()

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`)
  return i >= 0 ? process.argv[i + 1] : undefined
}

const ENV_FILE = arg('env')
if (!ENV_FILE || ENV_FILE.split(/[\\/]/).at(-1) === '.env.local') {
  console.error('--env must name an explicit repair environment file; .env.local is not a repair target')
  process.exit(1)
}
if (config({ path: ENV_FILE, override: true, quiet: true }).error) {
  console.error(`Cannot read repair environment file: ${ENV_FILE}`)
  process.exit(1)
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const COMPANY_ID = arg('company') ?? null
const ACTOR_USER_ID = arg('actor-user-id') ?? null
const EXECUTE = process.argv.includes('--execute')

if (COMPANY_ID && !UUID_RE.test(COMPANY_ID)) {
  console.error('--company must be a uuid')
  process.exit(1)
}
if (ACTOR_USER_ID && !UUID_RE.test(ACTOR_USER_ID)) {
  console.error('--actor-user-id must be a uuid')
  process.exit(1)
}
if (EXECUTE && !COMPANY_ID) {
  console.error('--execute needs --company <uuid>: the move is decided one company at a time')
  process.exit(1)
}

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY
if (!supabaseUrl || !serviceRoleKey) {
  console.error(`Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in ${ENV_FILE}`)
  process.exit(1)
}
console.log(`Target: ${new URL(supabaseUrl).host}${EXECUTE ? ' (WRITE)' : ' (dry run)'}`)

const supabase: SupabaseClient = createClient(supabaseUrl, serviceRoleKey, {
  auth: { persistSession: false, autoRefreshToken: false },
})

/** Companies with a completed import and an enabled cash account a bank connection syncs onto. */
async function candidateCompanies(): Promise<string[]> {
  const imported = await fetchAllRows<{ company_id: string }>(({ from, to }) =>
    supabase.from('sie_imports').select('company_id').eq('job_state', 'completed').order('id').range(from, to),
  )
  const connected = await fetchAllRows<{ company_id: string }>(({ from, to }) =>
    supabase.from('cash_accounts').select('company_id').eq('enabled', true).not('bank_connection_id', 'is', null).order('id').range(from, to),
  )
  const withImport = new Set(imported.map((row) => row.company_id))
  return [...new Set(connected.map((row) => row.company_id))].filter((id) => withImport.has(id)).sort()
}

/** The person who connected the company's bank: the actor a sync would record. */
async function connectionOwner(companyId: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('bank_connections')
    .select('user_id')
    .eq('company_id', companyId)
    .eq('status', 'active')
    .order('created_at')
    .limit(1)
    .maybeSingle()
  if (error) throw new Error(error.message)
  return (data as { user_id: string } | null)?.user_id ?? null
}

async function main(): Promise<void> {
  const companies = COMPANY_ID ? [COMPANY_ID] : await candidateCompanies()
  let planned = 0
  for (const companyId of companies) {
    const actor = ACTOR_USER_ID ?? (await connectionOwner(companyId))
    if (!actor) {
      if (COMPANY_ID) console.log(`${companyId}: no active bank connection`)
      continue
    }
    const { moves, stopped } = await moveBankAccountsToBooksLedgers(supabase, { companyId, userId: actor, dryRun: !EXECUTE })
    if (stopped) console.log(`${companyId}: stopped on a failure; run it again`)
    if (moves.length === 0) {
      if (COMPANY_ID) console.log(`${companyId}: nothing sure to move`)
      continue
    }
    planned++
    console.log(`${companyId}: ${moves.map((m) => `${m.cashAccountId} ${m.from} -> ${m.to}`).join(', ')}`)
    if (!EXECUTE) continue
    const sweep = await runUnattendedReconciliationSweep(supabase, companyId, actor, {
      ledgerAccounts: [...new Set(moves.map((m) => m.to))],
    })
    console.log(`  matched: ${sweep.applied} linked, ${sweep.suggested} proposed, ${sweep.unmatched} left, ${sweep.errors} errors`)
  }
  console.log(`\n${planned} of ${companies.length} companies ${EXECUTE ? 'moved' : 'would move; a write can move more of their accounts, and hand the primary on 1930 to the account that takes it'}.`)
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error))
  process.exit(1)
})
