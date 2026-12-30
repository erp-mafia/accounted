/**
 * A pay file as read: what a time, staffing or HR system exported, before
 * anything is matched to the company's employees or pay types. The PAXml
 * reader (paxml.ts) and the CSV reader (csv.ts) both answer this shape.
 */

export type PayFileFormat = 'paxml' | 'csv'

/** One transaction of the file: a time row (tidtrans) or a pay row (lonetrans). */
export interface PayFileTransaction {
  /** 1-based position in the file's list of transactions, for messages. */
  position: number
  section: 'time' | 'pay'
  /** The code as written: a standard tidkod or lonkod, or the sender's own lonart. */
  code: string
  /** The sender's name for the code (benamning), if it gave one. */
  name: string | null
  /** The employee's number in the sending system (anstid). */
  employeeNumber: string | null
  /** The day, YYYY-MM-DD. A row over several days has from and to instead. */
  date: string | null
  from: string | null
  to: string | null
  /** HH:MM:SS: the shift a time row was worked in, if the sender gives it. */
  startTime: string | null
  endTime: string | null
  /** Whether the shift started the day after `date`; null when the file does not say (a time without a date). */
  startsNextDay: boolean | null
  /** Hours of a time row, or the quantity of a pay row. */
  quantity: number | null
  unitPrice: number | null
  amount: number | null
  /** Part of the day, 0-100, for an absence row over several days (omfattning). */
  extentPercent: number | null
  /** Cost centre, project and other dimensions: {sie_dim_no: code}. */
  dimensions: Record<string, string>
}

/** A row the reader could not use, by its position, in English. */
export interface PayFileProblem {
  position: number
  message: string
}

export interface ParsedPayFile {
  format: PayFileFormat
  /** PAXml's header version (1.2, 2.0, 2.2), null for CSV. */
  version: string | null
  /** The exporting program, if the file names it (programnamn). */
  program: string | null
  /** The company's org number as the file gives it, 10 or 12 digits. */
  orgNumber: string | null
  /** Names of the people the file lists, by employee number (the personal section). */
  people: Record<string, string>
  transactions: PayFileTransaction[]
  problems: PayFileProblem[]
}
