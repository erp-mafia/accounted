/**
 * Förändring av eget kapital as the årsredovisning prints it, for the
 * Förvaltningsberättelse step, which is a client component. The PDFs and the
 * iXBRL file build the table with equitySpecificationTable
 * (equity-specification.ts), and a client cannot import that module: it
 * reads the books and reaches the BAS reference data (the client-server-only
 * guard). This builds the same table from the same year with the same row
 * labels (equityMovementLabel, their one home), and a test holds the two
 * equal row for row, so the screen cannot show a table the PDF does not print.
 */
import { isZeroOre } from '@/lib/money'
import {
  EQUITY_MOVEMENT_KINDS,
  K3_OPENING_ADJUSTMENT_ROWS,
  adjustedOpeningBalance,
  equityBalanceLabel,
  equityMovementLabel,
  equityOpeningAdjustmentKinds,
  type EquityMovementKind,
  type EquityRowLabels,
} from '../equity-kinds'
import type { EquitySpecificationYear, EquityTable, EquityTableRow } from '../equity-specification'

/**
 * The year's table: opening balance, on a K3 year its opening adjustments
 * under their heading and the adjusted opening balance, each other kind of
 * movement the year has, closing balance.
 */
export function equityTableOnScreen(year: EquitySpecificationYear, rowLabels?: EquityRowLabels): EquityTable {
  const balance = (key: 'opening' | 'closing', label: string): EquityTableRow => ({
    key,
    label,
    cells: year.posts.map((post) => post[key]),
    total: year.totals[key],
    is_total: true,
  })
  const movement = (kind: EquityMovementKind): EquityTableRow[] => {
    const total = year.totals.movements[kind]
    const cells = year.posts.map((post) => post.movements[kind] ?? 0)
    // A kind the year never moved prints no row (a stated total, even zero, does).
    if (total === undefined && cells.every((cell) => isZeroOre(cell))) return []
    return [{ key: kind, label: equityMovementLabel(kind, rowLabels), cells, total: total ?? 0, is_total: false }]
  }
  const adjustmentKinds = equityOpeningAdjustmentKinds(rowLabels)
  const adjustments = adjustmentKinds.flatMap(movement)
  const adjusted: EquityTableRow[] =
    adjustments.length === 0
      ? []
      : [
          { key: 'opening_adjustments', label: K3_OPENING_ADJUSTMENT_ROWS.heading, cells: [], total: 0, is_total: false, is_heading: true },
          ...adjustments,
          {
            key: 'adjusted_opening',
            label: K3_OPENING_ADJUSTMENT_ROWS.adjusted,
            cells: year.posts.map((post) => adjustedOpeningBalance(post.opening, post.movements)),
            total: adjustedOpeningBalance(year.totals.opening, year.totals.movements),
            is_total: true,
          },
        ]
  const movements = EQUITY_MOVEMENT_KINDS.flatMap(({ kind }) => (adjustmentKinds.includes(kind) ? [] : movement(kind)))
  return {
    year: year.name,
    columns: year.posts.map(({ concept, label }) => ({ concept, label })),
    rows: [
      balance('opening', equityBalanceLabel('opening', rowLabels)),
      ...adjusted,
      ...movements,
      balance('closing', equityBalanceLabel('closing', rowLabels)),
    ],
  }
}
