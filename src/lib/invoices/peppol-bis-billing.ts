import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { escapeXml } from '@/lib/xml/escape'
import {
  validateBankgiroNumber,
  validatePlusgiroNumber,
} from '@/lib/bankgiro/luhn'
import { isLegalPersonOrgNumber, isSaneDateString, normalizeOrgNumber } from '@/lib/invariants'
import { normalizeIban } from '@/lib/cash-accounts/service'
import { isEntityType, legalFormProfile, usesPersonnummerAsOrgNumber } from '@/lib/company/entity-type'
import { isValidBic, isValidIban } from '@/lib/payments/payment-details'
import { resolveInvoicePaymentAccount } from '@/lib/cash-accounts/invoice-payment-accounts'
import { computeLineAmounts, computeLineVat, hasLineDiscount } from '@/lib/bookkeeping/invoice-line-amounts'
import { getDisplayTotal } from '@/lib/bookkeeping/invoice-rounding'
import { invoiceOcrReference } from '@/lib/invoices/ocr-reference'
import { buyerPeppolParticipant, CUSTOMER_PEPPOL_ID_MESSAGES, peppolSenderParticipant } from '@/lib/invoices/peppol-identifiers'
import { isPeppolInvoiceLine } from '@/lib/invoices/peppol-lines'
import { toSingleLine } from '@/lib/utils'
import { normalizeDeliveryAddress } from '@/lib/invoices/delivery-address'
import { equalOre, ORE_TOLERANCE, roundOre } from '@/lib/money'
import {
  MAX_PEPPOL_ATTACHMENTS_TOTAL_BYTES,
  PEPPOL_ATTACHMENT_MIME_TYPE,
} from '@/lib/invoices/invoice-attachment-limits'
import type { PeppolParticipant } from '@/lib/invoices/peppol-transport'
import type { CompanySettings, Customer, Invoice, InvoiceItem } from '@/types'

export const PEPPOL_BIS_BILLING_CUSTOMIZATION_ID =
  'urn:cen.eu:en16931:2017#compliant#urn:fdc:peppol.eu:2017:poacc:billing:3.0'
export const PEPPOL_BIS_BILLING_PROFILE_ID =
  'urn:fdc:peppol.eu:2017:poacc:billing:01:1.0'
/** Peppol document type identifier for a BIS Billing 3 UBL 2.1 invoice (SMP capability key). */
export const PEPPOL_BIS_BILLING_INVOICE_DOCUMENT_TYPE_ID =
  'urn:oasis:names:specification:ubl:schema:xsd:Invoice-2::Invoice##urn:cen.eu:en16931:2017#compliant#urn:fdc:peppol.eu:2017:poacc:billing:3.0::2.1'

const SUPPORTED_VAT_RATES = new Set([6, 12, 25])
/**
 * UN/ECE Rec 20 codes for the units the editors suggest. Exported so
 * lib/invoices/__tests__/units.test.ts can pin the pairing: a unit offered in
 * UNIT_SUGGESTIONS with no code here would fail the Peppol export with
 * UNIT_UNSUPPORTED. A unit the user typed themselves can still be unmapped,
 * which is what that validation issue is for.
 */
export const UNIT_CODES: Record<string, string> = {
  st: 'EA',
  tim: 'HUR',
  dag: 'DAY',
  'månad': 'MON',
  km: 'KMT',
  kg: 'KGM',
  m: 'MTR',
  kvm: 'MTK',
  'år': 'ANN',
  l: 'LTR',
  m3: 'MTQ',
  vecka: 'WEE',
}

export interface PeppolValidationIssue {
  code: string
  field: string
  messageSv: string
  messageEn: string
}

/** A file the e-faktura carries (crm#1545): the invoice's attachments as read from the archive. */
export interface PeppolAttachmentFile {
  filename: string
  contentType: string
  content: Buffer
}

export interface PeppolInvoiceInput {
  invoice: Invoice
  customer: Customer
  items: InvoiceItem[]
  company: CompanySettings
  /** Embedded as cac:AdditionalDocumentReference (BG-24), in this order. */
  attachments?: PeppolAttachmentFile[]
  /**
   * Render an invoice that has no number yet (a draft) for review
   * (accounted#44): PEPPOL_PREVIEW_INVOICE_NUMBER stands in for the number
   * finalize assigns, the OCR is derived from it, the XML opens with the
   * preview marker and the file is named as a preview. A no-op for an invoice
   * that already has its number: that XML is the real document. A preview is
   * never staged (lib/invoices/peppol-delivery.ts refuses it).
   */
  preview?: boolean
}

export type PeppolInvoiceResult =
  | {
      ok: true
      xml: string
      filename: string
      /**
       * BT-34: the seller's EndpointID (peppolSenderParticipant): 0007 and its
       * organisationsnummer, or 0088 and its own GLN for a sole trader.
       */
      sender: PeppolParticipant
      /** BT-49: the buyer's EndpointID, the customer's own Peppol ID or 0007 and its organisationsnummer. */
      recipient: PeppolParticipant
      /** Set when the XML is a draft preview with placeholder number and OCR. */
      preview?: true
    }
  | { ok: false; issues: PeppolValidationIssue[] }

/**
 * The invoice number a draft preview carries (cbc:ID), and the OCR is derived
 * from it (000000, Luhn-valid). Zeros so nobody mistakes it for a real number.
 */
export const PEPPOL_PREVIEW_INVOICE_NUMBER = 'UTKAST-00000'

/**
 * Opens the comment a preview carries before the root element. User text in
 * the XML is escaped (`<` becomes `&lt;`), so only the generator can write it.
 */
const PEPPOL_PREVIEW_MARKER = '<!-- ACCOUNTED-PEPPOL-PREVIEW'

const PEPPOL_PREVIEW_COMMENT = `${PEPPOL_PREVIEW_MARKER}: Förhandsgranskning av ett utkast. ` +
  'Det här är ingen faktura och den kan inte skickas via Peppol. Fakturanummer (cbc:ID) och OCR ' +
  '(cbc:PaymentID) är platshållare tills fakturan slutförs. Preview of a draft: not an invoice and ' +
  'it cannot be sent over Peppol. The invoice number (cbc:ID) and OCR (cbc:PaymentID) are placeholders ' +
  'until the invoice is finalized. -->'

/** True for XML rendered as a draft preview: the send paths refuse it. */
export function isPeppolPreviewXml(xml: string): boolean {
  return xml.includes(PEPPOL_PREVIEW_MARKER)
}

interface PreparedParty {
  name: string
  orgNumber: string
  vatNumber: string | null
  addressLine1: string
  addressLine2: string | null
  postalCode: string
  city: string
  email: string | null
  phone: string | null
}

interface PreparedInvoice {
  supplier: PreparedParty
  buyer: PreparedParty
  /** The EndpointIDs (BT-34, BT-49), which the access point also routes by. */
  sender: PeppolParticipant
  recipient: PeppolParticipant
  payment: {
    /** BT-84: the giro number's digits, or the IBAN in upper case without spaces. */
    accountId: string
    /**
     * BT-86: SE:BANKGIRO or SE:PLUSGIRO names the Swedish giro system (SE-R-011);
     * for an IBAN it is the BIC, or null when no valid BIC is on file.
     */
    branchId: string | null
    /** BT-83: the OCR reference, one for whichever account is paid to. */
    paymentId: string
  }
  productItems: InvoiceItem[]
  taxBreakdown: Array<{ rate: number; taxableAmount: number; taxAmount: number }>
  /** BT-112, derived as BT-109 + BT-110 so BR-CO-15 holds by construction. */
  taxInclusiveAmount: number
  /** BT-115. Derived as BT-112 + BT-114, so BR-CO-16 holds by construction. */
  payableAmount: number
  /**
   * BT-114. Carries the two deltas EN 16931 gives no other slot for: the
   * öresavrundning the customer is actually billed, and the difference between
   * the per-line VAT Sweden allows us to round (and store, and book) and the
   * per-category VAT that BR-CO-17 requires in the XML.
   */
  roundingAmount: number
}

function validationIssue(
  code: string,
  field: string,
  messageSv: string,
  messageEn: string,
): PeppolValidationIssue {
  return { code, field, messageSv, messageEn }
}

function roundMoney(value: number): number {
  return roundOre(value)
}

function equalMoney(left: number, right: number): boolean {
  return equalOre(left, right)
}

function formatMoney(value: number): string {
  const cents = Math.round(roundOre(value) * 100)
  const sign = cents < 0 ? '-' : ''
  const absolute = Math.abs(cents)
  return `${sign}${Math.floor(absolute / 100)}.${String(absolute % 100).padStart(2, '0')}`
}

function formatDecimal(value: number): string {
  const precision = 1_000_000
  const scaled = Math.round(value * precision)
  const sign = scaled < 0 ? '-' : ''
  const absolute = Math.abs(scaled)
  const whole = Math.floor(absolute / precision)
  const fraction = String(absolute % precision).padStart(6, '0').replace(/0+$/, '')
  return fraction ? `${sign}${whole}.${fraction}` : `${sign}${whole}`
}

function hasText(value: string | null | undefined): value is string {
  return typeof value === 'string' && value.trim().length > 0
}

function normalizeOrganizationNumber(value: string | null): string | null {
  return normalizeOrgNumber(value)
}

function normalizeVatNumber(value: string | null): string | null {
  return value?.replace(/[\s-]/g, '').toUpperCase() || null
}

function isIsoDate(value: string | null): value is string {
  return Boolean(value && isSaneDateString(value))
}

function prepareParty(
  role: 'supplier' | 'buyer',
  source: {
    name: string | null
    orgNumber: string | null
    vatNumber: string | null
    addressLine1: string | null
    addressLine2: string | null
    postalCode: string | null
    city: string | null
    country: string | null
    email: string | null
    phone: string | null
  },
  vatRequired: boolean,
  issues: PeppolValidationIssue[],
  /**
   * The party is not identified on the network by its organisationsnummer:
   * a sole trader that sends as its own GLN (peppolSenderParticipant). Its
   * number, the owner's personnummer, stays the legal registration
   * identifier (BT-30), as on the paper invoice and in its VAT number.
   */
  options: { identifiedByGln?: boolean } = {},
): PreparedParty | null {
  const prefixSv = role === 'supplier' ? 'Säljaren' : 'Köparen'
  const prefixEn = role === 'supplier' ? 'The seller' : 'The buyer'
  const fieldPrefix = role === 'supplier' ? 'company' : 'customer'
  const orgNumber = normalizeOrganizationNumber(source.orgNumber)
  const personalNumberRefused = orgNumber !== null && !isLegalPersonOrgNumber(orgNumber) && options.identifiedByGln !== true

  if (!hasText(source.name)) {
    issues.push(validationIssue(
      `${role.toUpperCase()}_NAME_REQUIRED`, `${fieldPrefix}.name`,
      `${prefixSv} måste ha ett namn.`, `${prefixEn} must have a name.`,
    ))
  }
  if (!orgNumber) {
    issues.push(validationIssue(
      `${role.toUpperCase()}_ORG_NUMBER_INVALID`, `${fieldPrefix}.org_number`,
      `${prefixSv} måste ha ett giltigt svenskt organisationsnummer.`,
      `${prefixEn} must have a valid Swedish organization number.`,
    ))
  }
  if (personalNumberRefused) {
    issues.push(role === 'supplier'
      ? validationIssue(
        'SUPPLIER_PARTICIPANT_IDENTIFIER_UNSUPPORTED', 'company.peppol_gln',
        'Säljarens organisationsnummer är ett personnummer, så e-fakturan skickas med firmans eget GLN-nummer som Peppol-id. Skicka firmans GLN till support, så kontrollerar vi att det är firmans och lägger in det.',
        "The seller's organisation number is a personal identity number, so the e-invoice is sent with the firm's own GLN as its Peppol id. Send the firm's GLN to support, and we check that it is the firm's and add it.",
      )
      : validationIssue(
        'BUYER_PARTICIPANT_IDENTIFIER_UNSUPPORTED', 'customer.org_number',
        `${prefixSv} måste använda ett organisationsnummer för 0007. Personnummerbaserade identifierare kräver GLN-stöd.`,
        `${prefixEn} must use an organization number for scheme 0007. Personal-identity-based identifiers require GLN support.`,
      ))
  }
  if (!hasText(source.addressLine1) || !hasText(source.postalCode) || !hasText(source.city)) {
    issues.push(validationIssue(
      `${role.toUpperCase()}_ADDRESS_REQUIRED`, `${fieldPrefix}.address`,
      `${prefixSv} måste ha gatuadress, postnummer och ort.`,
      `${prefixEn} must have a street address, postal code, and city.`,
    ))
  }
  if (source.country?.toUpperCase() !== 'SE') {
    issues.push(validationIssue(
      `${role.toUpperCase()}_COUNTRY_UNSUPPORTED`, `${fieldPrefix}.country`,
      `${prefixSv} måste ha Sverige som land för denna Peppol-export.`,
      `${prefixEn} must be located in Sweden for this Peppol export.`,
    ))
  }

  if (!orgNumber || personalNumberRefused || !hasText(source.name) || !hasText(source.addressLine1) ||
      !hasText(source.postalCode) || !hasText(source.city) || source.country?.toUpperCase() !== 'SE') {
    return null
  }

  const vatNumber = normalizeVatNumber(source.vatNumber)
  if (vatRequired && !vatNumber) {
    issues.push(validationIssue(
      `${role.toUpperCase()}_VAT_NUMBER_REQUIRED`, `${fieldPrefix}.vat_number`,
      `${prefixSv} måste ha sitt registrerade momsregistreringsnummer.`,
      `${prefixEn} must provide its registered VAT identifier.`,
    ))
    return null
  }
  if (vatNumber && !/^SE\d{12}$/.test(vatNumber)) {
    issues.push(validationIssue(
      `${role.toUpperCase()}_VAT_NUMBER_INVALID`, `${fieldPrefix}.vat_number`,
      `${prefixSv} måste ha ett svenskt momsregistreringsnummer med SE följt av 12 siffror.`,
      `${prefixEn} must have a Swedish VAT identifier with SE followed by 12 digits.`,
    ))
    return null
  }

  return {
    name: source.name.trim(),
    orgNumber,
    vatNumber,
    addressLine1: source.addressLine1.trim(),
    addressLine2: source.addressLine2?.trim() || null,
    postalCode: source.postalCode.trim(),
    city: source.city.trim(),
    email: source.email?.trim() || null,
    phone: source.phone?.trim() || null,
  }
}

function formatMegabytes(bytes: number): string {
  return String(Math.round((bytes / (1024 * 1024)) * 10) / 10)
}

/**
 * What an e-faktura cannot carry: a file that is not a PDF, or more file data
 * than MAX_PEPPOL_ATTACHMENTS_TOTAL_BYTES. Sizes are the bytes actually read.
 * Exported so the send can refuse before an invoice number is taken.
 */
export function peppolAttachmentIssues(
  attachments: ReadonlyArray<{ filename: string; contentType: string | null; sizeBytes: number }>,
): PeppolValidationIssue[] {
  const issues: PeppolValidationIssue[] = []
  attachments.forEach((file, index) => {
    if (file.contentType !== PEPPOL_ATTACHMENT_MIME_TYPE) {
      issues.push(validationIssue(
        'PEPPOL_ATTACHMENT_NOT_PDF', `attachments[${index}]`,
        `Via Peppol kan bara PDF-filer bifogas, och ${file.filename} är ingen PDF. Ta bort bilagan eller skicka fakturan med e-post.`,
        `Only PDF files can be attached over Peppol, and ${file.filename} is not a PDF. Remove the attachment or send the invoice by email.`,
      ))
    }
  })
  const total = attachments.reduce((sum, file) => sum + file.sizeBytes, 0)
  if (total > MAX_PEPPOL_ATTACHMENTS_TOTAL_BYTES) {
    const limit = formatMegabytes(MAX_PEPPOL_ATTACHMENTS_TOTAL_BYTES)
    issues.push(validationIssue(
      'PEPPOL_ATTACHMENTS_TOO_LARGE', 'attachments',
      `Bilagorna är ${formatMegabytes(total)} MB och får vara högst ${limit} MB tillsammans via Peppol. Ta bort en bilaga, komprimera PDF:en eller skicka fakturan med e-post.`,
      `The attachments are ${formatMegabytes(total)} MB and may total at most ${limit} MB over Peppol. Remove an attachment, compress the PDF or send the invoice by email.`,
    ))
  }
  return issues
}

function prepareInvoice(input: PeppolInvoiceInput):
  | { prepared: PreparedInvoice; issues: [] }
  | { prepared: null; issues: PeppolValidationIssue[] } {
  const { invoice, customer, company } = input
  const issues: PeppolValidationIssue[] = []

  if (invoice.document_type !== 'invoice' || isCreditNoteDocument(invoice) || invoice.is_self_billed) {
    issues.push(validationIssue(
      'DOCUMENT_TYPE_UNSUPPORTED', 'invoice.document_type',
      'Endast vanliga kundfakturor kan exporteras i detta Peppol-format.',
      'Only standard customer invoices can be exported in this Peppol format.',
    ))
  }
  if (!hasText(invoice.invoice_number)) {
    issues.push(validationIssue(
      'INVOICE_NUMBER_REQUIRED', 'invoice.invoice_number',
      'Fakturan måste vara slutförd och ha ett fakturanummer före export.',
      'The invoice must be finalized and have an invoice number before export.',
    ))
  }
  if (invoice.status === 'cancelled') {
    issues.push(validationIssue(
      'CANCELLED_INVOICE_UNSUPPORTED', 'invoice.status',
      'En makulerad faktura kan inte exporteras till Peppol.',
      'A cancelled invoice cannot be exported to Peppol.',
    ))
  }
  if (invoice.currency !== 'SEK') {
    issues.push(validationIssue(
      'CURRENCY_UNSUPPORTED', 'invoice.currency',
      'Denna Peppol-export stöder endast svenska fakturor i SEK.',
      'This Peppol export supports Swedish invoices in SEK only.',
    ))
  }
  if (!isIsoDate(invoice.invoice_date) || !isIsoDate(invoice.due_date) ||
      (invoice.delivery_date !== null && !isIsoDate(invoice.delivery_date))) {
    issues.push(validationIssue(
      'DATE_INVALID', 'invoice.dates',
      'Fakturadatum, förfallodatum och leveransdatum måste vara giltiga datum.',
      'Invoice, due, and delivery dates must be valid dates.',
    ))
  }
  // BT-10 BuyerReference carries Er referens and BT-13 OrderReference the
  // fakturamärkning; either one satisfies PEPPOL-EN16931-R003.
  if (!hasText(invoice.invoice_marking) && !hasText(invoice.your_reference)) {
    issues.push(validationIssue(
      'BUYER_REFERENCE_REQUIRED', 'invoice.your_reference',
      'Märkning eller Er referens krävs för Peppol när inköpsordernummer saknas.',
      'A marking or buyer reference is required for Peppol when no purchase order reference is available.',
    ))
  }
  if ((invoice.deduction_total ?? 0) !== 0) {
    issues.push(validationIssue(
      'DEDUCTION_UNSUPPORTED', 'invoice.deduction_total',
      'Skattereduktion (ROT, RUT eller grön teknik) stöds ännu inte av Peppol-exporten.',
      'Tax reductions (ROT, RUT or green technology) are not yet supported by the Peppol export.',
    ))
  }
  if (!company.vat_registered || !['standard_25', 'reduced_12', 'reduced_6'].includes(invoice.vat_treatment)) {
    issues.push(validationIssue(
      'VAT_TREATMENT_UNSUPPORTED', 'invoice.vat_treatment',
      'Exporten stöder endast momspliktig svensk försäljning med 6, 12 eller 25 procent moms.',
      'The export supports taxable Swedish sales with 6, 12, or 25 percent VAT only.',
    ))
  }
  if (customer.customer_type !== 'swedish_business') {
    issues.push(validationIssue(
      'BUYER_TYPE_UNSUPPORTED', 'customer.customer_type',
      'Kunden måste vara ett svenskt företag eller en svensk organisation.',
      'The customer must be a Swedish business or organization.',
    ))
  }
  // The seller's Peppol id (peppolSenderParticipant): every form with an
  // organisationsnummer sends under scheme 0007. A form whose org number is
  // the owner's personnummer sends under 0088 and its own GLN, never as the
  // personnummer, and cannot send without one. prepareParty refuses a
  // personnummer-shaped number whatever the form unless the seller sends as
  // a GLN, so an unrecognised entity_type falls through to that check
  // instead of defaulting a form.
  const senderId = peppolSenderParticipant(company)
  const sendsAsGln = senderId.ok && senderId.participant.scheme === '0088'
  const glnMissing = !senderId.ok && senderId.code === 'PEPPOL_SENDER_GLN_REQUIRED'
  if (isEntityType(company.entity_type) && usesPersonnummerAsOrgNumber(company.entity_type) && glnMissing) {
    const form = legalFormProfile(company.entity_type).label
    issues.push(validationIssue(
      'SUPPLIER_ENTITY_TYPE_UNSUPPORTED', 'company.peppol_gln',
      `${form} har ägarens personnummer som organisationsnummer och skickar därför e-faktura med ett eget GLN-nummer som Peppol-id. Skicka firmans GLN till support, så kontrollerar vi att det är firmans och lägger in det.`,
      `The company's legal form (${form}) uses the owner's personal identity number as its organisation number, so it sends e-invoices with its own GLN as its Peppol id. Send the firm's GLN to support, and we check that it is the firm's and add it.`,
    ))
  }

  const supplier = prepareParty('supplier', {
    name: company.company_name,
    orgNumber: company.org_number,
    vatNumber: company.vat_number,
    addressLine1: company.address_line1,
    addressLine2: company.address_line2,
    postalCode: company.postal_code,
    city: company.city,
    country: company.country,
    email: company.email,
    phone: company.phone,
  }, true, issues, { identifiedByGln: sendsAsGln })
  const buyer = prepareParty('buyer', {
    name: customer.name,
    orgNumber: customer.org_number,
    vatNumber: customer.vat_number,
    addressLine1: customer.address_line1,
    addressLine2: customer.address_line2,
    postalCode: customer.postal_code,
    city: customer.city,
    country: customer.country,
    email: customer.email,
    phone: customer.phone,
  }, false, issues)
  // BT-49: the customer's own Peppol ID when the card holds one, else 0007
  // and the org number (buyerPeppolParticipant). An ID that cannot be read
  // refuses the export; it never falls back to the org number.
  const buyerEndpoint = buyer ? buyerPeppolParticipant(customer.peppol_id, buyer.orgNumber) : null
  if (buyerEndpoint && !buyerEndpoint.ok) {
    const message = CUSTOMER_PEPPOL_ID_MESSAGES[buyerEndpoint.issue]
    issues.push(validationIssue(
      'BUYER_PEPPOL_ID_INVALID', 'customer.peppol_id',
      `Kundens Peppol-id kan inte användas. ${message.sv}`,
      `The customer's Peppol id cannot be used. ${message.en}`,
    ))
  }

  // Same payee the PDF and the email print: the resolver, not the raw legacy
  // columns. Peppol is SEK-only (validated above), so resolve for SEK. The
  // first valid of bankgiro, plusgiro and IBAN is paid to.
  const payee = resolveInvoicePaymentAccount(company, 'SEK', invoice.payment_details ?? null)
  const iban = normalizeIban(payee?.iban)
  const bic = payee?.bic?.replace(/\s+/g, '').toUpperCase() || null
  let payment: PreparedInvoice['payment'] | null = null
  if (hasText(payee?.bankgiro) && validateBankgiroNumber(payee.bankgiro)) {
    payment = {
      accountId: payee.bankgiro.replace(/\D/g, ''),
      branchId: 'SE:BANKGIRO',
      paymentId: invoiceOcrReference(company, invoice.invoice_number ?? ''),
    }
  } else if (hasText(payee?.plusgiro) && validatePlusgiroNumber(payee.plusgiro)) {
    payment = {
      accountId: payee.plusgiro.replace(/\D/g, ''),
      branchId: 'SE:PLUSGIRO',
      paymentId: invoiceOcrReference(company, invoice.invoice_number ?? ''),
    }
  } else if (iban && isValidIban(iban)) {
    // PaymentMeansCode stays 30 (credit transfer): the export is SEK-only and
    // 58 is the euro SEPA scheme, and SE-R-012 asks for 30 on domestic credit
    // transfers between Swedish parties. BT-83 keeps the OCR reference: one
    // PaymentID serves any payment means (UBL-SR-44), and it is the key the
    // bank matcher reads (lib/invoices/ocr-keys.ts).
    payment = {
      accountId: iban,
      branchId: bic && isValidBic(bic) ? bic : null,
      paymentId: invoiceOcrReference(company, invoice.invoice_number ?? ''),
    }
  } else {
    issues.push(validationIssue(
      'PAYMENT_ACCOUNT_REQUIRED', 'company.bankgiro',
      'Ett giltigt Bankgiro, Plusgiro eller IBAN krävs för svensk Peppol-export.',
      'A valid Bankgiro, Plusgiro or IBAN is required for Swedish Peppol export.',
    ))
  }
  if (payment && !/^\d{2,25}$/.test(payment.paymentId)) {
    issues.push(validationIssue(
      'PAYMENT_REFERENCE_INVALID', 'invoice.invoice_number',
      'Fakturanumret kan inte omvandlas till en giltig OCR-referens.',
      'The invoice number cannot be converted to a valid OCR payment reference.',
    ))
    payment = null
  }

  const productItems = input.items
    .filter(isPeppolInvoiceLine)
    .sort((left, right) => left.sort_order - right.sort_order)
  if (productItems.length === 0) {
    issues.push(validationIssue(
      'INVOICE_LINES_REQUIRED', 'invoice.items',
      'Minst en fakturarad med belopp krävs.',
      'At least one invoice line with an amount is required.',
    ))
  }

  const taxGroups = new Map<number, { taxableAmount: number }>()
  productItems.forEach((item, index) => {
    const lineField = `invoice.items.${index}`
    // A zero or negative quantity is valid (#3553): EN 16931 limits only the
    // item net price (BR-27, never negative), so a deduction is a negative
    // quantity at a positive price, and a 0 x 0 row carries information.
    if (!hasText(item.description) || !Number.isFinite(item.quantity) ||
        !Number.isFinite(item.unit_price) || item.unit_price < 0 || !Number.isFinite(item.line_total)) {
      issues.push(validationIssue(
        'INVOICE_LINE_INVALID', lineField,
        `Fakturarad ${index + 1} måste ha beskrivning, antal, ett pris som inte är negativt och giltiga belopp.`,
        `Invoice line ${index + 1} must have a description, a quantity, a price that is not negative, and valid amounts.`,
      ))
    }
    if (!UNIT_CODES[item.unit]) {
      issues.push(validationIssue(
        'UNIT_UNSUPPORTED', `${lineField}.unit`,
        `Enheten på fakturarad ${index + 1} stöds inte av Peppol-exporten.`,
        `The unit on invoice line ${index + 1} is not supported by the Peppol export.`,
      ))
    }
    if (!SUPPORTED_VAT_RATES.has(item.vat_rate)) {
      issues.push(validationIssue(
        'VAT_RATE_UNSUPPORTED', `${lineField}.vat_rate`,
        `Momssatsen på fakturarad ${index + 1} måste vara 6, 12 eller 25 procent.`,
        `The VAT rate on invoice line ${index + 1} must be 6, 12, or 25 percent.`,
      ))
    }
    // Net of any line discount: line_total must equal (qty × price) − rabatt,
    // the same exact öre arithmetic the write path stores
    // (lib/bookkeeping/invoice-line-amounts.ts) and the BG-27 allowance below renders.
    const expectedAmounts = computeLineAmounts(item.quantity, item.unit_price, item.discount_percent)
    if (!equalMoney(item.line_total, roundMoney(expectedAmounts.net))) {
      issues.push(validationIssue(
        'LINE_TOTAL_MISMATCH', `${lineField}.line_total`,
        `Beloppet på fakturarad ${index + 1} stämmer inte med antal gånger pris minus rabatt.`,
        `The amount on invoice line ${index + 1} does not equal quantity times price less discount.`,
      ))
    }
    if (item.discount_percent !== undefined && (item.discount_percent < 0 || item.discount_percent > 100)) {
      issues.push(validationIssue(
        'LINE_DISCOUNT_INVALID', `${lineField}.discount_percent`,
        `Rabatten på fakturarad ${index + 1} måste vara mellan 0 och 100 procent.`,
        `The discount on invoice line ${index + 1} must be between 0 and 100 percent.`,
      ))
    }
    // The one per-line VAT rule the write path stores (computeLineVat).
    if (!equalMoney(item.vat_amount, computeLineVat(item.line_total, item.vat_rate))) {
      issues.push(validationIssue(
        'LINE_VAT_MISMATCH', `${lineField}.vat_amount`,
        `Momsbeloppet på fakturarad ${index + 1} stämmer inte.`,
        `The VAT amount on invoice line ${index + 1} is inconsistent.`,
      ))
    }
    const group = taxGroups.get(item.vat_rate) ?? { taxableAmount: 0 }
    group.taxableAmount = roundMoney(group.taxableAmount + item.line_total)
    taxGroups.set(item.vat_rate, group)
  })

  const taxBreakdown = [...taxGroups.entries()]
    .sort(([left], [right]) => left - right)
    .map(([rate, group]) => ({
      rate,
      taxableAmount: group.taxableAmount,
      taxAmount: computeLineVat(group.taxableAmount, rate),
    }))
  // Sweden permits rounding VAT per invoice line; EN 16931 does not represent
  // it, so the two stages legitimately disagree by öre. BR-CO-17 stays
  // authoritative in the XML (category VAT = taxable base x rate) and the
  // difference is carried in BT-114 below, instead of rejecting the invoice.
  //
  // The band is what per-line rounding can provably produce: every line VAT and
  // every category VAT is a single roundOre(), each off the exact value by at
  // most half an öre, so |delta| <= ORE_TOLERANCE * (lines + categories), plus
  // one ORE_TOLERANCE of float slack. Anything larger is a wrong rate or a
  // tampered amount, which is orders of magnitude bigger than this. A wrong
  // amount on an individual line is caught exactly by LINE_VAT_MISMATCH above,
  // so widening this aggregate band never hides a per-line error.
  const lineVatTotal = roundMoney(productItems.reduce((sum, item) => sum + item.vat_amount, 0))
  const categoryVatTotal = roundMoney(taxBreakdown.reduce((sum, group) => sum + group.taxAmount, 0))
  const vatDelta = roundMoney(lineVatTotal - categoryVatTotal)
  const vatDeltaBand = ORE_TOLERANCE * (productItems.length + taxBreakdown.length + 1)
  if (Math.abs(vatDelta) > vatDeltaBand) {
    issues.push(validationIssue(
      'VAT_ROUNDING_MISMATCH', 'invoice.items',
      'Momsbeloppen på fakturaraderna stämmer inte med momsen per momssats. Justera fakturaraderna.',
      'The VAT amounts on the invoice lines do not reconcile with the VAT per rate category. Adjust the invoice lines.',
    ))
  }

  // Reconcile the header against what was invoiced and booked, which is the
  // per-line VAT sum, not the EN 16931 category recomputation.
  const calculatedSubtotal = roundMoney(productItems.reduce((sum, item) => sum + item.line_total, 0))
  const calculatedTotal = roundMoney(calculatedSubtotal + lineVatTotal)
  if (!equalMoney(invoice.subtotal, calculatedSubtotal) ||
      !equalMoney(invoice.vat_amount, lineVatTotal) || !equalMoney(invoice.total, calculatedTotal)) {
    issues.push(validationIssue(
      'INVOICE_TOTALS_MISMATCH', 'invoice.total',
      'Fakturans delsumma, moms eller total stämmer inte med fakturaraderna.',
      'The invoice subtotal, VAT, or total does not reconcile with its lines.',
    ))
  }

  const rounding = getDisplayTotal(invoice, company)
  if (rounding.displayed <= 0) {
    issues.push(validationIssue(
      'PAYABLE_AMOUNT_INVALID', 'invoice.total',
      'Beloppet att betala måste vara större än noll.',
      'The payable amount must be greater than zero.',
    ))
  }

  issues.push(...peppolAttachmentIssues((input.attachments ?? []).map((file) => ({
    filename: file.filename,
    contentType: file.contentType,
    sizeBytes: file.content.byteLength,
  }))))

  // A seller without a Peppol id has had its issue above (no org number, a
  // personnummer without a GLN); the fallback only keeps the refusal explained.
  if (!senderId.ok && issues.length === 0) {
    issues.push(validationIssue(
      'SUPPLIER_ORG_NUMBER_INVALID', 'company.org_number',
      'Säljaren måste ha ett giltigt svenskt organisationsnummer.',
      'The seller must have a valid Swedish organization number.',
    ))
  }
  if (issues.length > 0 || !senderId.ok || !supplier || !buyer || !payment || !buyerEndpoint || !buyerEndpoint.ok) {
    return { prepared: null, issues }
  }
  // BT-112 from the amounts the XML actually prints (BR-CO-15), BT-114 as the
  // öresavrundning delta plus the per-line/per-category VAT delta, BT-115 as
  // their sum (BR-CO-16). The totals checks above make this equal
  // rounding.displayed, so the customer-facing amount to pay is unchanged.
  const taxInclusiveAmount = roundMoney(invoice.subtotal + categoryVatTotal)
  const roundingAmount = roundMoney(rounding.roundingDelta + vatDelta)
  return {
    prepared: {
      supplier,
      buyer,
      sender: senderId.participant,
      recipient: buyerEndpoint.participant,
      payment,
      productItems,
      taxBreakdown,
      taxInclusiveAmount,
      payableAmount: roundMoney(taxInclusiveAmount + roundingAmount),
      roundingAmount,
    },
    issues: [],
  }
}

function renderAddress(party: PreparedParty): string {
  return [
    `        <cbc:StreetName>${escapeXml(party.addressLine1)}</cbc:StreetName>`,
    party.addressLine2
      ? `        <cbc:AdditionalStreetName>${escapeXml(party.addressLine2)}</cbc:AdditionalStreetName>`
      : null,
    `        <cbc:CityName>${escapeXml(party.city)}</cbc:CityName>`,
    `        <cbc:PostalZone>${escapeXml(party.postalCode)}</cbc:PostalZone>`,
    '        <cac:Country>',
    '          <cbc:IdentificationCode>SE</cbc:IdentificationCode>',
    '        </cac:Country>',
  ].filter(Boolean).join('\n')
}

function renderContact(party: PreparedParty): string | null {
  if (!party.email && !party.phone) return null
  return [
    '      <cac:Contact>',
    party.phone ? `        <cbc:Telephone>${escapeXml(party.phone)}</cbc:Telephone>` : null,
    party.email ? `        <cbc:ElectronicMail>${escapeXml(party.email)}</cbc:ElectronicMail>` : null,
    '      </cac:Contact>',
  ].filter(Boolean).join('\n')
}

function renderParty(
  wrapper: 'AccountingSupplierParty' | 'AccountingCustomerParty',
  party: PreparedParty,
  endpoint: PeppolParticipant,
  fSkatt: boolean,
): string {
  const taxBlocks = [
    party.vatNumber
      ? [
          '      <cac:PartyTaxScheme>',
          `        <cbc:CompanyID>${party.vatNumber}</cbc:CompanyID>`,
          '        <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>',
          '      </cac:PartyTaxScheme>',
        ].join('\n')
      : null,
    wrapper === 'AccountingSupplierParty' && fSkatt
      ? [
          '      <cac:PartyTaxScheme>',
          '        <cbc:CompanyID>Godkänd för F-skatt</cbc:CompanyID>',
          '        <cac:TaxScheme><cbc:ID>TAX</cbc:ID></cac:TaxScheme>',
          '      </cac:PartyTaxScheme>',
        ].join('\n')
      : null,
  ].filter(Boolean)

  // BT-29: a seller that sends as its GLN (a sole trader) is identified by
  // it here too, so the owner's personnummer is not offered as the seller's
  // identifier; BT-30 below keeps it as the legal registration number.
  const identification: PeppolParticipant = wrapper === 'AccountingSupplierParty' && endpoint.scheme === '0088'
    ? endpoint
    : { scheme: '0007', identifier: party.orgNumber }

  return [
    `  <cac:${wrapper}>`,
    '    <cac:Party>',
    `      <cbc:EndpointID schemeID="${escapeXml(endpoint.scheme)}">${escapeXml(endpoint.identifier)}</cbc:EndpointID>`,
    '      <cac:PartyIdentification>',
    `        <cbc:ID schemeID="${escapeXml(identification.scheme)}">${escapeXml(identification.identifier)}</cbc:ID>`,
    '      </cac:PartyIdentification>',
    '      <cac:PostalAddress>',
    renderAddress(party),
    '      </cac:PostalAddress>',
    ...taxBlocks,
    '      <cac:PartyLegalEntity>',
    `        <cbc:RegistrationName>${escapeXml(party.name)}</cbc:RegistrationName>`,
    `        <cbc:CompanyID schemeID="0007">${party.orgNumber}</cbc:CompanyID>`,
    '      </cac:PartyLegalEntity>',
    renderContact(party),
    '    </cac:Party>',
    `  </cac:${wrapper}>`,
  ].filter(Boolean).join('\n')
}

function sellersItemIdentification(company: CompanySettings, item: InvoiceItem): string[] {
  const articleNumber = item.article_number?.trim()
  if (company.invoice_show_article_number !== true || !articleNumber) return []
  return [
    '      <cac:SellersItemIdentification>',
    `        <cbc:ID>${escapeXml(articleNumber)}</cbc:ID>`,
    '      </cac:SellersItemIdentification>',
  ]
}

/**
 * One cac:AdditionalDocumentReference per file (BG-24): BT-122 the file name,
 * BT-125 the content base64-embedded with its mimeCode and filename. No
 * DocumentTypeCode: in BIS Billing 3 that code marks an invoiced object
 * (BT-18), not an attachment.
 */
function renderAttachments(attachments: PeppolAttachmentFile[]): string[] {
  return attachments.flatMap((file) => [
    '  <cac:AdditionalDocumentReference>',
    `    <cbc:ID>${escapeXml(toSingleLine(file.filename))}</cbc:ID>`,
    '    <cac:Attachment>',
    `      <cbc:EmbeddedDocumentBinaryObject mimeCode="${escapeXml(file.contentType)}" filename="${escapeXml(toSingleLine(file.filename))}">${file.content.toString('base64')}</cbc:EmbeddedDocumentBinaryObject>`,
    '    </cac:Attachment>',
    '  </cac:AdditionalDocumentReference>',
  ])
}

function renderInvoiceXml(input: PeppolInvoiceInput, prepared: PreparedInvoice): string {
  const { invoice, company } = input
  const taxTotal = roundMoney(prepared.taxBreakdown.reduce((sum, group) => sum + group.taxAmount, 0))
  const taxSubtotals = prepared.taxBreakdown.flatMap((group) => [
    '    <cac:TaxSubtotal>',
    `      <cbc:TaxableAmount currencyID="SEK">${formatMoney(group.taxableAmount)}</cbc:TaxableAmount>`,
    `      <cbc:TaxAmount currencyID="SEK">${formatMoney(group.taxAmount)}</cbc:TaxAmount>`,
    '      <cac:TaxCategory>',
    '        <cbc:ID>S</cbc:ID>',
    `        <cbc:Percent>${formatDecimal(group.rate)}</cbc:Percent>`,
    '        <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>',
    '      </cac:TaxCategory>',
    '    </cac:TaxSubtotal>',
  ])
  const invoiceLines = prepared.productItems.flatMap((item, index) => {
    // Line discount as a BG-27 allowance: LineExtensionAmount stays the net
    // line_total and the allowance documents base − amount = net exactly
    // (the amounts come from the same öre arithmetic as the stored total).
    const amounts = computeLineAmounts(item.quantity, item.unit_price, item.discount_percent)
    const allowance = hasLineDiscount(item.discount_percent)
      ? [
          '    <cac:AllowanceCharge>',
          '      <cbc:ChargeIndicator>false</cbc:ChargeIndicator>',
          '      <cbc:AllowanceChargeReasonCode>95</cbc:AllowanceChargeReasonCode>',
          '      <cbc:AllowanceChargeReason>Rabatt</cbc:AllowanceChargeReason>',
          `      <cbc:MultiplierFactorNumeric>${formatDecimal(item.discount_percent as number)}</cbc:MultiplierFactorNumeric>`,
          `      <cbc:Amount currencyID="SEK">${formatMoney(amounts.discount)}</cbc:Amount>`,
          `      <cbc:BaseAmount currencyID="SEK">${formatMoney(amounts.gross)}</cbc:BaseAmount>`,
          '    </cac:AllowanceCharge>',
        ]
      : []
    return [
    '  <cac:InvoiceLine>',
    `    <cbc:ID>${index + 1}</cbc:ID>`,
    `    <cbc:InvoicedQuantity unitCode="${UNIT_CODES[item.unit]}">${formatDecimal(item.quantity)}</cbc:InvoicedQuantity>`,
    `    <cbc:LineExtensionAmount currencyID="SEK">${formatMoney(item.line_total)}</cbc:LineExtensionAmount>`,
    ...allowance,
    '    <cac:Item>',
    // The UBL item name is a single-line field; descriptions may carry
    // line breaks.
    `      <cbc:Name>${escapeXml(toSingleLine(item.description))}</cbc:Name>`,
    // BT-155 Item Seller's identifier: the article number frozen on the line,
    // when the company prints it (crm#1084). UBL orders it after Name and
    // before ClassifiedTaxCategory.
    ...sellersItemIdentification(company, item),
    '      <cac:ClassifiedTaxCategory>',
    '        <cbc:ID>S</cbc:ID>',
    `        <cbc:Percent>${formatDecimal(item.vat_rate)}</cbc:Percent>`,
    '        <cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme>',
    '      </cac:ClassifiedTaxCategory>',
    '    </cac:Item>',
    '    <cac:Price>',
    `      <cbc:PriceAmount currencyID="SEK">${formatDecimal(item.unit_price)}</cbc:PriceAmount>`,
    '    </cac:Price>',
    '  </cac:InvoiceLine>',
    ]
  })

  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    input.preview ? PEPPOL_PREVIEW_COMMENT : null,
    '<Invoice xmlns="urn:oasis:names:specification:ubl:schema:xsd:Invoice-2"',
    '  xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2"',
    '  xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2">',
    `  <cbc:CustomizationID>${PEPPOL_BIS_BILLING_CUSTOMIZATION_ID}</cbc:CustomizationID>`,
    `  <cbc:ProfileID>${PEPPOL_BIS_BILLING_PROFILE_ID}</cbc:ProfileID>`,
    `  <cbc:ID>${escapeXml(invoice.invoice_number ?? '')}</cbc:ID>`,
    `  <cbc:IssueDate>${invoice.invoice_date}</cbc:IssueDate>`,
    `  <cbc:DueDate>${invoice.due_date}</cbc:DueDate>`,
    '  <cbc:InvoiceTypeCode>380</cbc:InvoiceTypeCode>',
    invoice.notes ? `  <cbc:Note>${escapeXml(invoice.notes)}</cbc:Note>` : null,
    '  <cbc:DocumentCurrencyCode>SEK</cbc:DocumentCurrencyCode>',
    // Swedish buyers expect BT-10 even when BT-13 is present, so the marking
    // stands in for a missing Er referens.
    `  <cbc:BuyerReference>${escapeXml((invoice.your_reference?.trim() || invoice.invoice_marking?.trim()) ?? '')}</cbc:BuyerReference>`,
    ...(invoice.invoice_marking?.trim()
      ? [
          '  <cac:OrderReference>',
          `    <cbc:ID>${escapeXml(invoice.invoice_marking.trim())}</cbc:ID>`,
          '  </cac:OrderReference>',
        ]
      : []),
    // BG-24 supporting documents: after the order reference and before the
    // seller, the UBL 2.1 Invoice element order.
    ...renderAttachments(input.attachments ?? []),
    renderParty('AccountingSupplierParty', prepared.supplier, prepared.sender, company.f_skatt),
    renderParty('AccountingCustomerParty', prepared.buyer, prepared.recipient, false),
    // The buyer is a Swedish party (prepareParty refuses any other country).
    renderDelivery(invoice, input.customer.country),
    '  <cac:PaymentMeans>',
    '    <cbc:PaymentMeansCode>30</cbc:PaymentMeansCode>',
    `    <cbc:PaymentID>${prepared.payment.paymentId}</cbc:PaymentID>`,
    '    <cac:PayeeFinancialAccount>',
    `      <cbc:ID>${prepared.payment.accountId}</cbc:ID>`,
    ...(prepared.payment.branchId
      ? [
          '      <cac:FinancialInstitutionBranch>',
          `        <cbc:ID>${prepared.payment.branchId}</cbc:ID>`,
          '      </cac:FinancialInstitutionBranch>',
        ]
      : []),
    '    </cac:PayeeFinancialAccount>',
    '  </cac:PaymentMeans>',
    '  <cac:TaxTotal>',
    `    <cbc:TaxAmount currencyID="SEK">${formatMoney(taxTotal)}</cbc:TaxAmount>`,
    ...taxSubtotals,
    '  </cac:TaxTotal>',
    '  <cac:LegalMonetaryTotal>',
    `    <cbc:LineExtensionAmount currencyID="SEK">${formatMoney(invoice.subtotal)}</cbc:LineExtensionAmount>`,
    `    <cbc:TaxExclusiveAmount currencyID="SEK">${formatMoney(invoice.subtotal)}</cbc:TaxExclusiveAmount>`,
    `    <cbc:TaxInclusiveAmount currencyID="SEK">${formatMoney(prepared.taxInclusiveAmount)}</cbc:TaxInclusiveAmount>`,
    prepared.roundingAmount !== 0
      ? `    <cbc:PayableRoundingAmount currencyID="SEK">${formatMoney(prepared.roundingAmount)}</cbc:PayableRoundingAmount>`
      : null,
    `    <cbc:PayableAmount currencyID="SEK">${formatMoney(prepared.payableAmount)}</cbc:PayableAmount>`,
    '  </cac:LegalMonetaryTotal>',
    ...invoiceLines,
    '</Invoice>',
    '',
  ].filter(Boolean).join('\n')
}

/**
 * BG-13 Delivery information: BT-72 the actual delivery date, and the
 * invoice's leveransadress (crm#1547) as BG-15 (BT-75 to BT-80 under
 * DeliveryLocation) and BT-70 (DeliveryParty). BG-15 requires the country
 * (BR-57): the address's own, else the goods' delivery_country, else the
 * buyer's; without any the address is left out and the name still goes.
 * Null when there is nothing to deliver to or date.
 */
export function renderDelivery(invoice: Pick<Invoice, 'delivery_date' | 'delivery_address' | 'delivery_country'>, buyerCountry: string | null | undefined): string | null {
  const address = normalizeDeliveryAddress(invoice.delivery_address)
  const country = address ? (address.country ?? invoice.delivery_country ?? buyerCountry ?? null)?.toUpperCase() ?? null : null
  const hasStreet = !!address && !!(address.address_line1 || address.address_line2 || address.city || address.postal_code)
  const element = (tag: string, value: string | null) => (value ? [`        <cbc:${tag}>${escapeXml(value)}</cbc:${tag}>`] : [])
  const parts = [
    ...(invoice.delivery_date ? [`    <cbc:ActualDeliveryDate>${invoice.delivery_date}</cbc:ActualDeliveryDate>`] : []),
    ...(address && hasStreet && country
      ? [
          '    <cac:DeliveryLocation>',
          '      <cac:Address>',
          ...element('StreetName', address.address_line1),
          ...element('AdditionalStreetName', address.address_line2),
          ...element('CityName', address.city),
          ...element('PostalZone', address.postal_code),
          `        <cac:Country><cbc:IdentificationCode>${escapeXml(country)}</cbc:IdentificationCode></cac:Country>`,
          '      </cac:Address>',
          '    </cac:DeliveryLocation>',
        ]
      : []),
    ...(address?.name ? [`    <cac:DeliveryParty><cac:PartyName><cbc:Name>${escapeXml(address.name)}</cbc:Name></cac:PartyName></cac:DeliveryParty>`] : []),
  ]
  if (parts.length === 0) return null
  // The date alone keeps the one-line form it always had.
  if (parts.length === 1 && invoice.delivery_date) {
    return `  <cac:Delivery><cbc:ActualDeliveryDate>${invoice.delivery_date}</cbc:ActualDeliveryDate></cac:Delivery>`
  }
  return ['  <cac:Delivery>', ...parts, '  </cac:Delivery>'].join('\n')
}

export function generatePeppolBisBillingInvoice(input: PeppolInvoiceInput): PeppolInvoiceResult {
  const preview = input.preview === true && !hasText(input.invoice.invoice_number)
  const rendered: PeppolInvoiceInput = preview
    ? { ...input, invoice: { ...input.invoice, invoice_number: PEPPOL_PREVIEW_INVOICE_NUMBER } }
    : { ...input, preview: false }
  const validation = prepareInvoice(rendered)
  if (validation.prepared === null) return { ok: false, issues: validation.issues }

  const filenameNumber = (input.invoice.invoice_number ?? input.invoice.id)
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '') || input.invoice.id
  return {
    ok: true,
    xml: renderInvoiceXml(rendered, validation.prepared),
    filename: preview ? `peppol-invoice-preview-${filenameNumber}.xml` : `peppol-invoice-${filenameNumber}.xml`,
    sender: validation.prepared.sender,
    recipient: validation.prepared.recipient,
    ...(preview ? { preview: true as const } : {}),
  }
}
