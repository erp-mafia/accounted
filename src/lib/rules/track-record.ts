import type { SupabaseClient } from '@supabase/supabase-js'
import { toCounterpartyTemplateId } from '@/lib/bookkeeping/counterparty-template-format'
import { namesCounterparty, referenceFreeKey } from '@/lib/bookkeeping/counterparty-templates'
import { reverseChargeBoxesOf } from '@/lib/bookkeeping/proposal'
import { isReverseChargeKind, reverseChargeKindForBasisAccount, type ReverseChargeKind } from '@/lib/bookkeeping/vat-entries'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import type { LoggedSuggestion } from '@/lib/suggestion-log/classify'
import { AUTOPILOT_WINDOW, ruleEarnsAutopilot, type AutopilotEarned, type RuleDecision } from './autopilot-gate'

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
 * account was booked by hand. A reverse charge booked in another box than the
 * rule proposed (ruta 22 for a seller outside the EU, where the rule said ruta
 * 21) is not as proposed, though matches_final compares the account and the
 * VAT treatment alone (bookedAsProposed). A dismissed line is no decision
 * about the rule.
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

/** The first suggestion of one decided bank line and the lines it was booked on, as suggestion_log keeps them. */
export interface TopSuggestionRow {
  top: unknown
  lines?: unknown
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v)
}

/** The reverse-charge boxes posted lines report a basis in, read off the BAS basis accounts among them. */
function boxesBooked(lines: unknown): ReverseChargeKind[] {
  if (!Array.isArray(lines)) return []
  return lines.flatMap((line) => {
    const kind = isObject(line) && typeof line.account === 'string' ? reverseChargeKindForBasisAccount(line.account)?.kind : undefined
    return kind ? [kind] : []
  })
}

/** The reverse-charge boxes a logged suggestion books (reverseChargeBoxesOf). */
function boxesProposed(top: Record<string, unknown>): ReverseChargeKind[] {
  const { proposal, evidence } = top
  if (!isObject(proposal) || !isObject(proposal.booking)) return []
  if (typeof proposal.debit_account !== 'string' || typeof proposal.credit_account !== 'string') return []
  const remembered = isObject(evidence) ? evidence.remembered_reverse_charge_kind : null
  return reverseChargeBoxesOf({
    ...(proposal as unknown as LoggedSuggestion['proposal']),
    ...(isReverseChargeKind(remembered) ? { remembered_reverse_charge_kind: remembered } : {}),
  })
}

/**
 * Whether a line was booked as its first suggestion proposed: matches_final,
 * and the basis of a reverse charge in no other box than it proposed. Lines
 * that carry no basis account (the cost account reports the box itself, or
 * none were kept) say nothing about the box.
 */
export function bookedAsProposed(top: Record<string, unknown>, lines: unknown): boolean {
  if (top.matches_final !== true) return false
  const booked = boxesBooked(lines)
  if (booked.length === 0) return true
  const proposed = boxesProposed(top)
  return proposed.length === 0 || booked.every((kind) => proposed.includes(kind))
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
    const right = bookedAsProposed(top, row.lines)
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
      .select('top:suggestions->0, lines:final->lines')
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
export interface RecentDecisionRow extends TopSuggestionRow {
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

/** One decided line's first suggestion as the gate reads it, without the bank line. */
function decisionOf(top: Record<string, unknown>, lines: unknown): RuleDecision {
  const evidence = isObject(top.evidence) ? top.evidence : null
  return {
    asProposed: bookedAsProposed(top, lines),
    boxUnconfirmed: evidence?.reverse_charge_box_unconfirmed === true,
    amount: null,
    counterparty: null,
    version: typeof evidence?.template_version === 'number' ? evidence.template_version : null,
  }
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
    const tx = isObject(row.transaction) ? row.transaction : null
    const amount = tx ? Number(tx.amount) : NaN
    out.push({
      ...decisionOf(top, row.lines),
      amount: Number.isFinite(amount) ? amount : null,
      counterparty: tx ? lineCounterparty(tx as LineTexts) : null,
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
    .select('top:suggestions->0, lines:final->lines, transaction:transactions(amount, merchant_name, original_description, description)')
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

/** At most this many of the company's newest decisions are read for autopilotVerdicts. */
export const EARNED_RULES_WINDOW = 5000

/** What the gate needs of one decided bank line's first suggestion, without the bank line. */
export interface DecisionHeadRow {
  source_id: unknown
  matches_final: unknown
  evidence?: unknown
  proposal?: unknown
  /** The lines it was booked on. */
  lines?: unknown
}

/**
 * The company's newest decisions a person or an agent made on bank lines, as
 * readRuleRecentDecisions reads one rule's, for every rule in one read: which
 * rule was the first suggestion, what it proposed on which evidence, and the
 * lines booked. Newest first.
 */
export async function readDecisionHeads(supabase: SupabaseClient, companyId: string): Promise<DecisionHeadRow[]> {
  return fetchAllRows<DecisionHeadRow>(
    ({ from, to }) =>
      supabase
        .from('suggestion_log')
        .select('source_id:suggestions->0->>source_id, matches_final:suggestions->0->matches_final, evidence:suggestions->0->evidence, proposal:suggestions->0->proposal, lines:final->lines')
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
 * Whether each rule has earned booking on its own, by the same gate as the
 * rule's page (ruleEarnsAutopilot), by the rule's id. A rule nobody decided a
 * line on, or whose version is unread, is left out, and so is an earned one
 * whose newest decisions may go on below a capped read: the list then offers
 * one rule too few, never one its page refuses. Pure.
 */
export function autopilotVerdicts(
  heads: readonly DecisionHeadRow[],
  rules: ReadonlyArray<{ id: string; version?: number | null }>,
  capped = heads.length >= EARNED_RULES_WINDOW,
): Map<string, AutopilotEarned> {
  const bySource = new Map<string, RuleDecision[]>()
  for (const head of heads) {
    if (typeof head.source_id !== 'string') continue
    const decisions = bySource.get(head.source_id) ?? []
    if (decisions.length >= AUTOPILOT_WINDOW) continue
    decisions.push(decisionOf({ ...head }, head.lines))
    bySource.set(head.source_id, decisions)
  }
  const verdicts = new Map<string, AutopilotEarned>()
  for (const { id, version } of rules) {
    const decisions = bySource.get(toCounterpartyTemplateId(id))
    if (!decisions || typeof version !== 'number') continue
    const verdict = ruleEarnsAutopilot(decisions, version)
    if (verdict.earned && capped && decisions.length < AUTOPILOT_WINDOW) continue
    verdicts.set(id, verdict)
  }
  return verdicts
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
