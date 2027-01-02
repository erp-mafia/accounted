import { agentDisplayName, formatActorAttribution, type AttributionWords } from '@/lib/attribution/format-actor'
import { AGENT_ACTOR_TYPES, committedActorKind, isImportedVoucher } from '@/lib/bookkeeping/voucher-actor'
import { approvalDoorOf } from './approval-door'
import type { DecisionReceipt } from './receipts'

/**
 * "Därför bokfördes den så": a verifikat's decision receipts and commit actor,
 * read into one summary line (who booked it, how, when) and a few detail
 * rows (decision, proposal, the agent's reason, grounds, what changed,
 * checks, policy). Pure and
 * client-safe: the verifikat page and the Inkorg both render from it.
 *
 * Only what is recorded is shown. A field the receipt or the entry does not
 * carry yields a missing row, never a guessed one: no receipt means no
 * proposal or grounds row, an empty suggestion list (which a failed snapshot
 * also writes) is not "no suggestions were offered", and the model's own
 * confidence number is never shown.
 *
 * Receipts from step 2 carry rule_version, policy_version,
 * confidence_band and checks. They are optional here, so rows read before
 * that lands, and rows recorded before it, simply show fewer facts.
 */

export type BookingWhyTranslate = (key: string, values?: Record<string, string | number>) => string

/** A check a booking door ran, as step 2 records it. Any id reads; unknown ids show as recorded. */
export interface ReceiptCheckLike {
  id: string
  result: string
  detail?: string | null
}

/** The receipt fields the display reads; step-2 fields optional so both shapes fit. */
export type ReceiptLike = Pick<
  DecisionReceipt,
  'receipt_id' | 'decided_at' | 'outcome' | 'decided_by' | 'proposed_by' | 'candidates' | 'chosen' | 'booked'
> & {
  subject_kind?: DecisionReceipt['subject_kind']
  rule_version?: string | null
  policy_version?: string | null
  confidence_band?: string | null
  checks?: ReadonlyArray<ReceiptCheckLike> | null
  /** Why the agent that staged it proposed it; recorded from 2026-10-28. */
  agent_reason?: string | null
  /** Whether the person saw the review before booking (false: one click); recorded from migration 20261030131517. */
  review_shown?: boolean | null
}

/** The journal entry columns the display reads: the commit actor snapshot plus who created it. */
export interface BookingWhyEntry {
  status: string | null
  source_type: string | null
  committed_at: string | null
  committed_actor_type: string | null
  committed_actor_label: string | null
  commit_method: string | null
  /** The entry's user, the person behandlingshistoriken names for a person's commit. */
  user_id: string | null
}

export interface BookingWhyPerson {
  name: string | null
  /** True when the person reaches the company through its byrå team. */
  byra: boolean
  byra_name: string | null
}

/** At most this many other decisions are listed under "Fler beslut"; the rest are counted. */
export const MAX_OTHER_DECISIONS = 10

/** One of the other decisions on a voucher, compacted to what the list shows. */
export interface OtherDecision {
  decided_at: string
  decided_by: { actor_type: string; user_id: string | null; label: string | null }
  /** The acted-on suggestion's source; null when none was acted on. */
  source: string | null
}

/**
 * What the view reads of a voucher's decisions: the newest in full, the
 * others compacted (a samlingsverifikat carries one per bank line, up to
 * MAX_RECEIPTS_PER_SUBJECT), and how many there are in all.
 */
export interface BookingWhyDecisions {
  latest: ReceiptLike | null
  /** Newest first, the latest excluded, at most MAX_OTHER_DECISIONS. */
  others: OtherDecision[]
  /** Every decision that booked the voucher, the latest included. */
  total: number
}

/**
 * Where the booked record came from when an integration made it, e.g. an utlägg registered from
 * a receipt the Hallon fetch downloaded (expense_claims.metadata.source = 'hallon').
 */
export interface BookingWhyOrigin {
  source: string
  /** The source's own reference, e.g. the receipt number. */
  reference: string | null
  /**
   * claim: the integration registered the booked record itself (the summary names it);
   * document: only the underlag came from it (e.g. a voucher imported from Bokio with a Hallon
   * receipt), so the summary stays as it is and only the Källa row names it.
   */
  kind?: 'claim' | 'document'
}

export interface BookingWhyData {
  entry: BookingWhyEntry
  /** Null when the receipts could not be read: unknown, not "none". */
  decisions: BookingWhyDecisions | null
  people: Record<string, BookingWhyPerson>
  /**
   * The counterpart rule the latest decision's chosen suggestion came from,
   * while the rule exists. Absent or null: no rule to name.
   */
  rule?: BookingWhyRule | null
  /**
   * The other verifikat the request that committed this one committed, read
   * by the request's trace id on their audit rows. Absent or null: none
   * recorded, or not readable.
   */
  same_request?: BookingWhySameRequest | null
  /** Absent for anything not made by an integration that records itself. */
  origin?: BookingWhyOrigin | null
}

export interface BookingWhyRule {
  id: string
  /** The counterparty as the Regler page names it. */
  name: string
}

/** At most this many of the request's other verifikat are named; the rest are counted. */
export const MAX_SAME_REQUEST_VOUCHERS = 10

export interface BookingWhySameRequest {
  /** Their voucher references, at most MAX_SAME_REQUEST_VOUCHERS. */
  vouchers: string[]
  /** How many other verifikat the request committed. */
  total: number
}

/** Integrations "Därför bokades den så" names; any other source stays unnamed. */
export const BOOKING_WHY_ORIGINS = ['hallon'] as const

export interface BookingWhyOptions {
  t: BookingWhyTranslate
  formatWhen: (iso: string) => string
  /** The brand name, for what the app booked by itself. */
  appName: string
  /** The `attribution` words: an agent is named with the person it acted for (lib/attribution). */
  words: AttributionWords
}

export type EvidenceLevel = 'exact' | 'strong' | 'likely' | 'your_choice'

export type BookingWhyRowId =
  | 'decision'
  | 'origin'
  | 'proposal'
  | 'rule'
  | 'reason'
  | 'grounds'
  | 'changes'
  | 'checks'
  | 'review'
  | 'policy'
  | 'more'
  | 'same_request'

export interface BookingWhyRow {
  id: BookingWhyRowId
  label: string
  value: string
  /** A list under the value (the other decisions, one line each). */
  items?: string[]
  /** Where the value leads (the rule's page). */
  href?: string
}

export interface BookingWhyView {
  /** Null for an entry that is not booked (a draft, a cancelled draft). */
  summary: { text: string; when: string | null } | null
  rows: BookingWhyRow[]
}

// ── Who, how, when ──────────────────────────────────────────────────

/**
 * An agent is a key, a connected AI, a service account or the assistant,
 * with the person it acted for: the key's owner, the account's sponsor, who
 * chatted (the row's user id).
 */
type Who =
  | { kind: 'person'; userId: string | null }
  | { kind: 'agent'; actorType: string; label: string | null; userId: string | null }
  | { kind: 'app' }

function text(v: unknown): string | null {
  return typeof v === 'string' && v.trim() ? v.trim() : null
}

// The kind is the one reading of the actor columns (lib/bookkeeping/voucher-actor.ts);
// an entry committed before they existed reads as an API key when its commit method says so.
function whoFromActor(actorType: string | null | undefined, label: string | null | undefined, userId: string | null | undefined, commitMethod?: string | null): Who {
  switch (committedActorKind(actorType, commitMethod)) {
    case 'person':
      return { kind: 'person', userId: userId ?? null }
    case 'agent':
      return {
        kind: 'agent',
        actorType: actorType && (AGENT_ACTOR_TYPES as readonly string[]).includes(actorType) ? actorType : 'api_key',
        label: text(label),
        userId: userId ?? null,
      }
    case 'rule':
    case 'system':
      return { kind: 'app' }
  }
}

function isBooked(status: string | null): boolean {
  return status === 'posted' || status === 'reversed'
}

function isImported(entry: BookingWhyEntry): boolean {
  return isImportedVoucher(entry)
}

/**
 * A voucher's receipts (newest first, as getDecisionReceipts returns them)
 * compacted to what the view renders. Dismissals book nothing and are left out.
 */
export function compactDecisions(receipts: ReceiptLike[]): BookingWhyDecisions {
  const booked = receipts.filter((r) => r.outcome !== 'dismissed')
  const [latest = null, ...rest] = booked
  return {
    latest,
    others: rest.slice(0, MAX_OTHER_DECISIONS).map((r) => ({
      decided_at: r.decided_at,
      decided_by: { actor_type: r.decided_by.actor_type, user_id: r.decided_by.user_id, label: r.decided_by.label },
      source: r.chosen?.source ?? null,
    })),
    total: booked.length,
  }
}

function personDecided(r: ReceiptLike): boolean {
  return r.decided_by.actor_type === 'user'
}

/** The agent that staged the decision, when a non-person proposed it. */
function agentProposer(r: ReceiptLike): Who | null {
  const p = r.proposed_by
  if (!p || p.actor_type === 'user') return null
  // The operation's user is the person the agent staged it for.
  return whoFromActor(p.actor_type, p.label, p.user_id ?? null)
}

function decider(entry: BookingWhyEntry, r: ReceiptLike | null): Who {
  // A click on Godkänn in the approval view is the person's decision, made
  // in the AI client: the receipt's user is the person whose connection it is.
  if (r && approvalDoorOf(r.policy_version) === 'mcp_view') return { kind: 'person', userId: r.decided_by.user_id }
  if (r) return whoFromActor(r.decided_by.actor_type, r.decided_by.label, r.decided_by.user_id)
  return whoFromActor(entry.committed_actor_type, entry.committed_actor_label, entry.user_id, entry.commit_method)
}

/** The user ids a view of this entry names (people, and the people agents acted for), for the caller to resolve. */
export function bookingWhyUserIds(entry: BookingWhyEntry, decisions: BookingWhyDecisions | null): string[] {
  const ids = new Set<string>()
  const add = (who: Who | null) => {
    if (who && who.kind !== 'app' && who.userId) ids.add(who.userId)
  }
  const latest = decisions?.latest ?? null
  add(decider(entry, latest))
  if (latest) add(agentProposer(latest))
  for (const d of decisions?.others ?? []) add(whoFromActor(d.decided_by.actor_type, d.decided_by.label, d.decided_by.user_id))
  return [...ids]
}

function renderWho(who: Who, data: BookingWhyData, o: BookingWhyOptions): string {
  switch (who.kind) {
    case 'person': {
      const person = who.userId ? data.people[who.userId] : undefined
      const name = text(person?.name)
      if (!name) return o.t('who_person_unknown')
      if (person?.byra) {
        const byra = text(person.byra_name)
        return byra ? o.t('who_byra_named', { name, byra }) : o.t('who_byra', { name })
      }
      return name
    }
    case 'agent': {
      const personName = who.userId ? text(data.people[who.userId]?.name) : null
      return formatActorAttribution({ actorType: who.actorType, actorLabel: who.label, personName }, o.words, { inline: true })
    }
    case 'app':
      return o.appName
  }
}

type How = 'accepted' | 'changed' | 'manual' | 'approved' | 'approved_in_view' | 'approved_by_ai' | 'imported' | 'booked'

function howOf(entry: BookingWhyEntry, r: ReceiptLike | null): How {
  if (isImported(entry)) return 'imported'
  if (!r) return 'booked'
  const door = approvalDoorOf(r.policy_version)
  if (door === 'mcp_view') return 'approved_in_view'
  if (door === 'mcp_chat') return 'approved_by_ai'
  if (personDecided(r) && agentProposer(r)) return 'approved'
  if (r.outcome === 'accepted') return 'accepted'
  if (r.outcome === 'changed') return 'changed'
  // "By hand" is a person's: an API key booking without a suggestion is just booked.
  if (r.outcome === 'manual' && personDecided(r)) return 'manual'
  return 'booked'
}

function summaryText(how: How, who: Who, whoText: string, r: ReceiptLike | null, data: BookingWhyData, o: BookingWhyOptions): string {
  switch (how) {
    case 'accepted':
      // The row's one click, as the door recorded it: booked without a review.
      return o.t(r?.review_shown === false ? 'summary_accepted_one_click' : 'summary_accepted', { who: whoText })
    case 'changed':
      return o.t('summary_changed', { who: whoText })
    case 'manual':
      return o.t('summary_manual', { who: whoText })
    case 'approved':
      return o.t('summary_approved', { who: whoText, proposer: renderWho(agentProposer(r!)!, data, o) })
    case 'approved_in_view':
      return o.t('summary_approved_in_view', { who: whoText, client: clientName(r!, o) })
    case 'approved_by_ai':
      return o.t('summary_approved_by_ai', { who: whoText })
    case 'imported':
      // Who ran the import, when the entry names a person we could resolve.
      return who.kind === 'person' && who.userId && text(data.people[who.userId]?.name)
        ? o.t('summary_imported_by', { who: whoText })
        : o.t('summary_imported')
    case 'booked': {
      const origin = originName(data.origin, o)
      return origin ? o.t('summary_booked_via', { who: whoText, origin }) : o.t('summary_booked', { who: whoText })
    }
  }
}

function knownOrigin(origin: BookingWhyOrigin | null | undefined): origin is BookingWhyOrigin {
  return Boolean(origin && (BOOKING_WHY_ORIGINS as readonly string[]).includes(origin.source))
}

/** The integration that booked the record, for the summary: claim origins only. */
function originName(origin: BookingWhyOrigin | null | undefined, o: BookingWhyOptions): string | null {
  if (!knownOrigin(origin) || origin.kind === 'document') return null
  return o.t(`origin_${origin.source}`)
}

function originRow(origin: BookingWhyOrigin | null | undefined, o: BookingWhyOptions): string | null {
  if (!knownOrigin(origin)) return null
  const name = o.t(origin.kind === 'document' ? `origin_document_${origin.source}` : `origin_${origin.source}`)
  return origin.reference ? o.t('origin_with_reference', { origin: name, reference: origin.reference }) : name
}

// ── Grounds ─────────────────────────────────────────────────────────

const LIKELY_SOURCES = new Set<string>(['assistant', 'extraction', 'catalog', 'recent', 'clearing', 'precedent'])

/**
 * The grounds of a decision as an evidence level, from what the receipt
 * records, never from a confidence number:
 *   - your_choice: a person booked without a suggestion, or changed the one
 *     they started from;
 *   - strong: a rule matched (unless the recorded band says it needed a
 *     review), or the counterpart's history was settled (band 'direct');
 *   - likely: a reading or a guess (the assistant, a document reading, a
 *     catalog keyword, a template used lately, the till's record of money
 *     already booked on a clearing account, the company's own earlier
 *     booking of the counterparty), or a band of 'review';
 *   - exact: reserved for an exact match such as an OCR reference. No booking
 *     door records one as a suggestion yet, so nothing returns it today.
 * Null when the receipt cannot tell: an agent's own choice, or counterpart
 * history recorded before the band was (step 1 rows cannot tell settled from new).
 */
export function evidenceLevel(r: ReceiptLike): { level: EvidenceLevel; source: string | null } | null {
  if (r.outcome === 'manual' || r.outcome === 'changed') {
    return personDecided(r) && !agentProposer(r) ? { level: 'your_choice', source: null } : null
  }
  if (r.outcome !== 'accepted' || !r.chosen) return null
  const source = r.chosen.source
  const band = r.confidence_band
  if (LIKELY_SOURCES.has(source)) return { level: 'likely', source }
  if (source === 'rule') return { level: band === 'review' ? 'likely' : 'strong', source }
  if (source === 'counterparty_template') {
    if (band === 'direct') return { level: 'strong', source }
    if (band === 'review') return { level: 'likely', source }
    return null
  }
  return null
}

// ── Rows ────────────────────────────────────────────────────────────

const VIA_KEYS: Record<string, string> = {
  user_accept: 'via_app',
  bulk_accept: 'via_bulk',
  api_key: 'via_api',
  agent: 'via_assistant',
  migration: 'via_import',
}

const KNOWN_SOURCES = new Set<string>(['rule', 'counterparty_template', 'assistant', 'catalog', 'recent', 'extraction', 'clearing', 'precedent'])

/** InboxFields keys (inbox-classify.ts) a receipt can name as changed. */
const KNOWN_FIELDS = new Set<string>([
  'supplier_name',
  'supplier_org_number',
  'invoice_number',
  'invoice_date',
  'due_date',
  'payment_reference',
  'currency',
  'total',
  'vat_amount',
  'accounts',
])

/** The check ids step 2 records (suggestion-log/checks.ts); any other id shows as recorded. */
const KNOWN_CHECKS = new Set<string>([
  'already_booked',
  'duplicate',
  'currency',
  'reverse_charge_seller_vat',
  'counter_legs',
  'bank_line_direction',
  'chart',
  'dimension_policy',
  'invoice_match',
  'period_lock',
  'document_reuse',
  'payee_alert',
  'representation_vat_cap',
])

function upperFirst(s: string): string {
  // A line that starts with an e-mail address (a person without a name) keeps it as written.
  if (/^[^\s@·,]+@[^\s@·,]+/.test(s)) return s
  return s ? s.charAt(0).toLocaleUpperCase() + s.slice(1) : s
}

/** The name and revision of a version string: what precedes '+<program>' or ';<thresholds>'. */
function shortVersion(v: string): string {
  return v.split(/[+;]/)[0]
}

/** The AI client a click in the approval view was made in, named as the connection is everywhere else ("Claude"). */
function clientName(r: ReceiptLike, o: BookingWhyOptions): string {
  if (!text(r.decided_by.label)) return o.t('client_unknown')
  return agentDisplayName(r.decided_by.actor_type, r.decided_by.label, o.words, { inline: true })
}

function viaText(who: Who, commitMethod: string | null | undefined, o: BookingWhyOptions, how: How, r: ReceiptLike | null): string | null {
  // Which door a connected AI's approval came through, when it was recorded.
  if (how === 'approved_in_view') return o.t('via_mcp_view', { client: clientName(r!, o) })
  if (how === 'approved_by_ai') return o.t('via_mcp_chat')
  if (!commitMethod) return null
  // A connected AI commits under its minted key: say which door it came through.
  if (commitMethod === 'api_key' && who.kind === 'agent' && who.actorType === 'mcp_oauth') return o.t('via_mcp')
  const key = VIA_KEYS[commitMethod]
  return key ? o.t(key, { appName: o.appName }) : null
}

function proposalRow(r: ReceiptLike, data: BookingWhyData, o: BookingWhyOptions): string | null {
  const parts: string[] = []
  if (r.chosen && KNOWN_SOURCES.has(r.chosen.source)) {
    parts.push(o.t(`source_${r.chosen.source}`))
    const accounts = r.chosen.accounts.filter((a) => !!text(a))
    if (accounts.length > 0) parts.push(o.t('proposal_accounts', { accounts: accounts.join(', ') }))
  } else if (!r.chosen && r.candidates.length > 0) {
    parts.push(o.t('proposal_none_used', { count: r.candidates.length }))
  }
  const proposer = agentProposer(r)
  if (proposer) parts.push(o.t('proposal_from', { proposer: renderWho(proposer, data, o) }))
  const rules = text(r.rule_version)
  if (rules) parts.push(o.t('proposal_rule_version', { version: shortVersion(rules) }))
  return parts.length > 0 ? upperFirst(parts.join(' · ')) : null
}

function groundsRow(r: ReceiptLike, o: BookingWhyOptions): string | null {
  const grounds = evidenceLevel(r)
  if (!grounds) return null
  const level = o.t(`level_${grounds.level}`)
  return grounds.source && KNOWN_SOURCES.has(grounds.source) ? `${level} · ${o.t(`basis_${grounds.source}`)}` : level
}

function changesRow(r: ReceiptLike, o: BookingWhyOptions): string | null {
  const parts: string[] = []
  const fields = r.booked?.changed_fields ?? []
  for (const f of fields) parts.push(KNOWN_FIELDS.has(f) ? o.t(`field_${f}`) : f)
  if (r.outcome === 'changed' && r.chosen && r.booked) {
    const from = text(r.chosen.accounts[0])
    const to = text(r.booked.account)
    if (from && to && from !== to && r.chosen.accounts.length === 1) parts.push(o.t('changes_account', { from, to }))
    const vatFrom = text(r.chosen.vat_treatment)
    const vatTo = text(r.booked.vat_treatment)
    if (vatFrom && vatTo && vatFrom !== vatTo) parts.push(o.t('changes_vat'))
  }
  return parts.length > 0 ? upperFirst(parts.join(', ')) : null
}

function checksRow(r: ReceiptLike, o: BookingWhyOptions): string | null {
  if (!Array.isArray(r.checks) || r.checks.length === 0) return null
  const names = r.checks
    .filter((c) => !!text(c?.id))
    .map((c) => {
      const name = KNOWN_CHECKS.has(c.id) ? o.t(`check_${c.id}`) : c.id
      if (c.result === 'warn') return o.t('check_warned', { name })
      if (c.result === 'fail') return o.t('check_failed', { name })
      return name
    })
  return names.length > 0 ? names.join(', ') : null
}

function moreRow(d: BookingWhyDecisions, data: BookingWhyData, o: BookingWhyOptions): BookingWhyRow | null {
  if (d.total <= 1) return null
  const items = d.others.map((x) => {
    const who = renderWho(whoFromActor(x.decided_by.actor_type, x.decided_by.label, x.decided_by.user_id), data, o)
    const source = x.source && KNOWN_SOURCES.has(x.source) ? o.t(`source_${x.source}`) : null
    return upperFirst([o.formatWhen(x.decided_at), who, source].filter(Boolean).join(' · '))
  })
  // The latest is described above; what the list leaves out is counted.
  const rest = d.total - 1 - d.others.length
  if (rest > 0) items.push(o.t('more_rest', { count: rest }))
  return { id: 'more', label: o.t('row_more'), value: o.t('more_value', { count: d.total }), items }
}

/** What else the request that committed the verifikat committed: the vouchers named, the rest counted. */
function sameRequestRow(same: BookingWhySameRequest | null | undefined, o: BookingWhyOptions): BookingWhyRow | null {
  if (!same || same.total <= 0) return null
  const items = same.vouchers.slice(0, MAX_SAME_REQUEST_VOUCHERS)
  const rest = same.total - items.length
  if (rest > 0) items.push(o.t('more_rest', { count: rest }))
  return { id: 'same_request', label: o.t('row_same_request'), value: o.t('same_request_value', { count: same.total }), items }
}

/** Whether the review was shown, as recorded; nothing when the door did not say. */
function reviewRow(r: ReceiptLike, o: BookingWhyOptions): string | null {
  if (r.review_shown === false) return o.t('review_skipped')
  if (r.review_shown === true) return o.t('review_shown')
  return null
}

function policyRow(r: ReceiptLike, o: BookingWhyOptions): string | null {
  const band = r.confidence_band
  if (band !== 'direct' && band !== 'review') return null
  const verdict = o.t(band === 'direct' ? 'policy_direct' : 'policy_review')
  const version = text(r.policy_version)
  return version ? `${verdict} · ${shortVersion(version)}` : verdict
}

/** The summary line and the detail rows for one verifikat. */
export function bookingWhy(data: BookingWhyData, o: BookingWhyOptions): BookingWhyView {
  const { entry } = data
  if (!isBooked(entry.status)) return { summary: null, rows: [] }

  const r = data.decisions?.latest ?? null
  const who = decider(entry, r)
  const whoText = renderWho(who, data, o)
  const how = howOf(entry, r)
  const at = r?.decided_at ?? entry.committed_at
  const when = at ? o.formatWhen(at) : null

  const rows: BookingWhyRow[] = []
  const push = (id: BookingWhyRowId, value: string | null) => {
    if (value) rows.push({ id, label: o.t(`row_${id}`), value })
  }

  push('decision', upperFirst([whoText, viaText(who, r?.decided_by.commit_method ?? entry.commit_method, o, how, r), when].filter(Boolean).join(' · ')))
  push('origin', originRow(data.origin, o))
  if (r) {
    push('proposal', proposalRow(r, data, o))
    if (data.rule) rows.push({ id: 'rule', label: o.t('row_rule'), value: data.rule.name, href: `/rules/${data.rule.id}` })
    // The agent's own words, as recorded: shown as given, never paraphrased.
    push('reason', text(r.agent_reason))
    push('grounds', groundsRow(r, o))
    push('changes', changesRow(r, o))
    push('checks', checksRow(r, o))
    push('review', reviewRow(r, o))
    push('policy', policyRow(r, o))
    const more = data.decisions ? moreRow(data.decisions, data, o) : null
    if (more) rows.push(more)
  }
  const same = sameRequestRow(data.same_request, o)
  if (same) rows.push(same)

  return { summary: { text: upperFirst(summaryText(how, who, whoText, r, data, o)), when }, rows }
}
