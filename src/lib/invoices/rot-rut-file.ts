import { escapeXml } from '@/lib/xml/escape'
import type { Invoice, InvoiceItem } from '@/types'
import { roundOre, truncateToWholeKronor } from '@/lib/money'
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { hasInvalidOrgNumberCheckDigit } from '@/lib/invariants/org-number'
import { isKassaAccount } from '@/lib/bookkeeping/bas-data/kassa-accounts'
import { invoiceCustomerOutstanding } from '@/lib/bookkeeping/customer-share'
import { isPastDue } from '@/lib/dates/iso'
import { getRotRutBegaranLastDay } from '@/lib/tax/deadline-config'
import { begaranRequiresAnswers } from './begaran-version'
import { HUS_RATE_BP, husClaimAmounts } from './claim-amounts'
import { DEDUCTION_BUYER_ERRORS, shareOf, shareWeights, splitClaim, splitWhole } from './deduction-buyers'
import { openBuyerPersonnummer, storedDeductionBuyers } from './deduction-buyers-stored'
import {
  deductionSekConverter,
  laborCostShare,
  RUT_PERCENT,
  SCHABLON_WORK_TYPES,
  type DeductionType,
  type HusDeductionType,
} from '@/lib/bookkeeping/rot-rut-rules'
import { FISCAL_YEAR_RE } from '@/lib/invariants/fiscal-year'

/**
 * Begäran om utbetalning: rot & rut (Skatteverkets husavdragstjänst).
 *
 * Generates the HUS XML file (schema V6) that is uploaded manually on
 * Skatteverkets e-tjänst "Rot och rut: företag" → "Begär utbetalning via
 * fil". There is NO submission API: the file replaces per-ärende manual
 * entry, the upload + signature (e-legitimation) stays with the user.
 *
 * ROT and RUT only. Skattereduktion för grön teknik is requested in its own
 * e-tjänst ("Grön teknik: företag") with its own file (gron-teknik-file.ts),
 * so a grön teknik line never enters this file: evaluateInvoiceForFile
 * refuses it with a pointer.
 *
 * Schema:
 *   root:  http://xmls.skatteverket.se/se/skatteverket/ht/begaran/6.0
 *   types: http://xmls.skatteverket.se/se/skatteverket/ht/komponent/begaran/6.0
 *   From 2027-01-01 (begaranRequiresAnswers) the file is Begaran.xsd V1.1
 *   instead, http://xmls.skatteverket.se/se/skatteverket/skattered/begaran/1.1,
 *   the schema grön teknik uses too: it names the utförare and carries, for
 *   every ärende, whether underentreprenörer and bemanningsföretag were used
 *   (rotRutV11Xml). The figures are the same as in V6.
 *
 * Hard schema facts honoured here:
 *   - Rot and rut can NEVER be mixed in one file (choice of RotBegaran |
 *     HushallBegaran). One file per deduction type.
 *   - All amounts are whole kronor (xs:long). PrisForArbete min 2. Kronor is
 *     the only unit the schema can express: there is no currency attribute
 *     anywhere in Begaran.xsd. A foreign-currency invoice is therefore
 *     translated to SEK with its booking rate BEFORE rounding, using the same
 *     conversion the ledger used for the BAS 1513 debit; an invoice without a
 *     usable rate is blocked rather than guessed at.
 *   - Kopare is a 12-digit personnummer. An invoice several buyers share is
 *     one ärende per buyer with the same FakturaNr, every figure split
 *     between them (deduction-buyers.ts).
 *   - NamnPaBegaran is 1-16 characters.
 *   - Element order inside an ärende is fixed: base fields, then (rot only)
 *     property fields, then UtfortArbete.
 *   - Ovrigkostnad (per ärende) is mandatory as soon as UtfortArbete reports
 *     hours or material, and Materialkostnad (per service with hours) is
 *     always present. Both come from the invoice's priced rows without avdrag
 *     (husChargesBesideWork): a row picked from a goods article is material,
 *     every other one is övrig kostnad.
 *
 * Everything in this module is pure and deterministic: the caller passes the
 * invoices and `today`; blockers are named per invoice, never guessed.
 * File content stays Swedish (statutory surface).
 */

const ROOT_NS = 'http://xmls.skatteverket.se/se/skatteverket/ht/begaran/6.0'
const KOMPONENT_NS = 'http://xmls.skatteverket.se/se/skatteverket/ht/komponent/begaran/6.0'
/** Begaran.xsd V1.1: one namespace for rot, rut and grön teknik, from 2027-01-01. */
export const BEGARAN_V11_NS = 'http://xmls.skatteverket.se/se/skatteverket/skattered/begaran/1.1'

/**
 * work_type code → V6 XSD element, and the TypAvUtfortArbete value Begaran.xsd
 * V1.1 lists for ROT and RUT (`v11`). Array order = the V6 sequence order,
 * which is also the emission order inside UtfortArbete. `schablon` services
 * are reported as <Utfort>true</Utfort> in V6 and by the type alone in V1.1:
 * no hours, no material.
 */
// `schablon` is derived from SCHABLON_WORK_TYPES (rot-rut-rules.ts), the one
// place that decides which services report utförd/ej utförd without hours:
// the invoice validator and this generator must never disagree on it.
const schablon = (code: string): boolean => SCHABLON_WORK_TYPES.includes(code)
const WORK_TYPE_ELEMENTS: Record<HusDeductionType, ReadonlyArray<{
  code: string
  element: string
  v11: string
  schablon?: boolean
}>> = {
  rot: [
    { code: 'BYGG', element: 'Bygg', v11: 'BYGG' },
    { code: 'EL', element: 'El', v11: 'EL' },
    { code: 'GLAS_PLAT', element: 'GlasPlatarbete', v11: 'GLASARBETE' },
    { code: 'MARK_DRAN', element: 'MarkDraneringarbete', v11: 'MARKARBETE' },
    { code: 'MURNING', element: 'Murning', v11: 'MURNING' },
    { code: 'MALNING', element: 'MalningTapetsering', v11: 'MALNING_TAPETSERING' },
    { code: 'VVS', element: 'Vvs', v11: 'VVS' },
  ],
  rut: [
    { code: 'STAD', element: 'Stadning', v11: 'STADNING' },
    { code: 'KLAD', element: 'KladOchTextilvard', v11: 'KLAD_TEXTILVARD' },
    { code: 'SNOSKOTTNING', element: 'Snoskottning', v11: 'SNOSKOTTNING' },
    { code: 'TRADGARD', element: 'Tradgardsarbete', v11: 'TRADGARDSARBETE' },
    { code: 'BARNPASS', element: 'Barnpassning', v11: 'BARNPASSNING' },
    { code: 'PERSONLIG_OMS', element: 'Personligomsorg', v11: 'PERSONLIG_OMSORG' },
    { code: 'FLYTT', element: 'Flyttjanster', v11: 'FLYTTJANSTER' },
    { code: 'IT', element: 'ItTjanster', v11: 'IT_TJANSTER' },
    { code: 'REPARATION', element: 'ReparationAvVitvaror', v11: 'REPARATION_VITVAROR' },
    { code: 'MOBLERING', element: 'Moblering', v11: 'MOBLERING' },
    { code: 'TILLSYN', element: 'TillsynAvBostad', v11: 'TILLSYN_AV_BOSTAD' },
    { code: 'TRANSPORT', element: 'TransportTillForsaljning', v11: 'TRANSPORT_TILL_FORSALJNING', schablon: schablon('TRANSPORT') },
    { code: 'TVATT', element: 'TvattVidTvattinrattning', v11: 'TVATT_VID_TVATTINRATTNING', schablon: schablon('TVATT') },
  ],
}

export type RotRutBlockerCode =
  | 'NOT_PAID'
  | 'MISSING_PAYMENT_DATE'
  | 'FUTURE_PAYMENT_DATE'
  | 'NO_DEDUCTION_OF_TYPE'
  | 'DEDUCTION_TOTAL_MISSING'
  | 'MIXED_DEDUCTION_TYPES'
  | 'MIXED_PAYMENT_YEARS'
  | 'TOO_MANY_CASES'
  | 'MISSING_PERSONNUMMER'
  | 'PERSONNUMMER_UNREADABLE'
  | 'MISSING_EXCHANGE_RATE'
  | 'FOREIGN_CURRENCY'
  | 'MISSING_WORK_TYPE'
  | 'INVALID_WORK_TYPE'
  | 'MISSING_HOURS'
  | 'HOURS_OUT_OF_RANGE'
  | 'MISSING_PROPERTY'
  | 'INVALID_BRF_ORGNR'
  | 'PROPERTY_TOO_LONG'
  | 'PRICE_BELOW_MINIMUM'
  | 'DEDUCTION_EXCEEDS_PAYMENT'
  | 'ZERO_DEDUCTION'
  | 'DEDUCTION_RECLAIMED'
  | 'MISSING_ANSWERS'
  | 'BUYER_UNDER_18'
  | 'BUYER_IS_UTFORARE'

export interface RotRutBlocker {
  invoice_id: string
  invoice_number: string | null
  code: RotRutBlockerCode
  /** Swedish: shown as-is in UI and MCP output (statutory surface). */
  message: string
}

/** One ärende (buyer + invoice) accepted into the file. */
export interface RotRutArende {
  invoice_id: string
  invoice_number: string | null
  personnummer_last4: string
  betalnings_datum: string
  /** Whole kronor (SEK), as emitted. Foreign invoices are converted first. */
  pris_for_arbete: number
  betalt_belopp: number
  begart_belopp: number
  /** Materialkostnad as the file states it, whole kronor incl. moms. */
  material_kostnad: number
  /** Ovrigkostnad, whole kronor incl. moms. */
  ovrig_kostnad: number
  /**
   * The two answers the file states for this ärende (V1.1, from 2027-01-01).
   * null on a file made before that day, and in the eligible list, which
   * asks for none.
   */
  answers: BegaranAnswers | null
}

/**
 * Whether underentreprenörer and bemanningsföretag have or have not been
 * used for the work: from 2027-01-01 a begäran states both for every ärende,
 * "på heder och samvete" (lag 2009:194 9 § 6, lag 2020:1066 9 § 7). They are
 * the user's answers: never defaulted, never derived.
 */
export interface BegaranAnswers {
  underentreprenor: boolean
  bemanningsforetag: boolean
}

/** The two answers the user gave for one invoice of a begäran. */
export interface BegaranItemInput extends BegaranAnswers {
  invoice_id: string
}

/**
 * The answers a begäran made on `today` states for an invoice: null before
 * 2027-01-01 (V6 and V1.0 cannot carry them, so none are stated even when
 * given), the given pair from that day, and a blocker when they are missing.
 * Shared by the rot/rut and the grön teknik file.
 */
export function readBegaranAnswers(
  given: BegaranAnswers | undefined,
  today: string,
): ClaimStep<BegaranAnswers | null> {
  if (!begaranRequiresAnswers(today)) return { ok: true, value: null }
  if (typeof given?.underentreprenor !== 'boolean' || typeof given?.bemanningsforetag !== 'boolean') {
    return {
      ok: false,
      code: 'MISSING_ANSWERS',
      message:
        'Ange om underentreprenörer och om bemanningsföretag har anlitats för arbetet. Från 2027 ska en begäran innehålla det, och uppgifterna lämnas på heder och samvete.',
    }
  }
  return { ok: true, value: { underentreprenor: given.underentreprenor, bemanningsforetag: given.bemanningsforetag } }
}

export interface BuildRotRutFileResult {
  /** null when no invoice passed eligibility. */
  xml: string | null
  file_name: string
  arenden: RotRutArende[]
  blockers: RotRutBlocker[]
  /** Non-blocking notices (e.g. deadline passed). Swedish. */
  warnings: string[]
  /**
   * Sum of begart_belopp, whole kronor. Safe to add up across ärenden
   * because every begart_belopp is already SEK: `evaluateInvoiceForFile`
   * blocks any invoice it cannot convert, so no foreign amount reaches here.
   */
  requested_total: number
}

interface EvaluatedArende {
  arende: RotRutArende
  /** Emission-ready fragments, in XSD order. */
  kopare: string
  fakturaNr: string | null
  property: ClaimProperty | null
  /** One entry per service in XSD order: hours summed over its lines, and the
   *  material stated under it (whole kronor incl. moms; 0 for a schablontjänst). */
  work: Array<{ code: string; element: string; v11: string; schablon: boolean; hours: number; material: number }>
}

/** A priced line flagged with `type`: text rows never carry a claim. */
export function isDeductionLine(item: InvoiceItem, type: DeductionType): boolean {
  return item.deduction_type === type && item.line_type !== 'text'
}

/**
 * An invoice row as the HUS file reads it: the row, and the type of the
 * article it was picked from when the caller embeds it
 * (`items:invoice_items(*, article:articles(type))`). A free row, or an
 * article deleted since, has none.
 */
export type HusFileItem = InvoiceItem & { article?: { type?: string | null } | null }

/**
 * What the buyer was charged beside the work, in SEK incl. moms with the öre
 * kept. A begäran states the debiterad ersättning for the work, for material
 * and for anything else (lag 2009:194, 9 § 3): every priced row without
 * avdrag is one of the last two. A row picked from a goods article (vara) is
 * material; every other one (travel, machines, a service article, a free
 * row) is övrig kostnad.
 *
 * Material is stated per service with hours (Materialkostnad sits in each
 * such service of UtfortArbete), so a material row belongs to the service
 * of the nearest work row above it, or of the first one when none is above:
 * the order Skatteverket's own manual example uses (window work, the
 * windows, painting, the paint), keyed by work_type. A schablontjänst states
 * no material, so its rows are passed over: material on an invoice with only
 * schablontjänster is not stated. Both amounts are incl. moms, as the
 * e-tjänst manual states them ("Materialkostnad: 36 000 + moms = 45 000 kr",
 * "Övriga kostnader ... 100 kr + moms = 125 kr") and as PrisForArbete is.
 */
export function husChargesBesideWork(
  items: HusFileItem[],
  toSek: (amount: number) => number,
): { materialByWorkType: Map<string, number>; ovrig: number } {
  const priced = items
    .map((item, index) => ({ item, index }))
    .filter(({ item }) => item.line_type !== 'text')
    .sort((a, b) => (a.item.sort_order ?? 0) - (b.item.sort_order ?? 0) || a.index - b.index)
    .map(({ item }) => item)
  const statesMaterial = (item: InvoiceItem): boolean =>
    Boolean(item.deduction_type) && !SCHABLON_WORK_TYPES.includes(item.work_type ?? '')
  const firstWorkType = priced.find(statesMaterial)?.work_type ?? ''

  const materialByWorkType = new Map<string, number>()
  let ovrig = 0
  let workTypeAbove: string | null = null
  for (const item of priced) {
    if (item.deduction_type) {
      if (statesMaterial(item)) workTypeAbove = item.work_type ?? ''
      continue
    }
    const amount = toSek(item.line_total ?? 0) + toSek(item.vat_amount ?? 0)
    if (item.article?.type === 'vara') {
      const workType = workTypeAbove ?? firstWorkType
      materialByWorkType.set(workType, roundOre((materialByWorkType.get(workType) ?? 0) + amount))
    } else {
      ovrig = roundOre(ovrig + amount)
    }
  }
  return { materialByWorkType, ovrig }
}

/**
 * Normalize a BRF orgnr to the 12-digit form Skatteverkets exempel uses
 * (sekelsiffra 16 + 10-digit orgnr). Returns null when the input can't be
 * normalized deterministically.
 */
export function normalizeBrfOrgNr(raw: string): string | null {
  const digits = raw.replace(/\D/g, '')
  // 12-digit orgnr must carry sekelsiffra 16 (juridisk person): anything
  // else is not a valid Swedish orgnr and fails SKV's schema at upload.
  if (digits.length === 12) return digits.startsWith('16') ? digits : null
  if (digits.length === 10) return `16${digits}`
  return null
}

/**
 * One step of a claim evaluation: a value, or the blocker that stops the
 * invoice. The readers below are shared by the HUS file (this module) and
 * the grön teknik claim (gron-teknik-claim.ts), so the two can never
 * disagree about when an invoice is paid, whose it is, or where the work
 * was done.
 */
export type ClaimStep<T> = { ok: true; value: T } | { ok: false; code: RotRutBlockerCode; message: string }

/**
 * Skatteverket refused (part of) this invoice's deduction and the refused
 * share was booked back onto the customer (rot_rut_reclaim). The buyer now
 * pays it, so a new begäran for the same kronor would claim from
 * Skatteverket what the customer already owes: a double collection. The
 * invoice becomes requestable again only when the reclaim voucher is
 * reversed (syncRotRutReclaimAfterReversal clears the column).
 */
export function readClaimReclaim(invoice: Invoice): ClaimStep<null> {
  if ((invoice.deduction_reclaimed_total ?? 0) > 0) {
    return {
      ok: false,
      code: 'DEDUCTION_RECLAIMED',
      message:
        'Skatteverket har nekat avdraget och det nekade beloppet är bokfört som kundfordran. Fakturan kan inte begäras igen så länge den bokningen står.',
    }
  }
  return { ok: true, value: null }
}

/**
 * The payment date a claim reports, once the BUYER has paid their share.
 *
 * "Paid" for a claim means the buyer has paid their share: the deduction
 * itself is Skatteverket's to pay (fakturamodellen). The customer share
 * outstanding is DERIVED from the header fields through the one shared
 * definition (lib/bookkeeping/customer-share.ts, twin of migration
 * 20260817191708), deliberately NOT read off remaining_amount: at least one
 * writer (payment-sync's storno path) once recomputed remaining_amount
 * without subtracting the deduction, so the stored column is not a
 * deterministic signal, while total, paid_amount and deduction_total are
 * maintained by every settlement path. Invoices settled through older
 * payment paths can sit at partially_paid although the customer share is
 * fully paid; those are accepted here instead of being dropped as unpaid.
 * Amounts are invoice currency throughout.
 */
export function readClaimPayment(invoice: Invoice, today?: string): ClaimStep<string> {
  const customerShareOutstanding = invoiceCustomerOutstanding(invoice, invoice.paid_amount ?? 0)
  const customerSharePaid =
    invoice.status === 'paid' ||
    (invoice.status === 'partially_paid' && customerShareOutstanding <= 0)
  if (!customerSharePaid) {
    if (invoice.status === 'partially_paid') {
      const currencyLabel = (invoice.currency ?? 'SEK').toUpperCase()
      const amount = customerShareOutstanding.toLocaleString('sv-SE', {
        minimumFractionDigits: 2,
        maximumFractionDigits: 2,
      })
      return {
        ok: false,
        code: 'NOT_PAID',
        message: `Fakturan är delbetald: ${amount} ${currencyLabel === 'SEK' ? 'kr' : currencyLabel} av kundens del återstår innan utbetalning kan begäras.`,
      }
    }
    return { ok: false, code: 'NOT_PAID', message: 'Kunden måste ha betalat sin del av fakturan innan utbetalning kan begäras.' }
  }
  const paidDate = invoice.paid_at ? String(invoice.paid_at).slice(0, 10) : null
  if (!paidDate) {
    return { ok: false, code: 'MISSING_PAYMENT_DATE', message: 'Fakturan saknar betalningsdatum.' }
  }
  if (today && paidDate > today) {
    return {
      ok: false,
      code: 'FUTURE_PAYMENT_DATE',
      message: `Fakturans betalningsdatum (${paidDate}) ligger i framtiden och kan inte skickas till Skatteverket ännu.`,
    }
  }
  return { ok: true, value: paidDate }
}

/**
 * The FakturaNr a begäran file states for an invoice: both schemas take at
 * most 20 characters. The beslut import matches Skatteverket's fakturanummer
 * against this, not the full invoice number.
 */
export function fileFakturaNr(invoiceNumber: string | number | null | undefined): string | null {
  return invoiceNumber ? String(invoiceNumber).slice(0, 20) : null
}

/** The buyer (Kopare) as the 12-digit personnummer a claim reports. */
export function readClaimBuyer(invoice: Invoice): ClaimStep<string> {
  if (!invoice.deduction_personnummer_encrypted) {
    return { ok: false, code: 'MISSING_PERSONNUMMER', message: 'Fakturan saknar köparens personnummer.' }
  }
  const kopare = openBuyerPersonnummer(invoice.deduction_personnummer_encrypted)
  if (!kopare) {
    return {
      ok: false,
      code: 'PERSONNUMMER_UNREADABLE',
      message: 'Köparens personnummer kunde inte läsas: öppna fakturautkastet och ange det igen.',
    }
  }
  return { ok: true, value: kopare }
}

/** A buyer of the invoice as a claim reports them. */
export interface ClaimBuyer {
  /** 12 digits. */
  personnummer: string
  /** Set when several buyers share the invoice: names them in messages and lists. */
  name: string | null
  share_bp: number | null
}

/** Every buyer of the invoice: its one buyer, or the ones who share it. */
export function readClaimBuyers(invoice: Invoice): ClaimStep<ClaimBuyer[]> {
  const stored = storedDeductionBuyers(invoice)
  if (!stored) {
    const only = readClaimBuyer(invoice)
    return only.ok ? { ok: true, value: [{ personnummer: only.value, name: null, share_bp: null }] } : only
  }
  const buyers: ClaimBuyer[] = []
  for (const { name, share_bp, personnummer_encrypted } of stored) {
    const personnummer = openBuyerPersonnummer(personnummer_encrypted)
    if (!personnummer) {
      return {
        ok: false,
        code: 'PERSONNUMMER_UNREADABLE',
        message: `Personnumret för ${name} kunde inte läsas: öppna fakturautkastet och ange det igen.`,
      }
    }
    buyers.push({ personnummer, name, share_bp })
  }
  // Skatteverket reads the claim in kronor per buyer, and only a kronor
  // invoice states each buyer's part in them.
  if (!isKronorCurrency(invoice.currency)) {
    return { ok: false, code: 'FOREIGN_CURRENCY', message: DEDUCTION_BUYER_ERRORS.currency }
  }
  return { ok: true, value: buyers }
}

/** checkClaimBuyer for every buyer; with several, the message says whose number it is. */
export function checkClaimBuyers(
  buyers: readonly ClaimBuyer[],
  paidDate: string,
  utforare: string | null | undefined,
): ClaimStep<null> {
  for (const buyer of buyers) {
    const check = checkClaimBuyer(buyer.personnummer, paidDate, utforare)
    if (!check.ok) return buyer.name ? { ...check, message: `${buyer.name}: ${check.message}` } : check
  }
  return { ok: true, value: null }
}

/**
 * Two buyer checks Skatteverket's e-tjänst runs on a begäran, run here before
 * the file is made (Regler för att importera fil till Rot och rut, and to
 * Grön teknik, "Validering i e-tjänsten"):
 *   - "Köparen ska fylla minst 18 år under betalningsåret": the birth year,
 *     the first four digits of the 12-digit personnummer (a samordningsnummer
 *     adds 60 to the day only), plus 18 is at most the payment year.
 *   - "Köparens personnummer får inte vara identiskt med utförarens
 *     personnummer": a sole trader's own personnummer as the buyer.
 *     `utforare` is the company's 12-digit identity (companyRedovisare);
 *     unknown, the e-tjänst is left to check it.
 */
export function checkClaimBuyer(kopare: string, paidDate: string, utforare: string | null | undefined): ClaimStep<null> {
  const paymentYear = Number(paidDate.slice(0, 4))
  const birthYear = Number(kopare.slice(0, 4))
  if (birthYear + 18 > paymentYear) {
    return {
      ok: false,
      code: 'BUYER_UNDER_18',
      message: `Köparen fyller inte 18 år under betalningsåret ${paymentYear}. Skatteverket tar inte emot en begäran för en köpare som inte fyller minst 18 år under betalningsåret.`,
    }
  }
  if (utforare && utforare === kopare) {
    return {
      ok: false,
      code: 'BUYER_IS_UTFORARE',
      message: 'Köparens personnummer är utförarens eget. Skatteverket tar inte emot en begäran där köparen och utföraren har samma personnummer.',
    }
  }
  return { ok: true, value: null }
}

/** The verifikat lines of an invoice's payments, as the rot/rut reads embed them (PAYMENT_LINES_EMBED). */
type PaymentLines = { lines?: Array<{ account_number: string; debit_amount: number | string | null }> | null }
type InvoicePaymentWithLines = { journal_entry?: PaymentLines | PaymentLines[] | null }

/**
 * Whether a payment of the invoice was booked to a kassa account (BAS 191x).
 * The deduction needs an electronic payment: IL 67 kap. 15 a § "krävs att
 * det utförda hushållsarbetet har betalats elektroniskt" (for grön teknik
 * 42 §: "den utförda installationen har betalats elektroniskt"), and
 * Skatteverket: "arbetet kan inte betalas med exempelvis kontanter, check
 * eller presentkort om kunden vill ha rotavdrag".
 * Accounted keeps the account a payment was booked to, not how it was paid,
 * so this is a warning, never a blocker. An invoice read without its
 * payments is not checked.
 */
export function paidToKassaAccount(invoice: Invoice): boolean {
  // The embed carries the verifikat lines; Invoice types its payments without them.
  const payments = (invoice as unknown as { payments?: InvoicePaymentWithLines[] | null }).payments ?? []
  return payments.some((payment) => {
    const entries = Array.isArray(payment.journal_entry)
      ? payment.journal_entry
      : payment.journal_entry
        ? [payment.journal_entry]
        : []
    return entries.some((entry) =>
      (entry.lines ?? []).some((line) => isKassaAccount(String(line.account_number)) && Number(line.debit_amount) > 0),
    )
  })
}

/** The warning for paidToKassaAccount (the file puts "Faktura <nr>: " before it). */
export const PAID_TO_KASSA_WARNING =
  'Betalningen är bokförd på ett kassakonto (191x). Skattereduktionen kräver att arbetet har betalats elektroniskt (IL 67 kap. 15 a §, för grön teknik 42 §): en kontant betalning ger inte rätt till den.'

/** Where the work was done: fastighetsbeteckning, or lägenhetsnummer + BRF orgnr. */
export interface ClaimProperty {
  fastighet?: string
  lagenhetsNr?: string
  brfOrgNr?: string
}

/**
 * Property info read off the claim's lines (stamped there at save time):
 * fastighetsbeteckning OR lägenhetsnummer + BRF orgnr, within Skatteverket's
 * lengths (Fastighetsbeteckning max 40, LagenhetsNr max 25). `missingMessage`
 * names what the kind requires.
 */
export function readClaimProperty(lines: InvoiceItem[], missingMessage: string): ClaimStep<ClaimProperty> {
  const fastighet = lines.map((l) => l.housing_designation?.trim()).find(Boolean) ?? null
  const lagenhet = lines.map((l) => l.apartment_number?.trim()).find(Boolean) ?? null
  const brfRaw = lines.map((l) => l.brf_org_number?.trim()).find(Boolean) ?? null

  if (brfRaw && lagenhet) {
    const brf = normalizeBrfOrgNr(brfRaw)
    if (!brf) {
      return {
        ok: false,
        code: 'INVALID_BRF_ORGNR',
        message: `Föreningens organisationsnummer "${brfRaw}" är ogiltigt (10 eller 12 siffror krävs).`,
      }
    }
    // Skatteverket's e-tjänst: "Bostadsrättsföreningens organisationsnummer
    // ska vara formellt korrekt" (import rules for rot, rut and grön teknik).
    if (hasInvalidOrgNumberCheckDigit(brf)) {
      return {
        ok: false,
        code: 'INVALID_BRF_ORGNR',
        message: `Föreningens organisationsnummer "${brfRaw}" har fel kontrollsiffra. Skatteverket tar bara emot ett formellt korrekt organisationsnummer.`,
      }
    }
    if (lagenhet.length > 25) {
      return { ok: false, code: 'PROPERTY_TOO_LONG', message: 'Lägenhetsnumret är längre än 25 tecken.' }
    }
    return { ok: true, value: { lagenhetsNr: lagenhet, brfOrgNr: brf } }
  }
  if (fastighet) {
    if (fastighet.length > 40) {
      return {
        ok: false,
        code: 'PROPERTY_TOO_LONG',
        message: 'Fastighetsbeteckningen är längre än 40 tecken (Skatteverkets maxlängd).',
      }
    }
    return { ok: true, value: { fastighet } }
  }
  return { ok: false, code: 'MISSING_PROPERTY', message: missingMessage }
}

/**
 * AntalTimmar for one work type: its lines' hours summed, as whole hours
 * rounded up. The schema takes whole hours only (AntalTimmarTYPE, an
 * xs:long from 0 to 999 in V6 and V1.1), and Skatteverket's instructions for
 * the begäran round up: "Ange hela timmar och avrunda uppåt" (SKV 4551,
 * rutarbete) and "Note that the number of hours is rounded up" (SKV 4552,
 * rotarbete). A sum that floats a hair above a whole hour (2,1 + 2,9) stays
 * that hour.
 */
export function begaranHours(hours: number): number {
  return hours > 0 ? Math.ceil(hours - 1e-9) : 0
}

/** Pointer for a grön teknik invoice met on a HUS surface. */
const GRON_TEKNIK_ELSEWHERE =
  'Fakturans skattereduktion är grön teknik: den begärs med en fil för grön teknik, inte med en ROT- eller RUT-fil.'

/** One buyer of a shared invoice, as the lists show them. */
export interface ClaimBuyerSummary {
  name: string
  personnummer_last4: string
  /** The buyer's part of the invoice's begärt belopp, whole kronor. */
  begart_belopp: number
}

/**
 * Evaluate one invoice against the file rules for `type`. Returns either the
 * invoice's figures (`value`) with its emission-ready ärenden, one per buyer,
 * or the FIRST blocker hit (one clear reason beats a pile). With one buyer
 * `arenden` is `[value]`; with several, `value` holds the sums and the first
 * buyer, and `buyers` names them all. Exported so the eligible-list API can
 * show per-invoice reasons with exactly the same logic that later generates
 * the file.
 */
export function evaluateInvoiceForFile(
  type: HusDeductionType,
  invoice: Invoice,
  options: {
    today?: string
    /** The company's 12-digit identity, to refuse a buyer who is the utförare (checkClaimBuyer). */
    utforare?: string | null
  } = {},
):
  | { ok: true; value: EvaluatedArende; arenden: EvaluatedArende[]; buyers?: ClaimBuyerSummary[] }
  | { ok: false; blocker: RotRutBlocker } {
  const block = (code: RotRutBlockerCode, message: string): { ok: false; blocker: RotRutBlocker } => ({
    ok: false,
    blocker: { invoice_id: invoice.id, invoice_number: invoice.invoice_number ?? null, code, message },
  })

  const items = invoice.items ?? []
  const typeLines = items.filter((i) => isDeductionLine(i, type))
  const otherType: HusDeductionType = type === 'rot' ? 'rut' : 'rot'

  const reclaim = readClaimReclaim(invoice)
  if (!reclaim.ok) return block(reclaim.code, reclaim.message)
  const otherLines = items.filter((i) => isDeductionLine(i, otherType))
  // Grön teknik never enters a HUS file: its own e-tjänst, its own schema.
  const gronTeknikLines = items.filter((i) => isDeductionLine(i, 'gron_teknik'))

  if (typeLines.length === 0) {
    // Point at the other list instead of a bare "no lines": a paid RUT
    // invoice viewed as ROT (the dialog default) used to read as "no
    // invoices" with no hint that it lives under the other type.
    if (gronTeknikLines.length > 0) {
      return block('NO_DEDUCTION_OF_TYPE', GRON_TEKNIK_ELSEWHERE)
    }
    if (otherLines.length > 0) {
      return block(
        'NO_DEDUCTION_OF_TYPE',
        `Fakturans avdrag är ${otherType.toUpperCase()}: fakturan hanteras under ${otherType.toUpperCase()}, inte ${type.toUpperCase()}.`,
      )
    }
    return block('NO_DEDUCTION_OF_TYPE', `Fakturan har inga ${type.toUpperCase()}-rader.`)
  }
  // One invoice must map to exactly one ärende in exactly one file. Mixed
  // rot+rut invoices would need to live in two active begäran at once, which
  // the double-request guard (rightly) refuses: ask the user to split.
  if (otherLines.length > 0) {
    return block(
      'MIXED_DEDUCTION_TYPES',
      'Fakturan blandar ROT- och RUT-rader. Skatteverket tillåter inte båda i samma fil: dela upp i separata fakturor.',
    )
  }
  if (gronTeknikLines.length > 0) {
    return block(
      'MIXED_DEDUCTION_TYPES',
      'Fakturan blandar ROT/RUT-rader med grön teknik. Grön teknik begärs med en egen fil: dela upp i separata fakturor.',
    )
  }

  // Header/lines integrity: the lines claim a deduction but the invoice
  // header never recorded it (older rows and import paths where
  // computeInvoiceDeductionTotal never wrote deduction_total). Building the
  // file from line amounts alone would request money the ledger never booked
  // to 1513 (the 1513 debit is driven by the header total), and the missing
  // header is also why such an invoice can never reach status paid: its
  // remaining_amount wrongly includes the deduction. Refuse with the root
  // cause instead of a misleading "not paid".
  const lineDeductionTotal = typeLines.reduce((sum, l) => sum + (l.deduction_amount ?? 0), 0)
  if (lineDeductionTotal > 0 && (invoice.deduction_total ?? 0) <= 0) {
    return block(
      'DEDUCTION_TOTAL_MISSING',
      'Fakturan har ROT/RUT-rader men inget sparat avdragsbelopp: avdraget är inte bokfört mot Skatteverket. Ett utkast kan ändras direkt; en skickad eller betald faktura rättas med kreditfaktura och en ny faktura. Kontakta supporten om ingen av vägarna fungerar.',
    )
  }

  const payment = readClaimPayment(invoice, options.today)
  if (!payment.ok) return block(payment.code, payment.message)
  const paidDate = payment.value

  const read = readClaimBuyers(invoice)
  if (!read.ok) return block(read.code, read.message)
  const buyers = read.value
  const weights = shareWeights(buyers)
  const kopare = buyers[0].personnummer
  const buyerCheck = checkClaimBuyers(buyers, paidDate, options.utforare)
  if (!buyerCheck.ok) return block(buyerCheck.code, buyerCheck.message)

  // Aggregate hours per work type, in XSD element order.
  const elementMap = WORK_TYPE_ELEMENTS[type]
  const hoursByCode = new Map<string, number>()
  for (const line of typeLines) {
    const code = line.work_type ?? ''
    if (!code) {
      return block('MISSING_WORK_TYPE', 'Alla ROT/RUT-rader måste ha en arbetstyp. Öppna fakturan och välj arbetstyp per rad.')
    }
    const def = elementMap.find((e) => e.code === code)
    if (!def) {
      return block(
        'INVALID_WORK_TYPE',
        `Arbetstypen "${code}" är inte giltig för ${type.toUpperCase()} enligt Skatteverkets filformat.`,
      )
    }
    if (!def.schablon) {
      const hours = line.labor_hours ?? 0
      if (hours <= 0) {
        return block('MISSING_HOURS', 'Alla ROT/RUT-rader måste ha antal arbetstimmar (schablontjänster undantagna).')
      }
      hoursByCode.set(code, (hoursByCode.get(code) ?? 0) + hours)
    } else {
      hoursByCode.set(code, hoursByCode.get(code) ?? 0)
    }
  }

  const work: EvaluatedArende['work'] = []
  for (const def of elementMap) {
    if (!hoursByCode.has(def.code)) continue
    const worked = hoursByCode.get(def.code) ?? 0
    const hours = begaranHours(worked)
    // The limit is each ärende's, so several buyers can share more.
    const most = Math.max(...buyers.map((_, i) => begaranHours(shareOf(worked, weights, i))))
    if (!def.schablon && (hours < 1 || most > 999)) {
      return block('HOURS_OUT_OF_RANGE', `Antal timmar för ${def.element} måste vara 1-999 (är ${most}).`)
    }
    work.push({ code: def.code, element: def.element, v11: def.v11, schablon: def.schablon === true, hours, material: 0 })
  }

  // Property info (rot only): fastighetsbeteckning OR lägenhetsnummer + BRF
  // orgnr, read off the rot lines (stamped there at save time).
  let property: EvaluatedArende['property'] = null
  if (type === 'rot') {
    const where = readClaimProperty(
      typeLines,
      'ROT kräver fastighetsbeteckning eller lägenhetsnummer + föreningens orgnr. Komplettera fakturan.',
    )
    if (!where.ok) return block(where.code, where.message)
    property = where.value
  }

  // Amounts: whole kronor, in SEK.
  //
  // Begaran.xsd types every belopp as an integer (BeloppTYPE = xs:long;
  // PrisForArbete has its own xs:long restriction with minInclusive 2) and
  // carries no currency attribute at all. Invoice item amounts are in invoice
  // currency, so a foreign invoice must be translated with its booking rate
  // BEFORE rounding: the same per-amount conversion the ledger applied to the
  // BAS 1513 debit. Emitting the raw foreign number would ask Skatteverket
  // for 625 while the receivable stands at 7 125 kr, and 1513 could never
  // clear. Without a usable rate we refuse rather than guess.
  const toSek = deductionSekConverter({
    currency: invoice.currency,
    exchangeRate: invoice.exchange_rate,
  })
  if (!toSek) {
    return block(
      'MISSING_EXCHANGE_RATE',
      `Fakturan är utställd i ${invoice.currency} men saknar växelkurs. Begäran om utbetalning anges alltid i hela kronor: komplettera fakturans växelkurs innan filen skapas.`,
    )
  }

  // PrisForArbete, BetaltBelopp and BegartBelopp: husClaimAmounts, the same
  // figures the invoice splits between several buyers.
  const {
    price,
    credited,
    pris: prisForArbete,
    betalt: betaltBelopp,
    begart: begartBelopp,
  } = husClaimAmounts(type, typeLines, toSek)
  // Material and övrig kostnad, each a whole-krona amount with the öre
  // dropped (5 §) and never below 0, the schema's floor (a discount row
  // cannot take a sum under it). A schablontjänst states no material
  // ("När det gäller rutarbeten där arbetskostnaden beräknas enligt schablon
  // ska inte materialkostnad och antal timmar anges", Skatteverket) and its
  // schema element has no field for it: husChargesBesideWork never gives it any.
  const charges = husChargesBesideWork(items as HusFileItem[], toSek)
  for (const w of work) {
    if (!w.schablon) w.material = Math.max(0, truncateToWholeKronor(charges.materialByWorkType.get(w.code) ?? 0))
  }
  const materialKostnad = work.reduce((sum, w) => sum + w.material, 0)
  const ovrigKostnad = Math.max(0, truncateToWholeKronor(charges.ovrig))
  if (prisForArbete < 2) {
    return block('PRICE_BELOW_MINIMUM', 'Arbetskostnaden måste vara minst 2 kr (Skatteverkets filformat).')
  }
  // A zero-kronor ärende is rejected (or silently ignored) by Skatteverket:
  // an invoice whose deduction rounds to 0 has nothing to request.
  if (begartBelopp < 1) {
    return block('ZERO_DEDUCTION', 'Fakturans ROT/RUT-avdrag är 0 kr: det finns inget belopp att begära.')
  }
  // The buyer must have paid at least as much as is being requested
  // (skattereduktionen är max 50 % av arbetskostnaden). With both floored,
  // any invoice whose ledger deduction D respects the cap passes by
  // construction (floor(D) <= D <= pris - D, so floor(D) <= floor(pris - D));
  // this guard now only catches corrupted deduction data, where BetaltBelopp
  // could even go negative, which Skatteverkets schema rejects outright.
  if (begartBelopp > betaltBelopp) {
    // An invoice saved before the schablon share was applied deducted 50 % of
    // a schablontjänst's whole price: name that cause and the repair, but
    // only when the credit is clearly above the rate of the arbetskostnad (a
    // foreign invoice at the cap can miss by a krona after conversion).
    const schablonLine =
      typeLines.some((l) => laborCostShare(type, l.work_type) < 1) && credited > RUT_PERCENT * price + 1
    return block(
      'DEDUCTION_EXCEEDS_PAYMENT',
      schablonLine
        ? `Begärt belopp (${begartBelopp} kr) överstiger vad kunden betalat för arbetet (${betaltBelopp} kr): Skatteverket avslår. För tvätt vid tvättinrättning och transport till försäljning är arbetskostnaden 50 procent av priset inklusive moms, så rutavdraget är 25 procent av priset, men fakturans avdrag är räknat på hela priset. Rätta fakturan med en kreditfaktura och en ny faktura.`
        : `Begärt belopp (${begartBelopp} kr) överstiger vad kunden betalat för arbetet (${betaltBelopp} kr): Skatteverket avslår. Kontrollera avdragsraderna.`,
    )
  }

  const value: EvaluatedArende = {
    arende: {
      invoice_id: invoice.id,
      invoice_number: invoice.invoice_number ?? null,
      personnummer_last4: kopare.slice(-4),
      betalnings_datum: paidDate,
      pris_for_arbete: prisForArbete,
      betalt_belopp: betaltBelopp,
      begart_belopp: begartBelopp,
      material_kostnad: materialKostnad,
      ovrig_kostnad: ovrigKostnad,
      // Asked when the file is made (buildRotRutFile), not for the list.
      answers: null,
    },
    kopare,
    fakturaNr: fileFakturaNr(invoice.invoice_number),
    property,
    work,
  }
  if (buyers.length === 1) return { ok: true, value, arenden: [value] }

  // Several buyers: every figure is split, as Skatteverket's manual does it
  // (deduction-buyers.ts). Hours are each buyer's part, rounded up like the
  // whole invoice's.
  const amounts = splitClaim({ pris: prisForArbete, betalt: betaltBelopp, begart: begartBelopp, rateBp: HUS_RATE_BP[type] }, weights)
  if (!amounts) return block('DEDUCTION_EXCEEDS_PAYMENT', DEDUCTION_BUYER_ERRORS.notSplittable(type))
  const without = amounts.findIndex((part) => part.begart < 1)
  if (without !== -1) {
    return block('ZERO_DEDUCTION', DEDUCTION_BUYER_ERRORS.nothingFor(buyers[without].name ?? ''))
  }
  const materialParts = work.map((w) => splitWhole(w.material, weights))
  const ovrigParts = splitWhole(ovrigKostnad, weights)
  const arenden = buyers.map((buyer, i): EvaluatedArende => {
    const buyerWork = work.map((w, k) => ({
      ...w,
      hours: begaranHours(shareOf(hoursByCode.get(w.code) ?? 0, weights, i)),
      material: materialParts[k][i],
    }))
    return {
      ...value,
      kopare: buyer.personnummer,
      work: buyerWork,
      arende: {
        ...value.arende,
        personnummer_last4: buyer.personnummer.slice(-4),
        pris_for_arbete: amounts[i].pris,
        betalt_belopp: amounts[i].betalt,
        begart_belopp: amounts[i].begart,
        material_kostnad: buyerWork.reduce((sum, w) => sum + w.material, 0),
        ovrig_kostnad: ovrigParts[i],
      },
    }
  })
  return { ok: true, value, arenden, buyers: claimBuyerSummaries(buyers, amounts.map((part) => part.begart)) }
}

/** The shared invoice's buyers for a list: name, last four digits and kronor. */
export function claimBuyerSummaries(buyers: readonly ClaimBuyer[], begart: readonly number[]): ClaimBuyerSummary[] {
  return buyers.map((buyer, i) => ({
    name: buyer.name ?? '',
    personnummer_last4: buyer.personnummer.slice(-4),
    begart_belopp: begart[i],
  }))
}

/**
 * The 31 January deadline: a begäran must reach Skatteverket no later than
 * 31 January the year AFTER the buyer paid, or the next banking day when that
 * is a weekend or holiday (getRotRutBegaranLastDay, the deadline row's own
 * date). Returns true when `paidDate`'s window has closed as of `today` (both
 * YYYY-MM-DD): the last day itself is still on time.
 */
export function isPastRequestDeadline(paidDate: string, today: string): boolean {
  // A paid date that is not a date has no deadline to pass.
  const year = paidDate.slice(0, 4)
  if (!FISCAL_YEAR_RE.test(year)) return false
  const lastDay = getRotRutBegaranLastDay(Number(year))
  return lastDay !== null && isPastDue(lastDay, today)
}

export function buildRotRutFile(params: {
  type: HusDeductionType
  /** NamnPaBegaran: clamped to the XSD's 16-char cap. */
  name: string
  invoices: Invoice[]
  /** YYYY-MM-DD, injected for determinism. */
  today: string
  /**
   * The user's answers per invoice. From 2027-01-01 every invoice in the
   * file needs both (MISSING_ANSWERS otherwise); before that day none are
   * stated (readBegaranAnswers).
   */
  answers?: readonly BegaranItemInput[]
  /**
   * The company's 12-digit identity (companyRedovisare): V1.1 names the
   * utförare, and a file given it refuses a buyer with the same number
   * (checkClaimBuyer). Required for a file made from 2027-01-01.
   */
  utforare?: string
}): BuildRotRutFileResult {
  const { type, invoices, today } = params
  const answersByInvoice = new Map((params.answers ?? []).map((given) => [given.invoice_id, given]))

  const arenden: RotRutArende[] = []
  const evaluated: EvaluatedArende[] = []
  const blockers: RotRutBlocker[] = []
  const warnings: string[] = []

  for (const invoice of invoices) {
    const evaluation = evaluateInvoiceForFile(type, invoice, { today, utforare: params.utforare })
    if (!evaluation.ok) {
      blockers.push(evaluation.blocker)
      continue
    }
    const answers = readBegaranAnswers(answersByInvoice.get(invoice.id), today)
    if (!answers.ok) {
      blockers.push({
        invoice_id: invoice.id,
        invoice_number: invoice.invoice_number ?? null,
        code: answers.code,
        message: answers.message,
      })
      continue
    }
    // One ärende per buyer: they go in the same file or none of them does.
    const evs = evaluation.arenden.map(
      (one): EvaluatedArende => ({ ...one, arende: { ...one.arende, answers: answers.value } }),
    )
    const ev = evs[0]
    const paymentYear = ev.arende.betalnings_datum.slice(0, 4)
    const filePaymentYear = evaluated[0]?.arende.betalnings_datum.slice(0, 4)
    if (filePaymentYear && paymentYear !== filePaymentYear) {
      blockers.push({
        invoice_id: invoice.id,
        invoice_number: invoice.invoice_number ?? null,
        code: 'MIXED_PAYMENT_YEARS',
        message: `Fakturan betalades ${paymentYear}, men filen innehåller redan betalningar från ${filePaymentYear}. Skatteverket kräver en separat fil per betalningsår.`,
      })
      continue
    }
    if (evaluated.length + evs.length > 100) {
      blockers.push({
        invoice_id: invoice.id,
        invoice_number: invoice.invoice_number ?? null,
        code: 'TOO_MANY_CASES',
        message: 'Skatteverket tillåter högst 100 ärenden per fil. Skapa ytterligare en fil för resten.',
      })
      continue
    }
    evaluated.push(...evs)
    arenden.push(...evs.map((one) => one.arende))
    if (paidToKassaAccount(invoice)) {
      warnings.push(`Faktura ${ev.arende.invoice_number ?? ev.arende.invoice_id}: ${PAID_TO_KASSA_WARNING}`)
    }
    if (isPastRequestDeadline(ev.arende.betalnings_datum, today)) {
      warnings.push(
        `Faktura ${ev.arende.invoice_number ?? ev.arende.invoice_id}: betalningen (${ev.arende.betalnings_datum}) har passerat sista begäransdatum (31 januari året efter betalningsåret). Skatteverket kan avslå.`,
      )
    }
  }

  const fileName = `${type}_begaran_${today}.xml`

  if (evaluated.length === 0) {
    return { xml: null, file_name: fileName, arenden, blockers, warnings, requested_total: 0 }
  }

  const name = escapeXml(params.name.slice(0, 16))
  const requestedTotal = arenden.reduce((sum, a) => sum + a.begart_belopp, 0)

  if (begaranRequiresAnswers(today)) {
    if (!params.utforare) throw new Error('buildRotRutFile: a V1.1 begäran names the utförare')
    return {
      xml: rotRutV11Xml(type, name, params.utforare, evaluated),
      file_name: fileName,
      arenden,
      blockers,
      warnings,
      requested_total: requestedTotal,
    }
  }

  const wrapper = type === 'rot' ? 'RotBegaran' : 'HushallBegaran'

  const lines: string[] = []
  lines.push('<?xml version="1.0" encoding="UTF-8"?>')
  lines.push(
    `<ns1:Begaran xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:ns1="${ROOT_NS}" xmlns:ns2="${KOMPONENT_NS}">`,
  )
  lines.push(`\t<ns2:NamnPaBegaran>${name}</ns2:NamnPaBegaran>`)
  lines.push(`\t<ns2:${wrapper}>`)

  for (const ev of evaluated) {
    lines.push('\t\t<ns2:Arenden>')
    lines.push(`\t\t\t<ns2:Kopare>${ev.kopare}</ns2:Kopare>`)
    lines.push(`\t\t\t<ns2:BetalningsDatum>${ev.arende.betalnings_datum}</ns2:BetalningsDatum>`)
    lines.push(`\t\t\t<ns2:PrisForArbete>${ev.arende.pris_for_arbete}</ns2:PrisForArbete>`)
    lines.push(`\t\t\t<ns2:BetaltBelopp>${ev.arende.betalt_belopp}</ns2:BetaltBelopp>`)
    lines.push(`\t\t\t<ns2:BegartBelopp>${ev.arende.begart_belopp}</ns2:BegartBelopp>`)
    if (ev.fakturaNr) {
      lines.push(`\t\t\t<ns2:FakturaNr>${escapeXml(ev.fakturaNr)}</ns2:FakturaNr>`)
    }
    // Mandatory when UtfortArbete reports hours; stated for every ärende,
    // as Skatteverket's own examples do (husChargesBesideWork).
    lines.push(`\t\t\t<ns2:Ovrigkostnad>${ev.arende.ovrig_kostnad}</ns2:Ovrigkostnad>`)
    if (ev.property?.fastighet) {
      lines.push(`\t\t\t<ns2:Fastighetsbeteckning>${escapeXml(ev.property.fastighet)}</ns2:Fastighetsbeteckning>`)
    }
    if (ev.property?.lagenhetsNr) {
      lines.push(`\t\t\t<ns2:LagenhetsNr>${escapeXml(ev.property.lagenhetsNr)}</ns2:LagenhetsNr>`)
      lines.push(`\t\t\t<ns2:BrfOrgNr>${ev.property.brfOrgNr}</ns2:BrfOrgNr>`)
    }
    if (ev.work.length > 0) {
      lines.push('\t\t\t<ns2:UtfortArbete>')
      for (const w of ev.work) {
        if (w.schablon) {
          lines.push(`\t\t\t\t<ns2:${w.element}>`)
          lines.push('\t\t\t\t\t<ns2:Utfort>true</ns2:Utfort>')
          lines.push(`\t\t\t\t</ns2:${w.element}>`)
        } else {
          lines.push(`\t\t\t\t<ns2:${w.element}>`)
          lines.push(`\t\t\t\t\t<ns2:AntalTimmar>${w.hours}</ns2:AntalTimmar>`)
          // Required in every service with hours (TimmarMaterialTYPE).
          lines.push(`\t\t\t\t\t<ns2:Materialkostnad>${w.material}</ns2:Materialkostnad>`)
          lines.push(`\t\t\t\t</ns2:${w.element}>`)
        }
      }
      lines.push('\t\t\t</ns2:UtfortArbete>')
    }
    lines.push('\t\t</ns2:Arenden>')
  }

  lines.push(`\t</ns2:${wrapper}>`)
  lines.push('</ns1:Begaran>')

  return {
    xml: lines.join('\n'),
    file_name: fileName,
    arenden,
    blockers,
    warnings,
    requested_total: requestedTotal,
  }
}

/**
 * The rot or rut begäran in Begaran.xsd V1.1 (Skatteverket, effectiveFrom
 * 2027-01-01; example files Rot_V1.1.xml and Rut_V1.1.xml). Begaran:
 * NamnPaBegaran, TypAvBegaran (ROT or RUT), Utforare, Arende 1..100. Arende,
 * in the schema's order: FakturaNr?, Kopare, Fastighet? (rot only),
 * UtfortArbete* (TypAvUtfortArbete, then AntalTimmar and Kostnad, the
 * material, except for a schablontjänst: "Anges inte för schablontyper"),
 * OvrigKostnad (stated for every ärende, as in V6 and in both examples),
 * Betalningsdatum, Arbetskostnad (V6's PrisForArbete), BetaltBelopp,
 * BegartBelopp, Underentreprenor, Bemanningsforetag. "Element kan inte
 * längre anges med xsi:nil": nothing here is nil. Systemkontakt is optional
 * and left out.
 */
function rotRutV11Xml(
  type: HusDeductionType,
  name: string,
  utforare: string,
  evaluated: readonly EvaluatedArende[],
): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    `<Begaran xmlns="${BEGARAN_V11_NS}">`,
    `\t<NamnPaBegaran>${name}</NamnPaBegaran>`,
    `\t<TypAvBegaran>${type === 'rot' ? 'ROT' : 'RUT'}</TypAvBegaran>`,
    `\t<Utforare>${utforare}</Utforare>`,
  ]
  for (const ev of evaluated) {
    const answers = ev.arende.answers
    if (!answers) throw new Error('rotRutV11Xml: an ärende without the two answers')
    lines.push('\t<Arende>')
    if (ev.fakturaNr) lines.push(`\t\t<FakturaNr>${escapeXml(ev.fakturaNr)}</FakturaNr>`)
    lines.push(`\t\t<Kopare>${ev.kopare}</Kopare>`)
    if (ev.property?.fastighet || ev.property?.lagenhetsNr) {
      lines.push('\t\t<Fastighet>')
      if (ev.property.fastighet) {
        lines.push(`\t\t\t<Fastighetsbeteckning>${escapeXml(ev.property.fastighet)}</Fastighetsbeteckning>`)
      } else {
        lines.push(`\t\t\t<LagenhetsNr>${escapeXml(ev.property.lagenhetsNr ?? '')}</LagenhetsNr>`)
        lines.push(`\t\t\t<BrfOrgNr>${ev.property.brfOrgNr ?? ''}</BrfOrgNr>`)
      }
      lines.push('\t\t</Fastighet>')
    }
    for (const w of ev.work) {
      lines.push('\t\t<UtfortArbete>')
      lines.push(`\t\t\t<TypAvUtfortArbete>${w.v11}</TypAvUtfortArbete>`)
      if (!w.schablon) {
        lines.push(`\t\t\t<AntalTimmar>${w.hours}</AntalTimmar>`)
        lines.push(`\t\t\t<Kostnad>${w.material}</Kostnad>`)
      }
      lines.push('\t\t</UtfortArbete>')
    }
    lines.push(`\t\t<OvrigKostnad>${ev.arende.ovrig_kostnad}</OvrigKostnad>`)
    lines.push(`\t\t<Betalningsdatum>${ev.arende.betalnings_datum}</Betalningsdatum>`)
    lines.push(`\t\t<Arbetskostnad>${ev.arende.pris_for_arbete}</Arbetskostnad>`)
    lines.push(`\t\t<BetaltBelopp>${ev.arende.betalt_belopp}</BetaltBelopp>`)
    lines.push(`\t\t<BegartBelopp>${ev.arende.begart_belopp}</BegartBelopp>`)
    lines.push(`\t\t<Underentreprenor>${answers.underentreprenor}</Underentreprenor>`)
    lines.push(`\t\t<Bemanningsforetag>${answers.bemanningsforetag}</Bemanningsforetag>`)
    lines.push('\t</Arende>')
  }
  lines.push('</Begaran>')
  return lines.join('\n')
}
