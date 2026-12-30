/**
 * The change rows of an edit of the årsredovisning (change-rows.ts): what is
 * stored set against what the save writes, value by value, each value of a
 * keyed field under the name the årsredovisning or its editor gives it.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { k2AssetPostLabel, k3AssetPostLabel } from '@/lib/bokslut/ixbrl/document/statements'
import { chunk } from '@/lib/utils'
import { changeLeaves, changeUnit, statedValue, type AnnualReportChangeRow, type ChangeValue } from './change-rows'
import { comparisonPostLabel } from './comparison-figures'
import type { AnnualReportProfile } from './compliance-types'
import { DISCLOSURE_REQUIREMENTS } from './disclosures'
import { equityMovementLabel, type EquityMovementKind } from './equity-kinds'
import { EQUITY_POST_LABELS } from './equity-specification'
import { FLERARSOVERSIKT_FIGURE_LABELS } from './flerarsoversikt-table'
import { fixedAssetStatedRowLabel } from './k2-fixed-asset-note'
import type { NarrativeOverrides, NarrativeRow } from './narrative-service'
import { editableNoteTitle, printsOwnNoteText } from './note-overrides'
import type { ComplianceUpdateInput } from './workflow-schemas'

/** The verifikat an equity classification is keyed by, as a person reads it. */
type VoucherNames = ReadonlyMap<string, string>

const STATED_YEAR_LABELS: Readonly<Record<string, string>> = {
  period_start: 'Räkenskapsårets första dag',
  net_revenue: FLERARSOVERSIKT_FIGURE_LABELS.net_revenue,
  result_after_financial: FLERARSOVERSIKT_FIGURE_LABELS.result_after_financial,
  balance_sheet_total: FLERARSOVERSIKT_FIGURE_LABELS.balance_sheet_total,
  soliditet_pct: FLERARSOVERSIKT_FIGURE_LABELS.soliditet,
}

/** The name of one value of a keyed field; its key when nothing names it, never nothing. */
function partName(field: string, path: readonly string[], vouchers: VoucherNames): string {
  const [key, sub, amount] = path
  switch (field) {
    case 'note_overrides':
      return editableNoteTitle(key) ?? key
    case 'disclosure_answers': {
      const requirement = DISCLOSURE_REQUIREMENTS.find(({ id }) => id === key)
      if (!requirement) return path.join(' / ')
      const asked: Record<string, string | undefined> = {
        applies: requirement.question,
        choice: requirement.question,
        text: requirement.textLabel,
        confirmed: requirement.confirmation,
        amounts: requirement.amounts?.find((one) => one.key === amount)?.label ?? amount,
      }
      return asked[sub] ? `${requirement.title}: ${asked[sub]}` : requirement.title
    }
    case 'equity_movement_overrides':
      return vouchers.get(key) ?? key
    case 'fixed_asset_note_rows':
      return `${k3AssetPostLabel(key) ?? k2AssetPostLabel(key) ?? key}: ${fixedAssetStatedRowLabel(key, sub)}`
    case 'previous_year_equity_movements':
      return `${EQUITY_POST_LABELS[key] ?? key}: ${equityMovementLabel(sub as EquityMovementKind, 'k3')}`
    case 'comparison_figures':
      return comparisonPostLabel(key) ?? key
    case 'flerarsoversikt_years':
      return `${key}: ${STATED_YEAR_LABELS[sub] ?? sub}`
    default:
      return path.join(' / ')
  }
}

/** A value that is a code of the document's own reads as the document's word for it. */
function printed(field: string, path: readonly string[], value: ChangeValue): ChangeValue {
  if (field === 'equity_movement_overrides') return equityMovementLabel(value as EquityMovementKind)
  if (field === 'disclosure_answers' && path[1] === 'choice') {
    const choices = DISCLOSURE_REQUIREMENTS.find(({ id }) => id === path[0])?.choices
    return choices?.find((choice) => choice.value === value)?.label ?? value
  }
  return value
}

const isKeyed = (value: unknown) => typeof value === 'object' && value !== null

function fieldRows(
  field: string,
  before: unknown,
  after: unknown,
  vouchers: VoucherNames,
  isPrinted: (path: readonly string[]) => boolean = () => true,
): AnnualReportChangeRow[] {
  const stored = new Map(changeLeaves(before).map((leaf) => [JSON.stringify(leaf.path), leaf]))
  const written = new Map(changeLeaves(after).map((leaf) => [JSON.stringify(leaf.path), leaf]))
  if (!isKeyed(before) && !isKeyed(after)) {
    const [from, to] = [before, after].map((value) => statedValue(field, value))
    const unit = changeUnit(field, [])
    return [{ field, before: from, after: to, ...(unit ? { unit } : {}), ...(from === to ? { unchanged: true as const } : {}) }]
  }
  const rows = [...new Map([...stored, ...written])].flatMap(([key, { path }]): AnnualReportChangeRow[] => {
    const [from, to] = [stored, written].map((leaves) => leaves.get(key)?.value ?? null)
    if (from === to) return []
    const unit = typeof (to ?? from) === 'number' ? changeUnit(field, path) : undefined
    return [
      {
        field,
        part: partName(field, path, vouchers),
        before: printed(field, path, from),
        after: printed(field, path, to),
        ...(unit ? { unit } : {}),
        ...(to !== null && !isPrinted(path) ? { not_printed: true as const } : {}),
      },
    ]
  })
  return rows.length > 0 ? rows : [{ field, before: null, after: null, unchanged: true }]
}

const NAMED_VOUCHERS_MAX = 200

async function voucherNames(supabase: SupabaseClient, companyId: string, ids: string[]): Promise<VoucherNames> {
  const entries: Array<{
    id: string
    voucher_series: string | null
    voucher_number: number | null
    entry_date: string
    description: string | null
  }> = []
  // The ids travel in the request's address, which has a limit, and the caller
  // chooses how many there are: past NAMED_VOUCHERS_MAX a row stands under its id.
  for (const some of chunk(ids.slice(0, NAMED_VOUCHERS_MAX), 100)) {
    const { data, error } = await supabase
      .from('journal_entries')
      .select('id, voucher_series, voucher_number, entry_date, description')
      .eq('company_id', companyId)
      .in('id', some)
    if (error) throw new Error(`Failed to read the verifikat of the equity classifications: ${error.message}`)
    entries.push(...(data ?? []))
  }
  return new Map(
    entries.map((entry) => [
      entry.id,
      [formatVoucher(entry), entry.entry_date, entry.description].filter(Boolean).join(' '),
    ]),
  )
}

/**
 * The rows of a narrative save: `written` is what it writes, its keyed fields
 * merged into the stored ones. `year` is how the year is reported, read when
 * the save holds own note texts: it settles which of them are printed.
 */
export async function narrativeChangeRows(
  supabase: SupabaseClient,
  companyId: string,
  stored: NarrativeRow | null,
  written: Partial<NarrativeOverrides>,
  year?: Parameters<typeof printsOwnNoteText>[1],
): Promise<AnnualReportChangeRow[]> {
  const before = (stored ?? {}) as Partial<Record<string, unknown>>
  const kinds = [stored?.equity_movement_overrides, written.equity_movement_overrides].map((kindOf) => kindOf ?? {})
  const reclassified = written.equity_movement_overrides
    ? Object.keys({ ...kinds[0], ...kinds[1] }).filter((id) => kinds[0][id] !== kinds[1][id])
    : []
  const vouchers = await voucherNames(supabase, companyId, reclassified)
  return Object.entries(written).flatMap(([field, after]) =>
    fieldRows(field, before[field], after, vouchers, ([key]) => field !== 'note_overrides' || !year || printsOwnNoteText(key, year)),
  )
}

/** The confirmations a save records or withdraws, stored as the time they were given. */
const CONFIRMED_AT = {
  narrative_confirmed: 'narrative_confirmed_at',
  k2_assessment_confirmed: 'k2_assessment_confirmed_at',
  signer_roster_confirmed: 'signer_roster_confirmed_at',
} as const

/** The rows of a compliance save, with the answers it clears (`clears`) that hold something now. */
export function complianceChangeRows(
  stored: AnnualReportProfile,
  input: ComplianceUpdateInput,
  clears: ReadonlyArray<keyof AnnualReportProfile>,
): AnnualReportChangeRow[] {
  const cleared = clears.filter((field) => stored[field] !== null)
  const sent = Object.entries(input).filter(([field]) => !(clears as readonly string[]).includes(field))
  return [...sent, ...cleared.map((field) => [field, null] as const)].flatMap(([field, after]) => {
    const before =
      field in CONFIRMED_AT
        ? stored[CONFIRMED_AT[field as keyof typeof CONFIRMED_AT]] !== null
        : stored[field as keyof AnnualReportProfile]
    // Confirming again stores a new time, which is what lets the report be locked again.
    if (field in CONFIRMED_AT && before && after) return [{ field, before: true, after: true, renewed: true as const }]
    return fieldRows(field, before, after, new Map())
  })
}
