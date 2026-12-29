/**
 * Measures the one inbox question (src/lib/operations/inbox-question.ts) on
 * real items before its switch is turned on for a company. Each item is
 * asked of the small model alone and of the larger model alone, and what
 * each would do is set beside what happened to the item. Reads only: nothing
 * is taken out, filed or written, apart from the model calls' own metering
 * (ai_usage_events, feature inbox_question).
 *
 * The items: the company's open inbox items, and those taken out in the last
 * 90 days, by the system or by a person. Each is asked as it arrived: a
 * person's put-back and Klar are cleared, so an item a person put back is
 * asked the question that took it out.
 *
 * Customer documents are not ours to evaluate on: the corpus is only the
 * companies named in BACKTEST_COMPANY_IDS, each our own books or covered by a
 * written agreement, as for scripts/backtest-categorize.ts. Unset, it asks
 * about nothing.
 *
 *   EVAL_ENV_FILE=<path to .env.local> BACKTEST_COMPANY_IDS=<uuid> \
 *     npx tsx --conditions react-server scripts/eval-inbox-question.ts [--limit 150] [--items <id,id>] [--yes] [--details] [--out <file>]
 *
 * --items asks only about the named items (an id, or the start of one, among
 * those --limit reads): a change to the question is tried on the few it is
 * about before anything larger is run.
 *
 * Without --yes it prints how many items it would ask about and the most
 * that could cost, and asks nothing. --details prints one line per item: its
 * id, what happened, what each model would do, and the larger model's reason.
 * --out writes everything printed to that file too.
 *
 * The models are production's, whatever the env file names: the extraction
 * tier is Haiku 5.5 and the assistant tier Sonnet 5 there, and an env file
 * from before may pin an older one. --small <model> and --large <model> ask
 * others. A call that fails is tried three times; the failures that remain
 * are counted and their reasons printed.
 */
import { writeFileSync } from 'node:fs'
import { config } from 'dotenv'
config({ path: process.env.EVAL_ENV_FILE ?? '.env.local' })

const args = process.argv.slice(2)
const flag = (name: string) => args.includes(name)
const option = (name: string) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined)
process.env.AI_EXTRACTION_MODEL = option('--small') ?? 'claude-haiku-5-5'
process.env.AI_ASSISTANT_MODEL = option('--large') ?? 'claude-sonnet-5'
const LIMIT = Number(option('--limit')) || 150
const OUT = option('--out')
const ITEMS = (option('--items') ?? '').split(',').map((s) => s.trim()).filter(Boolean)
const CONCURRENCY = 2
const TRIES = 3
const REMOVED_DAYS = 90
/** The most one item costs, both models asked, at list prices with room to spare (USD): about 9,000 tokens in each. */
const MOST_PER_ITEM_USD = 0.025
const SEK_PER_USD = 11

/** The reasons the system gives when it takes an item out. */
const SYSTEM_REASONS = ['copy_of_booked', 'copy_of_open', 'private_purchase', 'not_a_document', 'filed_in_other_company', 'not_the_companys', 'invoice_settled']

type Row = Record<string, unknown>

async function main() {
  const companies = (process.env.BACKTEST_COMPANY_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean)
  if (companies.length === 0) {
    console.log('Set BACKTEST_COMPANY_IDS to our own company, or one covered by a written agreement. Nothing asked.')
    return
  }
  const printed: string[] = []
  const say = (line: string) => {
    console.log(line)
    printed.push(line)
  }
  // Imported after dotenv, so lib/ai resolves the provider from the env file.
  const { resolveTierModel } = await import('../src/lib/ai/config')
  say(`Small model: ${resolveTierModel('extraction')}, larger model: ${resolveTierModel('assistant')}`)
  const { createServiceClientNoCookies } = await import('../src/lib/auth/api-keys')
  const { withDocumentHold } = await import('../src/lib/documents/inbox-item-state')
  const { actionFor, askInboxQuestion, questionable, readRecentQuestionItems } = await import('../src/lib/operations/inbox-question')
  type Item = Parameters<typeof actionFor>[0]
  const supabase = createServiceClientNoCookies()
  const since = new Date(Date.now() - REMOVED_DAYS * 86_400_000).toISOString()
  const asArrived = (row: Row): Item => ({ ...(withDocumentHold(row as never) as unknown as Item), sort_reason: null, handled_at: null })

  const cases: Array<{ companyId: string; item: Item; happened: string }> = []
  for (const companyId of companies) {
    for (const row of await readRecentQuestionItems(supabase, companyId, LIMIT)) {
      const placed = row.sort_reason === 'person_returned' ? 'put back by a person' : row.handled_at ? 'marked Klar' : 'open'
      cases.push({ companyId, item: { ...row, sort_reason: null, handled_at: null }, happened: placed })
    }
    const removed = await supabase
      .from('suggestion_log')
      .select('removed_item, checks, actor_type')
      .eq('company_id', companyId)
      .not('removed_item', 'is', null)
      .gte('created_at', since)
      .order('created_at', { ascending: false })
      .limit(LIMIT)
    if (removed.error) throw new Error(removed.error.message)
    for (const log of (removed.data ?? []) as Array<{ removed_item: Row; checks: Array<{ id?: string }> | null }>) {
      const reason = (log.checks ?? []).map((c) => c.id).find((id) => id && SYSTEM_REASONS.includes(id))
      cases.push({ companyId, item: asArrived(log.removed_item), happened: reason ? `taken out: ${reason}` : 'removed by a person' })
    }
  }
  // What tells the most first, when the limit cuts: what a person put back (the system was wrong), what the system took out, then the rest.
  const rank = (happened: string) => (happened === 'put back by a person' ? 0 : happened.startsWith('taken out') ? 1 : happened === 'removed by a person' ? 2 : 3)
  cases.sort((a, b) => rank(a.happened) - rank(b.happened))
  // An item taken out and put back is asked once, as what a person decided.
  const seen = new Set<string>()
  const named = (id: string) => ITEMS.length === 0 || ITEMS.some((start) => id.startsWith(start))
  const todo = cases.filter((c) => named(c.item.id) && questionable(c.item) && !seen.has(c.item.id) && seen.add(c.item.id)).slice(0, LIMIT * companies.length)
  const missing = ITEMS.filter((start) => !todo.some((c) => c.item.id.startsWith(start)))
  if (missing.length > 0) say(`Not found among the items read, or not open: ${missing.join(', ')}`)

  const mostSek = Math.ceil(todo.length * MOST_PER_ITEM_USD * SEK_PER_USD)
  const tally = new Map<string, number>()
  for (const c of todo) tally.set(c.happened, (tally.get(c.happened) ?? 0) + 1)
  say(`${todo.length} items to ask about, both models each: at most about ${mostSek} kr.`)
  say([...tally.entries()].map(([happened, n]) => `  ${happened}: ${n}`).join('\n'))
  if (!flag('--yes')) {
    say('Run again with --yes to ask.')
    if (OUT) writeFileSync(OUT, printed.join('\n') + '\n')
    return
  }

  // A call that fails is tried again; what still fails is counted with its reason, never hidden.
  const failures: string[] = []
  const asked = async (companyId: string, item: Item, tier: 'extraction' | 'assistant') => {
    for (let attempt = 1; ; attempt++) {
      let failed: string | null = null
      const log = { warn: (message: string, meta?: unknown) => void (failed = `${message}: ${(meta as { reason?: string } | undefined)?.reason ?? ''}`) }
      const answer = await askInboxQuestion(supabase, companyId, item, log, [tier])
      if (answer || failed === null) return answer
      if (attempt === TRIES) {
        failures.push(`${tier}: ${failed}`)
        return null
      }
      await new Promise((resolve) => setTimeout(resolve, 3000 * attempt))
    }
  }
  const label = (item: Item, answer: Awaited<ReturnType<typeof askInboxQuestion>>): string => {
    if (!answer) return 'no answer'
    const action = actionFor(item, answer)
    if (!action) return answer.sure ? 'stays' : `stays (unsure: ${answer.belongs})`
    if (action.kind === 'copy') return action.booked ? 'copy of booked' : 'copy of open'
    if (action.kind === 'take_out') return action.because.detail ? `${action.because.id}: ${action.because.detail}` : action.because.id
    return action.kind
  }
  const results: Array<{ id: string; happened: string; small: string; large: string; done: string; escalated: boolean; why: string | null }> = []
  let next = 0
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < todo.length) {
        const { companyId, item, happened } = todo[next++]
        const [small, large] = await Promise.all([asked(companyId, item, 'extraction'), asked(companyId, item, 'assistant')])
        // What production does: the small model's sure "the company's own, and new" is final, anything else is the larger model's.
        const keeps = !!small && small.belongs === 'receiving' && !small.sameAs && small.sure
        const done = keeps ? small : large
        results.push({ id: item.id, happened, small: label(item, small), large: label(item, large), done: label(item, done), escalated: !keeps, why: done?.why ?? null })
        if (results.length % 25 === 0) console.log(`  ${results.length} of ${todo.length}`)
      }
    }),
  )

  const groups = new Map<string, typeof results>()
  for (const r of results) groups.set(r.happened, [...(groups.get(r.happened) ?? []), r])
  say('\nWhat happened  |  n  |  larger model asked  |  what the question would do')
  for (const [happened, rows] of [...groups.entries()].sort((a, b) => b[1].length - a[1].length)) {
    const counts = new Map<string, number>()
    for (const r of rows) counts.set(r.done, (counts.get(r.done) ?? 0) + 1)
    const would = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([what, n]) => `${what} ${n}`).join(', ')
    say(`${happened}  |  ${rows.length}  |  ${rows.filter((r) => r.escalated).length}  |  ${would}`)
  }
  const escalated = results.filter((r) => r.escalated).length
  say(`\nThe larger model is asked about ${escalated} of ${results.length} items.`)
  const both = results.filter((r) => r.small === r.large).length
  say(`\nSmall and large model agree on ${both} of ${results.length} items.`)
  if (failures.length > 0) {
    const reasons = new Map<string, number>()
    for (const f of failures) reasons.set(f.slice(0, 200), (reasons.get(f.slice(0, 200)) ?? 0) + 1)
    say(`${failures.length} model calls failed after ${TRIES} tries:`)
    for (const [reason, n] of [...reasons.entries()].sort((a, b) => b[1] - a[1]).slice(0, 5)) say(`  ${n} x ${reason}`)
  }

  if (flag('--details')) {
    say('\nid\twhat happened\tsmall\tlarge\twhat the question would do\twhy')
    for (const r of results) say([r.id, r.happened, r.small, r.large, r.done, r.why ?? ''].join('\t'))
  }
  if (OUT) writeFileSync(OUT, printed.join('\n') + '\n')
}

main().then(
  () => process.exit(0),
  (err) => {
    console.error(err)
    process.exit(1)
  },
)
