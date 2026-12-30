/**
 * A Swedish company with stock in the Netherlands, worked out by hand: every
 * verifikat of its summer 2026 and what the third quarter of its Dutch VAT
 * registration must then say, in SEK to the öre and in euro to the cent.
 *
 * The figures below were written down before the report was, from the
 * documents and a calculator. Nothing here is computed by the code under
 * test: when a figure and the report disagree, one of them is wrong and
 * neither is to be adjusted to the other without finding out which.
 *
 * Registration NL123456789B01, euro, 21 % and 9 %, on the accounts a new
 * registration gets: 3110 sales 21 %, 3111 sales 9 %, 3112 reverse charge,
 * 3113 sales to the EU, 3114 export, 2680 output VAT (both rates on one
 * account), 2681 VAT the company itself owes, 2682 input VAT, 2683 settlement.
 */

export const NL_REGISTRATION = {
  country: 'NL',
  vat_number: 'NL123456789B01',
  currency: 'EUR',
  rates: [21, 9],
} as const

/** What `createVatRegistration` plans for it: purpose, rate and account number. */
export const NL_ACCOUNTS = [
  { account_number: '3110', purpose: 'sales_local', rate: 21 },
  { account_number: '3111', purpose: 'sales_local', rate: 9 },
  { account_number: '3112', purpose: 'sales_reverse_charge', rate: null },
  { account_number: '3113', purpose: 'sales_eu', rate: null },
  { account_number: '3114', purpose: 'sales_export', rate: null },
  { account_number: '2680', purpose: 'output_vat', rate: null },
  { account_number: '2681', purpose: 'output_vat_self', rate: null },
  { account_number: '2682', purpose: 'input_vat', rate: null },
  { account_number: '2683', purpose: 'settlement', rate: null },
] as const

export const QUARTER = { period_type: 'quarterly', year: 2026, period: 3 } as const

export interface CompanyParty {
  name: string
  country: string
  vat_number: string | null
}

export const BUYERS = {
  dutch: { name: 'Voorbeeld B.V.', country: 'NL', vat_number: 'NL987654321B01' },
  german: { name: 'Beispiel GmbH', country: 'DE', vat_number: 'DE123456789' },
  swedish: { name: 'Exempel AB', country: 'SE', vat_number: 'SE556677889901' },
  american: { name: 'Example Inc.', country: 'US', vat_number: null },
} as const satisfies Record<string, CompanyParty>

export const SUPPLIERS = {
  dutch: { name: 'Leverancier B.V.', country: 'NL', vat_number: 'NL555555555B01' },
  german: { name: 'Lieferant GmbH', country: 'DE', vat_number: 'DE987654321' },
} as const satisfies Record<string, CompanyParty>

export interface CompanyLine {
  account: string
  debit?: number
  credit?: number
  /** The one monetary line that carries the document's own currency. */
  currency?: string
  amount?: number
  rate?: number
}

export interface CustomerInvoiceFixture {
  key: string
  number: string
  date: string
  buyer: keyof typeof BUYERS
  /** Made under the Dutch registration. False: an ordinary Swedish invoice. */
  abroad: boolean
  currency: string
  exchange_rate: number | null
  credit_note?: boolean
  items: Array<{ net: number; vat_rate: number; vat: number; revenue_account: string; vat_account: string | null }>
}

export interface SupplierInvoiceFixture {
  key: string
  number: string
  date: string
  supplier: keyof typeof SUPPLIERS
  registration_purchase: 'local_vat' | 'local_reverse_charge' | 'eu_acquisition' | 'import'
  currency: string
  exchange_rate: number
  credit_note?: boolean
  /** Rates are fractions, as the rows hold them. */
  items: Array<{
    account: string
    net: number
    vat_rate: number
    vat: number
    reverse_charge_rate: number | null
    vat_account: string | null
    self_assessed_vat_account: string | null
  }>
}

export const CUSTOMER_INVOICES: CustomerInvoiceFixture[] = [
  {
    key: 'inv-1000', number: '1000', date: '2026-06-28', buyer: 'dutch', abroad: true, currency: 'EUR', exchange_rate: 11.3,
    items: [{ net: 200, vat_rate: 9, vat: 18, revenue_account: '3111', vat_account: '2680' }],
  },
  {
    key: 'inv-1001', number: '1001', date: '2026-07-10', buyer: 'dutch', abroad: true, currency: 'EUR', exchange_rate: 11.4523,
    items: [
      { net: 10_000, vat_rate: 21, vat: 2_100, revenue_account: '3110', vat_account: '2680' },
      { net: 333.33, vat_rate: 9, vat: 30, revenue_account: '3111', vat_account: '2680' },
    ],
  },
  {
    key: 'inv-1002', number: '1002', date: '2026-07-15', buyer: 'dutch', abroad: true, currency: 'EUR', exchange_rate: 11.4523,
    items: [{ net: 2_500, vat_rate: 0, vat: 0, revenue_account: '3112', vat_account: null }],
  },
  {
    key: 'inv-1003', number: '1003', date: '2026-08-03', buyer: 'german', abroad: true, currency: 'EUR', exchange_rate: 11.501,
    items: [{ net: 4_000, vat_rate: 0, vat: 0, revenue_account: '3113', vat_account: null }],
  },
  {
    key: 'inv-1004', number: '1004', date: '2026-08-05', buyer: 'swedish', abroad: true, currency: 'EUR', exchange_rate: 11.501,
    items: [{ net: 1_750.5, vat_rate: 0, vat: 0, revenue_account: '3113', vat_account: null }],
  },
  {
    key: 'inv-1005', number: '1005', date: '2026-08-20', buyer: 'american', abroad: true, currency: 'USD', exchange_rate: 10.4321,
    items: [{ net: 2_000, vat_rate: 0, vat: 0, revenue_account: '3114', vat_account: null }],
  },
  {
    key: 'cre-1001', number: 'K1', date: '2026-09-01', buyer: 'dutch', abroad: true, currency: 'EUR', exchange_rate: 11.4523, credit_note: true,
    items: [{ net: 100, vat_rate: 21, vat: 21, revenue_account: '3110', vat_account: '2680' }],
  },
  {
    key: 'inv-1006', number: '1006', date: '2026-09-05', buyer: 'dutch', abroad: true, currency: 'EUR', exchange_rate: 11.46,
    items: [{ net: 800, vat_rate: 21, vat: 168, revenue_account: '3110', vat_account: '2680' }],
  },
  // The Swedish business: goods from the stock in Sweden to the same German buyer.
  {
    key: 'swe-eu', number: '2001', date: '2026-07-08', buyer: 'german', abroad: false, currency: 'SEK', exchange_rate: null,
    items: [{ net: 8_000, vat_rate: 0, vat: 0, revenue_account: '3108', vat_account: null }],
  },
]

export const SUPPLIER_INVOICES: SupplierInvoiceFixture[] = [
  {
    key: 'sup-1', number: 'S-1', date: '2026-07-20', supplier: 'dutch', registration_purchase: 'local_vat', currency: 'EUR', exchange_rate: 11.4523,
    items: [
      { account: '4010', net: 1_000, vat_rate: 0.21, vat: 210, reverse_charge_rate: null, vat_account: '2682', self_assessed_vat_account: null },
      { account: '5410', net: 100, vat_rate: 0.09, vat: 9, reverse_charge_rate: null, vat_account: '2682', self_assessed_vat_account: null },
    ],
  },
  {
    key: 'sup-2', number: 'S-2', date: '2026-08-12', supplier: 'german', registration_purchase: 'eu_acquisition', currency: 'EUR', exchange_rate: 11.501,
    items: [
      { account: '4010', net: 3_000, vat_rate: 0, vat: 0, reverse_charge_rate: 0.21, vat_account: '2682', self_assessed_vat_account: '2681' },
    ],
  },
]

export interface CompanyVoucher {
  key: string
  date: string
  text: string
  source_type: 'invoice_created' | 'credit_note' | 'supplier_invoice_registered' | 'manual'
  /** The invoice or supplier invoice it books, by key. */
  document?: string
  lines: CompanyLine[]
  /** Reversed with a storno dated this day. */
  storno_on?: string
  /** Booked on the Dutch registration's accounts. */
  abroad: boolean
}

export const VOUCHERS: CompanyVoucher[] = [
  {
    // Second quarter. Its storno falls in the third, and lowers that one.
    key: 'inv-1000', date: '2026-06-28', text: 'Faktura 1000', source_type: 'invoice_created', document: 'inv-1000', abroad: true, storno_on: '2026-07-02',
    lines: [
      { account: '1510', debit: 2_463.4, currency: 'EUR', amount: 218, rate: 11.3 },
      { account: '3111', credit: 2_260 },
      { account: '2680', credit: 203.4 },
    ],
  },
  {
    // Two rates, both rates' VAT in one amount: 24 049.83 + 343.57.
    key: 'inv-1001', date: '2026-07-10', text: 'Faktura 1001', source_type: 'invoice_created', document: 'inv-1001', abroad: true,
    lines: [
      { account: '1510', debit: 142_733.8, currency: 'EUR', amount: 12_463.33, rate: 11.4523 },
      { account: '3110', credit: 114_523 },
      { account: '3111', credit: 3_817.4 },
      { account: '2680', credit: 24_393.4 },
    ],
  },
  {
    key: 'inv-1002', date: '2026-07-15', text: 'Faktura 1002', source_type: 'invoice_created', document: 'inv-1002', abroad: true,
    lines: [
      { account: '1510', debit: 28_630.75, currency: 'EUR', amount: 2_500, rate: 11.4523 },
      { account: '3112', credit: 28_630.75 },
    ],
  },
  {
    key: 'sup-1', date: '2026-07-20', text: 'Leverantörsfaktura S-1', source_type: 'supplier_invoice_registered', document: 'sup-1', abroad: true,
    lines: [
      { account: '4010', debit: 11_452.3 },
      { account: '5410', debit: 1_145.23 },
      { account: '2682', debit: 2_404.98 },
      { account: '2682', debit: 103.07 },
      { account: '2440', credit: 15_105.58, currency: 'EUR', amount: 1_319, rate: 11.4523 },
    ],
  },
  {
    // The Dutch VAT of the second quarter moved to the settlement account.
    key: 'settle-q2', date: '2026-07-31', text: 'Moms Nederländerna kvartal 2', source_type: 'manual', abroad: true,
    lines: [
      { account: '2680', debit: 203.4 },
      { account: '2683', credit: 203.4 },
    ],
  },
  {
    key: 'pay-q2', date: '2026-07-31', text: 'Betald moms Nederländerna kvartal 2', source_type: 'manual', abroad: true,
    lines: [
      { account: '2683', debit: 203.4 },
      { account: '1930', credit: 203.4 },
    ],
  },
  {
    key: 'inv-1003', date: '2026-08-03', text: 'Faktura 1003', source_type: 'invoice_created', document: 'inv-1003', abroad: true,
    lines: [
      { account: '1510', debit: 46_004, currency: 'EUR', amount: 4_000, rate: 11.501 },
      { account: '3113', credit: 46_004 },
    ],
  },
  {
    key: 'inv-1004', date: '2026-08-05', text: 'Faktura 1004', source_type: 'invoice_created', document: 'inv-1004', abroad: true,
    lines: [
      { account: '1510', debit: 20_132.5, currency: 'EUR', amount: 1_750.5, rate: 11.501 },
      { account: '3113', credit: 20_132.5 },
    ],
  },
  {
    key: 'sup-2', date: '2026-08-12', text: 'Leverantörsfaktura S-2', source_type: 'supplier_invoice_registered', document: 'sup-2', abroad: true,
    lines: [
      { account: '4010', debit: 34_503 },
      { account: '2682', debit: 7_245.63 },
      { account: '2681', credit: 7_245.63 },
      { account: '2440', credit: 34_503, currency: 'EUR', amount: 3_000, rate: 11.501 },
    ],
  },
  {
    // In dollars: its euro come from the published rate of the day.
    key: 'inv-1005', date: '2026-08-20', text: 'Faktura 1005', source_type: 'invoice_created', document: 'inv-1005', abroad: true,
    lines: [
      { account: '1510', debit: 20_864.2, currency: 'USD', amount: 2_000, rate: 10.4321 },
      { account: '3114', credit: 20_864.2 },
    ],
  },
  {
    key: 'cre-1001', date: '2026-09-01', text: 'Kreditfaktura K1', source_type: 'credit_note', document: 'cre-1001', abroad: true,
    lines: [
      // As the engine books it: no line in euro, so the rate is the credit note's own.
      { account: '3110', debit: 1_145.23 },
      { account: '2680', debit: 240.5 },
      { account: '1510', credit: 1_385.73 },
    ],
  },
  {
    // Booked and reversed in the same quarter: neither counts.
    key: 'inv-1006', date: '2026-09-05', text: 'Faktura 1006', source_type: 'invoice_created', document: 'inv-1006', abroad: true, storno_on: '2026-09-06',
    lines: [
      { account: '1510', debit: 11_093.28, currency: 'EUR', amount: 968, rate: 11.46 },
      { account: '3110', credit: 9_168 },
      { account: '2680', credit: 1_925.28 },
    ],
  },
  {
    // Typed straight on the accounts, in kronor, with no document.
    key: 'manual', date: '2026-09-10', text: 'Kontantförsäljning lagret Nederländerna', source_type: 'manual', abroad: true,
    lines: [
      { account: '1930', debit: 1_210 },
      { account: '3110', credit: 1_000 },
      { account: '2680', credit: 210 },
    ],
  },
  {
    // The third quarter's own settlement: the figures stand all the same.
    key: 'settle-q3', date: '2026-09-30', text: 'Moms Nederländerna kvartal 3', source_type: 'manual', abroad: true,
    lines: [
      { account: '2680', debit: 24_159.5 },
      { account: '2681', debit: 7_245.63 },
      { account: '2682', credit: 9_753.68 },
      { account: '2683', credit: 21_651.45 },
    ],
  },
  // The Swedish business, which the Dutch verifikat must not move.
  {
    key: 'swe-sale', date: '2026-07-08', text: 'Försäljning i Sverige', source_type: 'manual', abroad: false,
    lines: [
      { account: '1930', debit: 12_500 },
      { account: '3001', credit: 10_000 },
      { account: '2611', credit: 2_500 },
    ],
  },
  {
    key: 'swe-eu', date: '2026-07-08', text: 'Faktura 2001', source_type: 'invoice_created', document: 'swe-eu', abroad: false,
    lines: [
      { account: '1510', debit: 8_000 },
      { account: '3108', credit: 8_000 },
    ],
  },
  {
    key: 'swe-purchase', date: '2026-07-09', text: 'Inköp i Sverige', source_type: 'manual', abroad: false,
    lines: [
      { account: '4010', debit: 4_000 },
      { account: '2641', debit: 1_000 },
      { account: '1930', credit: 5_000 },
    ],
  },
]

/**
 * SEK per euro as the ECB would have published it on the two days the report
 * must translate itself: the dollar invoice and the typed verifikat. Invented,
 * like the rates on the documents.
 */
export const PUBLISHED_SEK_PER_EUR: Record<string, number> = {
  '2026-08-20': 11.4725,
  '2026-09-10': 11.44,
}

/**
 * The third quarter by hand.
 *
 *   21 %: 10 000.00 - 100.00 (credit note) + 1 000.00 kr / 11.44 = 9 987.41
 *         2 100.00 - 21.00 + 210.00 kr / 11.44 = 2 097.36
 *   9 %:  333.33 - 200.00 (the storno of invoice 1000) = 133.33, VAT 30.00 - 18.00
 *   export: 20 864.20 kr / 11.4725 = 1 818.63
 */
export const EXPECTED_Q3 = {
  sales: [
    { kind: 'local', rate: 21, base: 9_987.41, vat: 2_097.36, base_sek: 114_377.77, vat_sek: 24_019.33 },
    { kind: 'local', rate: 9, base: 133.33, vat: 12, base_sek: 1_557.4, vat_sek: 140.17 },
    { kind: 'reverse_charge', rate: null, base: 2_500, vat: 0, base_sek: 28_630.75, vat_sek: 0 },
    { kind: 'eu', rate: null, base: 5_750.5, vat: 0, base_sek: 66_136.5, vat_sek: 0 },
    { kind: 'export', rate: null, base: 1_818.63, vat: 0, base_sek: 20_864.2, vat_sek: 0 },
  ],
  purchases: [
    { kind: 'local_vat', rate: 21, base: 1_000, vat_owed: 0, vat_deductible: 210, base_sek: 11_452.3, vat_owed_sek: 0, vat_deductible_sek: 2_404.98 },
    { kind: 'local_vat', rate: 9, base: 100, vat_owed: 0, vat_deductible: 9, base_sek: 1_145.23, vat_owed_sek: 0, vat_deductible_sek: 103.07 },
    { kind: 'eu_acquisition', rate: 21, base: 3_000, vat_owed: 630, vat_deductible: 630, base_sek: 34_503, vat_owed_sek: 7_245.63, vat_deductible_sek: 7_245.63 },
  ],
  totals: {
    output_vat: 2_739.36, input_vat: 849, vat_to_pay: 1_890.36,
    output_vat_sek: 31_405.13, input_vat_sek: 9_753.68, vat_to_pay_sek: 21_651.45,
  },
  eu_sales: [
    { buyer_vat_number: 'DE123456789', amount: 4_000, amount_sek: 46_004, return_amount: 4_000 },
    { buyer_vat_number: 'SE556677889901', amount: 1_750.5, amount_sek: 20_132.5, return_amount: 1_751 },
  ],
  /** Whole euro, each box rounded before the boxes are added: 2 097 + 12 + 630 = 2 739. */
  return_lines: {
    '1a': { base: 9_987, vat: 2_097 },
    '1b': { base: 133, vat: 12 },
    '1e': { base: 2_500, vat: null },
    '2a': { base: 0, vat: 0 },
    '3a': { base: 1_819, vat: null },
    '3b': { base: 5_751, vat: null },
    '4a': { base: 0, vat: 0 },
    '4b': { base: 3_000, vat: 630 },
    '5a': { base: null, vat: 2_739 },
    '5b': { base: null, vat: 849 },
  } as Record<string, { base: number | null; vat: number | null }>,
  return_total: 1_890,
  /** Moved to the settlement account in the quarter: the second quarter's VAT and the third's. */
  settlements: [
    { key: 'settle-q2', output_vat_sek: -203.4, input_vat_sek: 0, settled_sek: 203.4 },
    { key: 'settle-q3', output_vat_sek: -31_405.13, input_vat_sek: -9_753.68, settled_sek: 21_651.45 },
  ],
  /** Two verifikat had no euro of their own: the dollar invoice and the typed one. */
  translated_vouchers: 2,
  /**
   * The ledger's movement in the quarter against the figures, credit positive
   * for sales and output VAT, debit positive for input VAT.
   */
  tie_out: [
    { accounts: ['3110'], ledger_sek: 114_377.77, figures_sek: 114_377.77, settled_sek: 0 },
    { accounts: ['3111'], ledger_sek: 1_557.4, figures_sek: 1_557.4, settled_sek: 0 },
    { accounts: ['3112'], ledger_sek: 28_630.75, figures_sek: 28_630.75, settled_sek: 0 },
    { accounts: ['3113'], ledger_sek: 66_136.5, figures_sek: 66_136.5, settled_sek: 0 },
    { accounts: ['3114'], ledger_sek: 20_864.2, figures_sek: 20_864.2, settled_sek: 0 },
    { accounts: ['2680'], ledger_sek: -203.4, figures_sek: 24_159.5, settled_sek: -24_362.9 },
    { accounts: ['2681'], ledger_sek: 0, figures_sek: 7_245.63, settled_sek: -7_245.63 },
    { accounts: ['2682'], ledger_sek: 0, figures_sek: 9_753.68, settled_sek: -9_753.68 },
  ],
} as const

/** The second quarter: invoice 1000 alone, reversed only in July. */
export const EXPECTED_Q2 = {
  sales: [{ kind: 'local', rate: 9, base: 200, vat: 18, base_sek: 2_260, vat_sek: 203.4 }],
  totals: { output_vat: 18, input_vat: 0, vat_to_pay: 18, output_vat_sek: 203.4, input_vat_sek: 0, vat_to_pay_sek: 203.4 },
} as const

/** The Swedish return of the quarter, with the Dutch verifikat in the books or without them. */
export const EXPECTED_SWEDISH_Q3 = {
  rutor: { ruta05: 10_000, ruta10: 2_500, ruta35: 8_000, ruta48: 1_000, ruta49: 1_500 },
  periodisk_sammanstallning: [{ country: 'DE', vatNumber: '123456789', goods: 8_000, services: 0, triangulation: 0 }],
} as const
