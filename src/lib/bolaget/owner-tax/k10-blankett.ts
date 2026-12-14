/**
 * The K10 underlag laid out as Skatteverket's blankett K10 (SKV 2110): one
 * field per point with its fältkod, in hela kronor ("Ange belopp i hela
 * kronor", K10M-1-39-2026P4). The underlag view, its PDF and the SRU file
 * (k10-sru.ts) all read the blankett from here.
 *
 * Fältkoder per edition, from Skatteverket's field-name table for the
 * blankettblock (SKV 269, "Fältnamn på K10_SKV2110-39-04-26-01" for
 * 2026P4). An inkomstår whose edition Skatteverket has not published has no
 * blankett: its K10 is filled in by hand from the underlag.
 *
 * Whole kronor: each amount the underlag computes to the öre goes on the
 * blankett with the öre dropped (truncateToWholeKronor, the rule of every
 * SRU amount here), and the blankett's own sums and differences (1.6,
 * 2.2-2.10, 4.3, 4.4, 4.9-4.13, and 1.2 from section D) are worked out from
 * those whole-krona amounts as the blankett prints them, so it adds up. A
 * figure can therefore differ from the underlag's öre figure by a krona.
 * Amounts follow the teckenkonvention (Teknisk information om
 * filöverföring): positive, the sign printed on the blankett applies.
 * A field with nothing to report is left out ("Finns inga värden att
 * redovisa ska du inte lämna posten"), a zero included, as the other SRU
 * generators here do.
 *
 * Section B is left out when there is no dividend: the blankett says that
 * then 1.6 is the sparat utdelningsutrymme to next year.
 *
 * What the books cannot give stays with the owner, and owner_completes_sv
 * says what: the gränsbelopp of shares transferred in the year (1.5, 2.5)
 * and section C for a sale, the cross for an omräknat omkostnadsbelopp
 * (4558) when the omkostnadsbelopp was entered by hand, points 4.1-4.8 when
 * shares were acquired in the year before, and the subsidiaries (4.2, 4.6,
 * 4564-4567). The company's organisationsnummer (4530) is written by the
 * SRU file, which reads it.
 */
import { truncateToWholeKronor } from '@/lib/money'
import { sruBlankettType } from '@/lib/reports/sru/envelope'
import type { TransferOut } from './holding-periods'
import type { K10Input, K10LineKey, K10Result } from './k10-math'
import { OWN_PAY_CAP_MULTIPLE, PAYROLL_DEDUCTION_IBB, PAYROLL_SHARE, SERVICE_CEILING_IBB } from './k10-parameters'

/**
 * Per inkomstår: the field-name table its blankett follows, and the day
 * Filöverföring's production entry opens for its beskattningsperiod
 * (Nyheter från beskattningsperiod 2026P4: "2026P4 (INK1234 bilagor) ...
 * 2027-01-07"). A year without an entry has no blankett yet.
 */
const K10_EDITIONS: Readonly<Record<number, { table: string; filoverforing_opens: string }>> = {
  2026: { table: 'K10_SKV2110-39-04-26-01', filoverforing_opens: '2027-01-07' },
}

export interface K10BlankettField {
  /** The point on the blankett ('1.1'); null for the fields above section A. */
  point: string | null
  /** The fältkod. */
  code: string
  label_sv: string
  /** Hela kronor, or a number of shares for 4531 and 4532. */
  value: number
}

export interface K10Blankett {
  /** The blankettblock, e.g. K10-2026P4. */
  blankett: string
  /** Skatteverket's field-name table the fields follow. */
  edition: string
  /** The day Filöverföring takes the blankettblock's beskattningsperiod. */
  filoverforing_opens: string
  fields: K10BlankettField[]
  /** What the owner fills in on the blankett, in Swedish: the books do not hold it. */
  owner_completes_sv: string[]
}

export interface K10BlankettArgs {
  input: K10Input
  result: K10Result
  /** The owner or the spouse acquired shares in the year before: the löneunderlag counts from then (57:16 a). */
  payroll_part_year: boolean
  /** The owner's shares transferred to someone else in the inkomstår, from the aktiebok. */
  transfers_out: readonly TransferOut[]
  /** The company holds andelar i koncernföretag (1310-1318): the subsidiaries' pay goes in 4.2 and 4.6. */
  has_subsidiaries: boolean
}

/** The blankettblock for an inkomstår, or null when Skatteverket has not published its K10 yet. */
export function k10BlankettType(year: number): string | null {
  return K10_EDITIONS[year] ? sruBlankettType('K10', `${year}-12-31`) : null
}

const whole = truncateToWholeKronor

function kr(n: number): string {
  return `${new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 0 }).format(n).replace(/ /g, ' ')} kr`
}

/** The blankett K10 of one owner, or null for a year without a published edition. */
export function k10Blankett(args: K10BlankettArgs): K10Blankett | null {
  const { input, result } = args
  const p = input.params
  const blankett = k10BlankettType(p.income_year)
  const edition = K10_EDITIONS[p.income_year]
  if (!blankett || !edition) return null

  const prior = p.income_year - 1
  const fields: K10BlankettField[] = []
  const put = (point: string | null, code: string, label_sv: string, value: number) => {
    if (value > 0) fields.push({ point, code, label_sv, value })
  }
  const line = (key: K10LineKey) => result.lines.find((l) => l.key === key)?.amount ?? 0

  const shares = Math.max(0, input.shares_at_start)
  const totalShares = Math.max(0, input.total_shares_at_start)
  // Makar: the same pair computeK10 counts together (57:16 andra stycket).
  const spouse = input.spouse && input.spouse.shares_at_start > 0 && shares > 0 ? input.spouse : null
  const jointShares = shares + (spouse?.shares_at_start ?? 0)

  put(null, '4531', 'Antal ägda aktier vid årets ingång', shares)
  put(null, '4532', 'Totala antalet aktier i företaget vid årets ingång', totalShares)

  // D. Lönebaserat utrymme, worked out first: 1.2 is its result.
  const section: K10BlankettField[] = []
  const putD = (point: string, code: string, label_sv: string, value: number) => {
    if (value > 0) section.push({ point, code, label_sv, value })
  }
  let total: number
  if (!args.payroll_part_year) {
    const payroll = whole(Math.max(0, input.payroll_base.amount))
    putD('4.1', '4570', `Kontant ersättning under ${prior} till arbetstagare i företaget`, payroll)
    putD('4.3', '4572', `Löneunderlag för aktier ägda hela ${prior}`, payroll)
    total = totalShares > 0 ? whole((payroll * jointShares) / totalShares) : 0
    putD('4.4', '4576', spouse ? 'Er andel av löneunderlaget' : 'Din andel av löneunderlaget', total)
  } else {
    total = whole(line('payroll_owner_share') + line('payroll_spouse_share'))
  }
  let wageSpace = 0
  if (total > 0) {
    putD('4.9', '4584', 'Totalt löneunderlag', total)
    const deduction = PAYROLL_DEDUCTION_IBB * p.ibb_prior_year
    putD('4.10', '4585', 'Löneavdrag (8 inkomstbasbelopp)', deduction)
    const afterDeduction = total - deduction
    if (afterDeduction > 0) {
      putD('4.11', '4586', spouse ? 'Ert löneunderlag efter löneavdrag' : 'Ditt löneunderlag efter löneavdrag', afterDeduction)
      const joint = whole(afterDeduction * PAYROLL_SHARE)
      putD('4.12', '4587', spouse ? 'Ert sammanlagda lönebaserade utrymme' : 'Ditt lönebaserade utrymme', joint)
      wageSpace = joint
      if (spouse) {
        wageSpace = whole((joint * shares) / jointShares)
        putD('4.13', '4588', 'Ditt lönebaserade utrymme', wageSpace)
      }
    }
  }
  // At most 50 times the highest cash pay of the owner or a närstående (57:16 tredje stycket).
  wageSpace = Math.min(wageSpace, whole(OWN_PAY_CAP_MULTIPLE * Math.max(0, input.own_pay.amount)))

  // A. Gränsbelopp.
  const basic = whole(result.basic_amount)
  const interest = whole(result.capital_interest)
  const saved = whole(Math.max(0, input.saved_dividend_space.amount))
  const limit = basic + wageSpace + interest + saved
  put('1.1', '4511', 'Grundbelopp', basic)
  put('1.2', '4521', 'Lönebaserat utrymme enligt avsnitt D', wageSpace)
  put('1.3', '4520', 'Ränta på omkostnadsbelopp över 100 000 kr', interest)
  put('1.4', '4522', 'Sparat utdelningsutrymme från föregående år', saved)
  put('1.6', '4524', 'Gränsbelopp', limit)

  // B. Utdelning.
  const dividend = whole(result.dividend)
  if (dividend > 0) {
    const ceiling = SERVICE_CEILING_IBB * p.ibb_income_year
    const over = dividend - limit
    const service = over > 0 ? Math.min(over, ceiling) : 0
    const carried = over < 0 ? -over : 0
    const within = Math.min(dividend, limit)
    const taxable = whole((within * 2) / 3)
    const rest = dividend - service - within
    put('2.1', '4525', 'Utdelning', dividend)
    put('2.2', '4731', 'Gränsbelopp från p. 1.6', limit)
    put('2.3', '4526', `Inkomst av tjänst (max ${kr(ceiling)})`, service)
    put('2.4', '4732', 'Sparat utdelningsutrymme', carried)
    put('2.6', '4734', 'Sparat utdelningsutrymme till nästa år', carried)
    put('2.7', '4736', 'Utdelning inom gränsbeloppet', within)
    put('2.8', '4529', 'Skattepliktig del av utdelning inom gränsbeloppet (2/3)', taxable)
    put('2.9', '4540', 'Kvarvarande utdelning som beskattas i sin helhet', rest)
    put('2.10', '4541', 'Inkomst av kapital (förs till Inkomstdeklaration 1 p. 7.2)', taxable + rest)
  }

  fields.push(...section)

  const owner_completes_sv: string[] = []
  if (args.transfers_out.length > 0) {
    const n = args.transfers_out.reduce((sum, t) => sum + t.shares, 0)
    const sold = args.transfers_out.some((t) => t.reason === 'kop')
    owner_completes_sv.push(
      `Aktieboken visar att ${n} av dina aktier överläts under ${p.income_year} (${args.transfers_out.map((t) => t.date).join(', ')}). ` +
        'Gränsbeloppet som hör till de överlåtna aktierna (p. 1.5, eller p. 2.5 när utdelningen kom före överlåtelsen) fyller du i själv' +
        (sold ? ', liksom avsnitt C om försäljningen (p. 3.1-3.13).' : '.'),
    )
  }
  if (input.cost_basis.source === 'owner' && interest > 0) {
    owner_completes_sv.push('Omkostnadsbeloppet i p. 1.3 är ditt eget belopp. Är det ett omräknat omkostnadsbelopp (indexregeln eller kapitalunderlagsregeln), kryssa i rutan för det (fältkod 4558).')
  }
  if (args.payroll_part_year && total > 0) {
    owner_completes_sv.push(`Aktier förvärvades under ${prior}, så löneunderlaget räknas bara för tiden de ägdes (57 kap. 16 a § IL). Punkt 4.1-4.8 fyller du i själv; summan i p. 4.9 är räknad så.`)
  }
  if (args.has_subsidiaries) {
    owner_completes_sv.push('Bolaget äger andelar i koncernföretag: kontant ersättning i dotterföretagen hör till p. 4.2 och 4.6, med dotterföretagens organisationsnummer (fältkod 4564-4567). Ingår den i löneunderlaget du angett, flytta den delen från p. 4.1.')
  }

  return { blankett, edition: edition.table, filoverforing_opens: edition.filoverforing_opens, fields, owner_completes_sv }
}
