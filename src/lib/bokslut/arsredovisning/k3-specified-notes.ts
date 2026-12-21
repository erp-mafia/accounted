import { existingFonderFromTrialBalance, PFOND_MAX_HOLD_YEARS } from '@/lib/bokslut/reserves/periodiseringsfond-service'
import { roundingDifferenceTaker, roundWhole } from '@/lib/bokslut/ixbrl/whole-kronor'
import { roundOre } from '@/lib/money'
import type { SecurityKindSum } from '@/lib/commitments/note-text'
import type { SecurityKind } from '@/lib/commitments/types'
import type { TrialBalanceRow } from '@/types'
import { noteFiguresBody, type NoteFigureRow, type NoteFigures, type NoteFigureTuple } from './note-figures'
import { formatNoteKronor } from './pdf-format'
import type { NoteEntry } from './types'

/**
 * The K3 notes whose rows are the company's own (one per type of säkerhet,
 * per type of eventualförpliktelse, per periodiseringsfond) above a fixed
 * sum. The K3 taxonomy holds each such row as a tuple, a table row whose
 * concepts repeat, and the sum as a concept of its own (tuple content model
 * 2021-10-31, rev 2021-12-10; K3 element list, rev 2026-08-31, sheet Noter).
 * Bolagsverket's K3 example 1 gives the same three notes the same way (Not
 * 12, 14 and 15).
 *
 * One column, the balansdag: a mindre företag gives jämförelsetal only in a
 * note on merged posts (K3 3.5, kommentaren).
 */

type AmountRow = Extract<NoteFigureRow, { kind: 'amount' }>

/**
 * Rows printed in whole kronor that add up to the printed total: each its
 * own amount rounded, the difference to the total a krona at a time to a row
 * with öre (roundingDifferenceTaker). Null when the difference is more than
 * rounding.
 */
function wholeKronorParts(exact: readonly number[], total: number): number[] | null {
  const parts = exact.map((amount, key) => ({ key, exact: amount, shown: roundWhole(amount) }))
  let difference = total - parts.reduce((sum, part) => sum + part.shown, 0)
  while (difference !== 0) {
    const step = Math.sign(difference)
    const taker = roundingDifferenceTaker(parts, step)
    if (taker === undefined) return null
    parts[taker].shown += step
    difference -= step
  }
  return parts.map((part) => part.shown)
}

// ─── Ställda säkerheter and eventualförpliktelser ─────────────────────────

/**
 * The value of the taxonomy's vallista (StalldaSakerheterList) for a type
 * the register holds. The two types without one are wider than any value of
 * the list: it divides what is bought under äganderättsförbehåll into
 * transportfordon, maskiner och inventarier and other assets, and "andra
 * ställda säkerheter" leaves out the aktier, bankmedel and varulager the
 * register's type takes in. Their row gives the amount, and its type in
 * words only.
 */
const PLEDGED_SECURITY_MEMBER: Partial<Record<SecurityKind, string>> = {
  foretagsinteckning: 'StalldaSakerheterForetagsinteckningarMember',
  fastighetsinteckning: 'StalldaSakerheterFastighetsinteckningarMember',
  belanad_fordran: 'StalldaSakerheterBelanadeFordringarMember',
}

/** The tables of the note: for the company's own skulder and avsättningar, and for group companies (ÅRL 5 kap. 16 §). */
const PLEDGED_SECURITY_TABLES = [
  { of: (row: SecurityKindSum) => !row.for_group_company && row.for_own_agreement, heading: 'För egna skulder och avsättningar', concept: 'StalldaSakerheterEgnaSkulderAvsattningar' },
  {
    of: (row: SecurityKindSum) => row.for_group_company,
    heading: 'Till förmån för koncernföretag',
    concept: 'StalldaSakerheterFormanKoncernIntresseGemensamtStyrdaForetag',
  },
] as const

/** The sums with whole kronor that add up to the rounded total, as the register's text gives it. */
function inWholeKronor(sums: readonly SecurityKindSum[]): { rows: SecurityKindSum[]; total: number } {
  const total = roundWhole(sums.reduce((sum, row) => sum + row.amount, 0))
  const shown = wholeKronorParts(sums.map((row) => row.amount), total)
  return { rows: sums.map((row, index) => ({ ...row, amount: shown?.[index] ?? roundWhole(row.amount) })), total }
}

/**
 * Ställda säkerheter from the register (ÅRL 5 kap. 14 §; K3 8.6A: the
 * redovisat värde of what is pledged, the nominal amount of an inteckning,
 * as the register asks for them). Only what the register links to one of the
 * company's own agreements stands, and is tagged, under "För egna skulder och
 * avsättningar". The register asks no more than whether a security is for a
 * koncernföretag, so any other may be for an intresseföretag's or an owner's
 * debt: its row stands first, under no heading, with its type and amount and
 * no claim of whom it is for. Null when nothing is registered.
 */
export function pledgedSecurityFigures(sums: readonly SecurityKindSum[]): NoteFigures | null {
  if (sums.length === 0) return null
  const { rows, total } = inWholeKronor(sums)
  return {
    rows: [
      ...rows
        .filter((row) => !PLEDGED_SECURITY_TABLES.some((table) => table.of(row)))
        .map((row): AmountRow => ({ kind: 'amount', label: row.label, concept: null, amount: row.amount })),
      ...PLEDGED_SECURITY_TABLES.flatMap((table): NoteFigureRow[] => {
        const given = rows.filter(table.of)
        if (given.length === 0) return []
        return [
          { kind: 'heading', label: table.heading },
          ...given.map((row): AmountRow => {
            const member = PLEDGED_SECURITY_MEMBER[row.kind]
            return {
              kind: 'amount',
              label: row.label,
              concept: table.concept,
              amount: row.amount,
              tuple: { name: `${table.concept}Tuple`, type: member ? { concept: 'StalldaSakerheterList', member } : null },
            }
          }),
        ]
      }),
      { kind: 'amount', label: 'Summa ställda säkerheter', concept: 'StalldaSakerheter', amount: total, sum: true, ofNote: true },
    ],
    comment: null,
    commentConcept: null,
  }
}

/**
 * Eventualförpliktelser from the register (ÅRL 5 kap. 15 §; K3 21.16A: the
 * sum). The taxonomy's table does not say for whom, so what was given for
 * koncernföretag (ÅRL 5 kap. 16 §) is said in the comment. Null when
 * nothing is registered.
 */
export function contingentLiabilityFigures(sums: readonly SecurityKindSum[]): NoteFigures | null {
  if (sums.length === 0) return null
  const { rows, total } = inWholeKronor(sums)
  const labels = [...new Set(rows.map((row) => row.label))]
  const amountOf = (held: readonly SecurityKindSum[]) => held.reduce((sum, row) => sum + row.amount, 0)
  const forGroup = amountOf(rows.filter((row) => row.for_group_company))
  return {
    rows: [
      ...labels.map((label): AmountRow => ({
        kind: 'amount',
        label,
        concept: 'EventualForpliktelserPerTyp',
        amount: amountOf(rows.filter((row) => row.label === label)),
        tuple: { name: 'EventualForpliktelserTuple', type: { concept: 'EventualForpliktelserTyp', text: label } },
      })),
      { kind: 'amount', label: 'Summa eventualförpliktelser', concept: 'EventualForpliktelser', amount: total, sum: true },
    ],
    comment: forGroup > 0 ? `Varav till förmån för koncernföretag ${formatNoteKronor(forGroup)} kr.` : null,
    commentConcept: forGroup > 0 ? 'NotEventualForpliktelserKommentar' : null,
  }
}

/** What a note prints: its figures, the body the same as text; without figures the company's own text, or "Inga.". */
export function specifiedNoteBody(figures: NoteFigures | null, text: string | null): Pick<NoteEntry, 'body' | 'figures'> {
  return figures ? { body: noteFiguresBody(figures), figures } : { body: text || 'Inga.' }
}

// ─── Periodiseringsfonder ─────────────────────────────────────────────────

/** The balance sheet post the funds add up to (ÅRL bilaga 1, B. Obeskattade reserver). */
export const TAX_ALLOCATION_RESERVES_POST = 'Periodiseringsfonder'

/**
 * The periodiseringsfonder left on the balansdag, each with the year it was
 * set aside: the taxonomy's PerioderingsfonderSpecifikationTuple,
 * "Specifikation av kvarvarande periodiseringsfonder med belopp per
 * räkenskapsår då avsättning gjorts", and their sum, the balance sheet post.
 *
 * No rule asks a mindre företag for the note, so it is given only when it is
 * whole: every fund on an account that names its year (BAS 2120-2139,
 * cohortYearFromAccount) and that year one a fund can be left from (at most
 * six years back, IL 30 kap. 7 §; the accounts repeat every ten years), no
 * account whose own name gives another year, and the funds adding up to the
 * post as printed. A fund on 2110, which names no year, or an account outside
 * the fund accounts in the post, gives no note.
 */
export function taxAllocationReservesNote(input: {
  /** The year's full trial balance, year-end entries included. */
  rows: readonly TrialBalanceRow[]
  periodEnd: string
  /** The balance sheet post an account is presented in. */
  postOfAccount: (account: string) => string | null
  /** The post as the balance sheet prints it (whole kronor); undefined when it does not print it. */
  printed: number | undefined
}): NoteEntry | null {
  const { printed } = input
  if (!printed) return null
  const funds = existingFonderFromTrialBalance(input.rows, input.periodEnd).filter((fund) => fund.balance !== 0)
  const closingYear = Number(input.periodEnd.slice(0, 4))
  const byYear = new Map<number, number>()
  for (const { account_number: account, cohort_year: year, balance } of funds) {
    if (year === null || year > closingYear || year < closingYear - PFOND_MAX_HOLD_YEARS || balance < 0) return null
    const named = input.rows.find((row) => row.account_number === account)?.account_name.match(/(?<!\d)20\d{2}(?!\d)/g)
    if (named && !named.includes(String(year))) return null
    byYear.set(year, roundOre((byYear.get(year) ?? 0) + balance))
  }
  const onPost = input.rows
    .filter((row) => input.postOfAccount(row.account_number) === TAX_ALLOCATION_RESERVES_POST)
    .reduce((sum, row) => sum + (row.closing_credit || 0) - (row.closing_debit || 0), 0)
  if (roundOre(onPost) !== roundOre([...byYear.values()].reduce((sum, amount) => sum + amount, 0))) return null
  const years = [...byYear.keys()].sort((a, b) => a - b)
  const shown = wholeKronorParts(years.map((year) => byYear.get(year)!), printed)
  if (!shown) return null

  const tupleOf = (year: number): NoteFigureTuple => ({
    name: 'PerioderingsfonderSpecifikationTuple',
    type: { concept: 'PerioderingsfonderSpecifikationFondAr', text: String(year) },
  })
  const figures: NoteFigures = {
    rows: [
      ...years.map((year, index): AmountRow => ({
        kind: 'amount',
        label: `Periodiseringsfond ${year}`,
        concept: 'PerioderingsfonderSpecifikation',
        amount: shown[index],
        tuple: tupleOf(year),
      })),
      { kind: 'amount', label: 'Summa periodiseringsfonder', concept: TAX_ALLOCATION_RESERVES_POST, amount: printed, sum: true },
    ],
    comment: null,
    commentConcept: null,
  }
  return { number: 0, title: 'Periodiseringsfonder', body: noteFiguresBody(figures), figures }
}
