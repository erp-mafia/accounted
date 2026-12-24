/**
 * Which declarations Skatteverket has booked on the company's own synced
 * skattekonto: the momsdeklaration of a period and the
 * arbetsgivardeklaration of a month, read from the row texts.
 *
 * The texts, as they stand on the skattekonto (read 2026-12-16):
 *   "Moms okt 2026"                      a month
 *   "Moms juli 2026 - sept 2026"         a quarter, or a räkenskapsår
 *   "Arbetsgivaravgift okt 2026"         the two rows of a month's AGI
 *   "Avdragen skatt okt 2026"
 * Months are written jan, febr, mars, april, maj, juni, juli, aug, sept,
 * okt, nov, dec. The whole text has to match: "Beslut 261103 moms ...",
 * "Skönsbeskattning moms ...", "Skattetillägg moms ..." and
 * "Förs.avgift moms/arbetsgivardeklaration ..." name the same period, and
 * exist without a declaration, so they never say that one was filed. Any
 * text this module does not know is no match.
 *
 * What Skatteverket has booked for a period's moms is another question, and
 * there a "Beslut ... moms <period>" counts: a corrected declaration does not
 * come as a second "Moms <period>" row but as a beslut on the same period
 * with the change, so the moms stands at the sum of them. Skattetillägg and
 * förseningsavgift are no moms, and stay out.
 *
 * A booked row is a fact to show, with one press that records the filing
 * (POST /api/deadlines/:id/complete). Nothing here completes a deadline.
 *
 * Client-safe: the reader only takes a client as an argument, the browser
 * client included. One read per page, matched in memory.
 */
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import type { SupabaseDataClient } from '@/lib/supabase/data-client'
import { roundOre } from '@/lib/money'

/** The fields of a skattekonto_transactions row the reading uses. */
export interface SkattekontoDeclarationRow {
  transaktionsdatum: string
  transaktionstext: string
  /** Skatteverket's sign: negative is a debit. */
  belopp_skatteverket: number | string
  /** 'booked', or 'upcoming' for one still to be booked; any other status is no Skatteverket row. */
  status: string
}

/** A declared period, first and last month as YYYY-MM. */
export interface DeclaredPeriod {
  kind: 'vat' | 'agi'
  from: string
  to: string
}

/** A declaration Skatteverket has booked. */
export interface BookedDeclaration extends DeclaredPeriod {
  /** YYYY-MM-DD, the newest day a row of the period was booked. */
  booked_on: string
  /**
   * What Skatteverket has booked for the period, the beslut on its moms
   * included, with the sign of ruta 49: positive to pay, negative to get
   * back. Null while a row for the period is still to be booked.
   */
  amount: number | null
}

/**
 * The month words on the skattekonto, lower case, short and whole. The one
 * list: the rows' settlement and matching read their months by it too
 * (extensions/general/skatteverket/lib/skattekonto-match.ts).
 */
export const SKATTEKONTO_MONTH_NUMBERS: Readonly<Record<string, number>> = {
  jan: 1, januari: 1,
  feb: 2, febr: 2, februari: 2,
  mars: 3,
  april: 4,
  maj: 5,
  juni: 6,
  juli: 7,
  aug: 8, augusti: 8,
  sep: 9, sept: 9, september: 9,
  okt: 10, oktober: 10,
  nov: 11, november: 11,
  dec: 12, december: 12,
}

const MONTH = '([a-zåäö]+) (\\d{4})'
const VAT_TEXT = new RegExp(`^moms ${MONTH}(?: - ${MONTH})?$`, 'i')
/** Before the period of a beslut that changes it: "Beslut 261103 ". */
const VAT_DECISION_PREFIX = /^beslut \d{6} (?=moms )/i
const AGI_TEXT = new RegExp(`^(?:arbetsgivaravgift|avdragen skatt) ${MONTH}$`, 'i')
/** The same before the month of an AGI: "Beslut 261215 ". */
const AGI_DECISION_PREFIX = /^beslut \d{6} (?=(?:arbetsgivaravgift|avdragen skatt) )/i

/** "sept", "2026" as 2026-09; null for a word that is no month. */
function monthKey(name: string, year: string): string | null {
  const month = SKATTEKONTO_MONTH_NUMBERS[name.toLowerCase()]
  return month ? `${year}-${String(month).padStart(2, '0')}` : null
}

const normalized = (transaktionstext: string) => transaktionstext.trim().replace(/\s+/g, ' ')

/** The declaration a skattekonto row's text is the booking of, or null. */
export function parseDeclaredPeriod(transaktionstext: string): DeclaredPeriod | null {
  const text = normalized(transaktionstext)
  const vat = VAT_TEXT.exec(text)
  const match = vat ?? AGI_TEXT.exec(text)
  if (!match) return null
  const from = monthKey(match[1], match[2])
  const to = vat && vat[3] ? monthKey(vat[3], vat[4]) : from
  if (!from || !to || from > to) return null
  return { kind: vat ? 'vat' : 'agi', from, to }
}

/**
 * The declarations among skattekonto rows, the newest period first. A row
 * booked before its period was over says nothing about the period's
 * declaration (it is filed after the period ends), a beslut does not either,
 * and one still to be booked is not booked: a period with nothing else is
 * left out. Only Skatteverket's rows count, booked or still to come: a row of
 * any other status (an event at Kronofogden, lib/skatteverket/
 * skattekonto-open-rows.ts) is no declaration.
 */
export function bookedDeclarations(rows: readonly SkattekontoDeclarationRow[]): BookedDeclaration[] {
  const periods = new Map<string, DeclaredPeriod & { booked_on: string | null; booked: number; upcoming: boolean }>()
  for (const row of rows) {
    if (row.status !== 'booked' && row.status !== 'upcoming') continue
    const text = normalized(row.transaktionstext)
    const decision = VAT_DECISION_PREFIX.test(text)
    const period = parseDeclaredPeriod(text.replace(VAT_DECISION_PREFIX, ''))
    if (!period) continue
    const key = `${period.kind}:${period.from}:${period.to}`
    const found = periods.get(key) ?? { ...period, booked_on: null, booked: 0, upcoming: false }
    periods.set(key, found)
    if (row.status === 'upcoming') {
      found.upcoming = true
      continue
    }
    found.booked = roundOre(found.booked - Number(row.belopp_skatteverket))
    if (decision || row.transaktionsdatum.slice(0, 7) <= period.to) continue
    if (found.booked_on === null || found.booked_on < row.transaktionsdatum) found.booked_on = row.transaktionsdatum
  }
  return [...periods.values()]
    .flatMap(({ kind, from, to, booked_on, booked, upcoming }) =>
      booked_on === null ? [] : [{ kind, from, to, booked_on, amount: upcoming ? null : booked }],
    )
    .sort((a, b) => (a.to === b.to ? 0 : a.to < b.to ? 1 : -1))
}

/** How many calendar months a period spans, both ends counted. */
function monthsIn({ from, to }: DeclaredPeriod): number {
  const index = (key: string) => Number(key.slice(0, 4)) * 12 + Number(key.slice(5, 7))
  return index(to) - index(from) + 1
}

/**
 * Whether a declared period is the one a tax_period label names, in the
 * deadline generator's format (lib/tax/deadline-config.ts).
 *
 * A quarter and a räkenskapsår match on their last month: a company's first
 * period starts with its registration ("Moms febr 2026 - mars 2026" is the
 * first quarter's declaration). The length keeps the cadences apart: one
 * month is a monthly declaration, two or three a quarterly one, more a
 * räkenskapsår's. What falls between (a single month for a quarterly
 * company) is no match.
 */
function isPeriodOfLabel(period: DeclaredPeriod, taxPeriod: string): boolean {
  if (/^\d{4}-\d{2}$/.test(taxPeriod)) return period.from === taxPeriod && period.to === taxPeriod
  const months = monthsIn(period)
  const quarter = /^(\d{4})-Q([1-4])$/.exec(taxPeriod)
  if (quarter) {
    const lastMonth = `${quarter[1]}-${String(Number(quarter[2]) * 3).padStart(2, '0')}`
    return period.to === lastMonth && (months === 2 || months === 3)
  }
  // "2026" is a calendar räkenskapsår, "2025/2026" one that ends in another
  // month of 2026.
  const year = /^(\d{4}\/)?(\d{4})$/.exec(taxPeriod)
  if (!year) return false
  const endsInDecember = period.to.endsWith('-12')
  return period.to.startsWith(year[2]) && endsInDecember === (year[1] === undefined) && months > 3
}

/** The booked declaration a moms or AGI deadline stands for, or null. */
export function bookedDeclarationFor(
  deadline: { tax_deadline_type?: string | null; tax_period?: string | null },
  booked: readonly BookedDeclaration[],
): BookedDeclaration | null {
  const type = deadline.tax_deadline_type ?? ''
  const kind = type.startsWith('moms_') ? 'vat' : type === 'arbetsgivardeklaration' ? 'agi' : null
  const taxPeriod = deadline.tax_period
  if (!kind || !taxPeriod) return null
  return booked.find((row) => row.kind === kind && isPeriodOfLabel(row, taxPeriod)) ?? null
}

/** The company's skattekonto rows whose text can name a declaration. */
function readDeclarationRows(supabase: SupabaseDataClient, companyId: string): Promise<SkattekontoDeclarationRow[]> {
  return fetchAllRows<SkattekontoDeclarationRow & { id: string }>(({ from, to }) =>
    supabase
      .from('skattekonto_transactions')
      .select('id, transaktionsdatum, transaktionstext, belopp_skatteverket, status')
      .eq('company_id', companyId)
      .or(
        'transaktionstext.like."Moms %",transaktionstext.like."Beslut % moms %",transaktionstext.like."Arbetsgivaravgift %",transaktionstext.like."Avdragen skatt %",transaktionstext.like."Beslut % arbetsgivaravgift %",transaktionstext.like."Beslut % avdragen skatt %"',
      )
      .order('id', { ascending: true })
      .range(from, to),
  )
}

/**
 * The declarations on the company's synced skattekonto, the newest period
 * first; empty when it syncs none. Throws when the rows cannot be read: the
 * caller goes on without the fact, never without its own list.
 */
export async function readBookedDeclarations(
  supabase: SupabaseDataClient,
  companyId: string,
): Promise<BookedDeclaration[]> {
  return bookedDeclarations(await readDeclarationRows(supabase, companyId))
}

/**
 * The months (YYYY-MM) an arbetsgivardeklaration shows for on the synced
 * skattekonto, for a caller that asks whether one may be missing. So it counts
 * more than a booked declaration: a row still to be booked, which Skatteverket
 * puts there once the declaration is filed, and a beslut on the month, which a
 * filed declaration at times comes as. A declaration with nothing to pay makes
 * no row at all. Throws when the rows cannot be read.
 */
export async function readAgiMonthsOnSkattekonto(
  supabase: SupabaseDataClient,
  companyId: string,
): Promise<ReadonlySet<string>> {
  const months = new Set<string>()
  for (const row of await readDeclarationRows(supabase, companyId)) {
    if (row.status !== 'booked' && row.status !== 'upcoming') continue
    const period = parseDeclaredPeriod(normalized(row.transaktionstext).replace(AGI_DECISION_PREFIX, ''))
    if (period?.kind === 'agi') months.add(period.to)
  }
  return months
}
