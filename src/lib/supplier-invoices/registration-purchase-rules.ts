import { supplierInvoiceRegistrationDate } from '@/lib/bookkeeping/booking-mode'
import { netVat } from '@/lib/bookkeeping/gross-split'
import { reverseChargeDeductionShareOf } from '@/lib/bookkeeping/supplier-invoice-registration-lines'
import { isSupplierInvoiceRoundingItem } from '@/lib/bookkeeping/supplier-invoice-rounding-item'
import { roundOre } from '@/lib/money'
import { getCountryName, isEuGoodsDestination, normalizeCountryCode, sameVatArea } from '@/lib/vat/country-codes'
import { isOtherEuCountry } from '@/lib/vat/eu-countries'
import { sellerCountry, type SellerIdentity } from '@/lib/vat/seller-country'
import { isForeignSupplierType, isLegalVatRate } from '@/lib/vat/supplier-invoice-line-checks'
import {
  isSelfAssessedPurchase,
  REGISTRATION_PURCHASES,
  registrationRateToFraction,
  registrationRateToPercent,
  type RegistrationPurchase,
} from '@/lib/bookkeeping/registration-purchases'
import { registrationAccountFor, registrationCovers, type VatRegistrationSlot } from '@/lib/vat/vat-registration-rules'
import type { VatRegistrationDto } from '@/lib/vat/vat-registrations'

/**
 * A supplier invoice reported under the company's VAT registration in another
 * country (supplier_invoices.vat_registration_id): which kinds of purchase
 * the country has, which rate and accounts each row takes, and what is
 * refused.
 *
 * The rates and accounts are the registration's and are frozen on the rows
 * when the invoice is saved, so every later booking reads the rows and never
 * the registration. None of the Swedish VAT rules apply: the invoice carries
 * vat_treatment 'foreign_registration' and reaches no ruta.
 *
 * Pure and client-safe: the editor shows with the rules the service books by
 * (./vat-registration.ts, which reads the registration and the kontoplan).
 */

/** What the rules read of a registration; VatRegistrationDto satisfies it. */
export type PurchaseVatRegistration = Pick<
  VatRegistrationDto,
  'vat_registration_id' | 'country' | 'vat_number' | 'rates' | 'valid_from' | 'valid_to' | 'archived' | 'accounts'
>

/** Every refusal of a purchase under a registration, for a door that lists its error codes. */
export const SUPPLIER_INVOICE_REGISTRATION_ERROR_CODES = [
  'VAT_REGISTRATION_NOT_FOUND',
  'SI_VAT_REGISTRATION_NOT_ACTIVE',
  'SI_VAT_REGISTRATION_TREATMENT',
  'SI_VAT_REGISTRATION_PURCHASE',
  'SI_VAT_REGISTRATION_RATE',
  'SI_VAT_REGISTRATION_ROW_VAT',
  'SI_VAT_REGISTRATION_ACCOUNT_MISSING',
  'SI_VAT_REGISTRATION_SWEDISH_ACCOUNT',
  'SI_VAT_REGISTRATION_SELF_BILLED',
  'SI_VAT_REGISTRATION_CASH_METHOD',
] as const

export type RegistrationPurchaseRefusalCode = (typeof SUPPLIER_INVOICE_REGISTRATION_ERROR_CODES)[number]

/** A refusal with its code. The sentences are set where they name the country, the row or the account. */
export interface RegistrationPurchaseRefusal {
  ok: false
  code: RegistrationPurchaseRefusalCode
  details: Record<string, unknown>
  messageSv?: string
  messageEn?: string
}

/** The kinds of purchase a registration in this country can have: an acquisition from another EU country needs one inside the EU. */
export function registrationPurchaseKinds(country: string): RegistrationPurchase[] {
  return REGISTRATION_PURCHASES.filter((purchase) => purchase !== 'eu_acquisition' || isOtherEuCountry(country))
}

const percentSv = (rate: number) => `${rate.toLocaleString('sv-SE')} %`
const percentEn = (rate: number) => `${rate}%`

/** The header fields the rules read. */
export interface RegistrationPurchaseHeader {
  registration_purchase?: RegistrationPurchase | null
  vat_treatment?: string | null
  reverse_charge?: boolean | null
  reverse_charge_kind?: string | null
  is_self_billed?: boolean | null
  invoice_date: string
  /** An acquisition invoiced late is dated by its delivery (supplierInvoiceRegistrationDate). */
  delivery_date?: string | null
}

/**
 * The refusal of a purchase whose VAT is dated outside the registration, or
 * null. The date asked is the one the verifikat gets, so an acquisition
 * invoiced long after its delivery is judged by the period it is reported in.
 */
export function registrationDateRefusal(
  registration: Pick<PurchaseVatRegistration, 'vat_registration_id' | 'country' | 'valid_from' | 'valid_to'>,
  header: Pick<RegistrationPurchaseHeader, 'invoice_date' | 'delivery_date' | 'registration_purchase'>,
): RegistrationPurchaseRefusal | null {
  const date = supplierInvoiceRegistrationDate(header, null)
  if (registrationCovers(registration, date)) return null
  const { vat_registration_id, country, valid_from: from, valid_to: to } = registration
  const byDelivery = date !== header.invoice_date
  const periodSv = [from ? `från ${from}` : '', to ? `till ${to}` : ''].filter(Boolean).join(' ')
  const periodEn = [from ? `from ${from}` : '', to ? `until ${to}` : ''].filter(Boolean).join(' ')
  return {
    ok: false,
    code: 'SI_VAT_REGISTRATION_NOT_ACTIVE',
    details: {
      vat_registration_id,
      country,
      reason: 'outside_dates',
      invoice_date: header.invoice_date,
      vat_date: date,
      valid_from: from,
      valid_to: to,
    },
    messageSv: `Momsregistreringen i ${getCountryName(country, 'sv')} gäller ${periodSv}, men ${byDelivery ? `momsen på varorna redovisas ${date}, den 15 i månaden efter leveransen. Kontrollera leveransdatumet` : `fakturan är daterad ${date}. Kontrollera fakturadatumet`}, eller ändra registreringens datum under Inställningar, Moms och skatt.`,
    messageEn: `The VAT registration abroad (${getCountryName(country, 'en')}) is valid ${periodEn}, but ${byDelivery ? `the VAT on the goods is reported on ${date}, the 15th of the month after the delivery. Check the delivery date` : `the invoice is dated ${date}. Check the invoice date`}, or change the registration's dates under Settings, VAT and tax.`,
  }
}

/**
 * The kind of purchase the invoice is under this registration, or why it
 * cannot be under it. Without a stated kind the supplier charged the
 * country's VAT (local_vat).
 */
export function registrationPurchaseKind(
  registration: PurchaseVatRegistration,
  header: RegistrationPurchaseHeader,
  accountingMethod: string | null | undefined,
): { ok: true; purchase: RegistrationPurchase } | RegistrationPurchaseRefusal {
  const { country } = registration
  const sv = getCountryName(country, 'sv')
  const en = getCountryName(country, 'en')
  const base = { vat_registration_id: registration.vat_registration_id, country }

  if (registration.archived) {
    return {
      ok: false,
      code: 'SI_VAT_REGISTRATION_NOT_ACTIVE',
      details: { ...base, reason: 'archived' },
      messageSv: `Momsregistreringen i ${sv} är arkiverad. Återställ den under Inställningar, Moms och skatt, om fakturan hör dit.`,
      messageEn: `The VAT registration abroad (${en}) is archived. Restore it under Settings, VAT and tax, if the invoice belongs there.`,
    }
  }
  const dated = registrationDateRefusal(registration, header)
  if (dated) return dated
  if (header.is_self_billed) return { ok: false, code: 'SI_VAT_REGISTRATION_SELF_BILLED', details: base }
  if (accountingMethod === 'cash') return { ok: false, code: 'SI_VAT_REGISTRATION_CASH_METHOD', details: base }

  const contradicts = (
    (header.vat_treatment != null && header.vat_treatment !== 'foreign_registration' && 'vat_treatment')
    || (header.reverse_charge === true && 'reverse_charge')
    || (header.reverse_charge_kind != null && 'reverse_charge_kind')
  )
  if (contradicts) {
    return { ok: false, code: 'SI_VAT_REGISTRATION_TREATMENT', details: { ...base, field: contradicts } }
  }

  const purchase = header.registration_purchase ?? 'local_vat'
  const allowed = registrationPurchaseKinds(country)
  if (!allowed.includes(purchase)) {
    return {
      ok: false,
      code: 'SI_VAT_REGISTRATION_PURCHASE',
      details: { ...base, field: 'registration_purchase', registration_purchase: purchase, allowed },
      ...(purchase === 'eu_acquisition'
        ? {
            messageSv: `${sv} är inte med i EU, så fakturan kan inte vara ett förvärv från ett annat EU-land. Välj import eller inköp i landet.`,
            messageEn: `${en} is outside the EU, so the invoice cannot be an acquisition from another EU country. Choose an import or a purchase in the country.`,
          }
        : {}),
    }
  }
  return { ok: true, purchase }
}

/** A row as the caller sent it, with its net worked out. */
export interface RegistrationPurchaseRowInput {
  account_number: string
  /** The row's net in the invoice's currency. */
  line_total: number
  /** Fraction (0.21); left out, the registration's highest rate. */
  vat_rate?: number | null
  /** The row's own VAT; left out, line_total × vat_rate. */
  vat_amount?: number | null
  /** Fraction; left out, the registration's highest rate. */
  reverse_charge_rate?: number | null
  reverse_charge_deduction_share?: number | null
  accrual_period_start?: string | null
}

/** What the row stores (supplier_invoice_items) beside its amounts. */
export interface RegistrationPurchaseRow {
  vat_rate: number
  reverse_charge_rate: number | null
  reverse_charge_deduction_share: number | null
  vat_account: string | null
  self_assessed_vat_account: string | null
}

type RowVatReason =
  /** The kind says the supplier charged no VAT, and the row has some. */
  | 'vat_charged'
  /** The supplier charged the VAT, so the company assesses none. */
  | 'not_self_assessed'
  /** The row's VAT is above its amount × rate, or has the other sign. */
  | 'above_rate'
  /** The deduction share is on a row without an amount of its own. */
  | 'share_without_amount'
  /** The part not deducted is a cost now, and the row's cost is spread. */
  | 'share_with_accrual'

/**
 * The rates and accounts of every row, frozen for the invoice, or the first
 * row's refusal.
 *
 *  - local_vat: vat_rate is the rate the supplier charged, and the VAT goes
 *    on the registration's input VAT account. The row's VAT may be less than
 *    amount × rate (the rest is in the amount already, as on a Swedish
 *    invoice), and a row can be VAT alone: import VAT paid to Customs.
 *  - the other kinds: the supplier charged none. The company owes the VAT at
 *    reverse_charge_rate and deducts it, on the registration's two accounts.
 *
 * A row at 0 % (the öresavrundning too) stores no account.
 */
export function registrationPurchaseRows(
  registration: PurchaseVatRegistration,
  purchase: RegistrationPurchase,
  currency: string,
  rows: readonly RegistrationPurchaseRowInput[],
): { ok: true; rows: RegistrationPurchaseRow[] } | RegistrationPurchaseRefusal {
  const { country, rates, accounts } = registration
  const highest = Math.max(...rates)
  const base = { vat_registration_id: registration.vat_registration_id, country, registration_purchase: purchase }

  const rateRefusal = (index: number, field: string, percent: number): RegistrationPurchaseRefusal => ({
    ok: false,
    code: 'SI_VAT_REGISTRATION_RATE',
    details: { ...base, field: `items[${index}].${field}`, rate: percent, registration_rates: rates },
    messageSv: `Rad ${index + 1} har momssatsen ${percentSv(percent)}, som inte finns i momsregistreringen i ${getCountryName(country, 'sv')} (${rates.map(percentSv).join(', ')}). Rätta satsen på raden, eller lägg till den i registreringen under Inställningar, Moms och skatt.`,
    messageEn: `Line ${index + 1} has the VAT rate ${percentEn(percent)}, which the VAT registration abroad does not have (${getCountryName(country, 'en')}: ${rates.map(percentEn).join(', ')}). Correct the line's rate, or add it to the registration under Settings, VAT and tax.`,
  })
  const rowVatRefusal = (index: number, field: string, reason: RowVatReason): RegistrationPurchaseRefusal => ({
    ok: false,
    code: 'SI_VAT_REGISTRATION_ROW_VAT',
    details: { ...base, field: `items[${index}].${field}`, reason },
    ...ROW_VAT_SENTENCES[reason](index + 1),
  })
  const missing = (slot: VatRegistrationSlot): RegistrationPurchaseRefusal => accountMissingRefusal(registration, slot)

  const priced: RegistrationPurchaseRow[] = []
  for (const [index, row] of rows.entries()) {
    const statedVat = row.vat_amount ?? null

    if (!isSelfAssessedPurchase(purchase)) {
      if (row.reverse_charge_rate != null) return rowVatRefusal(index, 'reverse_charge_rate', 'not_self_assessed')
      if (row.reverse_charge_deduction_share != null) {
        return rowVatRefusal(index, 'reverse_charge_deduction_share', 'not_self_assessed')
      }
      const percent = row.vat_rate == null ? highest : registrationRateToPercent(row.vat_rate)
      if (percent !== 0 && !rates.includes(percent)) return rateRefusal(index, 'vat_rate', percent)
      const rate = registrationRateToFraction(percent)
      if (statedVat) {
        if (percent === 0) return rateRefusal(index, 'vat_rate', percent)
        if (row.line_total !== 0) {
          const ceiling = Math.abs(netVat(row.line_total, rate))
          const over = roundOre(Math.abs(statedVat)) > roundOre(ceiling + 0.01)
          if (over || Math.sign(statedVat) !== Math.sign(row.line_total)) {
            return rowVatRefusal(index, 'vat_amount', 'above_rate')
          }
        }
      }
      // By the rate and not by the row's own VAT: a row of a few öre, or of 0,
      // can be given an öre of the document's VAT (allocateDocumentVat).
      const hasVat = statedVat !== null ? statedVat !== 0 : percent !== 0
      const vatAccount = hasVat ? registrationAccountFor(accounts, 'input_vat') : null
      if (hasVat && !vatAccount) return missing({ purpose: 'input_vat', rate: null })
      priced.push({
        vat_rate: rate,
        reverse_charge_rate: null,
        reverse_charge_deduction_share: null,
        vat_account: vatAccount,
        self_assessed_vat_account: null,
      })
      continue
    }

    if (row.vat_rate) return rowVatRefusal(index, 'vat_rate', 'vat_charged')
    if (statedVat) return rowVatRefusal(index, 'vat_amount', 'vat_charged')
    const share = reverseChargeDeductionShareOf(row)
    const hasNoVat =
      row.line_total === 0
      || isSupplierInvoiceRoundingItem({ account_number: row.account_number, vat_rate: 0 }, row.line_total, currency)
    if (hasNoVat) {
      if (share !== null) return rowVatRefusal(index, 'reverse_charge_deduction_share', 'share_without_amount')
      priced.push({
        vat_rate: 0,
        reverse_charge_rate: null,
        reverse_charge_deduction_share: null,
        vat_account: null,
        self_assessed_vat_account: null,
      })
      continue
    }
    if (share !== null && row.accrual_period_start) {
      return rowVatRefusal(index, 'reverse_charge_deduction_share', 'share_with_accrual')
    }
    const percent = row.reverse_charge_rate == null ? highest : registrationRateToPercent(row.reverse_charge_rate)
    if (!rates.includes(percent)) return rateRefusal(index, 'reverse_charge_rate', percent)
    const owed = registrationAccountFor(accounts, 'output_vat_self', percent)
    if (!owed) return missing({ purpose: 'output_vat_self', rate: percent })
    const deducted = registrationAccountFor(accounts, 'input_vat_self')
    if (!deducted) return missing({ purpose: 'input_vat', rate: null })
    priced.push({
      vat_rate: 0,
      reverse_charge_rate: registrationRateToFraction(percent),
      reverse_charge_deduction_share: share,
      vat_account: deducted,
      self_assessed_vat_account: owed,
    })
  }
  return { ok: true, rows: priced }
}

const ROW_VAT_SENTENCES: Record<RowVatReason, (row: number) => { messageSv: string; messageEn: string }> = {
  vat_charged: (row) => ({
    messageSv: `Rad ${row} har moms, men vid den här sortens inköp tar leverantören inte ut någon. Ta bort momsen från raden, eller välj inköp med landets moms.`,
    messageEn: `Line ${row} carries VAT, but the supplier charges none on this kind of purchase. Remove the VAT from the line, or choose a purchase with the country's VAT.`,
  }),
  not_self_assessed: (row) => ({
    messageSv: `Rad ${row} har omvänd moms, men vid inköp med landets moms är det leverantören som tar ut den. Ta bort den omvända momsen, eller välj en annan sorts inköp.`,
    messageEn: `Line ${row} has reverse-charged VAT, but on a purchase with the country's VAT the supplier charges it. Remove the reverse-charged VAT, or choose another kind of purchase.`,
  }),
  above_rate: (row) => ({
    messageSv: `Momsen på rad ${row} är högre än radens momssats ger. Kontrollera beloppet och momsen.`,
    messageEn: `The VAT on line ${row} is more than the line's VAT rate gives, or has the other sign. Check the amount and the VAT.`,
  }),
  share_without_amount: (row) => ({
    messageSv: `Rad ${row} har inget belopp, så det finns ingen moms att begränsa avdraget för.`,
    messageEn: `Line ${row} has no amount, so there is no VAT to limit the deduction of.`,
  }),
  share_with_accrual: (row) => ({
    messageSv: `Rad ${row} har begränsat momsavdrag och kan inte periodiseras. Ta bort periodiseringen eller begränsningen.`,
    messageEn: `Line ${row} has a limited VAT deduction and cannot be spread over several months. Remove the accrual or the limit.`,
  }),
}

/** The registration has no account for VAT the invoice books: named with what it is for and the rate. */
export function accountMissingRefusal(
  registration: PurchaseVatRegistration,
  slot: VatRegistrationSlot,
): RegistrationPurchaseRefusal {
  const self = slot.purpose === 'output_vat_self'
  const rateSv = slot.rate === null ? '' : ` ${percentSv(slot.rate)}`
  const rateEn = slot.rate === null ? '' : ` ${percentEn(slot.rate)}`
  return {
    ok: false,
    code: 'SI_VAT_REGISTRATION_ACCOUNT_MISSING',
    details: {
      vat_registration_id: registration.vat_registration_id,
      country: registration.country,
      purpose: slot.purpose,
      rate: slot.rate,
    },
    messageSv: `Momsregistreringen i ${getCountryName(registration.country, 'sv')} saknar konto för ${self ? `utgående moms${rateSv} på inköp (omvänd)` : `ingående moms${rateSv}`}. Välj kontot under Inställningar, Moms och skatt, och försök igen.`,
    messageEn: `The VAT registration abroad (${getCountryName(registration.country, 'en')}) has no account for ${self ? `output VAT${rateEn} on purchases the company owes the VAT on` : `input VAT${rateEn}`}. Choose the account under Settings, VAT and tax, and try again.`,
  }
}

/**
 * Where the seller of a purchase is: what its document says
 * (lib/vat/seller-country.ts), else what its card does. Two answers of
 * "Sweden" are none for a supplier registered as foreign: a card saved without
 * a country says Sweden (the column's default), and ten digits read as a
 * Swedish organisationsnummer are other countries' numbers too.
 */
export function purchaseSellerCountry(
  card: { country?: string | null; supplier_type?: string | null; vat_number?: string | null } | null | undefined,
  read: SellerIdentity | null | undefined,
): string | null {
  const foreign = isForeignSupplierType(card?.supplier_type)
  const document = sellerCountry(read)
  if (document.country && !(foreign && document.source === 'org_number')) return document.country
  const onCard = sellerCountry({ vatNumber: card?.vat_number }).country ?? normalizeCountryCode(card?.country)
  return foreign && onCard === 'SE' ? null : onCard
}

/**
 * The kind of purchase to start from. Goods from another EU country, Sweden
 * included, are an acquisition; from outside the EU an import; in the country
 * itself, or in a territory with its VAT (Monaco has France's), it depends on
 * who owes the VAT. VAT on the invoice settles it: the other kinds have none.
 * `chargesVat` null: no document says.
 */
export function suggestedPurchaseKind(
  registrationCountry: string,
  supplierCountry: string | null | undefined,
  chargesVat: boolean | null,
): RegistrationPurchase {
  const supplier = normalizeCountryCode(supplierCountry)
  if (chargesVat || !supplier) return 'local_vat'
  if (sameVatArea(supplier, registrationCountry)) return chargesVat === null ? 'local_vat' : 'local_reverse_charge'
  return isOtherEuCountry(registrationCountry) && isEuGoodsDestination(supplier) ? 'eu_acquisition' : 'import'
}

const compactNumber = (value: string | null | undefined) => (value ?? '').replace(/[^A-Za-z0-9]/g, '').toUpperCase()

/**
 * The buyer's VAT number a document prints when it is not a Swedish one, else
 * null. What a door asks before it reads the company's registrations: the
 * documents of a company without one then cost no query.
 */
export function buyerNumberAbroad(vatNumber: unknown): string | null {
  return typeof vatNumber === 'string' && /^(?!SE)[A-Z]{2}/.test(compactNumber(vatNumber)) ? vatNumber : null
}

/**
 * Whether the VAT a document charges is Sweden's and not the registration's
 * country's: every rate on it is a Swedish one the registration does not have.
 * A seller abroad can be VAT-registered in Sweden too.
 */
function chargesSwedishVat({ rates }: Pick<PurchaseVatRegistration, 'rates'>, charged: readonly number[] = []): boolean {
  const positive = charged.filter((rate) => rate > 0)
  return positive.length > 0 && positive.every((rate) => isLegalVatRate(rate) && !rates.includes(registrationRateToPercent(rate)))
}

/**
 * The registration a scanned invoice points to, with the kind of purchase to
 * start from, or null for Sweden: our own VAT number on the document is the
 * registration's, or the document charges VAT and the supplier is in the
 * registration's country. A supplier in a third country that charges VAT
 * charges its own, whatever number we gave it. A start only: it is shown, and
 * the person can change it.
 */
export function suggestedPurchaseRegistration<T extends PurchaseVatRegistration>(
  registrations: readonly T[],
  document: {
    invoiceDate: string
    supplierCountry: string | null | undefined
    /** Null when the document does not say. */
    chargesVat: boolean | null
    /** The rates the document charges, as fractions; left out when it names none. */
    vatRates?: readonly number[]
    /** The buyer's VAT number as the document prints it. */
    buyerVatNumber?: string | null
  },
): { registration: T; purchase: RegistrationPurchase } | null {
  const usable = registrations.filter(
    (registration) => !registration.archived && registrationCovers(registration, document.invoiceDate),
  )
  const supplier = normalizeCountryCode(document.supplierCountry)
  const buyer = compactNumber(document.buyerVatNumber)
  const named = buyer ? usable.find((each) => compactNumber(each.vat_number) === buyer) : undefined
  const inCountry = document.chargesVat && supplier
    ? usable.find((each) => sameVatArea(each.country, supplier) && (each === named || !chargesSwedishVat(each, document.vatRates)))
    : undefined
  const registration = document.chargesVat && supplier ? inCountry : named
  if (!registration) return null
  return { registration, purchase: suggestedPurchaseKind(registration.country, supplier, document.chargesVat) }
}
