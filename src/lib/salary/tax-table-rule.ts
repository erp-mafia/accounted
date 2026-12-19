/**
 * Whether an employee's skatteavdrag is read from a skattetabell, so the
 * table must be on file: A-skatt from the main income. F-skatt, FA-skatt and
 * an unverified skattsedel have their own branch in the engine, a sidoinkomst
 * is withheld at a flat 30 %, and idrottsersättning below the year's limit
 * has no skatteavdrag at all (sports-compensation.ts).
 *
 * The jämkning fields follow the same answer: they replace the table, so the
 * employee form shows them in the same case (jamkning-patch.ts).
 */
export interface TaxTableFacts {
  f_skatt_status?: unknown
  is_sidoinkomst?: unknown
  sports_compensation?: unknown
}

export function needsTaxTable(employee: TaxTableFacts): boolean {
  return employee.f_skatt_status === 'a_skatt' && !employee.is_sidoinkomst && !employee.sports_compensation
}
