#!/usr/bin/env -S npx tsx --conditions react-server
/**
 * Queue the underlag run ("Hämta underlag") for companies whose migration
 * finished before the server started that run on its own.
 *
 * The underlag continuation's cron starts a run for a finished register job
 * only inside its window (DOCUMENT_IMPORT_SERVER_WINDOW_MS). A company whose
 * latest finished register job is older, and that keeps no run, never got
 * its files. This queues each such company the run the cron itself queues
 * (src/extensions/general/arcim-migration/lib/document-import-backfill.ts):
 * the same checks, the same summary, the same row, as the member who started
 * the job. The cron then drives the queued runs within its own limits; this
 * script drives none.
 *
 * Idempotent: a company that keeps any run, queued ones included, is skipped,
 * and the insert yields to a row someone else wrote first.
 *
 * SAFETY
 *   * The default is a DRY RUN: it reads and prints counts per provider,
 *     writes nothing.
 *   * --apply is required to write, and asks for the project ref unless --yes.
 *   * --env <file> is required and .env.local is refused: it points at
 *     production. Run against staging first.
 *
 * USAGE
 *   npx tsx --conditions react-server scripts/backfill-underlag-import-runs.ts --env .env.staging.local
 *   npx tsx --conditions react-server scripts/backfill-underlag-import-runs.ts --env .env.staging.local --apply --limit 20
 *   npx tsx --conditions react-server scripts/backfill-underlag-import-runs.ts --env .env.staging.local --apply
 *
 * The react-server condition is needed: the queueing module reaches modules
 * that import `server-only`.
 *
 * FLAGS
 *   --env <file>   dotenv file to load (NEXT_PUBLIC_SUPABASE_URL and
 *                  SUPABASE_SERVICE_ROLE_KEY). REQUIRED.
 *   --apply        queue the runs (default: dry run).
 *   --limit <n>    queue at most n runs in this pass, newest job first; run
 *                  again for the next ones.
 *   --yes          skip the confirmation prompt.
 */

import { basename, resolve } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { config } from 'dotenv'
import { createClient } from '@supabase/supabase-js'
import { backfillDocumentImportRuns } from '@/extensions/general/arcim-migration/lib/document-import-backfill'

function flagValue(name: string): string | undefined {
  const idx = process.argv.indexOf(`--${name}`)
  if (idx === -1) return undefined
  const value = process.argv[idx + 1]
  if (!value || value.startsWith('--')) {
    console.error(`--${name} requires a value`)
    process.exit(1)
  }
  return value
}

const envFile = flagValue('env')
const apply = process.argv.includes('--apply')
const skipPrompt = process.argv.includes('--yes')
const limitRaw = flagValue('limit')
const limit = limitRaw ? Number(limitRaw) : undefined

if (!envFile) {
  console.error('Refusing to run without an explicit --env <file>. Example: --env .env.staging.local')
  process.exit(1)
}
// Normalised before comparing, so './.env.local' is refused too; checked
// before config() so the production file is never read.
if (basename(resolve(envFile)).toLowerCase() === '.env.local') {
  console.error(
    'REFUSING: .env.local points at the production database. Copy the credentials into an ' +
      'explicitly named file (e.g. .env.production.backfill) so the intent is on the command line.',
  )
  process.exit(1)
}
if (limitRaw !== undefined && (!Number.isInteger(limit) || (limit as number) <= 0)) {
  console.error('--limit must be a positive integer.')
  process.exit(1)
}

config({ path: envFile })
const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
const serviceRoleKey = process.env.SUPABASE_SERVICE_ROLE_KEY
if (!supabaseUrl || !serviceRoleKey) {
  console.error(`Missing NEXT_PUBLIC_SUPABASE_URL or SUPABASE_SERVICE_ROLE_KEY in ${envFile}`)
  process.exit(1)
}

function projectRef(url: string): string {
  try {
    return new URL(url).hostname.split('.')[0] ?? url
  } catch {
    return url
  }
}

async function confirmOrExit(): Promise<void> {
  const ref = projectRef(supabaseUrl!)
  console.log('')
  console.log('='.repeat(78))
  console.log('  underlag run backfill: queue the run for migrations that finished before')
  console.log('  the server started it on its own')
  console.log('='.repeat(78))
  console.log(`  env file        : ${envFile}`)
  console.log(`  supabase project: ${ref}`)
  console.log(`  mode            : ${apply ? 'APPLY (queues runs)' : 'DRY RUN (no changes)'}`)
  console.log(`  limit           : ${limit ?? '(none)'}`)
  console.log('='.repeat(78))
  console.log('')
  if (!apply || skipPrompt) return
  const rl = createInterface({ input: process.stdin, output: process.stdout })
  const answer = await rl.question(`Type the project ref (${ref}) to proceed, anything else to abort: `)
  rl.close()
  if (answer.trim() !== ref) {
    console.error('Aborted.')
    process.exit(1)
  }
}

async function main(): Promise<void> {
  await confirmOrExit()
  const supabase = createClient(supabaseUrl!, serviceRoleKey!, {
    auth: { persistSession: false, autoRefreshToken: false },
  })

  const result = await backfillDocumentImportRuns({ supabase, apply, limit })

  const rows = Object.entries(result.providers).sort(([a], [b]) => a.localeCompare(b))
  const total = (pick: (count: (typeof rows)[number][1]) => number) =>
    rows.reduce((sum, [, count]) => sum + pick(count), 0)

  console.log(`Companies whose latest finished register job is from before ${result.finishedBefore}:`)
  console.log('')
  console.log(`  ${'provider'.padEnd(10)} ${'companies'.padStart(9)} ${(apply ? 'queued' : 'would queue').padStart(11)}  skipped`)
  for (const [provider, count] of rows) {
    const skipped = Object.entries(count.skipped)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([reason, n]) => `${reason} ${n}`)
      .join(', ')
    console.log(`  ${provider.padEnd(10)} ${String(count.companies).padStart(9)} ${String(count.queued).padStart(11)}  ${skipped || '-'}`)
  }
  console.log(`  ${'total'.padEnd(10)} ${String(total((c) => c.companies)).padStart(9)} ${String(total((c) => c.queued)).padStart(11)}`)
  console.log('')
  if (apply) {
    console.log('Queued. The underlag cron drives them from its next run; nothing else is needed.')
  } else {
    console.log('DRY RUN: nothing was written. Re-run with --apply to queue.')
  }
  if (total((c) => c.skipped.failed ?? 0) > 0) process.exitCode = 1
}

main().catch((err) => {
  console.error(err)
  process.exit(1)
})
