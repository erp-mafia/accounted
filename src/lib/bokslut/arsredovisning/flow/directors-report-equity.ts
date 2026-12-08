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
import { EQUITY_MOVEMENT_KINDS, equityMovementLabel } from '../equity-kinds'
import type { EquitySpecificationYear, EquityTable, EquityTableRow } from '../equity-specification'

/** The year's table: opening balance, each kind of movement the year has, closing balance. */
export function equityTableOnScreen(year: EquitySpecificationYear, framework: 'k2' | 'k3' = 'k3'): EquityTable {
  const balance = (key: 'opening' | 'closing', label: string): EquityTableRow => ({
    key,
    label,
    cells: year.posts.map((post) => post[key]),
    total: year.totals[key],
    is_total: true,
  })
  const movements = EQUITY_MOVEMENT_KINDS.flatMap(({ kind }): EquityTableRow[] => {
    const total = year.totals.movements[kind]
    const cells = year.posts.map((post) => post.movements[kind] ?? 0)
    // A kind the year never moved prints no row (a stated total, even zero, does).
    if (total === undefined && cells.every((cell) => isZeroOre(cell))) return []
    return [{ key: kind, label: equityMovementLabel(kind, framework), cells, total: total ?? 0, is_total: false }]
  })
  return {
    year: year.name,
    columns: year.posts.map(({ concept, label }) => ({ concept, label })),
    rows: [balance('opening', 'Belopp vid årets ingång'), ...movements, balance('closing', 'Belopp vid årets utgång')],
  }
}
