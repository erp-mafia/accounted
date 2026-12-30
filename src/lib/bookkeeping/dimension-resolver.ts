/**
 * Dimension resolver: the single place line dimensions are normalized.
 *
 * Storage model: journal_entry_lines.dimensions is a JSONB map keyed by SIE
 * dimension number ({"1":"KS01","6":"P001"}) and is the single source of
 * truth. Since the PR9 cutover (20260702230000) the cost_center/project
 * columns are GENERATED ALWAYS from keys '1'/'6': writers set only the
 * bag; writing the mirror columns explicitly errors at the database.
 */

import { z } from 'zod'
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  DimensionValidationError,
  type DimensionValidationIssue,
} from '@/lib/bookkeeping/dimension-errors'
import {
  DIMENSION_CODE_MAX_LENGTH,
  DIMENSION_CODE_RE,
  DIMENSION_KEY_RE,
  normalizeLineDimensions,
  type DimensionAliasInput,
  type LineDimensions,
} from '@/lib/bookkeeping/dimension-bag'
import { dbError } from '@/lib/errors/db-error'
import { fetchAllRows } from '@/lib/supabase/fetch-all'

// The parts without Zod, for the modules a page's first load reaches.
export { DIM_COST_CENTER, DIM_PROJECT, mergeDimensionBags, normalizeLineDimensions } from '@/lib/bookkeeping/dimension-bag'
export type { DimensionAliasInput, LineDimensions } from '@/lib/bookkeeping/dimension-bag'

/**
 * THE schema for a dimensions bag ({sie_dim_no: object_code}): the single
 * source of truth for its constraints. The API layer
 * (CreateJournalEntryLineSchema) and the staged pending-operations path
 * (coerceDimensionsBag) both use this exact schema, so the two validation
 * layers cannot drift. Keys are canonical SIE dimension numbers (no leading
 * zeros); values must not contain characters that break SIE field framing.
 */
export const DimensionKeySchema = z.string().regex(DIMENSION_KEY_RE, 'Dimensionsnyckel måste vara ett SIE-dimensionsnummer')
export const DimensionCodeSchema = z.string().min(1).max(DIMENSION_CODE_MAX_LENGTH).regex(DIMENSION_CODE_RE, 'Dimensionskod får inte innehålla ", { eller }')
export const DimensionsBagSchema = z.record(DimensionKeySchema, DimensionCodeSchema)

/**
 * Boundary validator for an untyped dimensions bag (staged pending-operation
 * params, tool payloads). Delegates to DimensionsBagSchema (the exact schema
 * the API layer uses) so the staged path cannot drift from API validation.
 * Whole-bag semantics: a bag containing ANY invalid entry is rejected
 * (returns undefined) rather than partially salvaged; staged payloads were
 * already schema-validated at staging time, so an invalid entry here means
 * drift or tampering: booking then proceeds without dimensions, which are
 * never load-bearing for validity. Interior normalization
 * (normalizeLineDimensions) stays permissive on charset by design: it must
 * preserve legacy DB values verbatim on reversal/correction; this function is
 * the input gate.
 */
export function coerceDimensionsBag(raw: unknown): LineDimensions | undefined {
  if (raw === undefined || raw === null) return undefined
  const parsed = DimensionsBagSchema.safeParse(raw)
  if (!parsed.success) return undefined
  const dims = normalizeLineDimensions({ dimensions: parsed.data })
  return Object.keys(dims).length > 0 ? dims : undefined
}

/**
 * Stable serialization of a dimensions bag for grouping keys, so generators
 * that aggregate amounts per account can keep items with different dimension
 * tags on separate journal lines (account + bag = the aggregation identity).
 * Key order is canonicalized; '' means "no dimensions". Callers must pass a
 * NORMALIZED bag (mergeDimensionBags/normalizeLineDimensions output): an
 * unnormalized bag ('01' vs '1', untrimmed values) would key differently
 * from its normalized twin.
 */
export function dimensionsBagKey(dimensions?: LineDimensions): string {
  if (!dimensions) return ''
  return JSON.stringify(
    Object.keys(dimensions)
      .sort()
      .map((key) => [key, dimensions[key]])
  )
}

// lineDimensionColumns() was removed in the PR9 cutover: the mirror columns
// are GENERATED ALWAYS from the bag at the database, so there is nothing for
// TypeScript writers to derive: they set only `dimensions`.

/**
 * Soft registry validation of the dimensions referenced by a set of entry
 * lines. Called from createDraftEntry/updateDraftEntry after balance
 * validation and before any insert, so a rejection leaves no orphan rows.
 *
 * Semantics:
 *  1. Untagged entries are free: if no line carries a dimension, the function
 *     returns without touching the database at all.
 *  2. Companies without company_settings.dimensions_enabled keep the historic
 *     free-text passthrough: existing API/MCP writers are unaffected. This is
 *     the ONE place the toggle is load-bearing beyond UI visibility.
 *  3. Enabled companies get referential validation against the registry: a
 *     dimension number with no `dimensions` row, any code of an archived
 *     (is_active = false) dimension, a code with no `dimension_values` row, or
 *     an archived value rejects the whole entry with a
 *     DimensionValidationError whose Swedish message names every offending
 *     code and its dimension. An archived dimension is judged like an archived
 *     value: new entries may not use it, while the exempt paths below still
 *     replay tags that were valid when first posted.
 *
 * Cost: at most three queries per entry (settings, dimensions,
 * dimension_values) regardless of line count: never per-line lookups.
 *
 * Failure posture: query errors fail OPEN (validation is skipped). This is
 * soft validation: a transient DB error must not block bookkeeping, and the
 * write that follows hits the same database anyway. Reversal/storno/correction
 * paths intentionally bypass this function: they copy posted data verbatim
 * (BFL 5 kap 5§ requires the storno to mirror the original even if a value
 * has since been archived). Accrual dissolutions bypass it on the same
 * grounds (DIMENSION_VALIDATION_EXEMPT_SOURCE_TYPES in dimension-rules.ts):
 * they replay the origin entry's bag and must always be able to post.
 */
export async function validateEntryDimensions(
  supabase: SupabaseClient,
  companyId: string,
  lines: DimensionAliasInput[]
): Promise<void> {
  // 1. Union of normalized dimension maps across all lines.
  const union = usedDimensions(lines)
  if (union.size === 0) return

  // 2. Toggle gate: fetched once. Missing row/column or a query error means
  //    passthrough (fail-open, same posture as resolveSeriesFromSettings).
  const { data: settings, error: settingsError } = await supabase
    .from('company_settings')
    .select('dimensions_enabled')
    .eq('company_id', companyId)
    .maybeSingle()

  const enabled = (settings as { dimensions_enabled?: boolean } | null)?.dimensions_enabled
  if (settingsError || !enabled) return

  // 3. What the registry says of them: nothing when it could not be read (fail-open, see above).
  const { issues } = await registryIssues(supabase, companyId, union)
  if (issues.length > 0) {
    throw new DimensionValidationError(issues)
  }
}

/**
 * The tags on an archived dimension or value, whatever the company's toggle
 * says. An SIE import registers every other code of its file and turns the
 * toggle on before it books, so these are all validateEntryDimensions can
 * refuse of its entries. Asked this way a dry run gets the same answer before
 * anything is registered (prepareSIEOpeningBalance). An opening balance can
 * have thousands of codes, so what is archived is read, not each code. Throws
 * when the registry cannot be read: the job tries the step again, and a dry
 * run fails.
 */
export async function archivedDimensionIssues(
  supabase: SupabaseClient,
  companyId: string,
  lines: DimensionAliasInput[]
): Promise<DimensionValidationIssue[]> {
  const union = usedDimensions(lines)
  if (union.size === 0) return []
  const { issues, error } = await registryIssues(supabase, companyId, union, { archivedOnly: true })
  if (error) throw dbError(error, 'Failed to read the dimension registry')
  return issues.filter(({ reason }) => reason === 'archived_dimension' || reason === 'archived_value')
}

/** The normalized dimensions the lines carry: SIE dimension number to its codes. */
function usedDimensions(lines: DimensionAliasInput[]): Map<string, Set<string>> {
  const union = new Map<string, Set<string>>()
  for (const line of lines) {
    for (const [dimNo, code] of Object.entries(normalizeLineDimensions(line))) {
      const codes = union.get(dimNo) ?? new Set<string>()
      codes.add(code)
      union.set(dimNo, codes)
    }
  }
  return union
}

/**
 * What the registry refuses of the used dimensions: nothing, and the error,
 * when it could not be read. `archivedOnly` reads the archived values alone,
 * so every other code comes back as unknown.
 */
async function registryIssues(
  supabase: SupabaseClient,
  companyId: string,
  union: Map<string, Set<string>>,
  { archivedOnly = false } = {}
): Promise<{ issues: DimensionValidationIssue[]; error: { message: string } | null }> {
  // 3a. Registry rows for every referenced dimension number: one query. The
  //     name rides along so every message names the actual dimension.
  const { data: dimRows, error: dimError } = await supabase
    .from('dimensions')
    .select('id, sie_dim_no, name, is_active')
    .eq('company_id', companyId)
    .in('sie_dim_no', [...union.keys()].map(Number))

  if (dimError) return { issues: [], error: dimError }

  const dimIdByNo = new Map<string, string>()
  const nameByNo = new Map<string, string>()
  const archivedDimNos = new Set<string>()
  for (const row of (dimRows ?? []) as {
    id: string
    sie_dim_no: number
    name?: string | null
    is_active?: boolean | null
  }[]) {
    const dimNo = String(row.sie_dim_no)
    dimIdByNo.set(dimNo, row.id)
    if (row.name) nameByNo.set(dimNo, row.name)
    if (row.is_active === false) archivedDimNos.add(dimNo)
  }
  const named = (dimNo: string): { dimension_name?: string } => {
    const name = nameByNo.get(dimNo)
    return name ? { dimension_name: name } : {}
  }

  const issues: DimensionValidationIssue[] = []
  const knownDimIds: string[] = []
  for (const [dimNo, codes] of union) {
    const dimId = dimIdByNo.get(dimNo)
    if (!dimId) {
      issues.push({ sie_dim_no: dimNo, code: null, reason: 'unknown_dimension' })
    } else if (archivedDimNos.has(dimNo)) {
      // Every code under an archived dimension is refused, whether or not the
      // value itself is active, so its values need no lookup.
      for (const code of codes) {
        issues.push({ sie_dim_no: dimNo, code, reason: 'archived_dimension', ...named(dimNo) })
      }
    } else {
      knownDimIds.push(dimId)
    }
  }

  // 3b. Value rows for every referenced (dimension, code) pair: one query.
  //     Filtering by the code union may return a same-named code under another
  //     referenced dimension; lookups below key on (dimension_id, code) so
  //     that cannot cause a false pass.
  if (knownDimIds.length > 0) {
    const allCodes = [...new Set([...union.values()].flatMap((codes) => [...codes]))]
    const values = () => supabase
      .from('dimension_values')
      .select('dimension_id, code, is_active')
      .eq('company_id', companyId)
      .in('dimension_id', knownDimIds)
    const { data: valueRows, error: valueError } = archivedOnly
      ? { data: await fetchAllRows(({ from, to }) => values().eq('is_active', false).order('id').range(from, to)), error: null }
      : await values().in('code', allCodes)

    if (valueError) return { issues: [], error: valueError }

    // NUL-escape-separated composite key: a NUL can never occur in a Postgres
    // text value, so (dimension_id, code) pairs stay unambiguous for any code.
    const activeByKey = new Map<string, boolean>()
    for (const row of (valueRows ?? []) as {
      dimension_id: string
      code: string
      is_active: boolean
    }[]) {
      activeByKey.set(`${row.dimension_id}\u0000${row.code}`, row.is_active)
    }

    for (const [dimNo, codes] of union) {
      const dimId = dimIdByNo.get(dimNo)
      if (!dimId || archivedDimNos.has(dimNo)) continue
      for (const code of codes) {
        const isActive = activeByKey.get(`${dimId}\u0000${code}`)
        if (isActive === undefined) {
          issues.push({ sie_dim_no: dimNo, code, reason: 'unknown_value', ...named(dimNo) })
        } else if (!isActive) {
          issues.push({ sie_dim_no: dimNo, code, reason: 'archived_value', ...named(dimNo) })
        }
      }
    }
  }

  return { issues, error: null }
}
