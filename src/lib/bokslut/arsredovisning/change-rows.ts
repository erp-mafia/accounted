/**
 * What an edit of the årsredovisning changes, as the approval card lists it:
 * a row per value, with what it held and what it becomes. The dry runs of the
 * narrative and the compliance profile (workflow-service.ts) state the rows,
 * and AnnualReportChangePreview prints them. No imports, so the card can read
 * them without the report builder.
 */

export type ChangeValue = string | number | boolean | null

export interface AnnualReportChangeRow {
  /** The field of the save (workflow-schemas.ts); the card names it. */
  field: string
  /** Which value of a field that holds several, as the årsredovisning or its editor names it (Swedish document text). */
  part?: string
  /** What is stored now; absent when the proposal does not say. */
  before?: ChangeValue
  after: ChangeValue
  unit?: 'kr' | 'percent'
  /** The save sends what is stored already. */
  unchanged?: true
  /** A confirmation given again: the answer is the same, its time is new. */
  renewed?: true
  /** The text is saved, and this year's årsredovisning does not print it. */
  not_printed?: true
}

export interface ChangeLeaf {
  path: string[]
  value: ChangeValue
}

/** Every value of a field, by its path: one without a path for a plain field, none for an empty one. */
export function changeLeaves(value: unknown, path: string[] = []): ChangeLeaf[] {
  if (value === null || value === undefined || value === '') return []
  if (typeof value === 'object') {
    return Object.entries(value).flatMap(([key, entry]) => changeLeaves(entry, [...path, key]))
  }
  return [{ path, value: value as ChangeValue }]
}

/** The texts a blank one is printed for as nothing. Every other blank text is read as none stated. */
const PRINTS_BLANK: ReadonlySet<string> = new Set(['description', 'important_events', 'resultatdisposition'])

/** A plain value as the report reads it: a blank text is '' where that prints nothing, else null. */
export function statedValue(field: string, value: unknown): ChangeValue {
  if (typeof value === 'string' && value.trim() === '') return PRINTS_BLANK.has(field) ? '' : null
  return (value ?? null) as ChangeValue
}

const KRONOR_FIELDS: ReadonlySet<string> = new Set([
  'proposed_dividend',
  'long_term_debt_over_five_years',
  'insatser_repayable_next_year',
  'forlagsinsatser_redeemable_two_years',
])

/** The unit of a number: every amount inside a keyed field is in kronor, except a stated year's soliditet. */
export function changeUnit(field: string, path: readonly string[]): AnnualReportChangeRow['unit'] {
  if (field === 'building_revenue_share_pct' || path.at(-1) === 'soliditet_pct') return 'percent'
  return path.length > 0 || KRONOR_FIELDS.has(field) ? 'kr' : undefined
}

/**
 * The rows of a staged edit. One staged before the dry run stated them holds
 * only what was sent: each value then stands under its key, without what it
 * replaces, and a field sent empty is one that is cleared.
 */
export function stagedChangeRows(preview: Record<string, unknown>): AnnualReportChangeRow[] {
  if (Array.isArray(preview.change_rows)) return preview.change_rows as AnnualReportChangeRow[]
  const sent = preview.changes
  if (!sent || typeof sent !== 'object') return []
  // The answers a "not a parent company" clears were always said, beside what was sent.
  const cleared = Array.isArray(preview.clears) ? preview.clears.map((field) => [String(field), null] as const) : []
  const values = Object.entries({ ...sent, ...Object.fromEntries(cleared) })
  return values.flatMap(([field, value]): AnnualReportChangeRow[] => {
    const leaves = sentLeaves(value)
    if (leaves.length === 0) return [{ field, after: statedValue(field, typeof value === 'string' ? value : null) }]
    return leaves.map(({ path, value: after }) => ({
      field,
      ...(path.length > 0 ? { part: path.join(' / ') } : {}),
      after,
      ...(typeof after === 'number' ? unitOf(field, path) : {}),
    }))
  })
}

/** As changeLeaves, with the keys a save clears (null) kept. */
function sentLeaves(value: unknown, path: string[] = []): ChangeLeaf[] {
  if (value === null || value === undefined || value === '') return path.length > 0 ? [{ path, value: null }] : []
  if (typeof value === 'object') return Object.entries(value).flatMap(([key, entry]) => sentLeaves(entry, [...path, key]))
  return [{ path, value: value as ChangeValue }]
}

function unitOf(field: string, path: readonly string[]): Pick<AnnualReportChangeRow, 'unit'> {
  const unit = changeUnit(field, path)
  return unit ? { unit } : {}
}
