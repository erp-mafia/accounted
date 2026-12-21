import { cashFlowRowPrinted } from '@/lib/bokslut/ixbrl/k3-adapters'
import type { K3CashFlowInput } from '@/lib/bokslut/ixbrl/types'
import { KASSAFLODESANALYS_SECTION_HEADINGS } from '@/lib/reports/kassaflodesanalys-layout'
import type { StatementRow } from '../types'

/**
 * The kassaflödesanalys as the Balansräkning step shows it: the rows the
 * document prints (cashFlowRowPrinted, as the PDF and the iXBRL file), with
 * the heading of each section before its rows. A section's subtotal and total,
 * and a line under its own parts, read as totals; årets kassaflöde and likvida
 * medel at the year's end close the statement.
 */
export function cashFlowStatementRows(cashFlow: Pick<K3CashFlowInput, 'rows'>): StatementRow[] {
  const printed = cashFlow.rows.filter(cashFlowRowPrinted)
  return printed.flatMap((row, index): StatementRow[] => {
    const heading =
      index === 0 || printed[index - 1].section !== row.section ? KASSAFLODESANALYS_SECTION_HEADINGS[row.section] : null
    const line: StatementRow = {
      label: row.label,
      current: row.current,
      previous: row.previous,
      ...((row.kind === 'line' && !row.detailRows) || row.kind === 'detail' ? {} : { is_total: true }),
      indent: row.section === 'likvida_medel' ? 0 : 1,
    }
    return heading ? [{ label: heading, current: null, previous: null, is_heading: true, indent: 0 }, line] : [line]
  })
}

/** Whether the statement carries the comparative year (the step shows its column only then). */
export function cashFlowHasPreviousYear(cashFlow: Pick<K3CashFlowInput, 'rows'>): boolean {
  return cashFlow.rows.some((row) => row.previous !== null)
}
