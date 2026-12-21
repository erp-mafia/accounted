/**
 * The dimensions bag of a line, as plain functions: what a tag may hold and
 * how a bag is normalized. Apart from the Zod schemas built on the same rule
 * (./dimension-resolver.ts), so a page whose first load checks a filter in its
 * address, sums lines (./line-balance.ts) or builds a template's lines
 * (./template-library.ts) does not load Zod.
 */

/** SIE dimension numbers with first-class mirror columns. */
export const DIM_COST_CENTER = '1'
export const DIM_PROJECT = '6'

export type LineDimensions = Record<string, string>

/** A SIE dimension number: canonical, no leading zeros. */
export const DIMENSION_KEY_RE = /^[1-9]\d*$/
/** An object code: no characters that break SIE field framing. */
export const DIMENSION_CODE_RE = /^[^"{}]+$/
/** In characters (code points), as Zod's max() counts them, not UTF-16 units. */
export const DIMENSION_CODE_MAX_LENGTH = 40

/** Whether one dimension number and code pass DimensionsBagSchema as a bag of their own. */
export function isDimensionTag(dimNo: string, code: string): boolean {
  return DIMENSION_KEY_RE.test(dimNo) && DIMENSION_CODE_RE.test(code) && [...code].length <= DIMENSION_CODE_MAX_LENGTH
}

export interface DimensionAliasInput {
  dimensions?: LineDimensions | null
  cost_center?: string | null
  project?: string | null
}

/**
 * Merge the explicit `dimensions` bag with the deprecated cost_center/project
 * aliases into one canonical map. The explicit bag wins per key; aliases only
 * fill keys the bag does not set. Empty/blank values and non-numeric keys are
 * dropped so the stored map never carries junk entries.
 */
export function normalizeLineDimensions(line: DimensionAliasInput): LineDimensions {
  const out: LineDimensions = {}

  const costCenter = line.cost_center?.trim()
  if (costCenter) out[DIM_COST_CENTER] = costCenter
  const project = line.project?.trim()
  if (project) out[DIM_PROJECT] = project

  if (line.dimensions) {
    for (const [key, value] of Object.entries(line.dimensions)) {
      if (!/^\d+$/.test(key) || Number(key) < 1) continue
      // Canonical numeric form: '01' and '1' must land on the same key, or
      // lineDimensionColumns misses the mirror and reports split the value.
      const dimNo = String(Number(key))
      const trimmed = typeof value === 'string' ? value.trim() : ''
      if (!trimmed) {
        // Explicit empty string in the bag means "clear this dimension": it
        // must also override a non-empty alias, so remove any alias-filled key.
        delete out[dimNo]
        continue
      }
      out[dimNo] = trimmed
    }
  }

  return out
}

/**
 * Merge a line/item-level dimensions bag over a document-level default
 * (producers, PR7: invoice default_dimensions under item.dimensions). The
 * override wins per key; an explicit empty-string override clears the key:
 * the same clear-semantics as normalizeLineDimensions, which does the final
 * cleanup. Returns undefined when the merged bag is empty so callers can
 * assign it to an optional field without writing `{}` noise.
 */
export function mergeDimensionBags(
  base?: LineDimensions | null,
  override?: LineDimensions | null
): LineDimensions | undefined {
  if (!base && !override) return undefined
  const merged = normalizeLineDimensions({
    dimensions: { ...(base ?? {}), ...(override ?? {}) },
  })
  return Object.keys(merged).length > 0 ? merged : undefined
}
