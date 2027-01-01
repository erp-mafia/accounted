/**
 * What a user can do to a räkenskapsår's årsredovisning before it is filed:
 * edit the narrative texts, answer the compliance profile, freeze a version
 * (a draft snapshot or the version that gets signed), and keep the signer
 * roster (add, record a signature or a decline, remove an unbound slot).
 * One implementation behind the dashboard routes under
 * /api/bookkeeping/fiscal-periods/[id]/arsredovisning/** and the operations
 * in lib/operations/arsredovisning.ts, so every door applies the same rules:
 *
 *   - the period must belong to the company (service-role doors skip RLS);
 *   - the narrative is document text (ÅRL 6 kap.), not räkenskapsinformation,
 *     so it stays editable after the period is closed, and freezes only once
 *     a Bolagsverket submission for the period is registrerad; a save clears
 *     the narrative confirmation;
 *   - a version is only created from a complete, import-free read of the
 *     books (withSIEPeriodRead) whose statements tie; finalize also needs
 *     every signing-stage check green, and runs through the service-role RPC
 *     that binds the signer roster to the version. A caller may pin the
 *     content hash it reviewed (expected_content_hash): the MCP stage pins
 *     the hash its preview showed, so an approval never freezes content the
 *     approver did not see;
 *   - one signer roster, shown and bound: the roster is the unbound pending
 *     slots when there are any, otherwise the slots of the version locked
 *     last, and that list is what the next lock binds. The first change after
 *     a lock starts from the locked roster (the database copies it into
 *     unbound slots, migration 20261208205500), a person is on it once per
 *     role and name, and removing a signer a version has bound takes them
 *     off the copy, never off the version;
 *   - signatures are data records (who signed the paper original or the
 *     e-signature, where the evidence is kept), never BankID: a signature
 *     only on a slot a ready_for_signature version has bound, dated between
 *     its finalization and today, and transitions only from pending.
 *
 * Filing with Bolagsverket (BankID-signed fastställelseintyg) is not here.
 *
 * A dry run reads, checks and answers a preview; it writes nothing (no
 * upsert, no RPC that writes, no SIE read lease). It is also the MCP staging
 * preview.
 */
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { createServiceClient } from '@/lib/supabase/server'
import { withSIEPeriodRead } from '@/lib/import/sie-period-read'
import { buildCanonicalAnnualReport } from './model'
import { cancelSigningForSupersededVersions, slotCoveredByBankIdSigning } from './bankid-signing'
import { getAnnualReportCapabilities } from './capabilities'
import { getAnnualReportProfile, upsertAnnualReportProfile } from './profile-service'
import { complianceChangeRows, narrativeChangeRows } from './change-preview'
import { getNarrative, saveMergedNarrative, upsertNarrative, type NarrativeOverrides, type NarrativeRow } from './narrative-service'
import { isFixedAssetRevaluationRow, isK2KoncessionerSplitRow, K2_FIXED_ASSET_NOTE_POSTS, mergeFixedAssetNoteRows, type FixedAssetNoteRowsPatch } from './k2-fixed-asset-note'
import {
  mergePreviousYearEquityMovements,
  statedEquityRowsSum,
  statedEquityRowsTie,
  type PreviousYearEquityMovementsPatch,
  type StatedEquityPost,
} from './balance-file-equity'
import { EQUITY_POST_LABELS } from './equity-specification'
import { normalizeNoteOverrides } from './note-overrides'
import { mergeComparisonFigures, type ComparisonFiguresPatch } from './comparison-figures'
import { overviewYearsRefusal } from './flerarsoversikt-years'
import { mergeStatedOverviewYears, normalizeStatedOverviewYears, type StatedOverviewYearsPatch } from './stated-overview-year'
import { normalizeDisclosureAnswers } from './disclosures'
import { equityMovementLabel, k3MatrixRefuses, type EquityMovementKind } from './equity-kinds'
import {
  annualReportContentHash,
  createAnnualReportVersion,
  hasStatementIntegrityErrors,
} from './version-service'
import {
  createSignatureRequest,
  listSignatureRequests,
  markSignatureSigned,
  removeSignerFromRoster,
  sameSigner,
  slotsOnRoster,
  type SignatureRequest,
} from './signature-service'
import type { AnnualReportVersionSummary, CanonicalAnnualReport } from './compliance-types'
import type {
  ComplianceUpdateInput,
  NarrativeUpdateInput,
  SignatoryCreateInput,
  SignatureTransitionInput,
  VersionCreateInput,
} from './workflow-schemas'
import { isAuditorRole } from './workflow-schemas'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { formatCurrency } from '@/lib/utils'
import { getFiscalPeriodFramework } from '@/lib/company/accounting-framework'
import { laterLockedAnnualReportVersion } from '@/lib/signing/subjects'

type Failure = Extract<OperationOutcome<never>, { ok: false }>

const PERIOD_NOT_FOUND: Failure = { ok: false, code: 'PERIOD_NOT_FOUND' }

function failed(error: unknown): Failure {
  // The report builder throws 'Fiscal period not found' for a missing or
  // foreign period (it applies the same company_id filter).
  const message = error instanceof Error ? error.message : ''
  if (/fiscal period not found/i.test(message)) return PERIOD_NOT_FOUND
  return { ok: false, code: 'UNKNOWN_ERROR', error }
}

/** The räkenskapsår of the company with this id, or null. */
async function companyPeriod(
  ctx: OperationContext,
  fiscalPeriodId: string,
): Promise<{ name: string; period_start: string; period_end: string } | null> {
  const { data, error } = await ctx.supabase
    .from('fiscal_periods')
    .select('name, period_start, period_end')
    .eq('id', fiscalPeriodId)
    .eq('company_id', ctx.companyId)
    .maybeSingle()
  if (error) throw new Error(`Failed to load fiscal period: ${error.message}`)
  return data
}

// ─────────────────────────────────────────────────────────────────
// Narrative
// ─────────────────────────────────────────────────────────────────

/**
 * The K3 disclosure answers and the equity classifications are keyed maps
 * that several doors edit one entry at a time (an agent answers one
 * question): only the keys sent change, a null removes one, the rest stay.
 */
function mergeKeyed<T>(
  stored: Record<string, T> | null | undefined,
  sent: Record<string, T | null> | undefined,
): Record<string, T> | undefined {
  if (sent === undefined) return undefined
  const merged: Record<string, T> = { ...(stored ?? {}) }
  for (const [key, value] of Object.entries(sent)) {
    if (value === null || value === undefined) delete merged[key]
    else merged[key] = value
  }
  return merged
}

/**
 * The answers with fields of some changed (disclosure_answer_fields): each
 * field sent replaces that field of the answer, null clears it, the others
 * stay. The answer is then read as every stored answer is read
 * (normalizeDisclosureAnswers), and removed when nothing is left of it.
 */
function withAnswerFields(
  answers: Record<string, unknown>,
  fields: NonNullable<NarrativeUpdateInput['disclosure_answer_fields']>,
): Record<string, unknown> {
  const merged: Record<string, unknown> = { ...answers }
  for (const [id, sent] of Object.entries(fields)) {
    const current = merged[id]
    const next: Record<string, unknown> = current && typeof current === 'object' ? { ...current } : {}
    for (const [field, value] of Object.entries(sent ?? {})) {
      if (value === null || value === undefined) delete next[field]
      else next[field] = value
    }
    const answer = normalizeDisclosureAnswers({ [id]: next })[id]
    if (answer) merged[id] = answer
    else delete merged[id]
  }
  return merged
}

/** What a save writes: the fields it sends, its keyed fields merged into the stored ones. */
function withMergedKeyedFields(stored: NarrativeRow | null, input: NarrativeUpdateInput): Partial<NarrativeOverrides> {
  const {
    note_overrides,
    disclosure_answers,
    disclosure_answer_fields,
    equity_movement_overrides,
    fixed_asset_note_rows,
    previous_year_equity_movements,
    comparison_figures,
    flerarsoversikt_years,
    ...rest
  } = input
  const out: Partial<NarrativeOverrides> = { ...(rest as Partial<NarrativeOverrides>) }
  // Note by note: a text sent replaces that note's text; null or a blank one removes it.
  if (note_overrides !== undefined) {
    out.note_overrides = normalizeNoteOverrides({ ...stored?.note_overrides, ...note_overrides })
  }
  // Whole answers first (the one-page view, v1, MCP), then the fields the nine steps change.
  const storedAnswers = stored?.disclosure_answers as Record<string, unknown> | undefined
  const wholeAnswers = mergeKeyed(storedAnswers, disclosure_answers as Record<string, unknown> | undefined)
  const answers =
    disclosure_answer_fields === undefined
      ? wholeAnswers
      : withAnswerFields(wholeAnswers ?? storedAnswers ?? {}, disclosure_answer_fields)
  if (answers !== undefined) out.disclosure_answers = answers as NarrativeOverrides['disclosure_answers']
  const overrides = mergeKeyed(
    stored?.equity_movement_overrides as Record<string, unknown> | undefined,
    equity_movement_overrides as Record<string, unknown> | undefined,
  )
  if (overrides !== undefined) out.equity_movement_overrides = overrides as NarrativeOverrides['equity_movement_overrides']
  // Row by row: a row sent replaces that row; null removes a row, a post or everything.
  if (fixed_asset_note_rows !== undefined) {
    out.fixed_asset_note_rows = mergeFixedAssetNoteRows(
      stored?.fixed_asset_note_rows,
      fixed_asset_note_rows as FixedAssetNoteRowsPatch,
    )
  }
  if (previous_year_equity_movements !== undefined) {
    out.previous_year_equity_movements = mergePreviousYearEquityMovements(
      stored?.previous_year_equity_movements,
      previous_year_equity_movements as PreviousYearEquityMovementsPatch,
    )
  }
  // Post by post: a post sent replaces that post; null removes a post or all of them.
  if (comparison_figures !== undefined) {
    out.comparison_figures = mergeComparisonFigures(stored?.comparison_figures, comparison_figures as ComparisonFiguresPatch)
  }
  // Year by year: a year sent replaces that year; null removes a year or all of them.
  if (flerarsoversikt_years !== undefined) {
    out.flerarsoversikt_years = mergeStatedOverviewYears(stored?.flerarsoversikt_years, flerarsoversikt_years)
  }
  return out
}

/**
 * Save a narrative update. A save of a keyed field merges into the stored
 * one, so it goes through saveMergedNarrative, which writes the merge only on
 * the row it was made from: two overlapping saves (two tabs, or an agent and
 * a person) cannot drop each other's keys. A save without one reads nothing
 * and writes only the fields it sends. Null when the merge never landed.
 */
function saveNarrative(
  ctx: OperationContext,
  fiscalPeriodId: string,
  input: NarrativeUpdateInput,
): Promise<NarrativeRow | null> {
  const { supabase, companyId, userId } = ctx
  if (
    input.note_overrides === undefined
    && input.disclosure_answers === undefined
    && input.disclosure_answer_fields === undefined
    && input.equity_movement_overrides === undefined
    && input.fixed_asset_note_rows === undefined
    && input.previous_year_equity_movements === undefined
    && input.comparison_figures === undefined
    && input.flerarsoversikt_years === undefined
  ) {
    return upsertNarrative(supabase, companyId, userId, fiscalPeriodId, withMergedKeyedFields(null, input))
  }
  return saveMergedNarrative(supabase, companyId, userId, fiscalPeriodId, (stored) => withMergedKeyedFields(stored, input))
}

/**
 * The posts a save states at least one row of (clearing states nothing). A
 * split row of 0 is a statement too (K2_KONCESSIONER_SPLIT_ROWS).
 */
function statedFixedAssetNotePosts(rows: NarrativeUpdateInput['fixed_asset_note_rows']): string[] {
  return Object.entries(rows ?? {})
    .filter(([, post]) =>
      Object.entries(post ?? {}).some(([row, amount]) => typeof amount === 'number' && (amount !== 0 || isK2KoncessionerSplitRow(row))),
    )
    .map(([post]) => post)
}

/** Whether a save states an uppskrivning, which only a K3 note holds (FIXED_ASSET_REVALUATION_ROWS). */
function statesRevaluation(rows: NarrativeUpdateInput['fixed_asset_note_rows']): boolean {
  return Object.values(rows ?? {}).some((post) =>
    Object.entries(post ?? {}).some(([row, amount]) => isFixedAssetRevaluationRow(row) && typeof amount === 'number' && amount !== 0),
  )
}

const PREVIOUS_YEAR_EQUITY_FIELD = 'previous_year_equity_movements'

/**
 * Why a save of the comparison year's movements in equity is refused, or
 * null when it can be made (balance-file-equity.ts). Each post the save
 * names that still has rows once merged with the stored ones is stated, and
 * a post left without rows is cleared, which is never refused. They are
 * read only by a K3 årsredovisning whose comparison year came in as an SIE
 * balance file, so stating them anywhere else is refused instead of being
 * accepted and ignored; K3's eget kapital matrix must have a place for each
 * row (k3MatrixRefuses); and each stated post must tie: its rows sum to
 * less than a krona from what the file does not show of its change, to the
 * öre, as the specification applies them (statedEquityRowsTie).
 */
async function previousYearEquityRefusal(
  ctx: OperationContext,
  fiscalPeriodId: string,
  sent: NonNullable<NarrativeUpdateInput['previous_year_equity_movements']>,
): Promise<Failure | null> {
  // details.rule names the rule (the v1 door puts the sentence in details.reason).
  const refused = (rule: string, messageSv: string, messageEn: string, extra: Record<string, unknown> = {}): Failure => ({
    ok: false,
    code: 'VALIDATION_ERROR',
    details: { field: PREVIOUS_YEAR_EQUITY_FIELD, rule, ...extra },
    messageSv,
    messageEn,
  })
  const stored = await getNarrative(ctx.supabase, ctx.companyId, fiscalPeriodId)
  const merged = mergePreviousYearEquityMovements(
    stored?.previous_year_equity_movements,
    sent as PreviousYearEquityMovementsPatch,
  )
  const posts = Object.keys(sent).filter((post) => merged[post as StatedEquityPost] !== undefined)
  if (posts.length === 0) return null
  const { framework } = await getFiscalPeriodFramework(ctx.supabase, ctx.companyId, fiscalPeriodId)
  if (framework !== 'k3') {
    return refused(
      'k3_only',
      'Jämförelseårets förändringar i eget kapital anges bara för en årsredovisning enligt K3. Räkenskapsåret redovisas enligt K2, som inte visar jämförelseårets förändringar.',
      "The comparison year's movements in equity are stated only for a K3 annual report. This fiscal year is reported under K2, which does not show the comparison year's movements.",
    )
  }
  for (const post of posts) {
    for (const [kind, amount] of Object.entries(merged[post as StatedEquityPost] ?? {})) {
      if (k3MatrixRefuses(kind, post, amount)) {
        return refused(
          'matrix_refuses',
          `${EQUITY_POST_LABELS[post] ?? post}: raden ${equityMovementLabel(kind as EquityMovementKind, 'k3')} i K3-taxonomins förändringar i eget kapital tar bara en ökning av posten.`,
          `${post}: the row ${kind} of the K3 taxonomy's changes in equity takes an increase of the post only.`,
          { post, kind },
        )
      }
    }
  }
  const model = await buildCanonicalAnnualReport(ctx.supabase, ctx.companyId, fiscalPeriodId, {
    stage: 'draft',
    includeIxbrl: false,
  })
  const filePosts = model.report.equity_specification?.previous?.balance_file?.posts
  if (!filePosts) {
    return refused(
      'not_balance_file',
      'Jämförelseåret är inte inläst ur en SIE-saldofil: dess förändringar i eget kapital läses ur verifikaten, så de anges inte.',
      'The comparison year was not read from an SIE balance file: its movements in equity are read from its verifikat, so they are not stated.',
    )
  }
  const untied = posts.flatMap((post) => {
    // A post the specification does not list is one the file shows all of.
    const filePost = filePosts.find((p) => p.concept === post)
    const stated = merged[post as StatedEquityPost]
    return statedEquityRowsTie(filePost, stated)
      ? []
      : [
          {
            post,
            label: filePost?.label ?? EQUITY_POST_LABELS[post] ?? post,
            unexplained: filePost?.unexplained ?? 0,
            unexplained_exact: filePost?.unexplained_exact ?? 0,
            stated: statedEquityRowsSum(stated),
          },
        ]
  })
  if (untied.length === 0) return null
  return refused(
    'does_not_tie',
    `${untied
      .map((p) => `${p.label}: de angivna förändringarna summerar till ${formatCurrency(p.stated)}, men det som SIE-filen inte visar av postens förändring är ${formatCurrency(p.unexplained_exact)}.`)
      .join(' ')} Ange alla förändringar i posten, så att de summerar till det på mindre än en krona när.`,
    `${untied
      .map((p) => `${p.post}: the stated movements sum to ${p.stated} SEK, but what the SIE file does not show of the post's change is ${p.unexplained_exact} SEK.`)
      .join(' ')} State every movement of the post, so that they sum to it within less than one krona.`,
    { posts: untied.map(({ post, unexplained, unexplained_exact, stated }) => ({ post, unexplained, unexplained_exact, stated })) },
  )
}

const COMPARISON_FIGURES_FIELD = 'comparison_figures'

/**
 * Why a save of stated comparison figures is refused, or null when it can be
 * made (comparison-figures.ts). Removing figures is never refused. A figure
 * is stated only where the report shows the column it takes: a K2 report
 * whose comparison year is read from its books, a post of its statements,
 * and a comparison year that is closed (an open one is corrected in its
 * books instead). Refused instead of accepted and ignored.
 */
async function comparisonFiguresRefusal(
  ctx: OperationContext,
  fiscalPeriodId: string,
  sent: NonNullable<NarrativeUpdateInput['comparison_figures']>,
): Promise<Failure | null> {
  const refused = (rule: string, messageSv: string, messageEn: string, extra: Record<string, unknown> = {}): Failure => ({
    ok: false,
    code: 'VALIDATION_ERROR',
    details: { field: COMPARISON_FIGURES_FIELD, rule, ...extra },
    messageSv,
    messageEn,
  })
  const stating = Object.entries(sent)
    .filter(([, amount]) => typeof amount === 'number')
    .map(([concept]) => concept)
  if (stating.length === 0) return null
  const { framework } = await getFiscalPeriodFramework(ctx.supabase, ctx.companyId, fiscalPeriodId)
  if (framework !== 'k2') {
    return refused(
      'k2_only',
      'Jämförelsetal anges bara för en årsredovisning enligt K2. Räkenskapsåret redovisas enligt K3.',
      'Comparison figures are stated only for a K2 annual report. This fiscal year is reported under K3.',
    )
  }
  const model = await buildCanonicalAnnualReport(ctx.supabase, ctx.companyId, fiscalPeriodId, {
    stage: 'draft',
    includeIxbrl: false,
  })
  const state = model.comparison_figures
  if (!state) {
    return refused(
      'no_comparison_year',
      'Årsredovisningen har inget jämförelseår att ange belopp för: det finns inget föregående räkenskapsår i Accounted, eller dess bokföring kunde inte läsas.',
      'The annual report has no comparison year to state figures for: there is no previous fiscal year in Accounted, or its books could not be read.',
    )
  }
  if (state.refused === 'comparison_year_open') {
    return refused(
      'comparison_year_open',
      `Räkenskapsåret ${state.year} är inte avslutat. Rätta bokföringen för det året i stället, så hämtas jämförelsetalen därifrån.`,
      `The fiscal year ${state.year} is not closed. Correct that year's books instead, and the comparison figures are read from them.`,
    )
  }
  const posts = new Set(state.posts.map((post) => post.concept))
  const unknown = stating.filter((concept) => !posts.has(concept))
  if (unknown.length > 0) {
    return refused(
      'unknown_post',
      `${unknown.join(', ')} är ingen post i resultaträkningen eller balansräkningen som jämförelsetal anges för.`,
      `${unknown.join(', ')} is not a post of the income statement or the balance sheet that comparison figures are stated for.`,
      { posts: unknown, allowed: [...posts] },
    )
  }
  return null
}

/**
 * Why a save of stated years for the flerårsöversikt is refused, or null when
 * it can be made (flerarsoversikt-years.ts): the years sent, judged together
 * with the stored ones they are merged into. Removing a year is never refused.
 */
async function statedOverviewYearsRefusal(
  ctx: OperationContext,
  fiscalPeriodId: string,
  patch: NonNullable<StatedOverviewYearsPatch>,
): Promise<Failure | null> {
  const sent = Object.keys(patch).filter((periodEnd) => patch[periodEnd] !== null)
  if (sent.length === 0) return null
  const stored = await getNarrative(ctx.supabase, ctx.companyId, fiscalPeriodId)
  const model = await buildCanonicalAnnualReport(ctx.supabase, ctx.companyId, fiscalPeriodId, {
    stage: 'draft',
    includeIxbrl: false,
  })
  const refusal = overviewYearsRefusal({
    report: model.report.fiscal_period,
    k3: model.report.accounting_framework === 'k3',
    recorded: model.overview_years?.recorded ?? [],
    stated: normalizeStatedOverviewYears(mergeStatedOverviewYears(stored?.flerarsoversikt_years, patch)),
    sent,
  })
  if (!refusal) return null
  return {
    ok: false,
    code: 'VALIDATION_ERROR',
    details: { field: 'flerarsoversikt_years', rule: refusal.rule, ...refusal.details },
    messageSv: refusal.messageSv,
    messageEn: refusal.messageEn,
  }
}

export async function updateArsredovisningNarrative(
  ctx: OperationContext,
  fiscalPeriodId: string,
  input: NarrativeUpdateInput,
  { dryRun }: { dryRun: boolean },
): Promise<OperationOutcome<NarrativeRow>> {
  try {
    const fiscalYear = await companyPeriod(ctx, fiscalPeriodId)
    if (!fiscalYear) return PERIOD_NOT_FOUND
    // Only 'registrerad' freezes the text. 'avslutad' (case closed WITHOUT
    // registration, e.g. withdrawn or rejected) stays editable: a refiling
    // needs amendable narrative text.
    const { data: registered, error: registeredError } = await ctx.supabase
      .from('arsredovisning_submissions')
      .select('id')
      .eq('company_id', ctx.companyId)
      .eq('fiscal_period_id', fiscalPeriodId)
      .eq('status', 'registrerad')
      .limit(1)
      .maybeSingle()
    if (registeredError) throw new Error(`Failed to check submission status: ${registeredError.message}`)
    if (registered) return { ok: false, code: 'ARSREDOVISNING_REGISTERED' }

    // The K2 and the K3 note read the stated rows of their own posts. A K2
    // year has no post of balanserade utgifter för utvecklingsarbeten
    // (1010-1019 are in koncessioner), so a row stated on it is refused
    // instead of being accepted and ignored.
    const statedPosts = statedFixedAssetNotePosts(input.fixed_asset_note_rows)
    if (statedPosts.some((post) => !(K2_FIXED_ASSET_NOTE_POSTS as readonly string[]).includes(post))) {
      const { framework } = await getFiscalPeriodFramework(ctx.supabase, ctx.companyId, fiscalPeriodId)
      if (framework !== 'k3') {
        return {
          ok: false,
          code: 'VALIDATION_ERROR',
          details: { field: 'fixed_asset_note_rows', reason: 'k3_only' },
          messageSv:
            'Posten Balanserade utgifter för utvecklingsarbeten och liknande arbeten (BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten) finns bara i en årsredovisning enligt K3. Räkenskapsåret redovisas enligt K2, där kontona 1010-1019 ingår i posten Koncessioner, patent, licenser, varumärken samt liknande rättigheter.',
          messageEn:
            'The post Balanserade utgifter för utvecklingsarbeten och liknande arbeten (BalanseradeUtgifterUtvecklingsarbetenLiknandeArbeten) exists only in a K3 annual report. This fiscal year is reported under K2, where accounts 1010-1019 belong to the post Koncessioner, patent, licenser, varumärken samt liknande rättigheter.',
        }
      }
    }

    // Uppskrivningar are rows of a K3 note only: refused for a K2 year, not
    // accepted and ignored.
    if (statesRevaluation(input.fixed_asset_note_rows)) {
      const { framework } = await getFiscalPeriodFramework(ctx.supabase, ctx.companyId, fiscalPeriodId)
      if (framework !== 'k3') {
        return {
          ok: false,
          code: 'VALIDATION_ERROR',
          details: { field: 'fixed_asset_note_rows', reason: 'k3_only' },
          messageSv:
            'Raderna för uppskrivningar (revaluation.*) finns bara i anläggningsnoten i en årsredovisning enligt K3. Räkenskapsåret redovisas enligt K2.',
          messageEn:
            'The rows for uppskrivningar (revaluation.*) exist only in the fixed asset note of a K3 annual report. This fiscal year is reported under K2.',
        }
      }
    }

    // K3: the comparison year's movements in equity that an SIE balance file
    // cannot show. Clearing them all (null) states nothing.
    if (input.previous_year_equity_movements) {
      const refusal = await previousYearEquityRefusal(ctx, fiscalPeriodId, input.previous_year_equity_movements)
      if (refusal) return refusal
    }

    // K2: the comparison figures stated in place of the books'. Clearing them states nothing.
    if (input.comparison_figures) {
      const refusal = await comparisonFiguresRefusal(ctx, fiscalPeriodId, input.comparison_figures)
      if (refusal) return refusal
    }

    // The years of the flerårsöversikt that are not in the books. Removing them states nothing.
    if (input.flerarsoversikt_years) {
      const refusal = await statedOverviewYearsRefusal(ctx, fiscalPeriodId, input.flerarsoversikt_years)
      if (refusal) return refusal
    }

    if (dryRun) {
      const [stored, reported] = await Promise.all([
        getNarrative(ctx.supabase, ctx.companyId, fiscalPeriodId),
        input.note_overrides ? getFiscalPeriodFramework(ctx.supabase, ctx.companyId, fiscalPeriodId) : undefined,
      ])
      return {
        ok: true,
        dryRun: true,
        preview: {
          fiscal_period_id: fiscalPeriodId,
          fields: Object.keys(input),
          changes: input,
          fiscal_year: fiscalYear,
          change_rows: await narrativeChangeRows(ctx.supabase, ctx.companyId, stored, withMergedKeyedFields(stored, input), reported),
          clears_narrative_confirmation: true,
        },
      }
    }

    const data = await saveNarrative(ctx, fiscalPeriodId, input)
    // Another save landed before every attempt: nothing was written.
    if (!data) return { ok: false, code: 'CONFLICT' }
    const { error: confirmationError } = await ctx.supabase
      .from('annual_report_profiles')
      .update({ narrative_confirmed_at: null })
      .eq('company_id', ctx.companyId)
      .eq('fiscal_period_id', fiscalPeriodId)
    if (confirmationError) {
      throw new Error(`Failed to clear narrative confirmation: ${confirmationError.message}`)
    }
    return { ok: true, data }
  } catch (error) {
    return failed(error)
  }
}

// ─────────────────────────────────────────────────────────────────
// Compliance profile
// ─────────────────────────────────────────────────────────────────

export function complianceResponseData(model: CanonicalAnnualReport) {
  return {
    profile: model.profile,
    disclosures: model.disclosures,
    eligibility: model.eligibility,
    validation: model.validation,
    capabilities: getAnnualReportCapabilities(model.entity_type, model.report.accounting_framework, model.eligibility, model.company_id),
    report_summary: {
      proposed_dividend: model.report.forvaltningsberattelse.proposed_dividend,
      distributable_equity: model.report.forvaltningsberattelse.resultatdisposition_amounts.total,
    },
    // K2: the comparison column post by post (comparison-figures.ts), as GET .../arsredovisning answers it.
    comparison_figures: model.comparison_figures ?? null,
    // The years of the flerårsöversikt that are not in the books (flerarsoversikt-years.ts), likewise.
    overview_years: model.overview_years ?? null,
  }
}

export type ComplianceResponse = ReturnType<typeof complianceResponseData>

export async function updateArsredovisningCompliance(
  ctx: OperationContext,
  fiscalPeriodId: string,
  input: ComplianceUpdateInput,
  { dryRun }: { dryRun: boolean },
): Promise<OperationOutcome<ComplianceResponse>> {
  try {
    const fiscalYear = await companyPeriod(ctx, fiscalPeriodId)
    if (!fiscalYear) return PERIOD_NOT_FOUND
    const { narrative_confirmed, k2_assessment_confirmed, signer_roster_confirmed, ...profileFields } = input

    if (dryRun) {
      const stored = await getAnnualReportProfile(ctx.supabase, ctx.companyId, fiscalPeriodId)
      const clears =
        profileFields.is_parent_company === false ? (['parent_group_size', 'prepares_consolidated_accounts'] as const) : []
      return {
        ok: true,
        dryRun: true,
        preview: {
          fiscal_period_id: fiscalPeriodId,
          fields: Object.keys(input),
          changes: input,
          fiscal_year: fiscalYear,
          change_rows: complianceChangeRows(stored, input, clears),
          ...(clears.length > 0 ? { clears } : {}),
        },
      }
    }

    const now = new Date().toISOString()
    await upsertAnnualReportProfile(ctx.supabase, ctx.companyId, ctx.userId, fiscalPeriodId, {
      ...profileFields,
      ...(narrative_confirmed !== undefined ? { narrative_confirmed_at: narrative_confirmed ? now : null } : {}),
      ...(k2_assessment_confirmed !== undefined
        ? { k2_assessment_confirmed_at: k2_assessment_confirmed ? now : null }
        : {}),
      ...(signer_roster_confirmed !== undefined
        ? { signer_roster_confirmed_at: signer_roster_confirmed ? now : null }
        : {}),
    })
    const model = await buildCanonicalAnnualReport(ctx.supabase, ctx.companyId, fiscalPeriodId, {
      stage: 'draft',
      includeIxbrl: false,
    })
    return { ok: true, data: complianceResponseData(model) }
  } catch (error) {
    return failed(error)
  }
}

// ─────────────────────────────────────────────────────────────────
// Versions
// ─────────────────────────────────────────────────────────────────

export interface VersionCreateOptions {
  dryRun: boolean
  /** The content hash the caller reviewed; the version is refused when the report no longer hashes to it. */
  expectedContentHash?: string
}

export async function createArsredovisningVersion(
  ctx: OperationContext,
  fiscalPeriodId: string,
  input: VersionCreateInput,
  { dryRun, expectedContentHash }: VersionCreateOptions,
): Promise<OperationOutcome<AnnualReportVersionSummary>> {
  try {
    if (!(await companyPeriod(ctx, fiscalPeriodId))) return PERIOD_NOT_FOUND
    const finalize = input.action === 'finalize'
    const signer = input.certificate_signer
    const build = () =>
      buildCanonicalAnnualReport(ctx.supabase, ctx.companyId, fiscalPeriodId, {
        stage: finalize ? 'signing' : 'draft',
        undertecknare: signer
          ? { firstName: signer.first_name, lastName: signer.last_name, role: signer.role }
          : undefined,
      })
    // Verify the complete live read before persisting anything immutable. A
    // later import cannot change this captured model: version creation and
    // signature preparation never re-read its balances. The dry run reads
    // without the lease (acquiring it writes).
    const model = dryRun ? await build() : await withSIEPeriodRead(ctx.supabase, ctx.companyId, 'report_export', build)

    if (hasStatementIntegrityErrors(model) || (finalize && !model.validation.ok)) {
      return {
        ok: false,
        code: 'ARSREDOVISNING_INCOMPLETE',
        details: model.validation as unknown as Record<string, unknown>,
      }
    }

    if (dryRun || expectedContentHash) {
      const contentHash = annualReportContentHash(model)
      if (expectedContentHash && contentHash !== expectedContentHash) {
        return {
          ok: false,
          code: 'ARSREDOVISNING_CONTENT_CHANGED',
          details: { expected_content_hash: expectedContentHash, content_hash: contentHash },
        }
      }
      if (dryRun) {
        return {
          ok: true,
          dryRun: true,
          preview: {
            fiscal_period_id: fiscalPeriodId,
            action: input.action,
            status_after: finalize ? 'ready_for_signature' : 'draft',
            framework: model.report.accounting_framework,
            content_hash: contentHash,
            validation: {
              stage: model.validation.stage,
              ok: model.validation.ok,
              error_count: model.validation.error_count,
              warning_count: model.validation.warning_count,
            },
            digital_filing_eligible: model.eligibility.digital_filing_eligible,
            signer_count: model.report.signatures.length,
            ...(signer ? { certificate_signer_role: signer.role } : {}),
          },
        }
      }
    }

    // Finalizing binds the signer roster to the version through an RPC only
    // the trusted service role may call (create_annual_report_version_with_signatures).
    const writer = finalize ? createServiceClient() : ctx.supabase
    const data = await createAnnualReportVersion(writer, ctx.userId, model, finalize)
    // The content hash finds a version locked before. Unchanged content gives
    // back the version out for signature or signed, as it is. Any other
    // version is not locked again, and an answer of it would read as a lock:
    // content already at Bolagsverket needs no new version, and content of a
    // version superseded or replaced by a later lock needs a change first.
    if (finalize) {
      const earlier = { annual_report_version_id: data.id, version_number: data.version_number, status: data.status }
      if (data.status === 'filed' || data.status === 'registered') {
        const filed = data.status === 'filed'
        return {
          ok: false,
          code: 'ARSREDOVISNING_CONTENT_ALREADY_FILED',
          details: earlier,
          messageSv: `Ingen ny version behövs: innehållet är redan ${filed ? 'inskickat till' : 'registrerat hos'} Bolagsverket som version ${data.version_number}.`,
          messageEn: `No new version is needed: the content is already ${filed ? 'filed' : 'registered'} with Bolagsverket as version ${data.version_number}.`,
        }
      }
      const open = data.status === 'ready_for_signature' || data.status === 'signed'
      // Read after the lock has committed: a failed read leaves the lock as it went.
      const later =
        open &&
        (await laterLockedAnnualReportVersion(ctx.supabase, {
          id: data.id,
          company_id: ctx.companyId,
          fiscal_period_id: fiscalPeriodId,
          finalized_at: data.finalized_at,
        }).catch((error) => {
          ctx.log.warn('later locked annual report version not read after a lock', {
            message: error instanceof Error ? error.message : String(error),
          })
          return null
        }))
      if (!open || later) {
        return { ok: false, code: 'ARSREDOVISNING_CONTENT_MATCHES_EARLIER_VERSION', details: earlier }
      }
    }
    // A re-lock supersedes the previous version: its open BankID signing can
    // no longer be recorded, so it is cancelled (signatures made stay).
    if (finalize) {
      await cancelSigningForSupersededVersions(writer, ctx.companyId, fiscalPeriodId).catch((error) =>
        ctx.log.warn('open BankID signing of a superseded version not cancelled', { message: error instanceof Error ? error.message : String(error) }),
      )
    }
    return { ok: true, data, created: true }
  } catch (error) {
    return failed(error)
  }
}

// ─────────────────────────────────────────────────────────────────
// Signer roster and signatures
// ─────────────────────────────────────────────────────────────────

export async function listArsredovisningSignatories(
  ctx: OperationContext,
  fiscalPeriodId: string,
): Promise<OperationOutcome<SignatureRequest[]>> {
  try {
    if (!(await companyPeriod(ctx, fiscalPeriodId))) return PERIOD_NOT_FOUND
    return { ok: true, data: await listSignatureRequests(ctx.supabase, ctx.companyId, fiscalPeriodId) }
  } catch (error) {
    return failed(error)
  }
}

export async function addArsredovisningSignatory(
  ctx: OperationContext,
  fiscalPeriodId: string,
  input: SignatoryCreateInput,
  { dryRun }: { dryRun: boolean },
): Promise<OperationOutcome<SignatureRequest>> {
  try {
    if (!(await companyPeriod(ctx, fiscalPeriodId))) return PERIOD_NOT_FOUND
    // Already on the roster the doors show, bound by the last lock or not:
    // the next lock binds that person once.
    const roster = await listSignatureRequests(ctx.supabase, ctx.companyId, fiscalPeriodId)
    if (slotsOnRoster(roster).some((slot) => sameSigner(slot, input))) {
      return { ok: false, code: 'ARSREDOVISNING_SIGNER_ALREADY_EXISTS' }
    }

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        preview: {
          fiscal_period_id: fiscalPeriodId,
          role: input.role,
          signer_name: input.signer_name,
          // The roster trigger clears signer_roster_confirmed_at on any change.
          clears_signer_roster_confirmation: true,
        },
      }
    }
    const data = await createSignatureRequest(ctx.supabase, ctx.companyId, ctx.userId, fiscalPeriodId, input)
    // Another add of the same person landed between the check and the insert.
    if (!data) return { ok: false, code: 'ARSREDOVISNING_SIGNER_ALREADY_EXISTS' }
    // An add that makes the whole roster equal to the locked one again (role
    // and name to the letter, both ways: the one signer removed after the
    // lock is added back, and nothing else changed). The database then drops
    // the unbound slots, the new one with them, and the roster is the locked
    // version's slots: the answer is that person's slot there, not a slot
    // that no longer exists.
    const after = await listSignatureRequests(ctx.supabase, ctx.companyId, fiscalPeriodId)
    if (!after.some((slot) => slot.id === data.id)) {
      const locked = after.find((slot) => sameSigner(slot, data))
      if (locked) return { ok: true, data: locked }
    }
    return { ok: true, data, created: true }
  } catch (error) {
    return failed(error)
  }
}

/** Paper or electronic: what an årsredovisning is signed in (ÅRL 2 kap. 5 och 7 §§). */
function signatureMedium(method: string | null | undefined): 'paper' | 'electronic' {
  return method === 'paper_original' ? 'paper' : 'electronic'
}

/**
 * Whether the revisor's påteckning may be recorded on this version, and the
 * facts it freezes. The påteckning is the revisor's hänvisning to the
 * revisionsberättelse on the årsredovisning the board signed (ABL 9 kap.
 * 28 §; 8 kap. 32 § lagen (2018:672) om ekonomiska föreningar), so:
 *
 *   - every board slot of the version is signed first: the hänvisning is to
 *     a revisionsberättelse on the signed årsredovisning;
 *   - it is made in the board's medium. An årsredovisning is drawn up either
 *     in vanlig läsbar form or in elektronisk form, and in electronic form it
 *     is signed with an avancerad elektronisk underskrift (ÅRL 2 kap. 5 §,
 *     7 § andra stycket): a paper påteckning cannot sit on a document the
 *     board signed electronically (BankID or another e-signature), nor an
 *     electronic one on a paper original;
 *   - the revisionsberättelse's opinion is answered on the profile. It and
 *     the revisionsbolag are frozen on the revisor's slot with the
 *     påteckning, so a signed or filed version keeps rendering the påteckning
 *     it was given (BFL 7 kap. 1 §), whatever the profile says later.
 */
async function pateckningGate(
  ctx: OperationContext,
  fiscalPeriodId: string,
  versionId: string,
  signingMethod: string,
): Promise<
  | { ok: true; snapshot: { opinion: string; firmName: string | null } }
  | { ok: false; code: 'ARSREDOVISNING_PATECKNING_BEFORE_BOARD' | 'ARSREDOVISNING_PATECKNING_MEDIUM_MIXED' | 'ARSREDOVISNING_PATECKNING_OPINION_MISSING' }
> {
  const { data: slots, error } = await ctx.supabase
    .from('arsredovisning_signature_requests')
    .select('role, status, signing_method, pateckning_opinion, pateckning_firm_name')
    .eq('company_id', ctx.companyId)
    .eq('fiscal_period_id', fiscalPeriodId)
    .eq('annual_report_version_id', versionId)
  if (error) throw new Error(`Failed to read the version's signatures: ${error.message}`)
  const rows = (slots ?? []) as Array<{
    role: string
    status: string
    signing_method: string | null
    pateckning_opinion: string | null
    pateckning_firm_name: string | null
  }>
  const board = rows.filter((slot) => !isAuditorRole(slot.role))
  if (board.length === 0 || board.some((slot) => slot.status !== 'signed')) {
    return { ok: false, code: 'ARSREDOVISNING_PATECKNING_BEFORE_BOARD' }
  }
  if (board.some((slot) => signatureMedium(slot.signing_method) !== signatureMedium(signingMethod))) {
    return { ok: false, code: 'ARSREDOVISNING_PATECKNING_MEDIUM_MIXED' }
  }
  // Several revisors give one joint revisionsberättelse (ABL 9 kap. 28 a §):
  // a later revisor's påteckning carries what the first one froze.
  const given = rows.find((slot) => isAuditorRole(slot.role) && slot.status === 'signed' && slot.pateckning_opinion)
  if (given?.pateckning_opinion) {
    return { ok: true, snapshot: { opinion: given.pateckning_opinion, firmName: given.pateckning_firm_name } }
  }
  const profile = await getAnnualReportProfile(ctx.supabase, ctx.companyId, fiscalPeriodId)
  if (!profile.auditor_opinion) return { ok: false, code: 'ARSREDOVISNING_PATECKNING_OPINION_MISSING' }
  return {
    ok: true,
    snapshot: { opinion: profile.auditor_opinion, firmName: profile.auditor_firm_name?.trim() || null },
  }
}

function isSignatureDateAllowed(signedAt: string, finalizedAt: string): boolean {
  const signedDate = todayIsoStockholm(new Date(signedAt))
  const finalizedDate = todayIsoStockholm(new Date(finalizedAt))
  const today = todayIsoStockholm()
  return signedDate >= finalizedDate && signedDate <= today
}

/**
 * pending -> signed (evidence of a paper original or an e-signature made
 * outside the product) or pending -> declined, both only on a slot a version
 * has bound. Every write is scoped by id, company, the path's period and
 * status 'pending', so a signed or declined row cannot be flipped back and a
 * slot of another period cannot be reached.
 */
export async function recordArsredovisningSignature(
  ctx: OperationContext,
  fiscalPeriodId: string,
  signatureId: string,
  input: SignatureTransitionInput,
  { dryRun }: { dryRun: boolean },
): Promise<OperationOutcome<SignatureRequest>> {
  try {
    // 'bankid' is the evidence our own BankID signing writes
    // (record_signing_signature); nobody types it. A BankID signature made in
    // another service is an advanced e-signature.
    if (input.status === 'signed' && input.signing_method === 'bankid') return { ok: false, code: 'SIGNING_METHOD_RESERVED' }
    // One track per version: a slot a BankID request covers takes no
    // evidence, and no decline, recorded by hand.
    if (await slotCoveredByBankIdSigning(ctx, signatureId)) return { ok: false, code: 'ARSREDOVISNING_SIGNING_TRACK_MIXED' }
    if (input.status === 'signed') {
      const { data: version, error: versionError } = await ctx.supabase
        .from('annual_report_versions')
        .select('id, status, finalized_at')
        .eq('id', input.annual_report_version_id)
        .eq('company_id', ctx.companyId)
        .eq('fiscal_period_id', fiscalPeriodId)
        .eq('status', 'ready_for_signature')
        .maybeSingle()
      if (versionError) throw new Error(`Failed to load annual report version: ${versionError.message}`)
      if (!version?.finalized_at) return { ok: false, code: 'ARSREDOVISNING_VERSION_NOT_SIGNABLE' }
      const { data: requestRow, error: requestError } = await ctx.supabase
        .from('arsredovisning_signature_requests')
        .select('id, annual_report_version_id, status, role')
        .eq('id', signatureId)
        .eq('company_id', ctx.companyId)
        .eq('fiscal_period_id', fiscalPeriodId)
        .eq('status', 'pending')
        .maybeSingle()
      if (requestError) throw new Error(`Failed to load annual report signature: ${requestError.message}`)
      // Only a slot this version has bound, decided before anything about the
      // version's track. An unbound slot is on the roster of the next lock
      // (someone was added or removed after this version was locked): a
      // signature does not move it to a version already locked.
      if (!requestRow) return { ok: false, code: 'SIGNATURE_INVALID_TRANSITION' }
      if (requestRow.annual_report_version_id === null) return { ok: false, code: 'ARSREDOVISNING_SIGNER_ROSTER_CHANGED' }
      if (requestRow.annual_report_version_id !== input.annual_report_version_id) {
        return { ok: false, code: 'SIGNATURE_INVALID_TRANSITION' }
      }

      // A version that carries a BankID signature stays on that track, also
      // after its signing request was cancelled. Recorded by hand, the board
      // signs one original in one medium: paper, or electronic with an
      // avancerad elektronisk underskrift (ÅRL 2 kap. 5 §, 7 § sjätte
      // stycket). The revisor's påteckning is not on the board's BankID
      // request (bankid-signing.ts): it is recorded by hand, in the board's
      // medium (pateckningGate).
      const auditor = isAuditorRole((requestRow as { role?: string }).role)
      if (!auditor) {
        const { data: signedSlots, error: signedError } = await ctx.supabase
          .from('arsredovisning_signature_requests')
          .select('role, signing_method')
          .eq('company_id', ctx.companyId)
          .eq('annual_report_version_id', input.annual_report_version_id)
          .eq('status', 'signed')
        if (signedError) throw new Error(`Failed to read the version's signatures: ${signedError.message}`)
        const signed = (Array.isArray(signedSlots) ? signedSlots : []) as Array<{ role: string; signing_method: string | null }>
        if (signed.some((slot) => slot.signing_method === 'bankid')) return { ok: false, code: 'ARSREDOVISNING_SIGNING_TRACK_MIXED' }
        const medium = signatureMedium(input.signing_method)
        if (signed.some((slot) => !isAuditorRole(slot.role) && signatureMedium(slot.signing_method) !== medium)) {
          return { ok: false, code: 'ARSREDOVISNING_BOARD_MEDIUM_MIXED' }
        }
      }
      const signedAt = input.signed_at ?? new Date().toISOString()
      if (!isSignatureDateAllowed(signedAt, version.finalized_at)) {
        return { ok: false, code: 'ARSREDOVISNING_SIGNATURE_DATE_INVALID' }
      }
      // A period locked before every lock superseded the one before it can
      // still hold an earlier version out for signature: the later one is signed.
      const later = await laterLockedAnnualReportVersion(ctx.supabase, {
        id: version.id,
        company_id: ctx.companyId,
        fiscal_period_id: fiscalPeriodId,
        finalized_at: version.finalized_at,
      })
      if (later) {
        return {
          ok: false,
          code: 'ARSREDOVISNING_VERSION_REPLACED',
          details: { replaced_by_version_id: later.id, replaced_by_version_number: later.version_number },
        }
      }
      let pateckning: { opinion: string; firmName: string | null } | undefined
      if (auditor) {
        const gate = await pateckningGate(ctx, fiscalPeriodId, input.annual_report_version_id, input.signing_method)
        if (!gate.ok) return gate
        pateckning = gate.snapshot
      }
      if (dryRun) {
        return {
          ok: true,
          dryRun: true,
          preview: {
            signature_id: signatureId,
            fiscal_period_id: fiscalPeriodId,
            status_after: 'signed',
            annual_report_version_id: input.annual_report_version_id,
            signing_method: input.signing_method,
            evidence_reference: input.evidence_reference,
            signed_at: signedAt,
            ...(pateckning ? { pateckning_opinion: pateckning.opinion, pateckning_firm_name: pateckning.firmName } : {}),
          },
        }
      }
      // The signature trigger refuses evidence written by an ordinary member
      // session; the trusted service role records it, scoped as above.
      const data = await markSignatureSigned(createServiceClient(), ctx.companyId, signatureId, {
        fiscalPeriodId,
        annualReportVersionId: input.annual_report_version_id,
        signingMethod: input.signing_method,
        evidenceReference: input.evidence_reference,
        evidenceRecordedBy: ctx.userId,
        signedAt,
        ...(pateckning ? { pateckning } : {}),
      })
      return { ok: true, data }
    }

    // A decline, on a slot a version has bound. An unbound slot is on the
    // roster of the next lock, and after a lock that roster holds copies of
    // the locked version's signers: declined there, the person would leave
    // the roster and the next lock would go without them. Taking someone off
    // the roster is a removal (removeArsredovisningSignatory).
    const { data: pending, error: pendingError } = await ctx.supabase
      .from('arsredovisning_signature_requests')
      .select('id, annual_report_version_id')
      .eq('id', signatureId)
      .eq('company_id', ctx.companyId)
      .eq('fiscal_period_id', fiscalPeriodId)
      .eq('status', 'pending')
      .maybeSingle()
    if (pendingError) throw new Error(`Failed to load annual report signature: ${pendingError.message}`)
    // No row matched: it does not exist, belongs to another company or
    // period, or is already signed/declined. An invalid transition, not "missing".
    if (!pending) return { ok: false, code: 'SIGNATURE_INVALID_TRANSITION' }
    if ((pending as { annual_report_version_id: string | null }).annual_report_version_id === null) {
      return { ok: false, code: 'ARSREDOVISNING_SIGNER_ROSTER_CHANGED' }
    }
    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        preview: { signature_id: signatureId, fiscal_period_id: fiscalPeriodId, status_after: 'declined' },
      }
    }

    const { data, error } = await createServiceClient()
      .from('arsredovisning_signature_requests')
      .update({ status: 'declined' as const })
      .eq('id', signatureId)
      .eq('company_id', ctx.companyId)
      .eq('fiscal_period_id', fiscalPeriodId)
      .eq('status', 'pending')
      .not('annual_report_version_id', 'is', null)
      .select('*')
      .maybeSingle()
    if (error) throw new Error(`Failed to update signature: ${error.message}`)
    if (!data) return { ok: false, code: 'SIGNATURE_INVALID_TRANSITION' }
    return { ok: true, data: data as SignatureRequest }
  } catch (error) {
    return failed(error)
  }
}

/**
 * Take a signer off the roster the next lock binds. signatureId is a slot
 * the roster shows: unbound, or bound by the version locked last (the
 * database then starts the unbound roster from the locked one and removes
 * the person from that copy; see removeSignerFromRoster).
 */
export async function removeArsredovisningSignatory(
  ctx: OperationContext,
  fiscalPeriodId: string,
  signatureId: string,
  { dryRun }: { dryRun: boolean },
): Promise<OperationOutcome<{ signature_id: string; deleted: true }>> {
  try {
    const removed = await removeSignerFromRoster(ctx.supabase, ctx.companyId, ctx.userId, fiscalPeriodId, signatureId, {
      dryRun,
    })
    if (!removed) return { ok: false, code: 'ARSREDOVISNING_SIGNER_ROSTER_LOCKED' }
    if (dryRun) {
      // Who is removed, for the approver: a proposal names the person, not the slot id.
      return {
        ok: true,
        dryRun: true,
        preview: {
          signature_id: signatureId,
          fiscal_period_id: fiscalPeriodId,
          role: removed.role,
          signer_name: removed.signer_name,
          clears_signer_roster_confirmation: true,
        },
      }
    }
    return { ok: true, data: { signature_id: signatureId, deleted: true } }
  } catch (error) {
    return failed(error)
  }
}
