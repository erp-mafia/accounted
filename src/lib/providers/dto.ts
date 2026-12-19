// Canonical DTO types for provider data normalization

// ============================================
// Resource Type
// ============================================

export const ResourceType = {
  SalesInvoices: 'salesinvoices',
  SupplierInvoices: 'supplierinvoices',
  Customers: 'customers',
  Suppliers: 'suppliers',
  Journals: 'journals',
  AccountingAccounts: 'accountingaccounts',
  CompanyInformation: 'companyinformation',
  /**
   * Kreditfakturor kept on a resource of their own by the provider (Bokio's
   * /credit-notes). Their mapper still yields a SalesInvoiceDto with
   * invoiceTypeCode 381, so consumers see one sales register.
   */
  CreditNotes: 'creditnotes',
  AccountingPeriods: 'accountingperiods',
  FinancialDimensions: 'financialdimensions',
  BalanceSheet: 'balancesheet',
  IncomeStatement: 'incomestatement',
  TrialBalances: 'trialbalances',
  Payments: 'payments',
  Attachments: 'attachments',
} as const;

export type ResourceType = (typeof ResourceType)[keyof typeof ResourceType];

// ============================================
// Common
// ============================================

export interface AmountType {
  value: number;
  currencyCode: string;
}

export interface PostalAddress {
  streetName?: string;
  additionalStreetName?: string;
  buildingNumber?: string;
  cityName?: string;
  postalZone?: string;
  countrySubentity?: string;
  countryCode?: string;
}

export interface Contact {
  name?: string;
  telephone?: string;
  email?: string;
  website?: string;
}

export interface PartyIdentification {
  id: string;
  schemeId?: string;
}

export interface PartyLegalEntity {
  registrationName: string;
  companyId?: string;
  companyIdSchemeId?: string;
}

export interface PartyDto {
  name: string;
  identifications: PartyIdentification[];
  postalAddress?: PostalAddress;
  legalEntity?: PartyLegalEntity;
  contact?: Contact;
}

export interface FinancialDimensionRef {
  dimensionId: string;
  dimensionValueId: string;
  name?: string;
}

export interface AllowanceChargeDto {
  chargeIndicator: boolean;
  reason?: string;
  amount: AmountType;
  taxPercent?: number;
}

export interface TaxTotalDto {
  taxAmount: AmountType;
  taxSubtotals?: TaxSubtotalDto[];
}

export interface TaxSubtotalDto {
  taxableAmount: AmountType;
  taxAmount: AmountType;
  taxCategory?: string;
  percent?: number;
}

export interface PaginatedResponse<T> {
  data: T[];
  page: number;
  pageSize: number;
  totalCount: number;
  hasMore: boolean;
}

/**
 * The verifikat that booked the invoice in the SOURCE system, as the provider
 * reports it ("A329"). Optional: only providers that expose it (Visma
 * eAccounting, Fortnox) set it, and only on booked invoices. The migration
 * uses it to link the imported invoice to the SIE-imported registration
 * voucher; see lib/providers/source-voucher.ts for the parsing rules.
 */
export interface SourceVoucherRefDto {
  series: string | null;
  number: number;
  /** Source entry date, when known. Voucher numbers restart each fiscal year. */
  date?: string;
}

/**
 * The invoice a kreditfaktura credits, as the PROVIDER states it: the
 * provider's own id of that invoice and its number as printed. Never an
 * Accounted id. The importer resolves it against the invoices it has
 * imported (this run or an earlier one) and pairs the rows through
 * `invoices.credited_invoice_id` when it can; when it cannot, the number is
 * still written onto the credit note so the pairing stays legible.
 * Set only beside `invoiceTypeCode` 381.
 */
export interface CreditedInvoiceRefDto {
  /** The provider's id of the credited invoice, when it names one. */
  id?: string;
  /** The credited invoice's number as the provider prints it. */
  invoiceNumber?: string;
}

/** UNCL1001 document type of a kreditfaktura: the value `invoiceTypeCode` is read for. */
export const CREDIT_NOTE_TYPE_CODE = '381';

// ============================================
// Sales Invoice
// ============================================

export type InvoiceStatusCode = 'draft' | 'sent' | 'booked' | 'paid' | 'overdue' | 'cancelled' | 'credited';

/** The number a provider states for a document, trimmed; '' when it states none. */
export function statedDocumentNumber(value: unknown): string {
  return value == null ? '' : String(value).trim();
}

/**
 * The invoice number of a provider's sales document, the one rule every
 * sales mapper that keeps a record id beside the number shares (Bokio,
 * Briox, WINT).
 *
 * A provider numbers a document when it is issued, so a draft may have none
 * (Bokio: "generated at the time of publishing"; WINT: `SerialNumber` is
 * nullable). The provider's record id is not an invoice number: substituting
 * it put a UUID in "Fakturanummer" on every unnumbered Bokio draft
 * (crm#1084), and a Briox or WINT id is an integer that reads as a number in
 * the company's own series, which must stay one unbroken löpnummer run
 * (ML 2023:200 17 kap. 24 § p. 2). Empty becomes NULL at the insert, which
 * invoices_sent_requires_number allows for draft and cancelled; the record
 * id stays on the DTO's `id`.
 *
 * Every other status requires a number, so an issued document that arrives
 * without one keeps the record id: refused at the insert, it would not be
 * imported at all.
 */
export function salesDocumentNumber(stated: unknown, recordId: unknown, status: InvoiceStatusCode): string {
  const number = statedDocumentNumber(stated);
  if (number) return number;
  if (status === 'draft' || status === 'cancelled') return '';
  return recordId == null ? '' : String(recordId);
}

export interface LegalMonetaryTotalDto {
  /**
   * Sum of the line amounts, excluding VAT.
   *
   * Optional because several providers omit it from their list payloads
   * (Fortnox `Net`, Briox `net_amount`) and one never exposes it at all.
   * Absent means "the net was not established", NOT "the net equals the
   * gross": mappers must leave it undefined rather than fall back to
   * `payableAmount`, which silently turns every such invoice into a 0 kr VAT
   * record that still balances and so goes unnoticed.
   */
  lineExtensionAmount?: AmountType;
  taxExclusiveAmount?: AmountType;
  taxInclusiveAmount?: AmountType;
  allowanceTotalAmount?: AmountType;
  chargeTotalAmount?: AmountType;
  payableRoundingAmount?: AmountType;
  payableAmount: AmountType;
}

export interface PaymentStatusDto {
  paid: boolean;
  balance: AmountType;
  lastPaymentDate?: string;
  /**
   * Where `paid` came from. 'enum': the provider's explicit payment-status
   * enum (Visma PaymentStatus), which is authoritative: a zero balance beside
   * paid = false is a payload artefact, not a settlement, and consumers must
   * not let it override the flag. Absent or 'balance': `paid` was derived
   * from the balance itself, so a non-positive balance keeps its
   * drift-tolerant meaning (a residual öre resolves to paid).
   */
  source?: 'enum' | 'balance';
}

/**
 * A household deduction (ROT, RUT or grön teknik) the source invoice
 * carries under fakturamodellen: the buyer was invoiced the total minus
 * `amount`, and `amount` is the company's claim on Skatteverket.
 *
 * The importer does not write it: Visma books the whole invoice on 1510, so
 * moving the deduction onto 1513 needs its own voucher. The post-migration
 * deduction step reads it from the provider's invoice detail
 * (lib/invoices/migrated-deduction-plan.ts).
 */
export interface HouseholdDeductionDto {
  kind: 'rot' | 'rut' | 'gron_teknik';
  /** The deduction on the invoice, in invoice currency. */
  amount: number;
  /** The buyers the deduction is split between, as the provider states them. */
  buyers: Array<{ personnummer?: string; amount?: number }>;
  /** Fastighetsbeteckning, or lägenhetsnummer plus the förening's orgnr. */
  property?: { designation?: string; brfOrgNumber?: string; type?: 'property' | 'apartment' };
  /**
   * Where the claim stands at Skatteverket according to the provider:
   * 'open' not yet requested, 'requested' sent to Skatteverket from the
   * provider, 'rejected' refused there. Absent when the provider says nothing.
   */
  providerState?: 'open' | 'requested' | 'rejected';
}

/**
 * The deduction data of one work row. `workType` is Skatteverket's
 * arbetstypskod (lib/bookkeeping/rot-rut-rules.ts), or null when the provider's
 * type has no element in the begäran schema; `providerWorkType` keeps the
 * provider's own code for the review list.
 */
export interface HouseholdWorkDto {
  workType: string | null;
  providerWorkType: string;
  hours?: number;
  materialCost?: number;
}

export interface SalesInvoiceLineDto {
  id: string;
  /**
   * The row kind, when the provider states it (Bokio itemType). Absent: the
   * importer infers a text row from a row with no quantity and no amount.
   */
  lineType?: 'product' | 'text';
  description?: string;
  quantity?: number;
  /**
   * The unit as the provider states it. Absent means the source said
   * nothing (the importer's default applies); an empty string is a stated
   * "no unit" and is kept empty.
   */
  unitCode?: string;
  unitPrice?: AmountType;
  /**
   * The row discount in percent (20 for 20 %), when the provider states it
   * as a percentage. A discount stated as an amount is left out: the importer
   * reads it off the row's own net (fitLineToNet).
   */
  discountPercent?: number;
  lineExtensionAmount: AmountType;
  taxPercent?: number;
  taxAmount?: AmountType;
  accountNumber?: string;
  /**
   * Set on a row the mapper built from the invoice's own booked voucher, one
   * per account, because the provider's invoice carries no rows of the
   * document (Björn Lundén), and on a supplier invoice row the provider sends
   * as a leg of that voucher (Fortnox, Visma). Such a row is its account: one the provider sent
   * no text for is named by `accountNumber` before it is stored, and is never
   * stored blank (extensions/general/arcim-migration/lib/voucher-row-names.ts).
   * A row the provider sent as a row of its own keeps its description, an
   * empty one included.
   */
  voucherRow?: true;
  itemName?: string;
  articleNumber?: string;
  financialDimensions?: FinancialDimensionRef[];
  /** Set on the rows the provider marks as deduction work. */
  householdWork?: HouseholdWorkDto;
}

export interface SalesInvoiceDto {
  id: string;
  invoiceNumber: string;
  issueDate: string;
  dueDate?: string;
  deliveryDate?: string;
  /**
   * UNCL1001 document type: '381' marks a kreditfaktura. Every provider
   * mapper MUST set it for a credit note (see documentState); it is
   * the one signal the importer reads
   * (extensions/general/arcim-migration/lib/entity-mapper.ts), and a mapper
   * that leaves it unset lands the credit note as an ordinary invoice.
   * Enforced for every registered sales mapper by
   * lib/providers/__tests__/credit-note-contract.test.ts.
   *
   * Amounts keep the sign the provider states them with (Fortnox and Visma
   * negative, Bokio magnitudes): the importer resolves the convention once.
   */
  invoiceTypeCode?: string;
  /** The invoice this credit note credits, when the provider names it. */
  creditedInvoiceRef?: CreditedInvoiceRefDto;
  currencyCode: string;
  status: InvoiceStatusCode;
  supplier: PartyDto;
  customer: PartyDto;
  lines: SalesInvoiceLineDto[];
  allowanceCharges?: AllowanceChargeDto[];
  taxTotal?: TaxTotalDto;
  legalMonetaryTotal: LegalMonetaryTotalDto;
  /**
   * True when the provider stated no total in the invoice's own currency
   * (`currencyCode`): a foreign Visma invoice without
   * `TotalAmountInvoiceCurrency`. `payableAmount` is then 0, not the
   * invoice's total, and the net and VAT are left unknown. The importer
   * refuses such an invoice (MIGRATION_CURRENCY_TOTAL_MISSING) rather than
   * store a base-currency total under the foreign code or guess one.
   */
  totalUnresolved?: boolean;
  paymentStatus: PaymentStatusDto;
  /**
   * On a credit note: what the source says is not yet set off or paid back,
   * as a magnitude in `currencyCode`. Set only by a mapper whose provider
   * states it (Visma's RemainingAmount). The importer writes it into the
   * credit note's note and nowhere else: the row still lands settled, because
   * the books the credit note came with already hold that amount.
   */
  creditOpenAmount?: number;
  householdDeduction?: HouseholdDeductionDto;
  paymentTerms?: string;
  note?: string;
  buyerReference?: string;
  orderReference?: string;
  financialDimensions?: FinancialDimensionRef[];
  sourceVoucher?: SourceVoucherRefDto;
  createdAt?: string;
  updatedAt?: string;
  _raw?: Record<string, unknown>;
}

// ============================================
// Supplier Invoice
// ============================================

export interface SupplierInvoiceLineDto {
  id: string;
  description?: string;
  quantity?: number;
  unitCode?: string;
  unitPrice?: AmountType;
  lineExtensionAmount: AmountType;
  taxPercent?: number;
  taxAmount?: AmountType;
  accountNumber?: string;
  /** A row built from the invoice's own booked voucher: see SalesInvoiceLineDto.voucherRow. */
  voucherRow?: true;
  itemName?: string;
  articleNumber?: string;
  financialDimensions?: FinancialDimensionRef[];
}

export interface SupplierInvoiceDto {
  id: string;
  invoiceNumber: string;
  issueDate: string;
  dueDate?: string;
  deliveryDate?: string;
  /**
   * UNCL1001 document type: '381' marks a supplier kreditfaktura. Every
   * supplier mapper MUST set it through documentState; it is the one
   * signal the importer reads, and a mapper that leaves it unset lands the
   * credit note as an ordinary payable with a negative total (#2838).
   * Enforced for every registered supplier mapper by
   * lib/providers/__tests__/credit-note-contract.test.ts.
   *
   * Amounts keep the sign the provider states them with: the importer
   * resolves the convention once, to the magnitudes beside
   * `is_credit_note` that an in-app supplier credit note carries.
   */
  invoiceTypeCode?: string;
  /** The supplier invoice this credit note credits, when the provider names it. */
  creditedInvoiceRef?: CreditedInvoiceRefDto;
  currencyCode: string;
  status: InvoiceStatusCode;
  supplier: PartyDto;
  buyer: PartyDto;
  lines: SupplierInvoiceLineDto[];
  allowanceCharges?: AllowanceChargeDto[];
  taxTotal?: TaxTotalDto;
  legalMonetaryTotal: LegalMonetaryTotalDto;
  paymentStatus: PaymentStatusDto;
  paymentTerms?: string;
  note?: string;
  ocrNumber?: string;
  financialDimensions?: FinancialDimensionRef[];
  sourceVoucher?: SourceVoucherRefDto;
  supplierEvidence?: SupplierInvoiceEvidenceDto;
  createdAt?: string;
  updatedAt?: string;
  _raw?: Record<string, unknown>;
}

/** Observations are separate from invoice facts. Unknown VAT is never zero VAT. */
export interface SupplierInvoiceEvidenceDto {
  version: 1;
  sourceEntryId?: string;
  entryDate?: string;
  voucherKind: 'registration' | 'cash_purchase' | 'settlement' | 'unsupported';
  vatSource: 'invoice_lines' | 'voucher' | 'unresolved';
  vatReason: string;
  bookedVat?: number;
  itemsComplete: boolean;
}

// ============================================
// Customer
// ============================================

export type CustomerType = 'company' | 'private';

export interface CustomerDto {
  id: string;
  customerNumber: string;
  type?: CustomerType;
  party: PartyDto;
  invoiceEmailCcAddresses?: string[];
  invoiceEmailBccAddresses?: string[];
  deliveryAddresses?: PostalAddress[];
  financialDimensions?: FinancialDimensionRef[];
  active: boolean;
  vatNumber?: string;
  defaultPaymentTermsDays?: number;
  note?: string;
  createdAt?: string;
  updatedAt?: string;
  _raw?: Record<string, unknown>;
}

// ============================================
// Supplier
// ============================================

export interface SupplierDto {
  id: string;
  supplierNumber: string;
  party: PartyDto;
  deliveryAddresses?: PostalAddress[];
  financialDimensions?: FinancialDimensionRef[];
  active: boolean;
  vatNumber?: string;
  /** The account number; with the clearing number in front when the provider keeps them together. */
  bankAccount?: string;
  /** The clearing number, where the provider names it apart from the account. */
  clearingNumber?: string;
  bankGiro?: string;
  plusGiro?: string;
  iban?: string;
  bic?: string;
  /** The currency the supplier bills in (ISO 4217). */
  currencyCode?: string;
  /**
   * The account the provider proposes for the supplier's invoices (Fortnox's
   * PreDefinedAccount), as the provider states it. Not vetted against any
   * chart here: the migration keeps it only when the company's chart holds it.
   */
  defaultExpenseAccount?: string;
  defaultPaymentTermsDays?: number;
  note?: string;
  createdAt?: string;
  updatedAt?: string;
  _raw?: Record<string, unknown>;
}

// ============================================
// Journal
// ============================================

export interface AccountingEntryDto {
  accountNumber: string;
  accountName?: string;
  debit: number;
  credit: number;
  transactionDate?: string;
  description?: string;
  financialDimensions?: FinancialDimensionRef[];
}

export interface AccountingSeriesDto {
  id: string;
  description?: string;
}

export interface JournalDto {
  id: string;
  journalNumber: string;
  series?: AccountingSeriesDto;
  description?: string;
  registrationDate: string;
  fiscalYear?: number;
  entries: AccountingEntryDto[];
  totalDebit?: AmountType;
  totalCredit?: AmountType;
  createdAt?: string;
  updatedAt?: string;
  _raw?: Record<string, unknown>;
}

// ============================================
// Accounting Account
// ============================================

export type AccountType = 'asset' | 'liability' | 'equity' | 'revenue' | 'expense' | 'other';

export interface AccountingAccountDto {
  accountNumber: string;
  name: string;
  description?: string;
  type?: AccountType;
  vatCode?: string;
  active: boolean;
  balanceBroughtForward?: number;
  balanceCarriedForward?: number;
  sruCode?: string;
  createdAt?: string;
  updatedAt?: string;
  _raw?: Record<string, unknown>;
}

// ============================================
// Company Information
// ============================================

export interface CompanyInformationDto {
  companyName: string;
  organizationNumber?: string;
  legalEntity?: PartyLegalEntity;
  address?: PostalAddress;
  contact?: Contact;
  vatNumber?: string;
  fiscalYearStart?: string;
  baseCurrency?: string;
  _raw?: Record<string, unknown>;
}
