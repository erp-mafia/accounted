/**
 * The DocumentReading (./types.ts) as a Zod schema, for the v1 contract and
 * its OpenAPI document. The response is not validated against it: it
 * documents what ./resolve.ts returns.
 */
import { z } from 'zod'
import { INBOX_DOCUMENT_KINDS } from '@/lib/documents/inbox-kind'
import { INTAKE_SOURCE_IDS } from '@/lib/intake/sources'
import { CORROBORATIONS, EVIDENCE_LEVELS, READING_NOTES, READING_SOURCES } from './types'

function field<T extends z.ZodTypeAny>(value: T, description: string) {
  return z
    .object({
      value: value.nullable().describe('Null only when a person cleared a value a reading had.'),
      source: z.enum(READING_SOURCES),
      evidence: z.enum(EVIDENCE_LEVELS),
      page: z.number().int().optional().describe('1-based page, when a reading located the value.'),
      quote: z.string().optional().describe('The text the value was read from, verbatim.'),
      corroborated_by: z.array(z.enum(CORROBORATIONS)).optional().describe('On a stark field: what agrees with it.'),
    })
    .optional()
    .describe(description)
}

const VatBreakdownEntry = z.object({
  vat_category_rate: z.number().describe('BT-119, percent.'),
  vat_category_taxable_amount: z.number().describe('BT-116.'),
  vat_category_tax_amount: z.number().describe('BT-117.'),
  vat_category_code: z.string().optional().describe('BT-118 (S, Z, E, AE, K, G, O): structured doors only.'),
})

const InvoiceLine = z.object({
  invoice_line_identifier: z.string().nullable().describe('BT-126.'),
  item_name: z.string().describe('BT-153.'),
  item_description: z
    .string()
    .nullable()
    .describe('BT-154: what the supplier wrote about the line beside its name, such as the phone number it is for. The note of the line (BT-127) when there is none.'),
  invoiced_quantity: z.number().describe('BT-129.'),
  invoiced_quantity_unit_of_measure_code: z
    .string()
    .nullable()
    .describe('BT-130, UN/ECE Recommendation 20: C62 is one, HUR an hour, KGM a kilogram.'),
  item_net_price: z
    .number()
    .nullable()
    .describe('BT-146: the price of item_price_base_quantity units, not always of one. Below zero on a credit note.'),
  item_price_base_quantity: z
    .number()
    .nullable()
    .describe('BT-149: how many units item_net_price is for. Null when the invoice does not say, which means 1.'),
  invoice_line_net_amount: z
    .number()
    .describe(
      "BT-131, without VAT: invoiced_quantity times item_net_price, divided by item_price_base_quantity, plus the line's own charges and less its allowances (BT-141, BT-136), which are not answered on their own. Below zero on a credit note.",
    ),
  invoiced_item_vat_category_code: z.string().nullable().describe('BT-151.'),
  invoiced_item_vat_rate: z.number().nullable().describe('BT-152, percent.'),
  item_sellers_identifier: z.string().nullable().describe("BT-155: the supplier's article number."),
  item_buyers_identifier: z.string().nullable().describe('BT-156: your own article number, when the supplier states it.'),
  item_standard_identifier: z.string().nullable().describe('BT-157: an article number from a registered scheme, a GTIN (EAN) for one.'),
  item_standard_identifier_scheme: z.string().nullable().describe('The scheme of BT-157: 0160 is GTIN.'),
  referenced_purchase_order_line_reference: z.string().nullable().describe('BT-132: the line of your purchase order.'),
})

export const DocumentReadingSchema = z
  .object({
    document_id: z.string().uuid().nullable(),
    inbox_item_id: z.string().uuid().nullable(),
    fields: z
      .object({
        seller_name: field(z.string(), 'BT-27 Seller name.'),
        seller_legal_registration_identifier: field(z.string(), 'BT-30: the organisationsnummer.'),
        seller_vat_identifier: field(z.string(), 'BT-31.'),
        seller_country_code: field(z.string(), 'BT-40, ISO 3166; from a model reading derived from the VAT identifier, or the address when a Swedish VAT identifier stands beside an address abroad.'),
        document_type: field(z.enum(INBOX_DOCUMENT_KINDS), "BT-3's role in the inbox kinds, decided by the inbox's kind rule."),
        invoice_type_code: field(z.string(), 'BT-3 (380, 381, ...): structured doors only.'),
        invoice_number: field(z.string(), 'BT-1.'),
        invoice_issue_date: field(z.string(), 'BT-2, YYYY-MM-DD.'),
        payment_due_date: field(z.string(), 'BT-9, YYYY-MM-DD.'),
        invoice_currency_code: field(z.string(), 'BT-5, ISO 4217.'),
        amount_due_for_payment: field(z.number(), 'BT-115: total less prepaid (a receipt: paid). Below zero on a credit note.'),
        vat_breakdown: field(z.array(VatBreakdownEntry), 'BG-23, one row per rate.'),
        purchase_order_reference: field(z.string(), 'BT-13: your purchase order number, as the supplier states it. From a PDF or a photo only when the document says that the number is yours.'),
        buyer_reference: field(
          z.string(),
          'BT-10: the reference you gave the supplier, often a person or a cost centre, sometimes the order number. Structured doors only.',
        ),
        remittance_information: field(z.string(), 'BT-83: the OCR or payment reference.'),
        payment_account_bankgiro: field(z.string(), 'BT-84 under BT-86 SE:BANKGIRO.'),
        payment_account_plusgiro: field(z.string(), 'BT-84 under BT-86 SE:PLUSGIRO.'),
        payment_account_iban: field(z.string(), 'BT-84 as an IBAN.'),
        payment_service_provider_identifier: field(z.string(), 'BT-86: the BIC beside the IBAN.'),
        preceding_invoice_reference: field(z.string(), 'BT-25: on a credit note, the invoice it credits.'),
        invoice_lines: field(z.array(InvoiceLine), 'BG-25: structured doors only. The lines read from a PDF or a photo are in extracted_data.lineItems of the inbox item (GET /inbox-items/{id}).'),
      })
      .describe('Only fields some source has a value for. Field names are EN 16931 business terms.'),
    door: z
      .object({
        intake_source: z.enum(INTAKE_SOURCE_IDS).nullable(),
        sender: z.string().nullable().describe('The Peppol sender endpoint, the mailbox sender or the e-mail sender.'),
        received_at: z.string().nullable(),
      })
      .describe('How it arrived, as the door recorded it: never a reading of the document.'),
    notes: z.array(z.enum(READING_NOTES)),
  })
  .describe(
    'One reading of the document. Precedence per field: person > xml > model > door. evidence: exakt (structured source), stark (machine reading something agrees with), trolig (machine reading alone), ditt_val (a person chose it).',
  )
