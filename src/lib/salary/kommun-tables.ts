/**
 * Which skattetabell a kommun's tax rate gives, from Skatteverket's open data.
 * The rate is decided for one year at a time, so the answer is always for a
 * year.
 */
import { fetchKommunTaxRates } from './tax-tables'

/** A kommun's name as its spellings compare: "VALLENTUNA" and "Vallentuna kommun" are one. */
export function normalizeKommunName(value: string): string {
  return value
    .toLowerCase()
    .trim()
    .replace(/\s+kommun$/, '')
    .replace(/\s+/g, ' ')
}

const byYear = new Map<number, ReadonlyMap<string, number>>()

/**
 * Kommun (normalizeKommunName) -> table number in `year`, read once per year
 * per process. Throws when Skatteverket does not answer; a year it has not
 * published is empty, and is asked about again the next time.
 */
export async function kommunTableNumbers(year: number): Promise<ReadonlyMap<string, number>> {
  const known = byYear.get(year)
  if (known) return known
  const tables = new Map<string, number>()
  for (const entry of await fetchKommunTaxRates(year)) tables.set(normalizeKommunName(entry.kommun), entry.tableNumber)
  if (tables.size > 0) byYear.set(year, tables)
  return tables
}

/** Forgets what was read. Used in tests. */
export function clearKommunTables(): void {
  byYear.clear()
}
