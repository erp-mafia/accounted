/**
 * The decided charges the tax deadlines take from a synced skattekonto: the
 * kvarskatt of a slutskatteberäkning and each month's debiterad
 * preliminärskatt, on the förfallodag Skatteverket gives and with its amount.
 *
 * Skatteverket's kommande transaktioner are "beslutade skatter och avgifter
 * som kommer bokföras på respektive förfallodatum" (Skattekonto via API,
 * dokumentversion 1.0.7, 4.1.3); skattekonto-sync keeps them in
 * skattekonto_transactions with status 'upcoming'. A row booked today is read
 * too: on its förfallodag the charge is booked, and the day's deadline must
 * not go with it (a kvarskatt only when today is a förfallodag, see below).
 *
 * Kvarskatt. When the slutskatteberäkning shows tax to pay, the slutlig skatt
 * and the amounts deducted from it or added to it (SFL 56 kap. 9 §: debiterad
 * F-skatt, avdragen A-skatt, ...) are registered together on the förfallodag
 * of the slutlig skatt (SFL 61 kap. 5 § 1), so until then they are kommande
 * rows with that förfallodag. Skatteverket's kontoutdrag lists them so under
 * "Beslutade skatter som ännu inte har förfallit till betalning", each with
 * the same förfallodag and the same "Ränta fr.o.m." day: "Slutlig skatt
 * -185 656", "Tillgodoförd debiterad preliminärskatt 115 524", "Avdragen skatt
 * enligt kontrolluppgifter 15 002" (SKV 408 utgåva 13, p. 11). The kvarskatt
 * is what that group nets to. A momsdeklaration or an AGI due the same day
 * carries its own ränteberäkningsdag, so it never joins the group. The
 * kostnadsränta on the kvarskatt is not among the rows: it stands on the
 * besked ("På de beslut/besked som du har fått tidigare ser du den beräknade
 * räntan", same page).
 *
 * Debiterad preliminärskatt. A kommande debit whose text names
 * preliminärskatt and that is not part of a slutskatt group is that
 * förfallodag's F-skatt charge (SFL 62 kap. 4 §).
 */
import { roundOre } from '@/lib/money'
import { getNextBankingDay } from './swedish-holidays'

/** A skattekonto_transactions row as the deadlines read it. */
export interface SkattekontoRowForDeadlines {
  status: 'booked' | 'upcoming'
  transaktionsdatum: string
  /** Only on a kommande row. */
  forfallodatum: string | null
  ranteberakningsdatum: string | null
  transaktionstext: string
  /** Skatteverket's sign: negative is a debit. */
  belopp_skatteverket: number | string
}

/** One charge Skatteverket has decided, on its förfallodag. */
export interface SkattekontoDecidedCharge {
  /** YYYY-MM-DD, Skatteverket's förfallodag. */
  dueDate: string
  /** SEK to pay, above 0; null when the rows do not settle it. */
  amount: number | null
}

export interface SkattekontoDecidedCharges {
  /** One per förfallodag, earliest first. */
  kvarskatt: SkattekontoDecidedCharge[]
  /** One per förfallodag, earliest first; the amount is always known. */
  fSkatt: SkattekontoDecidedCharge[]
}

const SLUTLIG_SKATT = /slutlig skatt/i
const PRELIMINARY_TAX = /preliminärskatt/i

/** Whether a skattekonto row's text names debiterad preliminärskatt (F-skatt or särskild A-skatt). */
export function namesPreliminaryTax(text: string): boolean {
  return PRELIMINARY_TAX.test(text)
}

/**
 * Whether `iso` (YYYY-MM-DD) is a day slutlig skatt can fall due on: SFL
 * 62 kap. 9 § ("i januari den 17 och 26, i februari-juli den 12 och 26, i
 * augusti den 12, 17 och 26, i september-november den 12 och 26, samt i
 * december den 12 och 27"), moved to the next banking day as lag (1930:173)
 * moves it.
 */
function isSlutskattForfallodag(iso: string): boolean {
  const year = Number(iso.slice(0, 4))
  const month = Number(iso.slice(5, 7))
  const days = month === 1 ? [17, 26] : month === 8 ? [12, 17, 26] : month === 12 ? [12, 27] : [12, 26]
  return days.some((day) => {
    // Local noon: the day never shifts whatever the process time zone is.
    const due = getNextBankingDay(new Date(year, month - 1, day, 12))
    const dueIso = `${due.getFullYear()}-${String(due.getMonth() + 1).padStart(2, '0')}-${String(due.getDate()).padStart(2, '0')}`
    return dueIso === iso
  })
}

/** The day a row is (or was) booked on the skattekonto, when it is today or later; else null. */
function liveDueDate(row: SkattekontoRowForDeadlines, todayIso: string): string | null {
  const due = row.status === 'upcoming' ? row.forfallodatum ?? row.transaktionsdatum : row.transaktionsdatum
  return due >= todayIso ? due : null
}

/**
 * The kvarskatt and F-skatt charges in `rows` (one company's) due today or
 * later. A kvarskatt whose slutlig skatt row has no ränteberäkningsdag, or
 * whose group does not net to a debit, has no amount: its förfallodag still
 * stands.
 */
export function skattekontoDecidedCharges(
  rows: readonly SkattekontoRowForDeadlines[],
  todayIso: string,
): SkattekontoDecidedCharges {
  const live = rows.flatMap((row) => {
    const due = liveDueDate(row, todayIso)
    const amount = Number(row.belopp_skatteverket)
    if (due === null || !Number.isFinite(amount)) return []
    return [{ due, upcoming: row.status === 'upcoming', rate: row.ranteberakningsdatum, text: row.transaktionstext, amount }]
  })

  // The slutskatt groups: the förfallodag and ränteberäkningsdag of each
  // slutlig skatt row. A förfallodag whose slutlig skatt row has no
  // ränteberäkningsdag cannot be grouped, so its amount stays unknown.
  const groups = new Set<string>()
  const ungroupable = new Set<string>()
  const stillUpcoming = new Set<string>()
  for (const row of live) {
    if (!SLUTLIG_SKATT.test(row.text)) continue
    if (row.rate) groups.add(`${row.due}|${row.rate}`)
    else ungroupable.add(row.due)
    if (row.upcoming) stillUpcoming.add(row.due)
  }
  const inGroup = (row: (typeof live)[number]) => row.rate !== null && groups.has(`${row.due}|${row.rate}`)

  const kvarskattNet = new Map<string, number>()
  for (const row of live) {
    if (inGroup(row)) kvarskattNet.set(row.due, (kvarskattNet.get(row.due) ?? 0) + row.amount)
  }
  for (const due of ungroupable) if (!kvarskattNet.has(due)) kvarskattNet.set(due, 0)
  const kvarskatt = [...kvarskattNet].flatMap(([dueDate, net]) => {
    const amount = !ungroupable.has(dueDate) && net < 0 ? roundOre(-net) : null
    // A kommande slutlig skatt is tax to pay (61 kap. 5 § 1). One booked
    // today is a kvarskatt only when its group shows tax to pay and today is
    // a förfallodag of 62 kap. 9 §: a slutskatteberäkning that ends in a
    // credit (61 kap. 5 § 2), or one a surplus on the skattekonto covers
    // (6 §), is booked as soon as it is decided, on any day.
    return stillUpcoming.has(dueDate) || (amount !== null && isSlutskattForfallodag(dueDate))
      ? [{ dueDate, amount }]
      : []
  })

  const fSkattDebit = new Map<string, number>()
  for (const row of live) {
    if (row.amount >= 0 || inGroup(row) || SLUTLIG_SKATT.test(row.text) || !namesPreliminaryTax(row.text)) continue
    fSkattDebit.set(row.due, (fSkattDebit.get(row.due) ?? 0) - row.amount)
  }
  const fSkatt = [...fSkattDebit].map(([dueDate, debit]) => ({ dueDate, amount: roundOre(debit) }))

  const byDate = (a: SkattekontoDecidedCharge, b: SkattekontoDecidedCharge) => (a.dueDate < b.dueDate ? -1 : a.dueDate > b.dueDate ? 1 : 0)
  return { kvarskatt: kvarskatt.sort(byDate), fSkatt: fSkatt.sort(byDate) }
}

/**
 * The debiterad preliminärskatt the skattekonto shows for the förfallodagar
 * from `from` through `to` (YYYY-MM-DD), booked or kommande: every debit
 * whose text names preliminärskatt, less a credit that does (a debitering
 * lowered during the year), never a row of a slutskatt group (the
 * tillgodoförd preliminärskatt of a slutskatteberäkning is credited back, not
 * debited). Null when no such row falls in the window: the skattekonto does
 * not tell.
 */
export function debitedPreliminaryTaxBetween(
  rows: readonly SkattekontoRowForDeadlines[],
  from: string,
  to: string,
): number | null {
  const all = rows.flatMap((row) => {
    const amount = Number(row.belopp_skatteverket)
    if (!Number.isFinite(amount)) return []
    const due = row.status === 'upcoming' ? row.forfallodatum ?? row.transaktionsdatum : row.transaktionsdatum
    return [{ due, rate: row.ranteberakningsdatum, text: row.transaktionstext, amount }]
  })
  const groups = new Set(
    all.filter((row) => row.rate && SLUTLIG_SKATT.test(row.text)).map((row) => `${row.due}|${row.rate}`),
  )
  let debited = 0
  let seen = false
  for (const row of all) {
    if (row.due < from || row.due > to) continue
    if (SLUTLIG_SKATT.test(row.text) || !namesPreliminaryTax(row.text)) continue
    if (row.rate !== null && groups.has(`${row.due}|${row.rate}`)) continue
    debited -= row.amount
    seen = true
  }
  return seen ? roundOre(debited) : null
}
