/**
 * Whether a verifikat dated `date` can be the resultatavslut (the result
 * accounts against årets resultat) of a year ending `yearEnd`: on the year's
 * last day, and for a year ending 29 February also on the 28th, where a source
 * system that ends every year on 28 February dates it. The day rule of
 * result_closing_entry_ids (migration 20261219153000), for code that has the
 * verifikat at hand.
 */
export function isResultClosingDay(date: string, yearEnd: string): boolean {
  return date === yearEnd || (yearEnd.endsWith('-02-29') && date === `${yearEnd.slice(0, 4)}-02-28`)
}
