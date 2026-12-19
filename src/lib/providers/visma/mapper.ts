import type {
  SalesInvoiceDto, SalesInvoiceLineDto, InvoiceStatusCode,
  LegalMonetaryTotalDto, PaymentStatusDto,
  SupplierInvoiceDto, SupplierInvoiceLineDto,
  CustomerDto, SupplierDto,
  JournalDto, AccountingEntryDto,
  AccountingAccountDto, AccountType,
  CompanyInformationDto,
  AmountType, PartyDto,
} from '../dto';
import {
  readNumber,
  resolveVatTriple,
  lineVatFromPercent,
  multiplyIfBothPresent,
} from '../amounts';
import { parseSourceVoucherRef } from '../source-voucher';
import { documentPayment, documentState } from '../document-state';
import { multiplyDivideOre, multiplyOre, roundOre } from '@/lib/money';
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils';
import { vismaDeductionKind, vismaHouseholdDeduction, vismaHouseholdWork } from './housework';

function amount(value: number | undefined | null, currency: string = 'SEK'): AmountType {
  return { value: value ?? 0, currencyCode: currency };
}

/**
 * eAccounting states the VAT total on the invoice header (`TotalVatAmount`)
 * and the ex-VAT amount per row (`AmountNoVat`), alongside the rate as
 * `PercentVat`. None of the three was read: the header net was taken straight
 * from `TotalAmount`, which is the amount INCLUDING VAT, so every migrated
 * Visma invoice recorded its gross as its net and 0 kr of VAT. The row reader
 * asked for `LineTotal` and `VatRatePercent`, neither of which exists in the
 * schema, so every line landed with a 0 amount and the hardcoded 25 % default.
 *
 * A customer invoice's header amounts come in two families: see
 * salesInvoiceAmounts below.
 */
const VISMA_INVOICE_VAT_KEYS = ['TotalVatAmount'] as const;

/**
 * CustomerInvoiceApi states `TotalAmount`, `TotalVatAmount` and
 * `RemainingAmount` "expressed in base currency" and their `*InvoiceCurrency`
 * twins in the invoice currency, the one `CurrencyCode` names and the rows
 * (`AmountNoVat`) are priced in. The DTO reports every amount in
 * `currencyCode` and the importer converts to SEK at the document's own rate,
 * so a foreign invoice read from the base family stored its SEK figures as
 * euros and was converted a second time. A foreign invoice is read from the
 * twins alone, so total, VAT and open balance share one currency; a missing
 * twin stays unknown rather than borrowing a base figure, except a base
 * balance of 0, which is 0 in any currency. Without
 * `TotalAmountInvoiceCurrency` the invoice has no total in its own currency:
 * `total` is undefined, no VAT or net is derived from it, and the importer
 * refuses the invoice (SalesInvoiceDto.totalUnresolved). A SEK invoice, whose
 * base currency is its invoice currency, keeps the base family as before.
 */
function salesInvoiceAmounts(raw: Record<string, unknown>, currency: string): {
  total: number | undefined;
  vat: number | undefined;
  remaining: number | null;
} {
  if (isLedgerCurrency(currency.toUpperCase())) {
    return {
      total: raw['TotalAmount'] as number ?? 0,
      vat: readNumber(raw, VISMA_INVOICE_VAT_KEYS),
      remaining: readRemaining(raw),
    };
  }
  const total = readNumber(raw, ['TotalAmountInvoiceCurrency']);
  const remaining = raw['RemainingAmountInvoiceCurrency'];
  return {
    total,
    vat: total === undefined ? undefined : readNumber(raw, ['TotalVatAmountInvoiceCurrency']),
    remaining: typeof remaining === 'number' ? remaining
      : raw['RemainingAmount'] === 0 ? 0
      : null,
  };
}

// CustomerInvoiceApi.PaymentStatus: 0 = Paid, 1 = Unpaid, 2 = Overdue.
const CUSTOMER_PS_PAID = 0;
const CUSTOMER_PS_OVERDUE = 2;

// SupplierInvoiceApi.PaymentStatus: Unpaid = 3, PartiallyPaidOverDue = 4,
// PartiallyPaid = 5, Paid = 6, OverDue = 7, PaidInBank = 9; the remaining
// values (8, 10-17) are bank-integration in-flight states where the money has
// NOT verifiably left the account, so they must stay open payables.
const SUPPLIER_PS_SETTLED = new Set([6, 9]);
const SUPPLIER_PS_OVERDUE = new Set([4, 7]);
/** The values that say money moved on the invoice, in full or in part. */
const SUPPLIER_PS_PAYMENT = new Set([4, 5, ...SUPPLIER_PS_SETTLED]);

/**
 * RemainingAmount is nullable in the eAccounting schema, and in practice the
 * /supplierinvoices LIST payload omits it entirely: reading a missing value as
 * 0 made every migrated supplier invoice look fully settled (one migration:
 * 290/290 imported as paid). Distinguish "0" from "absent" and let the caller
 * fall back to the PaymentStatus enum / TotalAmount instead.
 */
function readRemaining(raw: Record<string, unknown>): number | null {
  const company = raw['RemainingAmount'];
  if (typeof company === 'number') return company;
  const invoiceCurrency = raw['RemainingAmountInvoiceCurrency'];
  if (typeof invoiceCurrency === 'number') return invoiceCurrency;
  return null;
}

/**
 * The open balance the DTO reports. Two independent signals arrive: the
 * PaymentStatus enum and the remaining amount. With the enum present and
 * saying NOT settled, a present-but-zero RemainingAmount (or its
 * *InvoiceCurrency twin) is a payload artefact, not a settlement: one company
 * (2026-09-10) imported all 53 of its unpaid supplier invoices as
 * paid because that zero was read as the balance. The open balance is then
 * the positive remaining amount when one is stated, otherwise the total;
 * never 0. Without the enum, or when it says settled, the amount keeps its
 * meaning and an ABSENT amount falls back to total/0 as before.
 */
function openBalance(
  ps: number | undefined,
  paid: boolean,
  remaining: number | null,
  total: number,
): number {
  if (ps != null && !paid) return remaining != null && remaining > 0 ? remaining : total;
  return remaining ?? (paid ? 0 : total);
}

/**
 * The part of a credit invoice that is not yet set off or paid back, as a
 * magnitude (SalesInvoiceDto.creditOpenAmount). The size is read and not the
 * sign: eAccounting's own filter for an untouched invoice matches a remaining
 * equal to the total and one equal to minus the total (its API changelog, "New
 * filter"). A remaining that is absent, zero or larger than the credit states
 * nothing that can be repeated, and PaymentStatus Paid settles the credit.
 */
function creditOpenAmount(ps: number | undefined, remaining: number | null, total: number): number | undefined {
  if (ps === CUSTOMER_PS_PAID || remaining === null) return undefined;
  const open = roundOre(Math.abs(remaining));
  return open > 0 && open <= roundOre(Math.abs(total)) ? open : undefined;
}

/**
 * `remaining` and `total` are the figures the invoice's balance is read from
 * (salesInvoiceAmounts), so the status and the balance never disagree on a
 * foreign invoice whose two families do.
 */
function deriveInvoiceStatus(
  raw: Record<string, unknown>,
  remaining: number | null,
  total: number,
): InvoiceStatusCode {
  const ps = raw['PaymentStatus'] as number | undefined;
  if (ps === CUSTOMER_PS_PAID) return 'paid';
  if (ps === CUSTOMER_PS_OVERDUE) return 'overdue';
  if (ps == null && remaining === 0 && total !== 0) return 'paid';
  if (raw['IsBooked'] === true) return 'booked';
  // Never 'draft': /customerinvoices lists issued invoices only, drafts live
  // under /customerinvoicedrafts. A draft fallback imported issued, booked
  // invoices as drafts, and Skicka then booked the sale a second time.
  return 'sent';
}

/**
 * SupplierInvoiceApi carries none of the customer-invoice flags
 * (IsCancelled/IsBooked/IsSent): its lifecycle lives in `Status`
 * (0 = Draft, 1 = Normal, 2 = Deleted) plus the PaymentStatus enum.
 */
function deriveSupplierInvoiceStatus(raw: Record<string, unknown>, paid: boolean): InvoiceStatusCode {
  if (paid) return 'paid';
  const ps = raw['PaymentStatus'] as number | undefined;
  if (ps != null && SUPPLIER_PS_OVERDUE.has(ps)) return 'overdue';
  return 'booked';
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/**
 * Where a record keeps its postal address. A customer (CustomerApi) names it
 * Invoice*, country included; a supplier (SupplierApi) names it plainly. Each
 * record is read under its own names: the customer's country was read as the
 * supplier's CountryCode, and no Visma customer had one (crm#1436).
 */
interface AddressFields {
  street: string;
  additionalStreet: string;
  city: string;
  postalZone: string;
  country: string;
}

const CUSTOMER_ADDRESS: AddressFields = {
  street: 'InvoiceAddress1', additionalStreet: 'InvoiceAddress2', city: 'InvoiceCity',
  postalZone: 'InvoicePostalCode', country: 'InvoiceCountryCode',
};

const SUPPLIER_ADDRESS: AddressFields = {
  street: 'Address1', additionalStreet: 'Address2', city: 'City', postalZone: 'PostalCode', country: 'CountryCode',
};

/** A customer or supplier record as a party; an invoice names only the party's name. */
function buildParty(name: string, orgNumber?: string, record?: { raw: Record<string, unknown>; address: AddressFields }): PartyDto {
  const raw = record?.raw;
  return {
    name,
    identifications: orgNumber ? [{ id: orgNumber, schemeId: 'SE:ORGNR' }] : [],
    postalAddress: record ? {
      streetName: record.raw[record.address.street] as string | undefined,
      additionalStreetName: record.raw[record.address.additionalStreet] as string | undefined,
      cityName: record.raw[record.address.city] as string | undefined,
      postalZone: record.raw[record.address.postalZone] as string | undefined,
      countryCode: nonEmptyString(record.raw[record.address.country]),
    } : undefined,
    legalEntity: orgNumber ? {
      registrationName: name,
      companyId: orgNumber,
      companyIdSchemeId: 'SE:ORGNR',
    } : undefined,
    contact: {
      name: nonEmptyString(raw?.['ContactPersonName']),
      email: raw?.['EmailAddress'] as string | undefined,
      // The landline first, then the mobile: many records carry only one.
      telephone: nonEmptyString(raw?.['Telephone']) ?? nonEmptyString(raw?.['MobilePhone']),
    },
  };
}

/**
 * A customer's terms in days. Only Normal terms (type 0) are a number of days
 * net; CurrentMonth counts from the month's end, and the others are paid on
 * the spot, so they keep the default.
 */
function termsOfPaymentDays(terms: unknown): number | undefined {
  if (!terms || typeof terms !== 'object') return undefined;
  const { TermsOfPaymentTypeId: type, NumberOfDays: days } = terms as Record<string, unknown>;
  return type === 0 && typeof days === 'number' && Number.isInteger(days) && days >= 0 && days <= 365 ? days : undefined;
}

/** The CC addresses a customer's invoice e-mails go to. */
function emailAddresses(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const addresses = value.flatMap((item) => nonEmptyString(item) ?? []);
  return addresses.length > 0 ? addresses : undefined;
}

/**
 * A customer invoice row's unit price excluding VAT. With `IncludesVat` the
 * row's `UnitPrice` is what the customer saw, VAT inside, and stored as the
 * net it made quantity x price come to the row's net plus its VAT. The rate is `PercentVat`, a fraction (0.25) or
 * a percentage (25). Without a rate there is nothing to divide by and the
 * price stays as stated; the importer fits it to the row's net.
 */
function vismaNetUnitPrice(
  unitPrice: number | undefined,
  pricesIncludeVat: boolean,
  taxPercent: number | undefined,
): number | undefined {
  if (unitPrice === undefined || !pricesIncludeVat || taxPercent === undefined || !(taxPercent > 0)) return unitPrice;
  const percent = taxPercent > 1 ? taxPercent : multiplyOre(taxPercent, 100);
  return multiplyDivideOre(unitPrice, 100, 100 + percent);
}

/**
 * A row's discount as a percentage. `DiscountPercentage` is a fraction
 * (0 to 1, four decimals: 0.1 is 10 %), so times 100 it has at most two
 * decimals and multiplyOre states it exactly. A fixed-amount discount
 * (`IsDiscountInFixedAmount`) is not a percentage: the importer reads it off
 * the row's net.
 */
function vismaDiscountPercent(row: Record<string, unknown>): number | undefined {
  if (row['IsDiscountInFixedAmount'] === true) return undefined;
  const fraction = readNumber(row, ['DiscountPercentage']);
  return fraction !== undefined && fraction > 0 && fraction <= 1 ? multiplyOre(fraction, 100) : undefined;
}

export function mapVismaToSalesInvoice(raw: Record<string, unknown>): SalesInvoiceDto {
  const currency = (raw['CurrencyCode'] as string) ?? 'SEK';
  const { total: statedTotal, vat: statedVat, remaining } = salesInvoiceAmounts(raw, currency);
  // No total in the invoice's own currency: reported as 0 and flagged, never
  // as the base-currency total.
  const totalUnresolved = statedTotal === undefined;
  const total = statedTotal ?? 0;
  const ps = raw['PaymentStatus'] as number | undefined;
  const paid = ps != null
    ? ps === CUSTOMER_PS_PAID
    : remaining === 0 && total !== 0;
  // /customerinvoices lists issued invoices only: drafts live under
  // /customerinvoicedrafts (see deriveInvoiceStatus).
  const doc = documentState({
    issued: true,
    cancelled: raw['IsCancelled'] === true,
    creditFlag: raw['IsCreditInvoice'] === true,
    total,
  });
  // A kreditfaktura carries no deduction here: crediting a ROT, RUT or grön
  // teknik invoice is outside what the migrated deduction step handles.
  const isCredit = doc.invoiceTypeCode !== undefined;
  const greenTechnology = !isCredit && vismaDeductionKind(raw) === 'gron_teknik';

  // `IncludesVat`: the row unit prices include VAT (a private customer when
  // the company shows prices so). `AmountNoVat` is ex-VAT either way.
  const pricesIncludeVat = raw['IncludesVat'] === true;

  const rows = (raw['Rows'] as Record<string, unknown>[] | undefined) ?? [];
  const lines: SalesInvoiceLineDto[] = rows.map((row, idx) => {
    const taxPercent = readNumber(row, ['PercentVat']);
    const unitPrice = vismaNetUnitPrice(readNumber(row, ['UnitPrice']), pricesIncludeVat, taxPercent);
    // `AmountNoVat` is the row amount excluding VAT. Fall back to
    // UnitPrice x Quantity only when the schema field is absent, never to 0.
    const lineNet = readNumber(row, ['AmountNoVat'])
      ?? multiplyIfBothPresent(unitPrice, readNumber(row, ['Quantity']));
    const lineVat = lineNet !== undefined ? lineVatFromPercent(lineNet, taxPercent) : undefined;

    return {
      id: String(row['LineNumber'] ?? idx + 1),
      description: row['Text'] as string | undefined,
      quantity: row['Quantity'] as number | undefined,
      unitCode: row['UnitAbbreviation'] as string | undefined,
      unitPrice: unitPrice !== undefined ? amount(unitPrice, currency) : undefined,
      discountPercent: vismaDiscountPercent(row),
      lineExtensionAmount: amount(lineNet ?? 0, currency),
      taxPercent,
      taxAmount: lineVat !== undefined ? amount(lineVat, currency) : undefined,
      accountNumber: row['AccountNumber'] != null ? String(row['AccountNumber']) : undefined,
      articleNumber: row['ArticleNumber'] as string | undefined,
      householdWork: isCredit ? undefined : vismaHouseholdWork(row, greenTechnology),
    };
  });

  const vat = resolveVatTriple({
    gross: total,
    vat: statedVat,
  });

  const legalMonetaryTotal: LegalMonetaryTotalDto = {
    lineExtensionAmount: vat.net !== undefined ? amount(vat.net, currency) : undefined,
    taxInclusiveAmount: amount(total, currency),
    payableAmount: amount(total, currency),
  };

  const paymentStatus: PaymentStatusDto = {
    paid,
    // When the payload omits RemainingAmount the honest open balance for an
    // unpaid invoice is its total, not 0: 0 would read as fully settled.
    balance: amount(openBalance(ps, paid, remaining, total), currency),
    lastPaymentDate: raw['PaymentDate'] as string | undefined,
    source: ps != null ? 'enum' : 'balance',
  };

  const openCredit = isCredit ? creditOpenAmount(ps, remaining, total) : undefined;

  return {
    id: String(raw['Id'] ?? ''),
    invoiceNumber: String(raw['InvoiceNumber'] ?? ''),
    issueDate: (raw['InvoiceDate'] as string) ?? '',
    dueDate: raw['DueDate'] as string | undefined,
    currencyCode: currency,
    status: doc.status ?? deriveInvoiceStatus(raw, remaining, total),
    invoiceTypeCode: doc.invoiceTypeCode,
    supplier: buildParty(''),
    customer: buildParty(
      (raw['InvoiceCustomerName'] ?? '') as string,
      undefined,
    ),
    lines,
    taxTotal: vat.vat !== undefined ? { taxAmount: amount(vat.vat, currency) } : undefined,
    legalMonetaryTotal,
    ...(totalUnresolved ? { totalUnresolved } : {}),
    paymentStatus,
    ...(openCredit !== undefined ? { creditOpenAmount: openCredit } : {}),
    householdDeduction: isCredit ? undefined : vismaHouseholdDeduction(raw),
    // eAccounting names the booking voucher on the invoice itself
    // (`VoucherNumber`, "A329"). Kept only when it parses cleanly.
    sourceVoucher: parseSourceVoucherRef(raw['VoucherNumber']) ?? undefined,
    createdAt: raw['CreatedUtc'] as string | undefined,
    updatedAt: raw['ModifiedUtc'] as string | undefined,
    _raw: raw,
  };
}

export function mapVismaToSupplierInvoice(raw: Record<string, unknown>): SupplierInvoiceDto {
  const currency = (raw['CurrencyCode'] as string) ?? 'SEK';
  const total = raw['TotalAmount'] as number ?? 0;
  const remaining = readRemaining(raw);
  const ps = raw['PaymentStatus'] as number | undefined;
  // The PaymentStatus enum is the reliable signal here: the /supplierinvoices
  // LIST payload omits RemainingAmount, and reading that absence as 0 imported
  // every supplier invoice as fully paid. Fall back to RemainingAmount only
  // when the enum itself is missing.
  const statedPaid = ps != null
    ? SUPPLIER_PS_SETTLED.has(ps)
    : remaining === 0 && total !== 0;
  // 381 for a supplier kreditfaktura: `IsCreditInvoice` is eAccounting's own
  // flag; the negative total is the same backstop every supplier mapper has,
  // for a payload that omits the flag. SupplierInvoiceApi names no credited
  // invoice, so the credit note lands unpaired.
  const doc = documentState({
    issued: raw['Status'] !== 0,
    paymentStated: ps != null && SUPPLIER_PS_PAYMENT.has(ps),
    cancelled: raw['Status'] === 2,
    creditFlag: raw['IsCreditInvoice'] === true,
    total,
  });
  // A partially paid invoice without a RemainingAmount cannot be represented
  // faithfully: report the full total as open (visible and correctable)
  // rather than inventing a split. A PRESENT zero beside an unpaid enum is
  // handled in openBalance.
  const { paid, balance } = documentPayment(doc, total, {
    paid: statedPaid,
    balance: openBalance(ps, statedPaid, remaining, total),
  });

  const rows = (raw['Rows'] as Record<string, unknown>[] | undefined) ?? [];
  const lines: SupplierInvoiceLineDto[] = rows.map((row, idx) => {
    const debit = (row['DebetAmount'] as number) ?? 0;
    const credit = (row['CreditAmount'] as number) ?? 0;
    // Signed, debit positive, the way Fortnox states its rows. `debit ||
    // credit` read every credit row as a debit: the 2440 row, and with it an
    // öresavrundning credit, the utgående moms of a reverse-charge pair or
    // the 2514 of a särskild löneskatt pair, so no row set could add up to
    // its invoice once the importer dropped the payable.
    const rowAmount = roundOre(debit - credit);
    return {
      id: String(row['LineNumber'] ?? idx + 1),
      // The row's own text, else Visma's name for the account. Neither: the
      // row, marked `voucherRow`, is named by its account where the company's
      // chart is at hand (the importer's nameVoucherRows), never stored blank.
      description: nonEmptyString(row['TransactionText']) ?? nonEmptyString(row['AccountName']),
      quantity: row['Quantity'] as number | undefined,
      lineExtensionAmount: amount(rowAmount, currency),
      accountNumber: row['AccountNumber'] != null ? String(row['AccountNumber']) : undefined,
      voucherRow: true,
    };
  });

  // Supplier-invoice `Rows` are accounting rows (debit/credit per account),
  // not invoice lines, so the VAT total cannot be summed off them: one of the
  // rows IS the VAT account. The header field is the only usable source.
  const vat = resolveVatTriple({
    gross: total,
    vat: readNumber(raw, VISMA_INVOICE_VAT_KEYS),
  });

  const legalMonetaryTotal: LegalMonetaryTotalDto = {
    lineExtensionAmount: vat.net !== undefined ? amount(vat.net, currency) : undefined,
    taxInclusiveAmount: amount(total, currency),
    payableAmount: amount(total, currency),
  };

  const paymentStatus: PaymentStatusDto = {
    paid,
    balance: amount(balance, currency),
    lastPaymentDate: raw['PaymentDate'] as string | undefined,
    source: ps != null ? 'enum' : 'balance',
  };

  return {
    id: String(raw['Id'] ?? ''),
    invoiceNumber: String(raw['InvoiceNumber'] ?? ''),
    issueDate: (raw['InvoiceDate'] as string) ?? '',
    dueDate: raw['DueDate'] as string | undefined,
    currencyCode: currency,
    status: doc.status ?? deriveSupplierInvoiceStatus(raw, paid),
    invoiceTypeCode: doc.invoiceTypeCode,
    supplier: buildParty((raw['SupplierName'] ?? '') as string),
    buyer: buildParty(''),
    lines,
    taxTotal: vat.vat !== undefined ? { taxAmount: amount(vat.vat, currency) } : undefined,
    legalMonetaryTotal,
    paymentStatus,
    sourceVoucher: parseSourceVoucherRef(raw['VoucherNumber']) ?? undefined,
    updatedAt: raw['ModifiedUtc'] as string | undefined,
    _raw: raw,
  };
}

export function mapVismaToCustomer(raw: Record<string, unknown>): CustomerDto {
  return {
    id: String(raw['Id'] ?? ''),
    customerNumber: String(raw['CustomerNumber'] ?? ''),
    type: raw['IsPrivatePerson'] === true ? 'private' : 'company',
    party: buildParty(
      (raw['Name'] as string) ?? '',
      raw['CorporateIdentityNumber'] as string | undefined,
      { raw, address: CUSTOMER_ADDRESS },
    ),
    invoiceEmailCcAddresses: emailAddresses(raw['EmailAddresses']),
    active: raw['IsActive'] !== false,
    vatNumber: nonEmptyString(raw['VatNumber']),
    defaultPaymentTermsDays: termsOfPaymentDays(raw['TermsOfPayment']),
    note: raw['Note'] as string | undefined,
    updatedAt: raw['ChangedUtc'] as string | undefined,
    _raw: raw,
  };
}

export function mapVismaToSupplier(raw: Record<string, unknown>): SupplierDto {
  return {
    id: String(raw['Id'] ?? ''),
    supplierNumber: String(raw['SupplierNumber'] ?? ''),
    party: buildParty(
      (raw['Name'] as string) ?? '',
      raw['CorporateIdentityNumber'] as string | undefined,
      { raw, address: SUPPLIER_ADDRESS },
    ),
    active: raw['IsActive'] !== false,
    vatNumber: nonEmptyString(raw['VatNumber']),
    bankAccount: raw['BankAccountNumber'] as string | undefined,
    clearingNumber: nonEmptyString(raw['Clearing']),
    // SupplierApi spells them BankgiroNumber and PlusgiroNumber; BankGiro and
    // PlusGiro were read instead and found nothing (crm#1436).
    bankGiro: nonEmptyString(raw['BankgiroNumber']),
    plusGiro: nonEmptyString(raw['PlusgiroNumber']),
    iban: nonEmptyString(raw['BankIban']),
    bic: nonEmptyString(raw['BankBic']),
    currencyCode: nonEmptyString(raw['CurrencyCode']),
    note: raw['Note'] as string | undefined,
    updatedAt: raw['ModifiedUtc'] as string | undefined,
    _raw: raw,
  };
}

export function mapVismaToAccountingAccount(raw: Record<string, unknown>): AccountingAccountDto {
  const num = Number(raw['Number']);
  let type: AccountType | undefined;
  if (num >= 1000 && num < 2000) type = 'asset';
  else if (num >= 2000 && num < 3000) type = 'liability';
  else if (num >= 3000 && num < 4000) type = 'revenue';
  else if (num >= 4000 && num < 9000) type = 'expense';

  return {
    accountNumber: String(raw['Number'] ?? ''),
    name: (raw['Name'] as string) ?? '',
    type,
    vatCode: raw['VatCodeId'] != null ? String(raw['VatCodeId']) : undefined,
    active: raw['IsActive'] !== false,
    _raw: raw,
  };
}

export function mapVismaToCompanyInformation(raw: Record<string, unknown>): CompanyInformationDto {
  return {
    companyName: (raw['Name'] as string) ?? '',
    organizationNumber: raw['CorporateIdentityNumber'] as string | undefined,
    legalEntity: {
      registrationName: (raw['Name'] as string) ?? '',
      companyId: raw['CorporateIdentityNumber'] as string | undefined,
      companyIdSchemeId: 'SE:ORGNR',
    },
    address: {
      streetName: raw['Address1'] as string | undefined,
      cityName: raw['City'] as string | undefined,
      postalZone: raw['PostalCode'] as string | undefined,
      countryCode: raw['CountryCode'] as string | undefined,
    },
    contact: {
      email: raw['Email'] as string | undefined,
      telephone: raw['Phone'] as string | undefined,
    },
    baseCurrency: raw['CurrencyCode'] as string | undefined,
    _raw: raw,
  };
}

export function mapVismaToJournal(raw: Record<string, unknown>): JournalDto {
  const rows = (raw['Rows'] as Record<string, unknown>[] | undefined) ?? [];
  const entries: AccountingEntryDto[] = rows.map((row) => ({
    accountNumber: String(row['AccountNumber'] ?? ''),
    accountName: row['AccountName'] as string | undefined,
    debit: (row['DebitAmount'] as number) ?? 0,
    credit: (row['CreditAmount'] as number) ?? 0,
    description: row['Description'] as string | undefined,
  }));

  return {
    id: String(raw['Id'] ?? ''),
    journalNumber: String(raw['VoucherNumber'] ?? raw['Number'] ?? ''),
    description: raw['Description'] as string | undefined,
    registrationDate: (raw['VoucherDate'] as string) ?? '',
    entries,
    _raw: raw,
  };
}
