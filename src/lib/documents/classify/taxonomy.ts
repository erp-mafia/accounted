/**
 * Taxonomy v1. Flat at the top and
 * finance-native. `other` is a first-class outcome: it carries a free-text
 * suggested type so new classes are mined from what actually arrives.
 * Labels live in messages/{sv,en}.json under `arkiv.types`.
 */
export const DOC_TYPES = [
  'supplier_invoice',
  'receipt',
  'credit_note',
  'customer_invoice',
  'bank_statement',
  'tax_account_statement',
  'payslip',
  'agreement.lease',
  'agreement.loan',
  'agreement.rental',
  'agreement.insurance',
  'agreement.employment',
  'agreement.shareholder',
  'agreement.investment',
  'agreement.customer',
  'agreement.subscription',
  'agreement.other',
  'registration.bolagsverket',
  'filing.bolagsverket',
  'decision.skatteverket',
  'minutes.board',
  'minutes.agm',
  'share_register',
  'share_subscription_list',
  'annual_report',
  'other',
] as const

export type DocType = (typeof DOC_TYPES)[number]

/**
 * The types Underlag books from: a person's type of one of these queues the
 * document there (invoice-inbox route-from-arkiv.ts); any other type files it
 * on its shelf in Dokument.
 */
export const UNDERLAG_DOC_TYPES: readonly DocType[] = ['receipt', 'supplier_invoice', 'credit_note']

/**
 * The company's own corporate records: the Bolagshandlingar shelf in
 * Dokument, and the corporate group of the archive map and graph.
 */
export const CORPORATE_DOC_TYPES: readonly DocType[] = [
  'minutes.board',
  'minutes.agm',
  'share_register',
  'share_subscription_list',
  'annual_report',
]

export function isDocType(value: unknown): value is DocType {
  return typeof value === 'string' && (DOC_TYPES as readonly string[]).includes(value)
}

/** One paragraph per class, written the way the classifier reads it. */
export const DOC_TYPE_DESCRIPTIONS: Record<DocType, string> = {
  supplier_invoice: 'An invoice addressed TO the company, which the company must pay: another party is the issuer (its name, organisationsnummer and bankgiro/plusgiro are the sender\'s), the company is the recipient (Fakturamottagare, Kund, Er referens, the address block). A Swedish invoice is often headed "Faktura" or "Kundfaktura": that word names the issuer\'s customer, which is this company, so it is still a supplier_invoice. Includes payment notices and reminders for such invoices, and recurring invoices for a subscription, a lease, rent or an insurance premium. Not a self-billing invoice that names the company as the seller: that is a customer_invoice. Also a self-billing invoice that names the company as the buyer, even when the company\'s own name heads it: the company issued it in its supplier\'s name, and the company pays.',
  receipt: 'A receipt for a purchase already paid: merchant, date, total, VAT; often a photo of a paper receipt.',
  credit_note: 'A credit note (kreditnota, kreditfaktura, credit note) that reduces an earlier invoice, from any supplier in any language.',
  customer_invoice: 'An invoice ISSUED BY the company to its own customer: the company\'s name and organisationsnummer stand as the issuer and its bankgiro/plusgiro is where the money goes; the recipient is somebody else. Never chosen because the document is headed "Kundfaktura" or because the company is named as the customer on it: that is a supplier_invoice. Also a self-billing invoice, marked so in its title or on its face ("Self billing invoice", "Självfaktura", "Självfakturering", "issued by the buyer", "utfärdad av köparen"), that names the company as the seller apart from the buyer who issued it: the buyer issued it in the company\'s name, and the money comes to the company. Never a self-billing invoice that names the company as the buyer: that is a supplier_invoice. A mention of self-billing in terms or a payout clause does not make a document self-billing.',
  bank_statement: 'A statement from a bank listing transactions on an account over a period.',
  tax_account_statement: 'A skattekonto statement from Skatteverket listing tax account transactions.',
  payslip: 'A payslip (lönebesked, lönespecifikation) for one employee and one pay period: gross salary, tax deducted, net pay, often benefits, vacation days and year-to-date totals. Not an employment contract, and not a payroll summary or an arbetsgivardeklaration to Skatteverket.',
  'agreement.lease': 'A leasing contract for equipment or a vehicle: lessor, object, monthly fee, term, residual value.',
  'agreement.loan': 'A loan, credit or convertible loan agreement or promissory note (skuldebrev): lender, principal, interest, repayment, security. A payment notice (avi), interest statement or account statement for a loan is not the agreement: classify it as other.',
  'agreement.rental': 'A rental contract for premises (hyresavtal lokal): landlord, rent, term, notice period, indexation.',
  'agreement.insurance': 'An insurance policy or letter (försäkringsbrev): insurer, cover, premium, period.',
  'agreement.employment': 'An employment contract: employee, salary, start date, terms. A payslip (lönebesked, lönespecifikation) for a pay period is not the agreement, even when it names the employee and the salary: classify it as payslip.',
  'agreement.shareholder': 'A shareholders agreement or an adherence agreement to one.',
  'agreement.investment': 'An investment or subscription agreement for a share issue, or an adherence agreement to one.',
  'agreement.customer': 'A contract where the company is the seller: the other party buys the company\'s goods or services. A programme, service or membership the company itself pays for is agreement.subscription or agreement.other.',
  'agreement.subscription': 'Subscription or service terms the company is bound by (software, memberships, programmes with fees): an order form, terms of service or a signed subscription contract. An invoice or receipt for a subscription period is not the agreement: classify it as supplier_invoice or receipt.',
  'agreement.other': 'Any other signed or to-be-signed agreement binding the company.',
  'registration.bolagsverket': 'A registreringsbevis or an extract issued by Bolagsverket describing the company.',
  'filing.bolagsverket': 'A form, application or notification the company sends to Bolagsverket (anmälan, ändringsanmälan).',
  'decision.skatteverket': 'A decision, registration letter or extract from Skatteverket (F-skatt, moms, arbetsgivare, register extracts) with nothing to pay on it. A bill to pay from an authority is a supplier_invoice.',
  'minutes.board': 'Board minutes (styrelseprotokoll).',
  'minutes.agm': 'General meeting minutes (bolagsstämmoprotokoll, extra bolagsstämma).',
  share_register: 'The company\'s share register (aktiebok), or an extract of it (utdrag ur aktieboken): its shareholders with their share numbers, number of shares and the changes over time. Not a receipt or an invoice, whatever figures it shows. A subscription list for a new issue is share_subscription_list.',
  share_subscription_list: 'A subscription list (teckningslista) for shares or warrants.',
  annual_report: 'An annual report (årsredovisning) or financial statements for a fiscal year.',
  other: 'Anything else. Give a short suggested_type.',
}
