import {
  DOMESTIC_REVERSE_CHARGE_NOTICE,
  EXPORT_GOODS_NOTICE_SV,
  EXPORT_SERVICES_NOTICE_SV,
  LEGACY_EXPORT_NOTICE_SV,
  OUTSIDE_SCOPE_NOTICE_SV,
  PRIVATE_SERVICES_ABROAD_NOTICE_SV,
  SMALL_BUSINESS_EXEMPTION_NOTICE_SV,
} from '@/lib/invoices/vat-rules'
import type { PdfLang } from '@/lib/invoices/pdf/format'

// Customer-facing labels. Statutory chapter references (ML 17 kap 24§, ML 10 kap.)
// stay intact in both locales: they identify the law, not the language.
// Labels keep their colon where the template prints "label value" on one
// line; stacked labels and column headings print them without (bareLabel).
export const PDF_LABELS = {
  sv: {
    // Document titles
    titleInvoice: 'FAKTURA',
    titleCreditNote: 'KREDITFAKTURA',
    titleProforma: 'PROFORMAFAKTURA',
    titleQuote: 'OFFERT',
    titleDeliveryNote: 'FÖLJESEDEL',
    titleOrderConfirmation: 'ORDERBEKRÄFTELSE',
    titlePreview: 'FÖRHANDSGRANSKNING',
    // The same documents in running text (running header on pages 2+)
    nameInvoice: 'Faktura',
    nameCreditNote: 'Kreditfaktura',
    nameProforma: 'Proformafaktura',
    nameQuote: 'Offert',
    nameDeliveryNote: 'Följesedel',
    nameOrderConfirmation: 'Orderbekräftelse',
    numberPrefix: 'Nr',
    pageOf: (page: number, total: number) => `Sida ${page} av ${total}`,
    // Status stamps
    stampPaid: 'BETALD',
    stampCancelled: 'MAKULERAD',
    stampCredited: 'KREDITERAD',
    draftWatermark: 'UTKAST',
    // Credit note reference (ML 17 kap 22-23 §)
    creditNoteRef: (n: string) => `Denna kreditfaktura avser och krediterar faktura nr ${n}`,
    // Identity band
    fromHeading: 'Från',
    toHeading: 'Till',
    invoiceDate: 'Fakturadatum:',
    // A följesedel is not an invoice: its date is just the date.
    documentDate: 'Datum:',
    dueDate: 'Förfallodatum:',
    // Quote (offert) date labels: a quote has an issue date and an expiry,
    // never a due date.
    quoteDate: 'Offertdatum:',
    validUntil: 'Giltig till:',
    // An order confirmation has the order's date and the delivery the
    // customer asked for, never a due date.
    orderDate: 'Orderdatum:',
    requestedDelivery: 'Önskad leverans:',
    deliveryDate: 'Leveransdatum:',
    yourReference: 'Er referens:',
    ourReference: 'Vår referens:',
    project: 'Projekt:',
    invoiceMarking: 'Märkning:',
    deliveryAddress: 'Leveransadress:',
    custNo: 'Kundnr:',
    orgNo: 'Org.nr:',
    vat: 'VAT:',
    // Table columns
    colArticleNumber: 'Art.nr',
    colDescription: 'Beskrivning',
    colQty: 'Antal',
    colUnitPrice: 'à-pris',
    colVat: 'Moms',
    colTotal: 'Belopp',
    // After the ex-VAT columns on a document to a private person
    // (inclVatColumnsShown): the same figures with the row's VAT.
    colUnitPriceInclVat: 'à-pris\ninkl. moms',
    colTotalInclVat: 'Belopp\ninkl. moms',
    discountLine: (percent: number) => `Rabatt ${percent} %`,
    // Totals
    subtotal: 'Delsumma:',
    // Another country's rate can have a decimal (France: 5.5 % and 2.1 %).
    rate: (rate: number) => String(rate).replace('.', ','),
    net: (rate: string) => `Netto ${rate}%:`,
    vatRow: (rate: string) => `Moms ${rate}%:`,
    rounding: 'Öresavrundning:',
    deductionRow: 'Skattereduktion ROT/RUT:',
    deductionInfoHeading: 'Underlag för skattereduktion',
    deductionPersonnummer: 'Personnummer:',
    deductionPerBuyer: 'Avdrag per köpare:',
    deductionHousingDesignation: 'Fastighetsbeteckning:',
    deductionApartmentNumber: 'Lägenhetsnummer:',
    deductionWorkType: 'Arbete:',
    deductionLaborHours: 'Arbetstimmar:',
    // Fakturamodellen, ROT, RUT and grön teknik alike: the seller requests
    // the payout once the buyer has paid their share. The buyer never applies.
    deductionPayoutNotice: 'Säljaren begär utbetalningen från Skatteverket när köparen har betalat sin del (fakturamodellen).',
    // Skattereduktion för grön teknik: Skatteverket asks the invoice to state
    // the total and the reduction incl. moms, what the installation cost
    // (arbete och material) apart from övriga kostnader, and the property
    // (fastighetsbeteckning, or the förening's orgnr + lägenhetsnummer).
    deductionRowGronTeknik: 'Skattereduktion grön teknik:',
    totalInclVat: 'Totalt inkl. moms:',
    deductionBrfOrgNumber: 'Bostadsrättsföreningens org.nr:',
    gronTeknikKind: 'Grön teknik',
    gronTeknikEligibleCost: 'Arbete och material:',
    gronTeknikOtherCost: 'Övriga kostnader:',
    inclVatSuffix: 'inkl. moms',
    toCredit: 'Att kreditera:',
    toPay: 'Att betala:',
    // A quote or an order confirmation is not a payment request, so its grand
    // total is a neutral sum.
    totalQuote: 'Summa:',
    vatInSek: (rate: number | string) => `Moms i SEK (kurs ${rate}):`,
    totalInSek: 'Totalt i SEK:',
    // Proforma / quote / exempt
    proformaNotice: 'Detta är en proformafaktura och utgör ingen betalningsanmodan.',
    quoteNotice: 'Detta är en offert och utgör ingen faktura eller betalningsanmodan.',
    orderConfirmationNotice: 'Detta är en orderbekräftelse och utgör ingen faktura eller betalningsanmodan.',
    exemptNotice: 'Undantag från skatteplikt, ML 10 kap.',
    exportServicesNotice: EXPORT_SERVICES_NOTICE_SV,
    privateServicesAbroadNotice: PRIVATE_SERVICES_ABROAD_NOTICE_SV,
    exportGoodsNotice: EXPORT_GOODS_NOTICE_SV,
    legacyExportNotice: LEGACY_EXPORT_NOTICE_SV,
    domesticReverseChargeNotice: DOMESTIC_REVERSE_CHARGE_NOTICE,
    outsideScopeNotice: OUTSIDE_SCOPE_NOTICE_SV,
    smallBusinessExemptionNotice: SMALL_BUSINESS_EXEMPTION_NOTICE_SV,
    notVatRegisteredNotice: 'Företaget är inte momsregistrerat. Mervärdesskatt redovisas ej.',
    notVatRegisteredOrderNotice: 'Företaget är inte momsregistrerat. Mervärdesskatt redovisas ej.',
    // Footer
    orgNoLong: 'Org.nr:',
    // Säte of a legal person (seller-registered-office.ts, crm#1604).
    registeredOffice: 'Säte:',
    vatRegNo: 'Momsreg.nr:',
    fSkatt: 'Godkänd för F-skatt',
  },
  en: {
    titleInvoice: 'INVOICE',
    titleCreditNote: 'CREDIT NOTE',
    titleProforma: 'PROFORMA INVOICE',
    titleQuote: 'QUOTE',
    titleDeliveryNote: 'DELIVERY NOTE',
    titleOrderConfirmation: 'ORDER CONFIRMATION',
    titlePreview: 'PREVIEW',
    nameInvoice: 'Invoice',
    nameCreditNote: 'Credit note',
    nameProforma: 'Proforma invoice',
    nameQuote: 'Quote',
    nameDeliveryNote: 'Delivery note',
    nameOrderConfirmation: 'Order confirmation',
    numberPrefix: 'No.',
    pageOf: (page: number, total: number) => `Page ${page} of ${total}`,
    stampPaid: 'PAID',
    stampCancelled: 'VOID',
    stampCredited: 'CREDITED',
    draftWatermark: 'DRAFT',
    creditNoteRef: (n: string) => `This credit note credits invoice no. ${n}`,
    fromHeading: 'From',
    toHeading: 'To',
    invoiceDate: 'Invoice date:',
    documentDate: 'Date:',
    dueDate: 'Due date:',
    quoteDate: 'Quote date:',
    validUntil: 'Valid until:',
    orderDate: 'Order date:',
    requestedDelivery: 'Requested delivery:',
    deliveryDate: 'Delivery date:',
    yourReference: 'Your reference:',
    ourReference: 'Our reference:',
    project: 'Project:',
    invoiceMarking: 'Buyer reference:',
    deliveryAddress: 'Delivery address:',
    custNo: 'Customer no.:',
    orgNo: 'Reg. no.:',
    vat: 'VAT:',
    colArticleNumber: 'Item no.',
    colDescription: 'Description',
    colQty: 'Qty',
    colUnitPrice: 'Unit price',
    colVat: 'VAT',
    colTotal: 'Amount',
    colUnitPriceInclVat: 'Unit price\nincl. VAT',
    colTotalInclVat: 'Amount\nincl. VAT',
    discountLine: (percent: number) => `Discount ${percent}%`,
    subtotal: 'Subtotal:',
    rate: (rate: number) => String(rate),
    net: (rate: string) => `Net ${rate}%:`,
    vatRow: (rate: string) => `VAT ${rate}%:`,
    rounding: 'Rounding:',
    deductionRow: 'ROT/RUT tax reduction:',
    deductionInfoHeading: 'Tax reduction details',
    deductionPersonnummer: 'Personnummer:',
    deductionPerBuyer: 'Reduction per buyer:',
    deductionHousingDesignation: 'Property designation:',
    deductionApartmentNumber: 'Apartment number:',
    deductionWorkType: 'Service type:',
    deductionLaborHours: 'Labor hours:',
    deductionPayoutNotice: 'The seller requests the payout from Skatteverket once the customer has paid their share (fakturamodellen).',
    deductionRowGronTeknik: 'Green technology tax reduction:',
    totalInclVat: 'Total incl. VAT:',
    deductionBrfOrgNumber: 'Housing cooperative org. no.:',
    gronTeknikKind: 'Green technology',
    gronTeknikEligibleCost: 'Labor and material:',
    gronTeknikOtherCost: 'Other costs:',
    inclVatSuffix: 'incl. VAT',
    toCredit: 'To credit:',
    toPay: 'Total due:',
    totalQuote: 'Total:',
    vatInSek: (rate: number | string) => `VAT in SEK (rate ${rate}):`,
    totalInSek: 'Total in SEK:',
    proformaNotice: 'This is a proforma invoice and is not a request for payment.',
    quoteNotice: 'This is a quote and is not an invoice or a request for payment.',
    orderConfirmationNotice: 'This is an order confirmation and is not an invoice or a request for payment.',
    exemptNotice: 'Exempt from VAT (ML 10 kap., Swedish VAT Act).',
    exportServicesNotice: 'Service supplied outside Sweden, not subject to Swedish VAT (ML 6 kap. 33 §, Swedish VAT Act).',
    privateServicesAbroadNotice: 'Service supplied outside Sweden, not subject to Swedish VAT (ML 6 kap. 58-59 §§, Swedish VAT Act).',
    exportGoodsNotice: 'Export outside the EU, exempt from Swedish VAT (ML 10 kap. 64 §, Swedish VAT Act).',
    legacyExportNotice: 'Sale outside the EU, exempt from Swedish VAT (ML 10 kap., Swedish VAT Act).',
    // Skatteverket accepts "Reverse charge" as the English notation (dnr 8-724682).
    domesticReverseChargeNotice: 'Reverse charge, construction services: the buyer accounts for the VAT (ML 16 kap. 13 §, Swedish VAT Act).',
    outsideScopeNotice: 'Outside the scope of Swedish VAT: no supply in Sweden.',
    smallBusinessExemptionNotice: 'Exempt from VAT under the small business exemption (ML 18 kap. 4 §, Swedish VAT Act).',
    notVatRegisteredNotice: 'The seller is not VAT-registered. No VAT is charged on this invoice.',
    // On an order confirmation, which says itself that it is no invoice.
    notVatRegisteredOrderNotice: 'The seller is not VAT-registered. No VAT is charged on this order.',
    orgNoLong: 'Reg. no.:',
    registeredOffice: 'Registered office:',
    vatRegNo: 'VAT reg. no.:',
    // The F-skatt approval must be stated on the invoice, but ML sets no
    // language requirement for invoice text (swedish-invoice-compliance,
    // invoice-rules.md §4). Skatteverket's own English term is "approved for
    // F-tax"; the Swedish phrase stays in parentheses so the literal statutory
    // wording is still on the document. Peppol SE-R-005 (the literal string
    // rule) applies to the UBL file (peppol-bis-billing.ts), which is
    // unaffected by PDF language.
    fSkatt: 'Approved for F-tax (Godkänd för F-skatt)',
  },
} as const

/**
 * Render a stored VAT notice in the document language.
 *
 * reverse_charge_text is stamped in Swedish at create time and stored on the
 * invoice, so an English PDF of an existing export invoice would otherwise
 * print the Swedish notice verbatim. Known statutory defaults (byte-identical
 * to the constants getVatRules() writes, and the export notice older invoices
 * were stamped with) are rendered from LABELS in the document language; any
 * other text (custom or unknown) is printed exactly as stored.
 */
export function localizeVatNotice(text: string, lang: PdfLang): string {
  if (text === EXPORT_SERVICES_NOTICE_SV) return PDF_LABELS[lang].exportServicesNotice
  if (text === PRIVATE_SERVICES_ABROAD_NOTICE_SV) return PDF_LABELS[lang].privateServicesAbroadNotice
  if (text === EXPORT_GOODS_NOTICE_SV) return PDF_LABELS[lang].exportGoodsNotice
  if (text === LEGACY_EXPORT_NOTICE_SV) return PDF_LABELS[lang].legacyExportNotice
  if (text === DOMESTIC_REVERSE_CHARGE_NOTICE) return PDF_LABELS[lang].domesticReverseChargeNotice
  if (text === OUTSIDE_SCOPE_NOTICE_SV) return PDF_LABELS[lang].outsideScopeNotice
  if (text === SMALL_BUSINESS_EXEMPTION_NOTICE_SV) return PDF_LABELS[lang].smallBusinessExemptionNotice
  return text
}

// Labor-only disclaimer for the ROT/RUT block. Kept Swedish-only in both
// locales: references Skatteverket's fakturamodell directly, which is a
// statutory Swedish concept and has no formal English equivalent.
export const DEDUCTION_LABOR_ONLY_NOTICE =
  'Endast arbetskostnad har inkluderats i underlaget för ROT/RUT-avdrag enligt Skatteverkets fakturamodell.'

// Grön teknik counterpart, Swedish-only for the same reason. Skatteverket
// gives the reduction "för kostnaden för arbete och material", while
// "resor, utrustning eller projektering i samband med installationen" do not
// qualify (Så fungerar skattereduktionen för grön teknik, företag). The box
// already prints both sums ("Arbete och material", "Övriga kostnader"), so
// the notice only states the rule, once, after the per-line breakdown and
// joined with the payout sentence.
export const GRON_TEKNIK_BASE_NOTICE =
  'Skattereduktionen för grön teknik räknas på arbete och material för installationen, inklusive moms; övriga kostnader ingår inte.'
