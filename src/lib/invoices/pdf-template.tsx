import { formatOrgNumberDisplay } from '@/lib/invariants/org-number'
import { roundOre } from '@/lib/money'
import {
  Document,
  Page,
  Text,
  View,
  Image,
  Link,
  Svg,
  Path,
  Rect,
} from '@react-pdf/renderer'
import type { ReactNode } from 'react'
import type { Invoice, InvoiceItem, Customer, CompanySettings, PrintedDocumentType, PrintedInvoice } from '@/types'
import type { InvoicePdfPaymentQr } from '@/lib/invoices/payment-qr'
import { invoicePdfProjectText, type InvoicePdfProject } from '@/lib/invoices/pdf-project'
import { getAmountToPay } from '@/lib/bookkeeping/invoice-rounding'
import { computeLineVat } from '@/lib/bookkeeping/invoice-line-amounts'
import { isRegistrationInvoiceTreatment } from '@/lib/bookkeeping/invoice-line-vat-treatment'
import { isTextLikeLine } from '@/lib/invoices/display'
import { printsAmountOnly } from '@/lib/invoices/amount-only-line'
import { maskedDeductionPersonnummer } from '@/lib/invoices/deduction-personnummer'
import type { ShownDeductionBuyer } from '@/lib/invoices/deduction-buyers-stored'
import { GRON_TEKNIK_WORK_TYPES, workTypeLabel } from '@/lib/bookkeeping/rot-rut-rules'
import { getCountryName } from '@/lib/vat/country-codes'
import { SMALL_BUSINESS_EXEMPTION_NOTICE_SV } from '@/lib/invoices/vat-rules'
import { unitLabel } from '@/lib/invoices/unit-labels'
import { deliveryAddressLines } from '@/lib/invoices/delivery-address'
import { formatPostalAddress, postalPlaceLine } from '@/lib/invoices/postal-address'
import { sellerOrgNumber } from '@/lib/invoices/seller-org-number'
import { sellerRegisteredOffice } from '@/lib/invoices/seller-registered-office'
import { sellerVatNumber } from '@/lib/invoices/seller-vat-number'
import {
  PAYMENT_AREA_GAP_PT,
  PAYMENT_AREA_HEIGHT_PT,
  PAYMENT_QR_PT,
} from '@/lib/invoices/pdf/geometry'
import { bareLabel, formatPdfAmount, formatPdfCurrency, formatPdfDate, formatPdfQuantity, type PdfLang } from '@/lib/invoices/pdf/format'
import { invoiceFinePrint } from '@/lib/invoices/fine-print'
import {
  DEDUCTION_LABOR_ONLY_NOTICE,
  GRON_TEKNIK_BASE_NOTICE,
  PDF_LABELS as LABELS,
  localizeVatNotice,
} from '@/lib/invoices/pdf/labels'
import {
  INVOICE_LAYOUT_SPECS,
  createStyles,
  resolveBranding,
  type InvoiceBranding,
  type PdfStyles,
} from '@/lib/invoices/pdf/styles'
import {
  DESCRIPTION_COLUMN_PT,
  FINE_PRINT_KEEP_TOGETHER_LINES,
  FULL_WIDTH_BOX_PT,
  HEADING_MIN_PRESENCE_AHEAD,
  MAX_KEEP_TOGETHER_LINES,
  NOTICE_BOX_CHROME_PT,
  NOTICE_FONT_SIZE_PT,
  TABLE_ROW_CHROME_PT,
  TABLE_ROW_FONT_SIZE_PT,
  fitsOnOnePage,
  keepTogetherLineCap,
  splitParagraphs,
  wrapArticleNumberWords,
  wrapDescriptionWords,
  wrapFullWidthWords,
} from '@/lib/invoices/pdf/text-fit'
import {
  buildPdfPaymentArea,
  documentHasPaymentArea,
  resolvePdfPaidState,
  type PdfPaymentArea,
} from '@/lib/invoices/pdf/payment-area'

// The template's public surface: the render entry point, the routes, the
// editor and the tests import these from here.
export { formatPdfCurrency } from '@/lib/invoices/pdf/format'
export { resolvePdfPaidState } from '@/lib/invoices/pdf/payment-area'
export { GRON_TEKNIK_BASE_NOTICE, localizeVatNotice } from '@/lib/invoices/pdf/labels'
export {
  DRAFT_WATERMARK_COLOR,
  DRAFT_WATERMARK_FONT_SIZE_PT,
  DRAFT_WATERMARK_OPACITY,
  DRAFT_WATERMARK_ROTATION_DEG,
  brandingFromCompanySettings,
  type InvoiceBranding,
} from '@/lib/invoices/pdf/styles'
export * from '@/lib/invoices/pdf/text-fit'
export {
  PAGE_MARGIN_PT,
  PAGE_PADDING_BOTTOM_PT,
  PAGE_PADDING_TOP_PT,
  PAYMENT_AREA_GAP_PT,
  PAYMENT_AREA_HEIGHT_PT,
  PAYMENT_QR_PT,
  USABLE_PAGE_HEIGHT_PT,
} from '@/lib/invoices/pdf/geometry'


/**
 * Whether the line table prints the article number column: the company's
 * setting is on and at least one row with amounts carries a number.
 */
export function articleNumberColumnShown(
  company: Pick<CompanySettings, 'invoice_show_article_number'>,
  items: InvoiceItem[],
): boolean {
  if (company.invoice_show_article_number !== true) return false
  return items.some((item) => !isTextLikeLine(item) && Boolean(item.article_number?.trim()))
}

/**
 * Whether the line table prints the prices including moms after the ex-VAT
 * columns: on a document with prices to a private person, when a row carries
 * VAT. The ex-VAT unit price and amount (ML 17 kap 24 § p.9) stay as they
 * are; these two columns come in addition. A document without VAT on any row
 * (a seller that is not VAT-registered, an export) would print the same
 * figures twice, so it gets none.
 */
export function inclVatColumnsShown(
  customer: Pick<Customer, 'customer_type'>,
  documentType: PrintedDocumentType,
  items: InvoiceItem[],
): boolean {
  if (customer.customer_type !== 'individual') return false
  if (documentType === 'delivery_note') return false
  return items.some((item) => !isTextLikeLine(item) && (item.vat_rate ?? 0) > 0)
}

/**
 * A row's unit price including moms: the unit price plus its VAT at the
 * row's own rate (computeLineVat, the one per-line VAT rule), to the öre. A
 * row that carries no VAT prints its unit price unchanged, like its amount.
 */
export function unitPriceInclVat(item: Pick<InvoiceItem, 'unit_price' | 'vat_rate' | 'vat_amount'>): number {
  const unitPrice = item.unit_price ?? 0
  const rate = (item.vat_amount ?? 0) === 0 ? 0 : (item.vat_rate ?? 0)
  return roundOre(unitPrice + computeLineVat(unitPrice, rate))
}

export function buildPdfVatBreakdown(items: InvoiceItem[]): Map<number, { base: number; vat: number }> {
  const vatByRate = new Map<number, { base: number; vat: number }>()
  for (const item of items) {
    if (isTextLikeLine(item)) continue
    const rate = item.vat_rate ?? 0
    const group = vatByRate.get(rate) || { base: 0, vat: 0 }
    group.base += item.line_total
    group.vat += item.vat_amount || 0
    vatByRate.set(rate, group)
  }
  return vatByRate
}

function documentNames(invoice: PrintedInvoice, lang: PdfLang): { title: string; name: string } {
  const L = LABELS[lang]
  if (invoice.credited_invoice_id) return { title: L.titleCreditNote, name: L.nameCreditNote }
  const docType = invoice.document_type || 'invoice'
  if (docType === 'proforma') return { title: L.titleProforma, name: L.nameProforma }
  if (docType === 'quote') return { title: L.titleQuote, name: L.nameQuote }
  if (docType === 'delivery_note') return { title: L.titleDeliveryNote, name: L.nameDeliveryNote }
  if (docType === 'order_confirmation') return { title: L.titleOrderConfirmation, name: L.nameOrderConfirmation }
  return { title: L.titleInvoice, name: L.nameInvoice }
}

/** What react-pdf passes a `render` prop; totalPages is only known in the final pass. */
interface PdfPageContext {
  pageNumber: number
  totalPages?: number
}

/**
 * The bank-app code's module path (one unit per module, quiet zone included)
 * scaled to the 96pt slot. The payment area is drawn by a `render` callback,
 * and react-pdf lays out what a callback returns without parsing an Svg's
 * viewBox, so a viewBox would be ignored and the code drawn one point per
 * module. The path holds only M, h, v and z, whose every number is a
 * coordinate or a length, so scaling all of them scales the drawing.
 */
export function qrPathInPoints(vector: { path: string; size: number }): string {
  const scale = PAYMENT_QR_PT / vector.size
  return vector.path.replace(/-?\d+(?:\.\d+)?/g, (n) => String(Math.round(Number(n) * scale * 1000) / 1000))
}

/** The payment area's three columns: amount, rows (under or in place of a status), and the QR slot. */
function renderPaymentArea(area: PdfPaymentArea, styles: PdfStyles, lang: PdfLang): ReactNode {
  const rows = area.rows.map((row) => (
    <View key={row.key} style={styles.areaRow}>
      <Text style={styles.areaRowLabel} hyphenationCallback={wrapDescriptionWords}>{row.label}</Text>
      {row.href ? (
        // The text in its own Text: the area is laid out by a
        // `render` callback, where react-pdf drops a bare string
        // child of a Link and prints only the empty link box.
        <Link src={row.href} style={[styles.areaRowValue, styles.areaRowLink]}>
          <Text>{row.value}</Text>
        </Link>
      ) : (
        <Text
          style={row.emphasis ? styles.areaRowValueStrong : styles.areaRowValue}
          hyphenationCallback={wrapDescriptionWords}
        >
          {row.value}
        </Text>
      )}
    </View>
  ))
  return (
    <View style={styles.paymentArea}>
      <View style={styles.areaLeft}>
        <Text style={styles.areaKicker}>{area.kicker}</Text>
        <Text style={styles.areaLabel}>{area.amountLabel}</Text>
        <Text style={styles.areaAmount}>{formatPdfAmount(area.amount, lang)}</Text>
        <Text style={styles.areaQuiet}>{area.currency}</Text>
        {area.amountNote && <Text style={styles.areaQuiet}>{area.amountNote}</Text>}
        {area.detail && (
          <View style={styles.areaDetail}>
            <Text style={styles.areaLabel}>{area.detail.label}</Text>
            <Text style={styles.areaDetailValue}>{area.detail.value}</Text>
          </View>
        )}
      </View>
      <View style={styles.areaMiddle}>
        {area.status ? (
          <>
            <Text style={styles.areaStatusHeadline} hyphenationCallback={wrapDescriptionWords}>{area.status.headline}</Text>
            {area.status.text && (
              <Text style={styles.areaStatusText} hyphenationCallback={wrapDescriptionWords}>
                {area.status.text}
              </Text>
            )}
            {/* Cancelled and credited carry no rows; Autogiro's payer number sits under its heading. */}
            {rows.length > 0 && <View style={styles.areaStatusRows}>{rows}</View>}
          </>
        ) : (
          rows
        )}
      </View>
      <View style={styles.areaSlot}>
        {area.slot?.kind === 'qr' && (
          <>
            {/* The one payment QR code. The bank-app code is a vector path on
                a white square that includes its quiet zone, as the format
                asks; nothing is drawn over it. */}
            <View style={styles.qrBox}>
              {area.slot.qr.vector ? (
                <Svg width={PAYMENT_QR_PT} height={PAYMENT_QR_PT} style={styles.qrBox}>
                  <Rect x={0} y={0} width={PAYMENT_QR_PT} height={PAYMENT_QR_PT} fill="#ffffff" />
                  <Path d={qrPathInPoints(area.slot.qr.vector)} fill="#000000" />
                </Svg>
              ) : area.slot.qr.imageDataUrl ? (
                <Image src={area.slot.qr.imageDataUrl} style={styles.qrBox} />
              ) : null}
            </View>
            <Text style={styles.qrCaption} hyphenationCallback={wrapDescriptionWords}>
              {area.slot.qr.caption}
            </Text>
          </>
        )}
        {area.slot?.kind === 'paid' && (
          <View style={styles.paidMarker}>
            <Text style={styles.paidMarkerTitle}>{area.slot.title}</Text>
            {area.slot.date && <Text style={styles.paidMarkerDate}>{area.slot.date}</Text>}
            <Text style={styles.paidMarkerAmount}>{area.slot.amount}</Text>
          </View>
        )}
      </View>
    </View>
  )
}

/**
 * The invoice row as the template reads it. `deduction_personnummer_masked`
 * is the display form of the ROT/RUT personnummer (`YYYYMMDD-XXXX`, see
 * maskedDeductionPersonnummer). Callers that hold a plaintext value (the
 * preview route) pass it in; callers that pass the stored row can leave it
 * out and the template derives it from the ciphertext, so no render path
 * silently loses the personnummer.
 */
export type InvoicePdfInvoice = Invoice & {
  deduction_personnummer_masked?: string | null
  /**
   * The buyers who share the skattereduktion, two or more, in place of the
   * one personnummer. The render entry point fills it from the stored list
   * (render-invoice-pdf.ts); the preview passes what is typed.
   */
  deduction_buyer_rows?: ReadonlyArray<
    Pick<ShownDeductionBuyer, 'name' | 'personnummer_masked' | 'amount' | 'amount_by_type'>
  > | null
  /**
   * The öre the customer paid beside `paid_amount`, for a paid or part paid
   * invoice. The render entry point reads it (withPaymentOre).
   */
  payment_ore?: number
}

/** What the template renders: an invoice row, or an order confirmation laid out like one. */
export type PrintedPdfInvoice = PrintedInvoice &
  Pick<InvoicePdfInvoice, 'deduction_personnummer_masked' | 'deduction_buyer_rows' | 'payment_ore'>

export interface InvoicePDFProps {
  invoice: PrintedPdfInvoice
  customer: Customer
  items: InvoiceItem[]
  company: CompanySettings
  originalInvoiceNumber?: string
  isPreview?: boolean
  language?: PdfLang
  /**
   * Per-company branding overrides. Omit to render with the default
   * stylesheet (Helvetica, the default ink and accent).
   */
  branding?: InvoiceBranding
  /**
   * The invoice's one payment QR code, resolved and drawn by the render entry
   * point (lib/invoices/render-invoice-pdf.ts): a PNG (Swish, payment link)
   * or a vector path (bank app), with its caption. null/omitted prints none.
   */
  paymentQr?: InvoicePdfPaymentQr | null
  /**
   * Draw the payment area on this page, the one the summary ends on, and
   * start a long fine print on the page after it instead of above it. Set by
   * the render entry point when a first render showed the fine print pushing
   * the payment area off that page. Ignored without a long fine print.
   */
  paymentAreaPage?: number
  /** Filled in while react-pdf lays the document out: where the summary and the payment area landed. */
  placement?: InvoicePdfPlacement
  /**
   * The invoice's project, printed as its own row under Vår referens.
   * Resolved by the render entry point (lib/invoices/pdf-project.ts): null
   * or omitted when the company's invoice_show_project is off or the invoice
   * has no project.
   */
  project?: InvoicePdfProject | null
}

/**
 * Where a rendered invoice put its summary and its payment area, as react-pdf
 * laid it out: each page is recorded by a `render` callback on the page it is
 * drawn on, in the final pass, when the page count is known.
 */
export interface InvoicePdfPlacement {
  /** A long fine print and a payment area: a second render may move the fine print after the payment area. */
  finePrintCanFollow?: boolean
  /** The page the summary (Delsumma to Att betala) is on. */
  summaryPage?: number
  /** The page the payment area's reservation is on: where the payment area is drawn. */
  paymentAreaPage?: number
}

/**
 * The invoice PDF, built from fixed zones (lib/invoices/pdf/geometry.ts):
 * identity band, running header, rows, totals block, payment area, footer,
 * and the overlays. Each zone has one place and a known height, so the page
 * breaks depend only on the rows and the note, never on the status, the
 * payment settings or the QR code.
 */
export function InvoicePDF({ invoice, customer, items, company, originalInvoiceNumber, isPreview, language, branding, paymentQr, paymentAreaPage, placement, project }: InvoicePDFProps) {
  const lang: PdfLang = language ?? customer.language ?? 'sv'
  const L = LABELS[lang]
  // Build the stylesheet per-render so each invoice picks up its company's
  // current branding.
  const styles = createStyles(branding)
  // How many estimated lines of free text a table row or the note may hold
  // and still be kept on one page, in this render's font.
  const { fontFamily, layout } = resolveBranding(branding)
  // The company's layout: how the identity band is arranged and how the
  // rows are ruled. Every layout prints the same fields.
  const layoutSpec = INVOICE_LAYOUT_SPECS[layout]
  const rowLineCap = keepTogetherLineCap(fontFamily, TABLE_ROW_FONT_SIZE_PT, TABLE_ROW_CHROME_PT)
  const noteLineCap = keepTogetherLineCap(fontFamily, NOTICE_FONT_SIZE_PT, NOTICE_BOX_CHROME_PT)
  const isCreditNote = !!invoice.credited_invoice_id
  const names = documentNames(invoice, lang)
  // ROT/RUT personnummer as printed in the deduction box: YYYYMMDD-XXXX.
  // Derived from the stored ciphertext unless the caller already masked a
  // plaintext value (preview). Null when nothing is stored or it cannot be
  // decrypted, and the row is then simply omitted.
  const deductionPersonnummerMasked =
    (invoice.deduction_total ?? 0) > 0
      ? (invoice.deduction_personnummer_masked ?? maskedDeductionPersonnummer(invoice))
      : null

  // Free-text / blank rows carry no amounts: exclude them from every VAT
  // calculation. They still render as their own row in the line-items table.
  // Amount-less product rows count as text too (isTextLikeLine), so they
  // neither print zeros nor seed an empty per-rate VAT group.
  const billableItems = items.filter((item) => !isTextLikeLine(item))

  // Skattereduktion för grön teknik. It never shares an invoice with ROT/RUT
  // (refused at creation), so its presence decides the whole deduction
  // block: the reduction row, the total incl. moms, the property, what the
  // installation cost apart from övriga kostnader, and the notice.
  const hasGronTeknik = items.some((item) => item.deduction_type === 'gron_teknik')
  const lineInclVat = (item: InvoiceItem): number => roundOre((item.line_total ?? 0) + (item.vat_amount ?? 0))
  const gronTeknikEligibleCost = hasGronTeknik
    ? roundOre(billableItems.filter((item) => item.deduction_type === 'gron_teknik').reduce((sum, item) => sum + lineInclVat(item), 0))
    : 0
  // Several installation types on one invoice: Skatteverket asks for their
  // costs apart ("ska du särskilja kostnader för de olika
  // installationstyperna"), one row per type in its list order.
  const gronTeknikCostByType = hasGronTeknik
    ? GRON_TEKNIK_WORK_TYPES.map((type) => ({
        label: type.label,
        amount: roundOre(
          billableItems
            .filter((item) => item.deduction_type === 'gron_teknik' && item.work_type?.trim() === type.code)
            .reduce((sum, item) => sum + lineInclVat(item), 0),
        ),
        present: billableItems.some(
          (item) => item.deduction_type === 'gron_teknik' && item.work_type?.trim() === type.code,
        ),
      })).filter((type) => type.present)
    : []
  const gronTeknikOtherCost = hasGronTeknik
    ? roundOre(billableItems.filter((item) => !item.deduction_type).reduce((sum, item) => sum + lineInclVat(item), 0))
    : 0

  // Moms column only when the rows carry more than one rate.
  const hasPerLineVat = billableItems.some((item) => item.vat_rate !== undefined && item.vat_rate !== null)
  const uniqueRates = hasPerLineVat
    ? new Set(billableItems.map((item) => item.vat_rate))
    : new Set<number>()
  const showVatColumn = hasPerLineVat && uniqueRates.size > 1

  // Article number column (crm#1084): only when the company turned it on and
  // a row carries a number, so a free-text invoice, and every invoice written
  // before the number was copied onto its lines, prints as before.
  const showArticleNumberColumn = articleNumberColumnShown(company, items)

  const vatByRate = hasPerLineVat
    ? buildPdfVatBreakdown(billableItems)
    : new Map<number, { base: number; vat: number }>()
  const docType = invoice.document_type || 'invoice'
  const isDeliveryNote = docType === 'delivery_note'
  const isProforma = docType === 'proforma'
  // A quote (offert) is never a payment request: no payment rows, no OCR,
  // no QR code (lib/invoices/payment-qr resolves none for anything but a
  // payable faktura), no payment link. Its expiry replaces the due date.
  const isQuote = docType === 'quote'
  // An order confirmation (lib/sales-orders/order-confirmation.ts) is no
  // payment request either: the order's date and the requested delivery, no
  // due date, no payment area and no payment terms.
  const isOrderConfirmation = docType === 'order_confirmation'

  // À-pris and belopp including moms for a private person, after the ex-VAT
  // columns (inclVatColumnsShown).
  const showInclVatColumns = inclVatColumnsShown(customer, docType, items)

  // Shared with the invoice email (lib/email/invoice-templates.ts) so the
  // mail and the PDF always state the same "Att betala".
  const amountToPay = getAmountToPay(invoice, company)

  // Payment state (#1693). Only a real faktura carries it: credit notes are
  // settled against their original, proformas are not a payment request. It
  // changes the payment area's words and the stamp, never the flow.
  const paidState = resolvePdfPaidState(invoice, docType, isCreditNote, amountToPay.toPay, company)
  const paymentArea = buildPdfPaymentArea({
    invoice,
    company,
    lang,
    docType,
    isCreditNote,
    amountToPay: amountToPay.toPay,
    paidState,
    originalInvoiceNumber,
    paymentQr,
  })
  const hasPaymentArea = documentHasPaymentArea(docType, isCreditNote)

  // Draft watermark (#2437): genuine drafts, plus the corrupt-state case of a
  // non-cancelled invoice that somehow lacks a number. Cancelled wins (the
  // MAKULERAD stamp), and the interactive preview has its own title.
  const isDraftMarked =
    invoice.status !== 'cancelled' && !isPreview && (invoice.status === 'draft' || !invoice.invoice_number)

  // Status stamp: cancelled on any document; paid (with its date) and
  // credited only on a real faktura. Never on a preview or a draft.
  const stamp: { text: string; tone: 'paid' | 'void' } | null =
    invoice.status === 'cancelled'
      ? { text: L.stampCancelled, tone: 'void' }
      : isPreview || isDraftMarked || isCreditNote || docType !== 'invoice'
        ? null
        : paidState?.kind === 'paid'
          ? { text: paidState.paidDate ? `${L.stampPaid} ${paidState.paidDate}` : L.stampPaid, tone: 'paid' }
          : invoice.status === 'credited'
            ? { text: L.stampCredited, tone: 'void' }
            : null

  const headerText = branding?.headerText?.trim() || null
  const footerText = branding?.footerText?.trim() || null

  const logoUrl = (company.invoice_show_logo ?? true) ? company.logo_url : null
  const numberLine = invoice.invoice_number ? `${L.numberPrefix} ${invoice.invoice_number}` : L.titlePreview

  // Seller and buyer blocks (ML 17 kap 24 § p.4-5): name and address.
  const sellerCountry = customer.country && customer.country !== (company.country || 'SE')
    ? getCountryName(company.country || 'SE', lang)
    : null
  // Each address in its country's order (lib/invoices/postal-address.ts):
  // "111 22 Stockholm", "Bellevue, WA 98006".
  const sellerAddressLines = formatPostalAddress(company, sellerCountry)
  const buyerAddressLines = formatPostalAddress(
    customer,
    customer.country && customer.country !== 'SE' ? getCountryName(customer.country, lang) : null,
  )
  // Leveransadress (crm#1547): where the goods go, when not to the invoice address.
  const deliveryLines = deliveryAddressLines(
    invoice.delivery_address,
    company.country || 'SE',
    (code) => getCountryName(code, lang),
    customer.country,
  )

  // The one notice slot: the statutory VAT notice, then the proforma, quote
  // or order confirmation notice. "Not VAT-registered" trumps the others ONLY when the invoice
  // actually carries no VAT: a non-registered seller who chose to state VAT
  // (warned at create time per ML 16 kap. 23 §) gets the normal reverse-charge
  // / exempt notices instead, since the "ej momsregistrerad" line would
  // contradict the VAT shown in the totals block. The reference to the
  // small-business exemption (ML 18 kap. 4 §) stamped on a momsbefriad
  // seller's invoice (deriveInvoiceVatHeader) takes its place while the
  // company still applies the exemption; a draft stamped before the company
  // registered or turned the exemption off never prints it.
  const smallBusinessNotice = invoice.reverse_charge_text === SMALL_BUSINESS_EXEMPTION_NOTICE_SV
  const vatNotice =
    company.vat_registered === false && invoice.vat_amount === 0
      ? smallBusinessNotice && company.vat_small_business_exemption === true
        ? L.smallBusinessExemptionNotice
        : isOrderConfirmation
          ? L.notVatRegisteredOrderNotice
          : L.notVatRegisteredNotice
      : invoice.reverse_charge_text && !smallBusinessNotice
        ? localizeVatNotice(invoice.reverse_charge_text, lang)
        : invoice.vat_treatment === 'exempt'
          ? L.exemptNotice
          : null
  const documentNotice = isProforma
    ? L.proformaNotice
    : isQuote
      ? L.quoteNotice
      : isOrderConfirmation
        ? L.orderConfirmationNotice
        : null
  const notices = [vatNotice, documentNotice].filter((n): n is string => !!n)

  // Fine print: the company's payment terms (Betalningsvillkor, Dröjsmålsränta).
  // A short one travels with the payment area, or with the totals when there
  // is none, so it can never be stranded alone on a page (crm#242); a long one
  // follows the totals as ordinary text and may break across pages
  // (FINE_PRINT_KEEP_TOGETHER_LINES, crm#1787). Payment terms, so only on a
  // document that asks for a payment: never on a quote, an order confirmation,
  // a kreditfaktura or a följesedel. In the invoice's language: the English texts on an English
  // invoice, each falling back to the Swedish one (crm#1735).
  const { lateFee, creditTerms } = invoiceFinePrint(company, lang, {
    lateInterestInvoice: invoice.is_late_interest_invoice === true,
  })
  const finePrint = isQuote || isOrderConfirmation || isDeliveryNote || isCreditNote
    ? []
    : [lateFee, creditTerms].filter((t): t is string => t !== null)
  const finePrintTravelsWhole = fitsOnOnePage(finePrint.join('\n'), FULL_WIDTH_BOX_PT, FINE_PRINT_KEEP_TOGETHER_LINES)
  // A long fine print may follow the payment area instead: the payment area
  // then stays on the page the summary ends on, and the fine print starts on
  // the next page. renderInvoiceDocument asks for it only when the fine print
  // pushed the payment area off that page.
  const finePrintCanFollow = hasPaymentArea && finePrint.length > 0 && !finePrintTravelsWhole
  const finePrintFollows = finePrintCanFollow && paymentAreaPage !== undefined
  // A zero-height mark that records, for renderInvoiceDocument, the page it is
  // drawn on and whether the fine print may follow the payment area. Only the
  // final layout pass knows the page count, and only its page numbers are kept.
  const pageMark = (key: 'summaryPage' | 'paymentAreaPage') =>
    placement ? (
      <View
        render={(context) => {
          const { pageNumber, totalPages } = context as PdfPageContext
          if (totalPages !== undefined) {
            placement[key] = pageNumber
            placement.finePrintCanFollow = finePrintCanFollow
          }
          return null
        }}
      />
    ) : null
  const finePrintBlock = finePrint.length > 0 ? (
    <View style={styles.finePrint}>
      {finePrint.map((text, index) => (
        <Text key={index} style={styles.finePrintText} hyphenationCallback={wrapFullWidthWords}>
          {text}
        </Text>
      ))}
    </View>
  ) : null

  const hasDeductionBox = !isDeliveryNote && !isCreditNote && (invoice.deduction_total ?? 0) > 0
  // The summary (totals, the underlag, the notice) is kept whole, unless a
  // long ROT/RUT breakdown makes it taller than a page could hold: then the
  // breakdown may split, each of its parts still kept whole
  // (MAX_KEEP_TOGETHER_LINES).
  const deductionFits = !hasDeductionBox || fitsOnOnePage(
    [
      ...(invoice.deduction_buyer_rows ?? []).map((buyer) => buyer.name),
      ...items.filter((i) => i.deduction_type).map((i) => i.description),
    ].join('\n'),
    FULL_WIDTH_BOX_PT,
    MAX_KEEP_TOGETHER_LINES,
  )

  const metaItem = (key: string, label: string, value: string) => (
    <View key={key} style={styles.metaItem}>
      <Text style={styles.metaLabel}>{bareLabel(label)}</Text>
      <Text style={styles.metaValue}>{value}</Text>
    </View>
  )

  const orgNumber = sellerOrgNumber(company, customer, invoice)
  const registeredOffice = sellerRegisteredOffice(company)
  const vatNumber = sellerVatNumber(company, invoice)
  const statutoryLine = [
    company.company_name,
    company.address_line1,
    company.address_line2,
    postalPlaceLine(company),
    orgNumber ? `${bareLabel(L.orgNoLong)} ${formatOrgNumberDisplay(orgNumber)}` : null,
    // Säte when the company has set it (crm#1604); never the postal town.
    registeredOffice ? `${bareLabel(L.registeredOffice)} ${registeredOffice}` : null,
    // Momsreg.nr only for a VAT-registered seller (ML 17 kap 24 § p.3): the
    // number of the country the sale is made from, which stays on the invoice
    // when the company has left the Swedish VAT register since. F-skatt only
    // when the company holds it. An order confirmation leaves the number out:
    // it states VAT but is no invoice, which must carry it.
    !isOrderConfirmation && (company.vat_registered !== false || invoice.seller_vat_number) && vatNumber
      ? `${bareLabel(L.vatRegNo)} ${vatNumber}`
      : null,
    company.f_skatt ? L.fSkatt : null,
  ]
    .filter((part): part is string => !!part)
    // Each part stays whole: a line that has to wrap breaks between the
    // parts, never inside "Godkänd för F-skatt" or an address.
    .map((part) => part.replace(/ /g, '\u00a0'))
    .join(' · ')

  // ROT/RUT / grön teknik underlag. Kept on one page while the per-line
  // breakdown (which carries the line descriptions, possibly multi-line) is
  // short enough; past that it may split rather than be clipped. Fixed cap:
  // the estimate does not see the rest of the box (MAX_KEEP_TOGETHER_LINES).
  const deductionBox = hasDeductionBox ? (
    <View style={styles.deductionBox} wrap={!deductionFits}>
      <Text style={styles.deductionTitle}>{L.deductionInfoHeading}</Text>
      {deductionPersonnummerMasked && (
        <View style={styles.deductionRow}>
          <Text style={styles.deductionLabel}>{bareLabel(L.deductionPersonnummer)}</Text>
          <Text style={styles.deductionValue} hyphenationCallback={wrapDescriptionWords}>{deductionPersonnummerMasked}</Text>
        </View>
      )}
      {/* Several buyers: "Om flera personer ska dela på rotavdraget bör det
          framgå på fakturan hur mycket rotavdrag varje person ska få i
          avdrag" (Skatteverket, Rotavdrag för företag). */}
      {(invoice.deduction_buyer_rows ?? []).map((buyer, idx) => (
        <View key={idx} style={styles.deductionRow}>
          <Text style={styles.deductionLabel}>{idx === 0 ? bareLabel(L.deductionPerBuyer) : ''}</Text>
          <Text style={styles.deductionValue} hyphenationCallback={wrapDescriptionWords}>
            {[
              buyer.name,
              buyer.personnummer_masked,
              ...(buyer.amount_by_type
                ? Object.entries(buyer.amount_by_type).map(
                    ([kind, amount]) => `${kind.toUpperCase()} ${formatPdfCurrency(amount, invoice.currency, lang)}`,
                  )
                : [buyer.amount === null ? null : formatPdfCurrency(buyer.amount, invoice.currency, lang)]),
            ].filter(Boolean).join(', ')}
          </Text>
        </View>
      ))}
      {(() => {
        // The first item-level housing_designation (typical: a single
        // property). RUT-only invoices have none.
        const housing = items.find((i) => i.housing_designation)?.housing_designation
        const apartment = items.find((i) => i.apartment_number)?.apartment_number
        // Grön teknik in a bostadsrätt: the förening's orgnr goes with
        // the lägenhetsnummer.
        // The förening's orgnr prints whenever a deduction line carries it
        // (ROT in a bostadsrätt as well as grön teknik).
        const brf = items.find((i) => i.brf_org_number)?.brf_org_number ?? null
        return (
          <>
            {housing && (
              <View style={styles.deductionRow}>
                <Text style={styles.deductionLabel}>{bareLabel(L.deductionHousingDesignation)}</Text>
                <Text style={styles.deductionValue} hyphenationCallback={wrapDescriptionWords}>{housing}</Text>
              </View>
            )}
            {apartment && (
              <View style={styles.deductionRow}>
                <Text style={styles.deductionLabel}>{bareLabel(L.deductionApartmentNumber)}</Text>
                <Text style={styles.deductionValue} hyphenationCallback={wrapDescriptionWords}>{apartment}</Text>
              </View>
            )}
            {brf && (
              <View style={styles.deductionRow}>
                <Text style={styles.deductionLabel}>{bareLabel(L.deductionBrfOrgNumber)}</Text>
                <Text style={styles.deductionValue} hyphenationCallback={wrapDescriptionWords}>{brf}</Text>
              </View>
            )}
          </>
        )
      })()}
      {hasGronTeknik && (
        <>
          {gronTeknikCostByType.length > 1 ? (
            gronTeknikCostByType.map((type, idx) => (
              <View key={type.label} style={styles.deductionRow}>
                <Text style={styles.deductionLabel}>{idx === 0 ? bareLabel(L.gronTeknikEligibleCost) : ''}</Text>
                <Text style={styles.deductionValue} hyphenationCallback={wrapDescriptionWords}>
                  {`${type.label}: ${formatPdfCurrency(type.amount, invoice.currency, lang)} ${L.inclVatSuffix}`}
                </Text>
              </View>
            ))
          ) : (
            <View style={styles.deductionRow}>
              <Text style={styles.deductionLabel}>{bareLabel(L.gronTeknikEligibleCost)}</Text>
              <Text style={styles.deductionValue} hyphenationCallback={wrapDescriptionWords}>
                {`${formatPdfCurrency(gronTeknikEligibleCost, invoice.currency, lang)} ${L.inclVatSuffix}`}
              </Text>
            </View>
          )}
          <View style={styles.deductionRow}>
            <Text style={styles.deductionLabel}>{bareLabel(L.gronTeknikOtherCost)}</Text>
            <Text style={styles.deductionValue} hyphenationCallback={wrapDescriptionWords}>
              {`${formatPdfCurrency(gronTeknikOtherCost, invoice.currency, lang)} ${L.inclVatSuffix}`}
            </Text>
          </View>
        </>
      )}
      {/* What the base covers (Skatteverket fakturamodellen): labor
          only for ROT/RUT, material invoiced separately. Grön teknik
          prints its base once, after the breakdown (below). */}
      {!hasGronTeknik && (
        <Text style={styles.deductionNotice}>{DEDUCTION_LABOR_ONLY_NOTICE}</Text>
      )}
      {/* Per-line breakdown: one row per eligible item with kind,
          work type if present and the deducted amount. */}
      {items
        .filter((i) => i.deduction_type)
        .map((i, idx) => {
          // Grön teknik rows name the installation type (Skatteverket:
          // "vilken typ av arbete"); ROT/RUT rows keep printing the code.
          const isGronTeknik = i.deduction_type === 'gron_teknik'
          const kind = isGronTeknik ? L.gronTeknikKind : i.deduction_type === 'rot' ? 'ROT' : 'RUT'
          const workText = isGronTeknik ? (workTypeLabel(i.work_type) ?? i.work_type) : i.work_type
          const work = workText ? `, ${workText}` : ''
          return (
            <Text key={idx} style={styles.deductionLineItem} hyphenationCallback={wrapFullWidthWords}>
              {`${kind}${work}: ${i.description}, ${formatPdfCurrency(i.deduction_amount ?? 0, invoice.currency, lang)}`}
            </Text>
          )
        })}
      {/* Grön teknik: labor and material, övriga kostnader excluded,
          and the seller requests the payout: one notice. ROT/RUT keep
          their own notice as it was. */}
      <Text style={styles.deductionNotice}>
        {hasGronTeknik ? `${GRON_TEKNIK_BASE_NOTICE} ${L.deductionPayoutNotice}` : L.deductionPayoutNotice}
      </Text>
    </View>
  ) : null

  // Zone A's parts. Each layout arranges them (INVOICE_LAYOUT_SPECS); none
  // leaves one out, so every layout prints the same fields.
  const logoSlot = (
    <View style={logoUrl ? styles.logoSlot : styles.nameSlot}>
      {logoUrl ? (
        <Image src={logoUrl} style={styles.logo} />
      ) : (
        // Without a logo the slot always carries the company name: the
        // fixed layout has no switch for it (the settings control was
        // removed with the company-name placement setting).
        <Text style={styles.slotName} hyphenationCallback={wrapDescriptionWords}>{company.company_name}</Text>
      )}
    </View>
  )
  const titleBlock = (
    <View style={styles.titleBlock}>
      <Text style={styles.title}>{names.title}</Text>
      <Text style={styles.titleNumber}>{numberLine}</Text>
    </View>
  )
  const headerLine = headerText ? (
    <Text style={styles.headerText} hyphenationCallback={wrapDescriptionWords}>{headerText}</Text>
  ) : null
  // Document facts
  const factsColumn = (style: PdfStyles[keyof PdfStyles]) => (
    <View style={style}>
      {isQuote ? (
        <>
          {metaItem('date', L.quoteDate, formatPdfDate(invoice.invoice_date))}
          {metaItem('valid', L.validUntil, formatPdfDate(invoice.valid_until || invoice.due_date))}
        </>
      ) : isOrderConfirmation ? (
        <>
          {metaItem('date', L.orderDate, formatPdfDate(invoice.invoice_date))}
          {invoice.delivery_date && metaItem('delivery', L.requestedDelivery, formatPdfDate(invoice.delivery_date))}
        </>
      ) : (
        <>
          {metaItem('date', isDeliveryNote ? L.documentDate : L.invoiceDate, formatPdfDate(invoice.invoice_date))}
          {!isCreditNote && !isDeliveryNote && metaItem('due', L.dueDate, formatPdfDate(invoice.due_date))}
        </>
      )}
      {!isOrderConfirmation && invoice.delivery_date && invoice.delivery_date !== invoice.invoice_date &&
        metaItem('delivery', L.deliveryDate, formatPdfDate(invoice.delivery_date))}
      {isCreditNote && originalInvoiceNumber && (
        <Text style={[styles.metaLineFull, styles.metaSmall]} hyphenationCallback={wrapDescriptionWords}>{L.creditNoteRef(originalInvoiceNumber)}</Text>
      )}
    </View>
  )
  // Seller
  const sellerColumn = (style: PdfStyles[keyof PdfStyles]) => (
    <View style={style}>
      <Text style={styles.metaLabel}>{L.fromHeading}</Text>
      <Text style={styles.metaNameFull} hyphenationCallback={wrapDescriptionWords}>{company.company_name}</Text>
      {sellerAddressLines.map((line, index) => (
        <Text key={`seller-address-${index}`} style={styles.metaLineFull} hyphenationCallback={wrapDescriptionWords}>{line}</Text>
      ))}
      {company.email && <Text style={styles.metaLine} hyphenationCallback={wrapDescriptionWords}>{company.email}</Text>}
      {invoice.our_reference && (
        <Text style={styles.metaReference} hyphenationCallback={wrapDescriptionWords}>
          <Text style={styles.metaMuted}>{L.ourReference}</Text> {invoice.our_reference}
        </Text>
      )}
      {/* The invoice's project, directly under Vår referens (or where it
          would be): the company's own marking, never the buyer's. */}
      {project && (
        <Text style={invoice.our_reference ? styles.metaLine : styles.metaReference} hyphenationCallback={wrapDescriptionWords}>
          <Text style={styles.metaMuted}>{L.project}</Text> {invoicePdfProjectText(project)}
        </Text>
      )}
    </View>
  )
  // Buyer
  const buyerColumn = (style: PdfStyles[keyof PdfStyles]) => (
    <View style={style}>
      <Text style={styles.metaLabel}>{L.toHeading}</Text>
      <Text style={styles.metaNameFull} hyphenationCallback={wrapDescriptionWords}>{customer.name}</Text>
      {buyerAddressLines.map((line, index) => (
        <Text key={`buyer-address-${index}`} style={styles.metaLineFull} hyphenationCallback={wrapDescriptionWords}>{line}</Text>
      ))}
      {/* No identifier rows for a private customer: their personnummer
          is not required on a B2C invoice (ML 17 kap 24§ asks for name
          + address only) and printing it is a GDPR data-minimisation
          regression; the ROT/RUT underlag carries the masked one when
          Skatteverket needs it. A VAT number of a private person works
          as a personal tax identifier in some EU jurisdictions. */}
      {customer.customer_type !== 'individual' && customer.org_number && (
        <Text style={styles.metaLineFull} hyphenationCallback={wrapDescriptionWords}>{bareLabel(L.orgNo)} {customer.org_number}</Text>
      )}
      {customer.customer_type !== 'individual' && customer.vat_number && (
        <Text style={styles.metaLineFull} hyphenationCallback={wrapDescriptionWords}>{bareLabel(L.vat)} {customer.vat_number}</Text>
      )}
      {/* Seller-assigned kundnummer: identifies the customer in the
          seller's own register and carries no personal data. */}
      {customer.customer_number && (
        <Text style={styles.metaLine} hyphenationCallback={wrapDescriptionWords}>{bareLabel(L.custNo)} {customer.customer_number}</Text>
      )}
      {invoice.your_reference && (
        <Text style={styles.metaReference} hyphenationCallback={wrapDescriptionWords}>
          <Text style={styles.metaMuted}>{L.yourReference}</Text> {invoice.your_reference}
        </Text>
      )}
      {/* Fakturamärkning: one buyer-required marking string. */}
      {invoice.invoice_marking && (
        <Text style={styles.metaLine} hyphenationCallback={wrapDescriptionWords}>
          <Text style={styles.metaMuted}>{L.invoiceMarking}</Text> {invoice.invoice_marking.trim()}
        </Text>
      )}
      {deliveryLines.length > 0 && (
        <Text style={styles.metaReference} hyphenationCallback={wrapDescriptionWords}>
          <Text style={styles.metaMuted}>{L.deliveryAddress}</Text>
        </Text>
      )}
      {deliveryLines.map((line, index) => (
        <Text key={`delivery-${index}`} style={styles.metaLineFull} hyphenationCallback={wrapDescriptionWords}>{line}</Text>
      ))}
    </View>
  )
  // Status stamp: out of the flow, page 1, under the title (beside it in
  // the letter band, in the logo row in the centred one). Painted after the
  // band's own content.
  const stampMark = stamp ? (
    <View style={styles.stampFrame}>
      <View style={stamp.tone === 'paid' ? styles.stampPaid : styles.stampVoid}>
        <Text style={stamp.tone === 'paid' ? styles.stampPaidText : styles.stampVoidText}>{stamp.text}</Text>
      </View>
    </View>
  ) : null

  // A row's style: the striped table tints every other row.
  const rowStyle = (index: number) =>
    layoutSpec.table === 'striped' && index % 2 === 1 ? [styles.tableRow, styles.tableRowStripe] : styles.tableRow

  const descriptionCellBudget = (item: InvoiceItem) =>
    (item.discount_percent ?? 0) > 0 ? `${item.description ?? ''}\n${L.discountLine(item.discount_percent ?? 0)}` : item.description

  return (
    <Document>
      <Page size="A4" style={styles.page}>
        {/* Zone B: running header on pages 2 and later. Page 1 has the
            identity band in the same place. */}
        <View
          fixed
          style={styles.runningHeaderFrame}
          render={(context) => {
            const { pageNumber, totalPages } = context as PdfPageContext
            if (pageNumber <= 1) return null
            return (
              <View style={styles.runningHeader}>
                <Text style={styles.runningHeaderText} hyphenationCallback={wrapDescriptionWords}>
                  {[company.company_name, [names.name, invoice.invoice_number].filter(Boolean).join(' '), customer.name]
                    .filter(Boolean)
                    .join(' · ')}
                </Text>
                <Text style={styles.runningHeaderPage}>{L.pageOf(pageNumber, totalPages ?? pageNumber)}</Text>
              </View>
            )
          }}
        />

        {/* Zone A: identity band (page 1). Fixed shape per layout: the logo
            slot and the title, at most one line of header text, the dates,
            the seller and the buyer. */}
        <View style={styles.band} wrap={false}>
          {layoutSpec.band === 'customer_top_right' ? (
            // Letter: the buyer top right, as in a letter; the title, the
            // dates and the seller under it.
            <>
              <View style={styles.bandTop}>
                {logoSlot}
                {buyerColumn(styles.bandCustomer)}
              </View>
              <View style={styles.titleRow}>
                {titleBlock}
                {stampMark}
              </View>
              {headerLine}
              <View style={styles.meta}>
                {factsColumn(styles.metaColumn)}
                {sellerColumn(styles.metaColumnLast)}
              </View>
            </>
          ) : layoutSpec.band === 'centred_logo' ? (
            // The stamp in the logo row's right-hand strip, out of the flow:
            // a centred title with a long number cannot reach it.
            <>
              {logoSlot}
              <View style={styles.titleRow}>
                {titleBlock}
              </View>
              {headerLine}
              <View style={styles.meta}>
                {factsColumn(styles.metaColumn)}
                {sellerColumn(styles.metaColumn)}
                {buyerColumn(styles.metaColumnLast)}
              </View>
              {stampMark}
            </>
          ) : (
            <>
              <View style={styles.bandTop}>
                {logoSlot}
                {titleBlock}
              </View>
              {headerLine}

              <View style={styles.meta}>
                {factsColumn(styles.metaColumn)}
                {sellerColumn(styles.metaColumn)}
                {buyerColumn(styles.metaColumnLast)}
              </View>

              {stampMark}
            </>
          )}
        </View>

        {/* Zone C: the rows. The header row is `fixed` inside the table, so
            it repeats on every page the table continues to. */}
        <View>
          <View style={styles.tableHeader} fixed minPresenceAhead={HEADING_MIN_PRESENCE_AHEAD}>
            {showArticleNumberColumn && (
              <Text style={[styles.colArticleNumber, styles.tableHeaderText]}>{L.colArticleNumber}</Text>
            )}
            <Text style={[styles.colDescription, styles.tableHeaderText]}>{L.colDescription}</Text>
            <Text style={[styles.colQty, styles.tableHeaderText]}>{L.colQty}</Text>
            {!isDeliveryNote && (
              <Text style={[styles.colPrice, styles.tableHeaderText]}>{L.colUnitPrice}</Text>
            )}
            {!isDeliveryNote && showVatColumn && (
              <Text style={[styles.colVat, styles.tableHeaderText]}>{L.colVat}</Text>
            )}
            {!isDeliveryNote && (
              <Text style={[styles.colTotal, styles.tableHeaderText]}>{L.colTotal}</Text>
            )}
            {/* Two lines each: the figure, then "inkl. moms". */}
            {showInclVatColumns && (
              <Text style={[styles.colPrice, styles.tableHeaderText]}>{L.colUnitPriceInclVat}</Text>
            )}
            {showInclVatColumns && (
              <Text style={[styles.colTotal, styles.tableHeaderText]}>{L.colTotalInclVat}</Text>
            )}
          </View>

          {items.map((item, index) =>
            isTextLikeLine(item) ? (
              // Free-text / blank row: description spans the full width, no
              // numeric columns. An empty description renders as a spacer.
              <View
                key={index}
                style={rowStyle(index)}
                wrap={!fitsOnOnePage(item.description, FULL_WIDTH_BOX_PT, rowLineCap)}
              >
                <Text style={[styles.colDescription, styles.textRow, { width: '100%' }]} hyphenationCallback={wrapFullWidthWords}>
                  {item.description || ' '}
                </Text>
              </View>
            ) : (
              <View
                key={index}
                style={rowStyle(index)}
                wrap={!fitsOnOnePage(descriptionCellBudget(item), DESCRIPTION_COLUMN_PT, rowLineCap)}
              >
                {showArticleNumberColumn && (
                  // Blank for a row that is not from an article.
                  <Text style={styles.colArticleNumber} hyphenationCallback={wrapArticleNumberWords}>
                    {item.article_number?.trim() || ' '}
                  </Text>
                )}
                <View style={styles.colDescription}>
                  <Text hyphenationCallback={wrapDescriptionWords}>{item.description}</Text>
                  {/* A discount is stated on the row (ML 17 kap 24 § p.10:
                      prisnedsättning ska framgå); line_total is already net. */}
                  {!isDeliveryNote && (item.discount_percent ?? 0) > 0 && (
                    <Text style={styles.rowSubline} hyphenationCallback={wrapDescriptionWords}>{L.discountLine(item.discount_percent ?? 0)}</Text>
                  )}
                </View>
                {/* A fixed-price row (amount_only) prints its description and
                    amount only: at one unit without a discount the amount
                    is the unit price (ML 17 kap 24 § p.9). A följesedel
                    keeps the delivered quantity. The cells stay so the
                    columns line up. */}
                <Text style={styles.colQty}>
                  {printsAmountOnly(item, docType) ? (
                    ' '
                  ) : (
                    <>
                      {formatPdfQuantity(item.quantity, lang)} {unitLabel(item.unit, lang, item.quantity)}
                    </>
                  )}
                </Text>
                {!isDeliveryNote && (
                  <Text style={styles.colPrice}>{printsAmountOnly(item, docType) ? ' ' : formatPdfAmount(item.unit_price, lang)}</Text>
                )}
                {!isDeliveryNote && showVatColumn && (
                  <Text style={styles.colVat}>{L.rate(item.vat_rate ?? 0)}%</Text>
                )}
                {!isDeliveryNote && (
                  <Text style={styles.colTotal}>{formatPdfAmount(item.line_total, lang)}</Text>
                )}
                {/* The row's own figures with its VAT; the totals below are
                    the stored ones, never a sum of these. */}
                {showInclVatColumns && (
                  <Text style={styles.colPrice}>{printsAmountOnly(item, docType) ? ' ' : formatPdfAmount(unitPriceInclVat(item), lang)}</Text>
                )}
                {showInclVatColumns && (
                  <Text style={styles.colTotal}>{formatPdfAmount(lineInclVat(item), lang)}</Text>
                )}
              </View>
            )
          )}
        </View>

        {/* The note: directly under the rows it annotates. Moves to the next
            page whole whenever it fits on one; a note too long for any page
            splits between its paragraphs, each kept together when it fits. */}
        {invoice.notes && (
          <View style={styles.noteBox} wrap={!fitsOnOnePage(invoice.notes, FULL_WIDTH_BOX_PT, noteLineCap)}>
            {splitParagraphs(invoice.notes).map((paragraph, index) => (
              <Text
                key={index}
                style={styles.noteText}
                hyphenationCallback={wrapFullWidthWords}
                wrap={!fitsOnOnePage(paragraph, FULL_WIDTH_BOX_PT, noteLineCap)}
              >
                {paragraph}
              </Text>
            ))}
          </View>
        )}

        {/* Zone D: the totals block, in two units that are each kept whole.
            The summary (totals, the deduction underlag, the one notice slot)
            stays on the page where the rows and the note end whenever it fits
            (agent feedback seq 1080289: it used to follow the payment area's
            reservation to the next page and leave page 1 half empty). The
            fine print and a spacer as tall as the payment area follow it and
            may move to the next page on their own (a long fine print is its
            own unit and may break, crm#1787); the page the spacer lands
            on is the last one, where the payment area, which states the
            amount again, is drawn over it. A long fine print may instead
            come after the spacer, from the next page on, so the payment area
            stays on the summary's page (paymentAreaPage). A ROT/RUT
            breakdown too long to keep whole comes first instead and may
            split. */}
        <View style={styles.totalsBlock}>
          {!deductionFits && deductionBox}
          <View style={deductionFits ? undefined : styles.totalsAfterDeduction} wrap={false}>
            {pageMark('summaryPage')}
            {!isDeliveryNote && (
              <View style={styles.totals} wrap={false}>
                <View style={styles.totalRow}>
                  <Text style={styles.totalLabel}>{bareLabel(L.subtotal)}</Text>
                  <Text style={styles.totalValue}>{formatPdfAmount(invoice.subtotal, lang)}</Text>
                </View>
                {vatByRate.size > 1 ? (
                  Array.from(vatByRate.entries())
                    .sort(([a], [b]) => b - a)
                    .map(([rate, group]) => (
                      <View key={rate}>
                        <View style={styles.totalRow}>
                          <Text style={styles.totalLabel}>{bareLabel(L.net(L.rate(rate)))}</Text>
                          <Text style={styles.totalValue}>{formatPdfAmount(group.base, lang)}</Text>
                        </View>
                        {group.vat !== 0 && (
                          <View style={styles.totalRow}>
                            <Text style={styles.totalLabel}>{bareLabel(L.vatRow(L.rate(rate)))}</Text>
                            <Text style={styles.totalValue}>{formatPdfAmount(group.vat, lang)}</Text>
                          </View>
                        )}
                      </View>
                    ))
                ) : (
                  // Suppress the "Moms 0%" row only when the seller is not
                  // VAT-registered AND the invoice actually carries no VAT.
                  // A non-registered seller who states VAT (warned at create time
                  // per ML 16 kap. 23 §) still gets the totals row so the printed
                  // invoice matches what the customer is being asked to pay.
                  // Nor on an outside_scope invoice without VAT: not a supply,
                  // so no rate, not even 0 %; its notice says why.
                  !(company.vat_registered === false && invoice.vat_amount === 0) &&
                  !(invoice.vat_treatment === 'outside_scope' && invoice.vat_amount === 0) && (
                    <View style={styles.totalRow}>
                      <Text style={styles.totalLabel}>{bareLabel(L.vatRow(L.rate(invoice.vat_rate ?? (vatByRate.size === 1 ? (vatByRate.keys().next().value ?? 0) : 0))))}</Text>
                      <Text style={styles.totalValue}>{formatPdfAmount(invoice.vat_amount, lang)}</Text>
                    </View>
                  )
                )}
                {amountToPay.rounding.applies && (
                  <View style={styles.totalRow}>
                    <Text style={styles.totalLabel}>{bareLabel(L.rounding)}</Text>
                    <Text style={styles.totalValue}>{formatPdfAmount(amountToPay.rounding.roundingDelta, lang)}</Text>
                  </View>
                )}
                {amountToPay.deductionApplies && (
                  // Every deduction invoice states the total incl. moms next
                  // to the reduction (ROT/RUT: "Total excl/incl moms with moms
                  // amount"; grön teknik: "Fakturans totala belopp och
                  // skattereduktionens storlek").
                  <View style={styles.totalRow}>
                    <Text style={styles.totalLabel}>{bareLabel(L.totalInclVat)}</Text>
                    <Text style={styles.totalValue}>{formatPdfAmount(amountToPay.rounding.displayed, lang)}</Text>
                  </View>
                )}
                {amountToPay.deductionApplies && (
                  <View style={styles.totalRow}>
                    <Text style={styles.totalLabel}>{bareLabel(hasGronTeknik ? L.deductionRowGronTeknik : L.deductionRow)}</Text>
                    <Text style={styles.totalValue}>
                      {/* deduction_total is stored as a positive magnitude;
                          -Math.abs() keeps the row a reduction even if the
                          stored sign convention ever changes. */}
                      {formatPdfAmount(-Math.abs(invoice.deduction_total ?? 0), lang)}
                    </Text>
                  </View>
                )}
                {/* The document as issued: the same rows paid or unpaid, so a
                    re-render paginates like the original. What is still due
                    lives in the payment area. */}
                <View style={styles.grandTotal}>
                  <Text style={styles.grandTotalLabel}>{bareLabel(isCreditNote ? L.toCredit : isQuote || isOrderConfirmation ? L.totalQuote : L.toPay)}</Text>
                  <Text style={styles.grandTotalValue}>{formatPdfCurrency(amountToPay.toPay, invoice.currency, lang)}</Text>
                </View>
                {/* ML 17 kap 29 §: VAT in SEK on a foreign-currency invoice.
                    Not under a VAT registration in another country, whose VAT
                    is stated in that country's currency. */}
                {invoice.currency !== 'SEK' && !!invoice.total_sek && !isRegistrationInvoiceTreatment(invoice.vat_treatment) && (
                  <View style={styles.sekRows}>
                    {invoice.vat_amount_sek != null && invoice.vat_amount_sek !== 0 && (
                      <View style={styles.totalRow}>
                        <Text style={[styles.totalLabel, styles.totalSmall]}>{bareLabel(L.vatInSek(invoice.exchange_rate ?? ''))}</Text>
                        <Text style={[styles.totalValue, styles.totalSmall]}>{formatPdfCurrency(invoice.vat_amount_sek, 'SEK', lang)}</Text>
                      </View>
                    )}
                    <View style={styles.totalRow}>
                      <Text style={[styles.totalLabel, styles.totalSmall]}>{bareLabel(L.totalInSek)}</Text>
                      <Text style={[styles.totalValue, styles.totalSmall]}>{formatPdfCurrency(invoice.total_sek, 'SEK', lang)}</Text>
                    </View>
                  </View>
                )}
              </View>
            )}

            {deductionFits && deductionBox}

            {notices.length > 0 && (
              <View style={styles.noticeSlot} wrap={false}>
                {notices.map((notice, index) => (
                  <Text
                    key={index}
                    style={index === 0 ? styles.noticeText : styles.noticeTextNext}
                    hyphenationCallback={wrapFullWidthWords}
                  >
                    {notice}
                  </Text>
                ))}
              </View>
            )}

            {/* No payment area (proforma): a short fine print stays with the totals. */}
            {!hasPaymentArea && finePrintTravelsWhole && finePrintBlock}
          </View>

          {/* A long fine print follows the summary as ordinary text and may
              break across pages, so it never drags a unit kept whole to a
              fresh page and leaves the page above mostly empty (crm#1787). */}
          {!finePrintTravelsWhole && !finePrintFollows && finePrintBlock}

          {/* The payment area's reservation, one unit so the page it is drawn
              on always has room for it. A short fine print travels with it,
              so it is never stranded without it. */}
          {hasPaymentArea && (
            <View wrap={false}>
              {pageMark('paymentAreaPage')}
              {finePrintTravelsWhole && finePrintBlock}
              <View style={{ height: PAYMENT_AREA_HEIGHT_PT + PAYMENT_AREA_GAP_PT }} />
            </View>
          )}

          {/* Or the long fine print starts on the page after the payment
              area, which stays on the page the summary ends on. */}
          {finePrintFollows && <View break>{finePrintBlock}</View>}
        </View>

        {/* Zone E: the payment area, drawn over the spacer at the bottom of
            the last page, or of the summary's page when the long fine print
            follows it. Fixed height for every status (R8). */}
        {paymentArea && (
          <View
            fixed
            style={styles.paymentAreaFrame}
            render={(context) => {
              const { pageNumber, totalPages } = context as PdfPageContext
              const drawnHere = finePrintFollows
                ? totalPages !== undefined && pageNumber === paymentAreaPage
                : pageNumber === totalPages
              return drawnHere ? renderPaymentArea(paymentArea, styles, lang) : null
            }}
          />
        )}

        {/* Zone F: footer on every page. The company's statutory details
            (ML 17 kap 24 §), at most one line of the company's own footer
            text above them, and the page number. */}
        <View style={styles.footer} fixed>
          {footerText && <Text style={styles.footerNote} hyphenationCallback={wrapDescriptionWords}>{footerText}</Text>}
          <View style={styles.footerRow}>
            <Text style={styles.footerText} hyphenationCallback={wrapFullWidthWords}>
              {statutoryLine}
            </Text>
            <Text
              style={styles.footerPage}
              render={({ pageNumber, totalPages }) => L.pageOf(pageNumber, totalPages ?? pageNumber)}
            />
          </View>
        </View>

        {/* Draft watermark (#2437), deliberately the LAST child of the page:
            react-pdf paints children in document order and `fixed` does not
            hoist, so anything emitted after it with a backgroundColor (the
            note, the payment area) would paint over the word. Absolute +
            fixed keeps it out of the flow on every page. */}
        {isDraftMarked && (
          <View style={styles.draftWatermark} fixed>
            <View style={styles.draftWatermarkWord}>
              <Text style={styles.draftWatermarkText}>{L.draftWatermark}</Text>
            </View>
          </View>
        )}
      </Page>
    </Document>
  )
}
