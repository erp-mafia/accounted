import type { Invoice, InvoiceItem } from '@/types'
import { truncateToWholeKronor } from '@/lib/money'
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import {
  PAID_TO_KASSA_WARNING,
  checkClaimBuyers,
  isDeductionLine,
  isPastRequestDeadline,
  claimBuyerSummaries,
  paidToKassaAccount,
  readClaimBuyers,
  readClaimPayment,
  readClaimProperty,
  readClaimReclaim,
  type ClaimBuyerSummary,
  type ClaimProperty,
  type RotRutBlocker,
  type RotRutBlockerCode,
} from './rot-rut-file'
import {
  GRON_TEKNIK_MAX,
  GRON_TEKNIK_WORK_TYPES,
  deductionSekConverter,
  gronTeknikWorkType,
} from '@/lib/bookkeeping/rot-rut-rules'
import { gronTeknikClaimAmounts } from './claim-amounts'
import { DEDUCTION_BUYER_ERRORS, shareOf, shareWeights, splitClaim, splitWhole } from './deduction-buyers'

/**
 * Skattereduktion för grön teknik: what the payout claim for one invoice is.
 *
 * The payout is requested in Skatteverkets e-tjänst "Grön teknik: företag",
 * with a Begaran file (Begaran.xsd V1, TypAvBegaran GRON_TEKNIK). This module
 * evaluates a paid invoice against the rules that claim needs and returns
 * exactly the figures an ärende asks for, so the dialog lists the same
 * figures that gron-teknik-file.ts emits. It emits no XML.
 *
 * What an ärende carries (Begaran.xsd V1 and Skatteverket's example file
 * Gronteknik_V1.0.xml, checked 2026-11-23): the buyer, the property,
 * ONE installation type ("Endast en typ av installation kan anges per
 * ärende") with AntalTimmar and Kostnad (arbete och material for the
 * installation), OvrigKostnad, Betalningsdatum, BetaltBelopp and
 * BegartBelopp, all in whole kronor (xs:long). In the example, BetaltBelopp +
 * BegartBelopp = Kostnad, and the e-tjänst refuses "Begärt belopp + Betalt
 * belopp" above "kostnaden för installationen" and a Begärt belopp above
 * Betalt belopp. An invoice with two installation types (solar panels plus a
 * battery) is therefore two ärenden: `installations` holds one entry per
 * type. Buyers who share the invoice multiply these entries: each buyer has an
 * ärende per type with their own part of its figures (`buyers`, split by
 * deduction-buyers.ts), and `installations` stays the invoice's own.
 *
 * Amounts, in SEK, every one in whole kronor with the öre dropped: "Uppgifter
 * om belopp ska anges i hela krontal så att öretal faller bort" (SFS
 * 2020:1066 5 §, checked 2026-11-24).
 *   - kostnad: the flagged lines of the type incl. moms (debiterad ersättning
 *     för installationen, 9 § 4).
 *   - begart_belopp: the deduction the invoice credited for the type (the
 *     1513 debit), never above the type's rate of the whole-krona kostnad
 *     (gronTeknikClaimCeiling, the same cap the invoice credits under:
 *     33 333.75 kr incl. moms at 15 % states kostnad 33 333, so 4 999, though
 *     15 % of the price is 5 000.06) and never above the rate's share of
 *     betalt_belopp (7 §). An öre remainder on 1513 clears against 3740 when
 *     the payout is settled, as for ROT/RUT.
 *   - betalt_belopp: what the buyer paid for the installation, its price
 *     less the deduction the invoice credited (9 § 4; Skatteverket's
 *     example: 50 000 SOLCELLER, 7 500 begärt, 42 500 betalt). With the öre
 *     dropped from each it can be a krona below kostnad - begart_belopp;
 *     the e-tjänst only refuses the two adding up to more than kostnad.
 *   - ovrig_kostnad: the invoice's unflagged priced lines incl. moms (travel,
 *     machinery, projektering), never negative.
 * A foreign-currency invoice is not requested from here. The begäran is in
 * kronor, and which rate converts it is not confirmed: the booking rate (the
 * 1513 debit, which the HUS file uses) or the rate of the payment day, which
 * Skatteverket's private-person pages mention for the buyer's own figures.
 * Until a source settles it, such an invoice is requested by hand in the
 * e-tjänst.
 *
 * Pure and deterministic: the caller passes the invoice (with items) and
 * `today`; blocker messages are Swedish (statutory surface) and name the
 * first reason that stops the claim.
 */

/** One installation type on the invoice: one ärende in the begäran. */
export interface GronTeknikInstallation {
  /** GRON_TEKNIK_WORK_TYPES code (TypAvUtfortArbete). */
  work_type: string
  /** Skatteverket's label for the type. */
  label: string
  /** Hours summed over the type's lines, whole hours (AntalTimmar, 1-999). */
  antal_timmar: number
  /** Arbete och material incl. moms, whole kronor (Kostnad). */
  kostnad: number
  /** Deduction credited for the type, whole kronor, within 7 § (BegartBelopp). */
  begart_belopp: number
  /** What the buyer paid for the installation, whole kronor (BetaltBelopp). */
  betalt_belopp: number
}

export interface GronTeknikClaim {
  invoice_id: string
  invoice_number: string | null
  personnummer_last4: string
  /** YYYY-MM-DD, the buyer's payment (Betalningsdatum). */
  betalnings_datum: string
  property: ClaimProperty
  installations: GronTeknikInstallation[]
  /** Unflagged priced lines incl. moms, whole kronor (OvrigKostnad). */
  ovrig_kostnad: number
  /** Sum of the installations' begart_belopp. */
  begart_belopp: number
  /** Non-blocking notices (deadline passed, above the yearly ceiling). Swedish. */
  warnings: string[]
}

/** What one buyer's ärenden state: the invoice's figures, or their part of them. */
export interface GronTeknikBuyerClaim {
  /** 12 digits, for the file only: never part of GronTeknikClaim, which the lists return. */
  personnummer: string
  installations: GronTeknikInstallation[]
  ovrig_kostnad: number
}

export type GronTeknikClaimResult =
  | { ok: true; value: GronTeknikClaim; perBuyer: GronTeknikBuyerClaim[]; buyers?: ClaimBuyerSummary[] }
  | { ok: false; blocker: RotRutBlocker }

const GRON_TEKNIK_PROPERTY_MISSING =
  'Grön teknik kräver fastighetsbeteckning, eller lägenhetsnummer och bostadsrättsföreningens organisationsnummer. Komplettera fakturan.'

function sekLineTotalInclVat(line: InvoiceItem, toSek: (amount: number) => number): number {
  return toSek(line.line_total ?? 0) + toSek(line.vat_amount ?? 0)
}

export function evaluateGronTeknikClaim(
  invoice: Invoice,
  options: {
    today?: string
    /** The company's 12-digit identity, to refuse a buyer who is the utförare (checkClaimBuyer). */
    utforare?: string | null
  } = {},
): GronTeknikClaimResult {
  const block = (code: RotRutBlockerCode, message: string): { ok: false; blocker: RotRutBlocker } => ({
    ok: false,
    blocker: { invoice_id: invoice.id, invoice_number: invoice.invoice_number ?? null, code, message },
  })

  const items = invoice.items ?? []
  const lines = items.filter((i) => isDeductionLine(i, 'gron_teknik'))
  const husLines = items.filter((i) => isDeductionLine(i, 'rot') || isDeductionLine(i, 'rut'))

  const reclaim = readClaimReclaim(invoice)
  if (!reclaim.ok) return block(reclaim.code, reclaim.message)

  if (lines.length === 0) {
    return block(
      'NO_DEDUCTION_OF_TYPE',
      husLines.length > 0
        ? 'Fakturans avdrag är ROT eller RUT: den begärs med en ROT- eller RUT-fil, inte som grön teknik.'
        : 'Fakturan har inga rader med grön teknik.',
    )
  }
  if (husLines.length > 0) {
    return block(
      'MIXED_DEDUCTION_TYPES',
      'Fakturan blandar grön teknik med ROT- eller RUT-rader. Skatteverket prövar dem i olika e-tjänster: dela upp i separata fakturor.',
    )
  }

  // Same header/lines integrity rule as the HUS file: a deduction the header
  // never recorded was never booked to 1513, so there is nothing to request.
  const lineDeductionTotal = lines.reduce((sum, l) => sum + (l.deduction_amount ?? 0), 0)
  if (lineDeductionTotal > 0 && (invoice.deduction_total ?? 0) <= 0) {
    return block(
      'DEDUCTION_TOTAL_MISSING',
      'Fakturan har rader med grön teknik men inget sparat avdragsbelopp: skattereduktionen är inte bokförd mot Skatteverket. Ett utkast kan ändras direkt; en skickad eller betald faktura rättas med kreditfaktura och en ny faktura.',
    )
  }

  const payment = readClaimPayment(invoice, options.today)
  if (!payment.ok) return block(payment.code, payment.message)
  const paidDate = payment.value

  const read = readClaimBuyers(invoice)
  if (!read.ok) return block(read.code, read.message)
  const buyers = read.value
  const weights = shareWeights(buyers)
  const buyerCheck = checkClaimBuyers(buyers, paidDate, options.utforare)
  if (!buyerCheck.ok) return block(buyerCheck.code, buyerCheck.message)

  // Group per installation type, in Skatteverket's list order.
  const linesByType = new Map<string, InvoiceItem[]>()
  for (const line of lines) {
    const code = line.work_type?.trim() ?? ''
    if (!code) {
      return block('MISSING_WORK_TYPE', 'Alla rader med grön teknik måste ha en typ av installation. Öppna fakturan och välj typ per rad.')
    }
    if (!gronTeknikWorkType(code)) {
      return block('INVALID_WORK_TYPE', `Typen "${code}" är inte en installation för grön teknik enligt Skatteverkets filformat.`)
    }
    linesByType.set(code, [...(linesByType.get(code) ?? []), line])
  }

  const hoursByType = new Map<string, number>()
  const workedHours = new Map<string, number>()
  for (const def of GRON_TEKNIK_WORK_TYPES) {
    const typeLines = linesByType.get(def.code)
    if (!typeLines) continue
    const hours = typeLines.reduce(
      (sum, l) => sum + (typeof l.labor_hours === 'number' && l.labor_hours > 0 ? l.labor_hours : 0),
      0,
    )
    if (hours <= 0) {
      return block(
        'MISSING_HOURS',
        `${def.label}: antal arbetade timmar saknas. Skatteverket kräver faktiskt antal timmar för varje installation, även vid fast pris.`,
      )
    }
    const rounded = Math.round(hours)
    // The limit is each ärende's, so several buyers can share more.
    const most = Math.max(...buyers.map((_, i) => Math.round(shareOf(hours, weights, i))))
    if (rounded < 1 || most > 999) {
      return block('HOURS_OUT_OF_RANGE', `Antal timmar för ${def.label} måste vara 1-999 (är ${rounded < 1 ? rounded : most}).`)
    }
    hoursByType.set(def.code, rounded)
    workedHours.set(def.code, hours)
  }

  const property = readClaimProperty(lines, GRON_TEKNIK_PROPERTY_MISSING)
  if (!property.ok) return block(property.code, property.message)

  if (!isKronorCurrency(invoice.currency)) {
    return block(
      'FOREIGN_CURRENCY',
      `Fakturan är utställd i ${invoice.currency}. Filen för grön teknik tar bara fakturor i kronor: begär den här fakturan för hand i Skatteverkets e-tjänst för grön teknik.`,
    )
  }
  // Every amount below is kronor: a foreign invoice stopped above.
  const toSek = deductionSekConverter({ currency: invoice.currency, exchangeRate: invoice.exchange_rate })!

  const installations: GronTeknikInstallation[] = []
  for (const def of GRON_TEKNIK_WORK_TYPES) {
    const typeLines = linesByType.get(def.code)
    if (!typeLines) continue
    const { pris: kostnad, betalt, begart } = gronTeknikClaimAmounts(def.percent, typeLines, toSek)
    if (begart > betalt) {
      return block(
        'DEDUCTION_EXCEEDS_PAYMENT',
        `${def.label}: begärt belopp (${begart} kr) överstiger vad kunden betalat för installationen (${betalt} kr), och Skatteverket avslår. Kontrollera raderna med grön teknik.`,
      )
    }
    installations.push({
      work_type: def.code,
      label: def.label,
      antal_timmar: hoursByType.get(def.code) ?? 0,
      kostnad,
      begart_belopp: begart,
      betalt_belopp: betalt,
    })
  }

  const begartTotal = installations.reduce((sum, i) => sum + i.begart_belopp, 0)
  if (begartTotal < 1) {
    return block('ZERO_DEDUCTION', 'Fakturans skattereduktion för grön teknik är 0 kr: det finns inget belopp att begära.')
  }

  const ovrigKostnad = Math.max(
    0,
    truncateToWholeKronor(
      items
        .filter((i) => i.line_type !== 'text' && !i.deduction_type)
        .reduce((sum, l) => sum + sekLineTotalInclVat(l, toSek), 0),
    ),
  )

  const perBuyer: GronTeknikBuyerClaim[] = splitWhole(ovrigKostnad, weights).map((ovrig, i) => ({
    personnummer: buyers[i].personnummer,
    installations: [],
    ovrig_kostnad: ovrig,
  }))
  for (const installation of installations) {
    if (buyers.length === 1) {
      perBuyer[0].installations.push(installation)
      continue
    }
    const { kostnad, betalt_belopp, begart_belopp, work_type } = installation
    const rateBp = Math.round((gronTeknikWorkType(work_type)?.percent ?? 0) * 10_000)
    const amounts = splitClaim({ pris: kostnad, betalt: betalt_belopp, begart: begart_belopp, rateBp }, weights)
    if (!amounts) return block('DEDUCTION_EXCEEDS_PAYMENT', DEDUCTION_BUYER_ERRORS.notSplittable('gron_teknik'))
    for (const [i, part] of amounts.entries()) {
      if (begart_belopp >= 1 && part.begart < 1) {
        return block('ZERO_DEDUCTION', DEDUCTION_BUYER_ERRORS.nothingFor(buyers[i].name ?? ''))
      }
      perBuyer[i].installations.push({
        ...installation,
        // Each buyer's part, to the nearest hour like the whole, but never 0:
        // the e-tjänst takes 1 to 999.
        antal_timmar: Math.max(1, Math.round(shareOf(workedHours.get(work_type) ?? 0, weights, i))),
        kostnad: part.pris,
        begart_belopp: part.begart,
        betalt_belopp: part.betalt,
      })
    }
  }
  const begartPerBuyer = perBuyer.map((b) => b.installations.reduce((sum, i) => sum + i.begart_belopp, 0))

  const warnings: string[] = []
  // The e-tjänst refuses the request itself ("Begärt belopp får inte
  // överstiga gränsen för skattereduktion"), so this is not a matter of
  // Skatteverket granting less.
  // Per buyer: each has a ceiling of their own.
  for (const [i, begart] of begartPerBuyer.entries()) {
    if (begart <= GRON_TEKNIK_MAX) continue
    const whose = buyers[i].name ? `${buyers[i].name}: ` : ''
    warnings.push(
      `${whose}Begärt belopp (${begart} kr) överstiger årsmaximum ${GRON_TEKNIK_MAX.toLocaleString('sv-SE')} kr per person och år för grön teknik, ` +
        'och e-tjänsten tar inte emot ett begärt belopp över gränsen. Begär högst köparens återstående utrymme; den överskjutande delen får kunden betala.',
    )
  }
  if (options.today && isPastRequestDeadline(paidDate, options.today)) {
    warnings.push(
      `Betalningen (${paidDate}) har passerat sista dag för begäran (31 januari året efter betalningsåret). Skatteverket kan avslå.`,
    )
  }
  if (paidToKassaAccount(invoice)) warnings.push(PAID_TO_KASSA_WARNING)

  return {
    ok: true,
    value: {
      invoice_id: invoice.id,
      invoice_number: invoice.invoice_number ?? null,
      // The first buyer's, when several share it: `buyers` names them all.
      personnummer_last4: buyers[0].personnummer.slice(-4),
      betalnings_datum: paidDate,
      property: property.value,
      installations,
      ovrig_kostnad: ovrigKostnad,
      begart_belopp: begartTotal,
      warnings,
    },
    perBuyer,
    ...(buyers.length > 1 ? { buyers: claimBuyerSummaries(buyers, begartPerBuyer) } : {}),
  }
}
