import { sourceRefText } from '@/lib/documents/filename-voucher-ref'
import type { SIEVoucher } from '@/lib/import/types'

/**
 * What the booked text says of the file's voucher where the entry's number,
 * date or rows no longer do: a repeated number, one the books cannot hold as
 * a number (31A, numberText), and a voucher booked by its rows' months
 * (sie-voucher-months.ts). `date` is the entry's. The verifikat
 * search reads it, an append compares it (sie_append_plan), and a voucher's
 * parts are found by it (furtherPartOf): with another wording, a voucher that
 * is already booked would look like a changed one.
 */
export function sourceNote(
  { series, number, numberText, numberRepeated, byMonth }: Pick<SIEVoucher, 'series' | 'number' | 'numberText' | 'numberRepeated' | 'byMonth'>,
  date: string,
): string | null {
  const notes: string[] = []
  // Said once, by the first note that tells of the file.
  const inFile = (note: string) => notes.push(notes.some((said) => said.endsWith(' i filen')) ? note : `${note} i filen`)
  const inSeries = series?.trim() ?? ''
  if (numberText !== undefined) {
    // On every part, the first too: no entry has it as its number.
    inFile(`${inSeries}${numberText}`)
  } else if (numberRepeated) {
    // A part is told from the parts of every other voucher by this alone: TR11-1 is not TR1's 11, nor the second T1 the first.
    inFile(byMonth ? sourceRefText(inSeries, number) : `${inSeries}${number}`)
    if (!byMonth || byMonth.repeated) notes.push('numret upprepas')
  }
  if (byMonth) {
    if (byMonth.fileDate !== date) inFile(`daterad ${byMonth.fileDate}`)
    if (byMonth.parts > 1) notes.push(`del ${byMonth.part} av ${byMonth.parts}`)
    if (byMonth.keptRows) {
      const { from, to } = byMonth.keptRows
      inFile(`rader daterade ${from === to ? from : `${from} till ${to}`}`)
    }
  }
  return notes.length ? notes.join(', ') : null
}

/** How sourceNote ends the text of a further part, after the voucher's name. The database reads it the same way. */
const AFTER_THE_NAME = String.raw` i filen, daterad (\d{4}-\d{2}-\d{2}), del (\d{1,2}) av (\d{1,2})\)$`
const FURTHER_PART = new RegExp(String.raw`(\d{1,15})${AFTER_THE_NAME}`)
/** No less than what FURTHER_PART takes. The text before it is as long as the file made it, and is not searched. */
const LONGEST_END = 80

/**
 * Which part of which voucher a verifikat without a number of the file's is,
 * read from its text and its series in the file, or null. Null too for a part
 * of a voucher whose number the file had used before: the number is another
 * voucher's, and the text says so.
 */
export function furtherPartOf(description: string, series: string): { number: number; part: number; parts: number } | null {
  const said = FURTHER_PART.exec(description.slice(-LONGEST_END))
  if (!said) return null
  const number = Number(said[1])
  const byMonth = { fileDate: said[2], part: Number(said[3]), parts: Number(said[4]) }
  // Word for word what the import writes. A further part is always dated in another month than the file's voucher.
  const note = sourceNote({ series, number, numberRepeated: true, byMonth }, '')
  return byMonth.part > 1 && description.endsWith(`(${note})`) ? { number, part: byMonth.part, parts: byMonth.parts } : null
}

/**
 * The regular expression the database finds the further parts of these
 * vouchers by. A text it finds is not yet a part: furtherPartOf says which.
 */
export function furtherPartsPattern(vouchers: ReadonlyArray<{ series: string | null; number: number }>): string {
  const names = vouchers.map(({ series, number }) => sourceRefText(series, number).replace(/[\\^$.|?*+()[\]{}]/g, '\\$&'))
  return String.raw`\((${names.join('|')})${AFTER_THE_NAME}`
}
