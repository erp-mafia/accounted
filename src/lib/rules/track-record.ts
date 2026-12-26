import type { SupabaseClient } from '@supabase/supabase-js'
import { toCounterpartyTemplateId } from '@/lib/bookkeeping/counterparty-template-format'
import { namesCounterparty, referenceFreeKey } from '@/lib/bookkeeping/counterparty-templates'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { AUTOPILOT_WINDOW, ruleEarnsAutopilot, type RuleDecision } from './autopilot-gate'

/**
 * A rule's track record: of the bank lines where the rule was the first
 * suggestion and someone then booked the line, how many were booked as the
 * rule proposed. Read from the decision receipts (suggestion_log), never from
 * the rule's own counters: occurrence_count also counts imported history and
 * the bookings that taught the rule, and corrections only the changes that
 * rewrote it.
 *
 * "As proposed" is the receipt's matches_final on the rule's suggestion: the
 * booking agrees with it, whether the suggestion was clicked or the same
 * account was booked by hand. A dismissed line is no decision about the rule.
 *
 * The counts for the rule's current version use the version the suggestion
 * recorded (evidence.template_version, from migration 20261128110000); a
 * receipt from before that has none, so the current-version counts start
 * there.
 */

/** At most this many of the newest decisions are read. */
export const TRACK_RECORD_WINDOW = 500

/** Postgres: the column does not exist (migration 20261128110000 has not run here yet). */
const UNDEFINED_COLUMN = '42703'

export interface TrackCounts {
  /** Decided bank lines where the rule was the first suggestion. */
  decided: number
  /** Of those, booked as the rule proposed. */
  as_proposed: number
}

export interface RuleTrackRecord extends TrackCounts {
  /** The rule's current version; null before versions are recorded. */
  version: number | null
  /** The same counts for the current version alone; null before versions are recorded. */
  current: TrackCounts | null
  /** True when only the newest TRACK_RECORD_WINDOW decisions were read. */
  capped: boolean
}

/** The first suggestion of one decided bank line, as suggestion_log keeps it. */
export interface TopSuggestionRow {
  top: unknown
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** The counts over rows whose first suggestion is the rule's. Pure. */
export function trackRecordFrom(
  rows: readonly TopSuggestionRow[],
  templateId: string,
  version: number | null,
  capped = false,
): RuleTrackRecord {
  const sourceId = toCounterpartyTemplateId(templateId)
  const all: TrackCounts = { decided: 0, as_proposed: 0 }
  const current: TrackCounts = { decided: 0, as_proposed: 0 }
  for (const row of rows) {
    const top = row.top
    if (!isObject(top) || top.source_id !== sourceId) continue
    const right = top.matches_final === true
    all.decided += 1
    if (right) all.as_proposed += 1
    const evidence = isObject(top.evidence) ? top.evidence : null
    if (version !== null && evidence?.template_version === version) {
      current.decided += 1
      if (right) current.as_proposed += 1
    }
  }
  return { ...all, version, current: version === null ? null : current, capped }
}

/**
 * The track record of one rule of the company. The rule's version is read on
 * its own so a database without the column still answers the counts.
 */
export async function readRuleTrackRecord(
  supabase: SupabaseClient,
  companyId: string,
  templateId: string,
): Promise<RuleTrackRecord> {
  const [versionRead, decisions] = await Promise.all([
    supabase.from('categorization_templates').select('version').eq('company_id', companyId).eq('id', templateId).maybeSingle(),
    supabase
      .from('suggestion_log')
      .select('top:suggestions->0')
      .eq('company_id', companyId)
      .eq('kind', 'bank_line')
      .neq('outcome', 'dismissed')
      .eq('suggestions->0->>source_id', toCounterpartyTemplateId(templateId))
      .order('created_at', { ascending: false })
      .limit(TRACK_RECORD_WINDOW),
  ])
  if (decisions.error) throw decisions.error
  if (versionRead.error && versionRead.error.code !== UNDEFINED_COLUMN) throw versionRead.error
  const raw = (versionRead.error ? null : (versionRead.data as { version?: unknown } | null))?.version
  const version = typeof raw === 'number' ? raw : null
  const rows = (decisions.data ?? []) as TopSuggestionRow[]
  return trackRecordFrom(rows, templateId, version, rows.length >= TRACK_RECORD_WINDOW)
}

/** One decided bank line as readRuleRecentDecisions reads it. */
export interface RecentDecisionRow {
  top: unknown
  transaction?: unknown
}

/** The bank's texts on a line, as the rule matcher reads who it names. */
export interface LineTexts {
  merchant_name?: string | null
  original_description?: string | null
  description?: string | null
}

/**
 * Who a bank line names: the key the rule matcher reads off the same text
 * (findCounterpartyTemplatesBatch), without a billing reference that changes
 * with every charge. Null when it names no one.
 */
export function lineCounterparty(line: LineTexts): string | null {
  const raw = line.merchant_name || line.original_description || line.description
  if (!raw || !namesCounterparty(raw)) return null
  return referenceFreeKey(raw) || null
}

/**
 * The rows' decisions on the rule, newest first, in the shape the autopilot
 * gate reads (lib/rules/autopilot-gate.ts). A row whose first suggestion is
 * another rule's is left out. Pure.
 */
export function ruleDecisionsFrom(rows: readonly RecentDecisionRow[], templateId: string): RuleDecision[] {
  const sourceId = toCounterpartyTemplateId(templateId)
  const out: RuleDecision[] = []
  for (const row of rows) {
    const top = row.top
    if (!isObject(top) || top.source_id !== sourceId) continue
    const evidence = isObject(top.evidence) ? top.evidence : null
    const tx = isObject(row.transaction) ? row.transaction : null
    const amount = tx ? Number(tx.amount) : NaN
    out.push({
      asProposed: top.matches_final === true,
      amount: Number.isFinite(amount) ? amount : null,
      counterparty: tx ? lineCounterparty(tx as LineTexts) : null,
      version: typeof evidence?.template_version === 'number' ? evidence.template_version : null,
    })
  }
  return out
}

/**
 * The newest decisions on one rule of the company that a person or an agent
 * made (the autopilot gate's window): bank lines decided with the rule first,
 * dismissals and the system's own decisions left out. A line the rule booked
 * on its own has no receipt (lib/rules/autopilot.ts), so the rule never
 * vouches for itself. Each with the bank line's amount and who it names.
 */
export async function readRuleRecentDecisions(
  supabase: SupabaseClient,
  companyId: string,
  templateId: string,
): Promise<RuleDecision[]> {
  const { data, error } = await supabase
    .from('suggestion_log')
    .select('top:suggestions->0, transaction:transactions(amount, merchant_name, original_description, description)')
    .eq('company_id', companyId)
    .eq('kind', 'bank_line')
    .neq('outcome', 'dismissed')
    .neq('actor_type', 'system')
    .eq('suggestions->0->>source_id', toCounterpartyTemplateId(templateId))
    .order('created_at', { ascending: false })
    .limit(AUTOPILOT_WINDOW)
  if (error) throw error
  return ruleDecisionsFrom((data ?? []) as RecentDecisionRow[], templateId)
}

/** At most this many of the company's newest decisions are read for earnedRuleIds. */
export const EARNED_RULES_WINDOW = 5000

/** What the gate needs of one decided bank line's first suggestion, without the bank line. */
export interface DecisionHeadRow {
  source_id: unknown
  matches_final: unknown
  template_version: unknown
}

/**
 * The company's newest decisions a person or an agent made on bank lines, as
 * readRuleRecentDecisions reads one rule's, for every rule in one read: which
 * rule was the first suggestion, whether the line was booked as it proposed,
 * and on which version. Newest first.
 */
export async function readDecisionHeads(supabase: SupabaseClient, companyId: string): Promise<DecisionHeadRow[]> {
  return fetchAllRows<DecisionHeadRow>(
    ({ from, to }) =>
      supabase
        .from('suggestion_log')
        .select('source_id:suggestions->0->>source_id, matches_final:suggestions->0->matches_final, template_version:suggestions->0->evidence->template_version')
        .eq('company_id', companyId)
        .eq('kind', 'bank_line')
        .neq('outcome', 'dismissed')
        .neq('actor_type', 'system')
        .order('created_at', { ascending: false })
        .order('id', { ascending: false })
        .range(from, to),
    { maxRows: EARNED_RULES_WINDOW },
  )
}

/**
 * Which of the rules have earned booking on their own, by the same gate as
 * the rule's page (ruleEarnsAutopilot). A rule whose version is unread is
 * left out, and so is one whose newest decisions may go on below a capped
 * read: the list then names one rule too few, never one its page refuses.
 * Pure.
 */
export function earnedRuleIds(
  heads: readonly DecisionHeadRow[],
  rules: ReadonlyArray<{ id: string; version?: number | null }>,
  capped = heads.length >= EARNED_RULES_WINDOW,
): string[] {
  const bySource = new Map<string, RuleDecision[]>()
  for (const head of heads) {
    if (typeof head.source_id !== 'string') continue
    const decisions = bySource.get(head.source_id) ?? []
    if (decisions.length >= AUTOPILOT_WINDOW) continue
    decisions.push({
      asProposed: head.matches_final === true,
      amount: null,
      counterparty: null,
      version: typeof head.template_version === 'number' ? head.template_version : null,
    })
    bySource.set(head.source_id, decisions)
  }
  return rules
    .filter(({ id, version }) => {
      const decisions = bySource.get(toCounterpartyTemplateId(id))
      if (!decisions || typeof version !== 'number') return false
      if (capped && decisions.length < AUTOPILOT_WINDOW) return false
      return ruleEarnsAutopilot(decisions, version).earned
    })
    .map(({ id }) => id)
}

/**
 * The rule's current version (categorization_templates.version), for the
 * gate; null before migration 20261128110000 has run. Any other failure
 * throws: an unread version must not let decisions on another version vouch.
 */
export async function readRuleVersion(supabase: SupabaseClient, companyId: string, templateId: string): Promise<number | null> {
  const { data, error } = await supabase
    .from('categorization_templates')
    .select('version')
    .eq('company_id', companyId)
    .eq('id', templateId)
    .maybeSingle()
  if (error) {
    if (error.code === UNDEFINED_COLUMN) return null
    throw error
  }
  const raw = (data as { version?: unknown } | null)?.version
  return typeof raw === 'number' ? raw : null
}
