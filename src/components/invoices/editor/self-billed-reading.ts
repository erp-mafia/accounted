/**
 * A received självfaktura registered from the Inkorg (PH 325): what the
 * self-billing form (Fakturor > Självfaktura) opens with, read off the
 * document.
 *
 * The customer issued the document in the company's name (ML 17 kap. 15 §),
 * so the company is the seller on it and the Inkorg reads it as the
 * company's own sales invoice (isOwnIssuedInvoice). For the books it is a
 * sale like any other, registered with the counterparty's number and never
 * one from the company's own series (lib/invoices/self-billed-sale.ts).
 * The person checks every field against the document before registering.
 *
 * - Kund: the buyer the document names, who issued it, when one card in the
 *   company's own register is that party (cardsForReadBuyer), else the
 *   only customer the company has had självfakturor from
 *   (customerForSelfBilled). Otherwise the person picks the customer.
 * - Fakturanummer (kundens), fakturadatum, förfallodatum and valuta: as read.
 *   A date the reading could not read stays for the form's own default.
 * - Mottagningsdatum: the day the document came into the Inkorg.
 * - The rows: one per moms sats, the one definition of which rows a reading
 *   proposes (rowsFromReading), at quantity 1 and the net in the
 *   document's currency. A company that is not momsregistrerad charges no
 *   moms: its rows are the gross at 0 %, as the form books them.
 *
 * Pure: the editor reads the item, this decides what the form opens with.
 */
import { CURRENCIES, type Currency, type Customer, type InvoiceExtractionResult } from '@/types'
import { normalizeDate } from '@/lib/documents/extract/fields'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { normalizeNameForMatch } from '@/lib/import/shared/register-match'
import { sameOrgNumber } from '@/lib/invariants/org-number'
import { rowsFromReading } from '@/lib/supplier-invoices/reading-rows'
import { compactVatNumber } from '@/lib/invariants/vat-number'
import { deriveSwedishVatNumber } from '@/lib/vat/vat-number'

/** The VAT rates a self-billed row may carry (SelfBillingInvoiceItemSchema), in percent like the form. */
const SELF_BILLED_RATES = [0, 6, 12, 25] as const
export type SelfBilledRate = (typeof SELF_BILLED_RATES)[number]

export interface SelfBilledReadingRow {
  description: string
  quantity: number
  unit: string
  /** The row's net in the document's currency. */
  unit_price: number
  vat_rate: SelfBilledRate
}

/** The buyer as the document names it: at least one of the three is there. */
export interface ReadBuyer {
  name: string | null
  orgNumber: string | null
  vatNumber: string | null
}

export interface SelfBilledReadingValues {
  /** The customer who issued the document, or null when the reading names none. */
  buyer: ReadBuyer | null
  external_invoice_number: string
  /** yyyy-MM-dd, or null when the reading has none. */
  invoice_date: string | null
  /** yyyy-MM-dd, or null when the reading has none. */
  due_date: string | null
  /** yyyy-MM-dd: the Stockholm day the document arrived. */
  received_date: string
  currency: Currency
  rows: SelfBilledReadingRow[]
}

/**
 * The Inkorg document a självfaktura is registered from, and what the form
 * opens with: the editor puts the document on the registration's verifikat
 * once it is registered (POST /api/documents/:id/link).
 */
export interface SelfBilledInboxSource {
  inboxItemId: string
  documentId: string
  fileName: string | null
  values: SelfBilledReadingValues
  /** The one customer every earlier självfaktura came from (onlySelfBillingCustomerId), or null. */
  onlyCustomerId: string | null
}

export interface SelfBilledReadingSource {
  extracted_data: Record<string, unknown> | null
  /** When the mail with the document was received, for a mailed one. */
  email_received_at?: string | null
  /** When the document came into the Inkorg. */
  created_at: string
}

function isCurrency(value: unknown): value is Currency {
  return typeof value === 'string' && (CURRENCIES as readonly string[]).includes(value)
}

function isSelfBilledRate(value: number): value is SelfBilledRate {
  return (SELF_BILLED_RATES as readonly number[]).includes(value)
}

/** The Stockholm calendar day of a stored instant; today when it cannot be read. */
function arrivalDay(source: SelfBilledReadingSource): string {
  for (const value of [source.email_received_at, source.created_at]) {
    const at = value ? new Date(value) : null
    if (at && !Number.isNaN(at.getTime())) return todayIsoStockholm(at)
  }
  return todayIsoStockholm()
}

function readBuyer(reading: Partial<InvoiceExtractionResult> | null): ReadBuyer | null {
  const buyer = {
    name: reading?.buyer?.name?.trim() || null,
    orgNumber: reading?.buyer?.orgNumber?.trim() || null,
    vatNumber: reading?.buyer?.vatNumber?.trim() || null,
  }
  return buyer.name || buyer.orgNumber || buyer.vatNumber ? buyer : null
}

type CustomerCard = Pick<Customer, 'id' | 'name' | 'customer_type' | 'org_number' | 'vat_number'>

/** The VAT numbers a party goes by: the one written, and the one its Swedish org number gives. */
function vatNumbersOf(orgNumber: string | null | undefined, vatNumber: string | null | undefined): string[] {
  return [vatNumber ? compactVatNumber(vatNumber) : null, deriveSwedishVatNumber(orgNumber)].filter((v): v is string => !!v)
}

/**
 * The customer cards the read buyer could be: the one it is, or several when
 * the document does not tell them apart.
 *
 * The numbers decide (organisationsnummer, VAT number, or a Swedish VAT
 * number against the organisationsnummer it is made from). Several cards on
 * one number, the departments of one authority, are told apart by name. The
 * whole name alone decides only when the document or the card has no number:
 * with a number on both sides that do not meet, they are two parties.
 *
 * As in the register import (lib/import/shared/register-match.ts), two
 * organisationsnummer that differ are never one party, whatever else they
 * share (a VAT group has one VAT number for several companies), and a private
 * person's card is never the business that issues a självfaktura.
 */
function cardsForReadBuyer<T extends CustomerCard>(customers: readonly T[], buyer: ReadBuyer): T[] {
  const name = normalizeNameForMatch(buyer.name)
  const sameName = (card: T) => name !== null && normalizeNameForMatch(card.name) === name

  const cards = customers.filter(
    (card) =>
      card.customer_type !== 'individual' &&
      !(buyer.orgNumber && card.org_number && !sameOrgNumber(card.org_number, buyer.orgNumber)),
  )
  const vatNumbers = vatNumbersOf(buyer.orgNumber, buyer.vatNumber)
  const byNumber = cards.filter(
    (card) =>
      sameOrgNumber(card.org_number, buyer.orgNumber) ||
      vatNumbersOf(card.org_number, card.vat_number).some((vat) => vatNumbers.includes(vat)),
  )
  if (byNumber.length > 0) {
    const named = byNumber.length > 1 ? byNumber.filter(sameName) : []
    return named.length > 0 ? named : byNumber
  }

  return cards.filter((card) => sameName(card) && !bothHaveNumbers(card, buyer))
}

/** Whether the card and the document each have a number, so that numbers that do not meet are two parties. */
function bothHaveNumbers(card: CustomerCard, buyer: ReadBuyer): boolean {
  return !!(buyer.orgNumber || buyer.vatNumber) && !!(card.org_number || card.vat_number)
}

/**
 * The customer a självfaktura from the Inkorg opens for, and what says so:
 *
 * - 'document': the buyer the document names, when the register has it.
 * - 'history': the only customer the company has had självfakturor from so
 *   far, for a document that names no buyer or none the register can tell.
 *   Never against the document: a card whose number is another than the
 *   document's is another party, and when the document could be several cards
 *   it has to be one of them.
 *
 * Null: the person picks. The customer is a proposal either way, and the form
 * says which of the two it is. `otherName` is what the document calls a
 * 'history' customer's issuer when that is not the card's name: a shorter
 * name for the same party or somebody else, which only the person can tell.
 */
export function customerForSelfBilled<T extends CustomerCard>(
  customers: readonly T[],
  source: { values: Pick<SelfBilledReadingValues, 'buyer'>; onlyCustomerId: string | null },
): { card: T; from: 'document' | 'history'; otherName: string | null } | null {
  const { buyer } = source.values
  const read = buyer ? cardsForReadBuyer(customers, buyer) : []
  if (read.length === 1) return { card: read[0], from: 'document', otherName: null }
  const only = (read.length > 1 ? read : customers).find((card) => card.id === source.onlyCustomerId)
  if (!only || (read.length === 0 && buyer && bothHaveNumbers(only, buyer))) return null
  const isOther = normalizeNameForMatch(buyer?.name) !== normalizeNameForMatch(only.name)
  return { card: only, from: 'history', otherName: (isOther && buyer?.name) || null }
}

export function selfBilledFromReading(
  source: SelfBilledReadingSource,
  company: { vatRegistered: boolean },
): SelfBilledReadingValues {
  const reading = (source.extracted_data ?? null) as Partial<InvoiceExtractionResult> | null
  const invoice = reading?.invoice
  const currency = isCurrency(invoice?.currency?.trim().toUpperCase())
    ? (invoice!.currency.trim().toUpperCase() as Currency)
    : 'SEK'
  const { rows } = rowsFromReading(
    reading
      ? {
          lineItems: reading.lineItems ?? [],
          totals: reading.totals ?? { subtotal: null, vatAmount: null, total: null },
          vatBreakdown: reading.vatBreakdown ?? [],
          invoice: invoice ?? { invoiceNumber: null, invoiceDate: null, dueDate: null, paymentReference: null, currency },
        }
      : null,
    // A sale: the moms on it is the company's own output moms, never a
    // reverse-charge purchase.
    { vatRegistered: company.vatRegistered, reverseCharge: false },
  )
  return {
    buyer: readBuyer(reading),
    external_invoice_number: invoice?.invoiceNumber?.trim() ?? '',
    invoice_date: normalizeDate(invoice?.invoiceDate),
    due_date: normalizeDate(invoice?.dueDate),
    received_date: arrivalDay(source),
    currency,
    rows: rows.flatMap((row) => {
      const rate = Math.round(row.vat_rate * 100)
      if (!isSelfBilledRate(rate)) return []
      return [{ description: row.description.trim(), quantity: 1, unit: 'st', unit_price: row.amount, vat_rate: rate }]
    }),
  }
}
