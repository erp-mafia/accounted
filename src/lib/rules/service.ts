import type { SupabaseClient } from '@supabase/supabase-js'
import type { CategorizationTemplate } from '@/types'
import { deleteAutoLearnedRowsOfRule } from '@/lib/bookkeeping/mapping-engine'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { amountLimitOf, type AutopilotAmountLimit } from './autopilot-gate'
import { aliasPatterns, bookedByRule, postgrestFilterValue, type RuleMode, type RuleRow } from './model'
import { stockholmYearMonth } from '@/lib/dates/iso'
import { isMissingColumnError } from '@/lib/pending-operations/agent-reason'

/**
 * Regler data access (UI v2 PR 5). The rows are categorization_templates;
 * this keeps the column list and the match query in one place so the list
 * route, the detail route and the MCP surface read the same thing.
 */

export interface RuleMatch {
  id: string
  date: string
  description: string
  amount: number
  currency: string
  journal_entry_id: string | null
  /** The rule booked it on its own (lib/rules/autopilot.ts); false when unknown. */
  booked_by_rule?: boolean
}

/** Postgres: the column does not exist (the ladder migration has not run here yet). */
const UNDEFINED_COLUMN = '42703'

/**
 * Before migration 20260907120000 the table has is_active but no mode,
 * corrections or paused_at. Read the same rows through the old columns so
 * the page works on a database the migration has not reached: active means
 * propose, inactive means paused, nothing has been corrected yet.
 */
function fromLegacyRow(row: Record<string, unknown>): RuleRow {
  const { is_active, ...rest } = row
  return {
    ...rest,
    mode: is_active === false ? 'paused' : 'propose',
    corrections: 0,
    paused_at: null,
    always_review: false,
  } as unknown as RuleRow
}

/**
 * Before migration 20261030131517 the table has no always_review (the code
 * is live a few minutes before it runs): no rule asks on its own yet.
 */
function withoutAlwaysReview(row: Record<string, unknown>): RuleRow {
  return { ...row, always_review: false } as unknown as RuleRow
}

/**
 * Every rule of the company, paged: one company holds more than PostgREST's
 * 1,000-row page, and the list ended at an arbitrary 1,000. id breaks the
 * occurrence_count/updated_at ties so the pages never overlap or skip.
 */
export async function listRules(supabase: SupabaseClient, companyId: string): Promise<RuleRow[]> {
  try {
    return await fetchAllRows<RuleRow>(({ from, to }) =>
      supabase
        .from('categorization_templates')
        .select('id, counterparty_name, counterparty_aliases, debit_account, credit_account, vat_treatment, vat_account, reverse_charge_kind, category, occurrence_count, corrections, confidence, last_seen_date, source, mode, paused_at, always_review, auto_amount_limit, created_at, updated_at, version')
        .eq('company_id', companyId)
        .order('occurrence_count', { ascending: false })
        .order('updated_at', { ascending: false })
        .order('id')
        .range(from, to),
    )
  } catch (error) {
    if ((error as { code?: string }).code !== UNDEFINED_COLUMN) throw error
    return listRulesWithoutBox(supabase, companyId)
  }
}

/**
 * Before migration 20261216161000 the table has no reverse_charge_kind, and
 * before 20261229194000 no auto_amount_limit: no rule remembers a box or has
 * a limit of its own yet.
 */
async function listRulesWithoutBox(supabase: SupabaseClient, companyId: string): Promise<RuleRow[]> {
  try {
    return await fetchAllRows<RuleRow>(({ from, to }) =>
      supabase
        .from('categorization_templates')
        .select('id, counterparty_name, counterparty_aliases, debit_account, credit_account, vat_treatment, vat_account, category, occurrence_count, corrections, confidence, last_seen_date, source, mode, paused_at, always_review, created_at, updated_at')
        .eq('company_id', companyId)
        .order('occurrence_count', { ascending: false })
        .order('updated_at', { ascending: false })
        .order('id')
        .range(from, to),
    )
  } catch (error) {
    if ((error as { code?: string }).code !== UNDEFINED_COLUMN) throw error
  }
  try {
    const ladder = await fetchAllRows<Record<string, unknown>>(({ from, to }) =>
      supabase
        .from('categorization_templates')
        .select('id, counterparty_name, counterparty_aliases, debit_account, credit_account, vat_treatment, vat_account, category, occurrence_count, corrections, confidence, last_seen_date, source, mode, paused_at, created_at, updated_at')
        .eq('company_id', companyId)
        .order('occurrence_count', { ascending: false })
        .order('updated_at', { ascending: false })
        .order('id')
        .range(from, to),
    )
    return ladder.map(withoutAlwaysReview)
  } catch (error) {
    if ((error as { code?: string }).code !== UNDEFINED_COLUMN) throw error
    const legacy = await fetchAllRows<Record<string, unknown>>(({ from, to }) =>
      supabase
        .from('categorization_templates')
        .select('id, counterparty_name, counterparty_aliases, debit_account, credit_account, vat_treatment, vat_account, category, occurrence_count, confidence, last_seen_date, source, is_active, created_at, updated_at')
        .eq('company_id', companyId)
        .order('occurrence_count', { ascending: false })
        .order('updated_at', { ascending: false })
        .order('id')
        .range(from, to),
    )
    return legacy.map(fromLegacyRow)
  }
}

export async function getRule(supabase: SupabaseClient, companyId: string, id: string): Promise<RuleRow | null> {
  const { data, error } = await supabase
    .from('categorization_templates')
    .select('id, counterparty_name, counterparty_aliases, debit_account, credit_account, vat_treatment, vat_account, reverse_charge_kind, category, occurrence_count, corrections, confidence, last_seen_date, source, mode, paused_at, always_review, auto_amount_limit, created_at, updated_at')
    .eq('company_id', companyId)
    .eq('id', id)
    .maybeSingle()
  if (error && error.code === UNDEFINED_COLUMN) return getRuleWithoutBox(supabase, companyId, id)
  if (error) throw error
  return (data as unknown as RuleRow) ?? null
}

async function getRuleWithoutBox(supabase: SupabaseClient, companyId: string, id: string): Promise<RuleRow | null> {
  const { data, error } = await supabase
    .from('categorization_templates')
    .select('id, counterparty_name, counterparty_aliases, debit_account, credit_account, vat_treatment, vat_account, category, occurrence_count, corrections, confidence, last_seen_date, source, mode, paused_at, always_review, created_at, updated_at')
    .eq('company_id', companyId)
    .eq('id', id)
    .maybeSingle()
  if (error && error.code === UNDEFINED_COLUMN) {
    const ladder = await supabase
      .from('categorization_templates')
      .select('id, counterparty_name, counterparty_aliases, debit_account, credit_account, vat_treatment, vat_account, category, occurrence_count, corrections, confidence, last_seen_date, source, mode, paused_at, created_at, updated_at')
      .eq('company_id', companyId)
      .eq('id', id)
      .maybeSingle()
    if (!ladder.error) return ladder.data ? withoutAlwaysReview(ladder.data as Record<string, unknown>) : null
    if (ladder.error.code !== UNDEFINED_COLUMN) throw ladder.error
    const legacy = await supabase
      .from('categorization_templates')
      .select('id, counterparty_name, counterparty_aliases, debit_account, credit_account, vat_treatment, vat_account, category, occurrence_count, confidence, last_seen_date, source, is_active, created_at, updated_at')
      .eq('company_id', companyId)
      .eq('id', id)
      .maybeSingle()
    if (legacy.error) throw legacy.error
    return legacy.data ? fromLegacyRow(legacy.data as Record<string, unknown>) : null
  }
  if (error) throw error
  return (data as unknown as RuleRow) ?? null
}

/**
 * Booked transactions this year whose bank text matches the rule's
 * counterparty or one of its aliases. An approximation of "träffar i år":
 * bookings do not carry the template id, so the description is the link.
 */
export async function listRuleMatches(
  supabase: SupabaseClient,
  companyId: string,
  rule: RuleRow,
  now = new Date(),
  limit = 20,
): Promise<RuleMatch[]> {
  const patterns = aliasPatterns(rule)
  if (patterns.length === 0) return []
  const yearStart = `${stockholmYearMonth(now).year}-01-01`
  const orFilter = patterns.map((p) => `description.ilike.${postgrestFilterValue(`%${p}%`)}`).join(',')
  const { data, error } = await supabase
    .from('transactions')
    .select('id, date, description, amount, currency, journal_entry_id')
    .eq('company_id', companyId)
    .eq('is_business', true)
    .gte('date', yearStart)
    .or(orFilter)
    .order('date', { ascending: false })
    .limit(limit)
  if (error) throw error
  const matches = (data ?? []) as RuleMatch[]
  // Which of them the rule booked itself: the verifikat's committing actor.
  // Unreadable, none is marked; the list itself stands.
  const entryIds = [...new Set(matches.map((m) => m.journal_entry_id).filter((e): e is string => !!e))]
  if (entryIds.length === 0) return matches
  const { data: entries, error: entriesError } = await supabase
    .from('journal_entries')
    .select('id, committed_actor_type, committed_actor_label')
    .eq('company_id', companyId)
    .in('id', entryIds)
  if (entriesError) return matches
  const byRule = new Set(
    ((entries ?? []) as Array<{ id: string; committed_actor_type: string | null; committed_actor_label: string | null }>)
      .filter(bookedByRule)
      .map((e) => e.id),
  )
  return matches.map((m) => (m.journal_entry_id && byRule.has(m.journal_entry_id) ? { ...m, booked_by_rule: true } : m))
}

/**
 * Why a rule was paused, as the person wrote it; null when it is not
 * paused or was paused without one. Before migration 20261130150000 the
 * column is not there, and a rule reads as paused without one.
 */
export async function readPausedReason(supabase: SupabaseClient, companyId: string, id: string): Promise<string | null> {
  const { data, error } = await supabase
    .from('categorization_templates')
    .select('paused_reason')
    .eq('company_id', companyId)
    .eq('id', id)
    .maybeSingle()
  if (error) {
    if (isMissingColumnError(error)) return null
    throw error
  }
  const reason = (data as { paused_reason?: unknown } | null)?.paused_reason
  return typeof reason === 'string' && reason.trim() !== '' ? reason : null
}

/**
 * How far from its earlier amounts the rule may book on its own
 * (autopilot-gate.ts). Before migration 20261229194000 the column is not
 * there, and every rule has the default.
 */
export async function readRuleAmountLimit(supabase: SupabaseClient, companyId: string, id: string): Promise<AutopilotAmountLimit> {
  const { data, error } = await supabase
    .from('categorization_templates')
    .select('auto_amount_limit')
    .eq('company_id', companyId)
    .eq('id', id)
    .maybeSingle()
  if (error && !isMissingColumnError(error)) throw error
  return amountLimitOf(data as { auto_amount_limit?: number | null } | null)
}

/**
 * What a person may change on a rule: its ladder position, why it is paused,
 * whether it always asks, and how far from its earlier amounts it may book on
 * its own.
 */
export interface RuleChange {
  mode?: RuleMode
  /** Why the rule is paused; written with mode 'paused' only (the table clears it on any other mode). */
  paused_reason?: string
  always_review?: boolean
  auto_amount_limit?: AutopilotAmountLimit
}

/**
 * Change a rule. The BEFORE trigger on the table keeps is_active in step
 * with mode, so the booking engine sees the change immediately, and clears
 * paused_reason when the mode leaves paused; the audit trigger logs them
 * (always_review is a rule change in the behandlingshistorik, not a learning
 * column). Before migration 20261130150000 a pause is written without its
 * reason: the pause is what changes the bookings.
 */
export async function updateRule(
  supabase: SupabaseClient,
  companyId: string,
  id: string,
  change: RuleChange,
): Promise<RuleRow | null> {
  const write = (values: Record<string, unknown>) =>
    supabase
      .from('categorization_templates')
      .update(values)
      .eq('company_id', companyId)
      .eq('id', id)
      .select('id, counterparty_name, counterparty_aliases, debit_account, credit_account, vat_treatment, vat_account, category, occurrence_count, corrections, confidence, last_seen_date, source, mode, paused_at, always_review, created_at, updated_at')
      .maybeSingle()
  // A key left undefined is not sent (the body is JSON), so only what changed is written.
  const values = { mode: change.mode, always_review: change.always_review, auto_amount_limit: change.auto_amount_limit }
  const first = await write({ ...values, paused_reason: change.paused_reason })
  const result =
    first.error && change.paused_reason !== undefined && isMissingColumnError(first.error) ? await write(values) : first
  if (result.error) throw result.error
  return (result.data as unknown as RuleRow) ?? null
}

/**
 * Delete a rule for good; false when the company has no such rule. Nothing
 * booked depends on the row: a verifikat never carries it, the counterparty
 * graph drops its link (ON DELETE SET NULL), and the table's audit trigger
 * keeps the whole rule, when and by whom in audit_log. A paused rule also
 * silences what the counterparty's history would propose, so deleting one can
 * bring those proposals back: the confirm says so.
 *
 * The auto-learned mapping rows its bookings wrote go with it, and go first:
 * if the rule's own delete then fails, the rule still stands with its pause
 * and its review, and a second press finishes. The other way round the rows
 * would be left proposing its accounts with nothing to pause.
 */
export async function deleteRule(supabase: SupabaseClient, companyId: string, id: string): Promise<boolean> {
  const { data: rule, error: readError } = await supabase
    .from('categorization_templates')
    .select('counterparty_name, counterparty_aliases, debit_account, credit_account')
    .eq('company_id', companyId)
    .eq('id', id)
    .maybeSingle()
  if (readError) throw readError
  if (!rule) return false
  await deleteAutoLearnedRowsOfRule(supabase, companyId, rule)

  const { data, error } = await supabase
    .from('categorization_templates')
    .delete()
    .eq('company_id', companyId)
    .eq('id', id)
    .select('id')
    .maybeSingle()
  if (error) throw error
  return data !== null
}

/**
 * Stored names are lowercase, single-spaced keys (the matcher compares them
 * against normalized bank descriptions). A typed name gets the same shape;
 * display re-capitalizes through formatCounterpartyName().
 */
export function counterpartyTemplateKey(input: string): string {
  return input.toLowerCase().replace(/\s+/g, ' ').trim()
}

/**
 * Why a rename was refused: the name is shorter than two characters, the
 * template is not an active one of the company, or another template, active
 * or paused, already has the name.
 */
export type RenameRefusal = 'NAME_TOO_SHORT' | 'NOT_FOUND' | 'NAME_TAKEN'

export type RenameOutcome =
  | { ok: true; template: CategorizationTemplate; changed: boolean; previousName: string }
  | { ok: false; reason: RenameRefusal }

/**
 * Rename an active counterparty template (a rule), for the settings panel and
 * the agent's gnubok_rename_counterparty_template alike. The old name is kept
 * as an alias so both the matcher (alias tier) and the learn path
 * (findTemplateByKey) keep landing on this row for the merchant it was
 * learned from. A dry run reads and refuses as the rename would, and answers
 * the template as it would be, without writing. A failed read or write throws
 * the database error.
 */
export async function renameCounterpartyTemplate(
  supabase: SupabaseClient,
  companyId: string,
  id: string,
  name: string,
  { dryRun = false }: { dryRun?: boolean } = {},
): Promise<RenameOutcome> {
  const newName = counterpartyTemplateKey(name)
  if (newName.length < 2) return { ok: false, reason: 'NAME_TOO_SHORT' }

  const { data: existing, error: fetchError } = await supabase
    .from('categorization_templates')
    .select('*')
    .eq('id', id)
    .eq('company_id', companyId)
    .eq('is_active', true)
    .maybeSingle()
  if (fetchError) throw fetchError
  if (!existing) return { ok: false, reason: 'NOT_FOUND' }
  const current = existing as CategorizationTemplate
  const previousName = current.counterparty_name
  if (previousName === newName) return { ok: true, template: current, changed: false, previousName }

  // (company_id, counterparty_name) is UNIQUE and a paused rule holds its
  // name too. It is listed in Regler, where a person resumes or deletes it
  // (deleteRule), so a rename never removes it on the side.
  const { data: twin, error: twinError } = await supabase
    .from('categorization_templates')
    .select('id')
    .eq('company_id', companyId)
    .eq('counterparty_name', newName)
    .neq('id', id)
    .maybeSingle()
  if (twinError) throw twinError
  if (twin) return { ok: false, reason: 'NAME_TAKEN' }

  const aliases = [...(current.counterparty_aliases || [])]
  if (!aliases.includes(current.counterparty_name)) aliases.push(current.counterparty_name)

  if (dryRun) {
    return {
      ok: true,
      template: { ...current, counterparty_name: newName, counterparty_aliases: aliases },
      changed: true,
      previousName,
    }
  }

  const { data: updated, error: updateError } = await supabase
    .from('categorization_templates')
    .update({ counterparty_name: newName, counterparty_aliases: aliases })
    .eq('id', id)
    .eq('company_id', companyId)
    .select('*')
    .single()
  if (updateError) {
    // Lost the race against another rename or the learn path: the unique
    // (company_id, counterparty_name) index rejected the new name.
    if ((updateError as { code?: string }).code === '23505') return { ok: false, reason: 'NAME_TAKEN' }
    throw updateError
  }
  return { ok: true, template: updated as CategorizationTemplate, changed: true, previousName }
}
