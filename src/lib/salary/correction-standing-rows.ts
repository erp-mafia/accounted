/**
 * The benefits and recurring lines a correction pays with another amount than
 * the month it corrects.
 *
 * Both payslips derive these rows from the employee (run-calculation.ts, 8d
 * and 8d3), and the correction reads the employee as they are today. One that
 * was removed since the month was paid, or given other dates or another
 * amount, changes a month it applied to. Only a person knows which of the two
 * is right, so nothing is changed: the run says both amounts.
 *
 * Amounts are compared, not rows: a benefit removed and added again, or
 * replaced by another of its kind, is the same pay.
 */
import { roundOre } from '@/lib/money'
import { formatCurrency } from '@/lib/utils'
import { isCalculatedLine } from './calculated-line-items'
import type { BilingualWarning } from './entered-hours-warnings'

/** A payslip row: what the comparison reads of it. */
export interface ComparedRow {
  item_type: string
  description: string
  amount: number
  calculation_source?: string | null
  source_benefit_id?: string | null
  source_recurring_line_id?: string | null
  source_pay_input_id?: string | null
}

export interface StandingRowChange {
  /** What the rows are called, on either payslip. */
  descriptions: string[]
  corrected: number
  correction: number
}

const isStanding = (row: ComparedRow) => Boolean(row.source_benefit_id || row.source_recurring_line_id)

/** One change per kind of row that the employee's benefits and recurring lines no longer give the same amount of. */
export function standingRowChanges(corrected: readonly ComparedRow[], correction: readonly ComparedRow[]): StandingRowChange[] {
  const sum = (rows: readonly ComparedRow[]) => roundOre(rows.reduce((total, row) => total + row.amount, 0))
  // What a person entered on the payslip counts too: a row typed there instead settles the month.
  const paid = (rows: readonly ComparedRow[]) => sum(rows.filter((row) => isStanding(row) || !isCalculatedLine(row)))
  const standing = [...corrected, ...correction].filter(isStanding)
  return [...new Set(standing.map((row) => row.item_type))].flatMap((itemType) => {
    const [before, now] = [corrected, correction].map((rows) => rows.filter((row) => row.item_type === itemType))
    if (sum(before.filter(isStanding)) === sum(now.filter(isStanding)) || paid(before) === paid(now)) return []
    const descriptions = standing.filter((row) => row.item_type === itemType).map((row) => row.description)
    return [{ descriptions: [...new Set(descriptions)], corrected: paid(before), correction: paid(now) }]
  })
}

/** The run's warning, or null without any. */
export function standingRowChangesWarning(changes: ReadonlyArray<StandingRowChange & { employee: string }>): BilingualWarning | null {
  if (changes.length === 0) return null
  const list = (inCorrection: string) =>
    changes
      .map(
        (change) =>
          `${change.employee} (${change.descriptions.map((description) => `"${description}"`).join(', ')}: ` +
          `${formatCurrency(change.corrected)}, ${inCorrection} ${formatCurrency(change.correction)})`,
      )
      .join(', ')
  return {
    sv:
      `Förmåner eller återkommande lönerader har andra belopp i rättelsen än i månaden som rättas: ${list('i rättelsen')}. ` +
      'Rättelsen läser dem på den anställda som de är i dag. Stämmer de inte för månaden som rättas, ändra dem där och beräkna om. ' +
      'En som är borttagen läggs till igen med Gäller från och Gäller till.',
    en:
      `Benefits or recurring lines have other amounts in the correction than in the month being corrected: ${list('in the correction')}. ` +
      'The correction reads them on the employee as they are today. If they are not right for the month being corrected, change them there and calculate again. ' +
      'One that has been removed is added again with Valid from and Valid to.',
  }
}
