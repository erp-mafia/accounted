import type {
  SalesInvoiceDto, SalesInvoiceLineDto, InvoiceStatusCode,
  LegalMonetaryTotalDto, PaymentStatusDto,
  SupplierInvoiceDto,
  CustomerDto,
  SupplierDto,
  JournalDto, AccountingEntryDto,
  AccountingAccountDto, AccountType,
  CompanyInformationDto,
  AmountType, PartyDto,
} from '../dto';
import { documentPayment, documentState, type DocumentState } from '../document-state';
import { lineVatFromPercent, readNumber, resolveVatTriple } from '../amounts';
import { equalOre, isZeroOre, ORE_ROUNDING_ACCOUNT, ORE_TOLERANCE, roundOre, sumOre } from '@/lib/money';
import { oreSettlementResidual } from '@/lib/bookkeeping/ore-rounding';
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils';
import { isClearingAccount } from '@/lib/bookkeeping/invoice-clearing';
import { isRevenueAccount } from '@/lib/bookkeeping/bas-data/result-accounts';
import { bookingVatRole, type BookingVatRole } from '@/lib/vat/moms-box-mapping';

/**
 * BL's invoice list carries only gross amounts (`amountInLocalCurrency`) and
 * no line items. Those grosses used to be reported as `lineExtensionAmount`,
 * i.e. as the amount EXCLUDING VAT, so the migration derived 0 kr of VAT for
 * every BL invoice while still labelling it 25 % moms.
 *
 * BL's list payload is not documented to carry a VAT total; the candidates
 * below cover the spellings its endpoints use elsewhere. When none matches,
 * the VAT is read off the invoice's booked voucher (bookedSales), and failing
 * that it stays unknown and the migration reports it, instead of the mapper
 * asserting zero.
 */
const BL_VAT_KEYS = [
  'vatAmountInLocalCurrency',
  'vatAmount',
  'vat',
  'totalVat',
] as const;

function amount(value: number | undefined | null, currency: string = 'SEK'): AmountType {
  return { value: value ?? 0, currencyCode: currency };
}

/**
 * BL's `status`. Sandbox-verified: an ARRAY of numeric codes. Documented for
 * customer invoices (supplier invoices observed to follow the same scheme):
 * 0 Unpaid, 1 Overdue, 2 Fully paid, 3 Partially paid, 4 Overpaid,
 * 5 Deleted, 6 Customer loss, 7 Marked for collection, 8 Sent for collection.
 * Codes ≥40 are ROT/RUT, factoring ("Invoier") and e-invoice transport noise:
 * ignored here. A plain string is handled defensively, should BL ever send one.
 */
function statusCodes(raw: Record<string, unknown>): number[] {
  return Array.isArray(raw['status'])
    ? (raw['status'] as unknown[]).map(Number).filter(Number.isFinite)
    : [];
}

function statusText(raw: Record<string, unknown>): string | undefined {
  return typeof raw['status'] === 'string' ? raw['status'].toLowerCase() : undefined;
}

/**
 * What a BL document is. A deleted (makulerad) or written-off (kundförlust)
 * invoice is voided, and a `preliminary` one was never issued. The
 * sandbox-verified field list carries no credit flag; a credit invoice arrives
 * with a negative amount (9 sales and 3 supplier rows in production were
 * imported as paid invoices, #2789, #2838), so the amount is the signal.
 */
function blDocumentState(raw: Record<string, unknown>, total: number): DocumentState {
  const codes = statusCodes(raw);
  return documentState({
    issued: raw['preliminary'] !== true,
    paymentStated: isBLPaid(raw) || codes.includes(3),
    cancelled: codes.includes(5) || codes.includes(6) || statusText(raw) === 'cancelled',
    creditFlag: false,
    total,
  });
}

/** The `paid` flag or a status code saying so, the one reading of BL's two signals. */
function isBLPaid(raw: Record<string, unknown>): boolean {
  const codes = statusCodes(raw);
  return raw['paid'] === true || codes.includes(2) || codes.includes(4);
}

/** The lifecycle of an issued, ordinary BL invoice; the codes refine what the flags can't express. */
function deriveBLInvoiceStatus(raw: Record<string, unknown>, paid: boolean): InvoiceStatusCode {
  if (paid) return 'paid';
  const codes = statusCodes(raw);
  if (codes.includes(1) || codes.includes(7) || codes.includes(8)) return 'overdue';
  const status = statusText(raw);
  if (status === 'credited') return 'credited';
  if (status === 'sent') return 'sent';
  return 'booked';
}

/** The momssats of an utgående moms leg on a sale; any other VAT account has none. */
const SALE_VAT_RATE: Partial<Record<BookingVatRole, number>> = { standard_25: 25, reduced_12: 12, reduced_6: 6 };

const ONE_ORE = 0.01;

/**
 * A customer invoice's rows and VAT, read off its own booked voucher.
 *
 * BL's customer invoice carries no article rows (those are on the order it was
 * made from, when there is one). Its published schema (Customer invoice, GET
 * /customerinvoice/{invoiceNumber}) carries the header and `ledgerEntries`,
 * the rows of the invoice's verifikat, signed debit positive as on a journal
 * entry (mapBLToJournal). This mapper used to state no rows for the detail
 * form as for the list, so the completion pass read every BL invoice as one
 * the provider holds no rows for (provider_empty) and gave it up.
 *
 * Only a plain sale is read: every entry has an account and an amount and is
 * a leg of one of four kinds, the kundfordran (isClearingAccount), utgående
 * moms on a sale (bookingVatRole: 25, 12 or 6 %), the öresavrundning, or a
 * revenue account (class 3); the entries balance; and the kundfordran legs
 * come to the invoice's total. Anything else (the payment, a periodisering, a
 * stock or excise leg, part of a voucher) means the ledger holds more than the
 * sale, and nothing is read. So is a sale with no utgående moms: the voucher
 * says it carried none, not whether it was momsfri, an EU sale or an export,
 * and that treatment is what a later kreditfaktura copies.
 *
 * The utgående moms legs are the VAT. The öresavrundning is in the total only,
 * as a Fortnox invoice's rows leave it out. Each revenue account is a row, its
 * net the credit over all its legs (a leg reversed and booked again counts
 * once; a debited account, such as a rabatt, is a negative row), named by the
 * account, else by its legs' text.
 *
 * A row's VAT is not on the voucher, only each rate's sum. The rows take the
 * rate of the utgående moms legs and are kept when it gives each row its share
 * of the VAT the voucher booked, to the öre per row. Rows under two rates, or a
 * momsfri row beside taxed ones, cannot be told apart, and rows that contradict
 * their header are worse than none: the import refuses them
 * (MIGRATION_ROWS_MISMATCH) and the completion pass leaves them alone. Such an
 * invoice keeps its VAT and gets no rows.
 *
 * Kronor only: the entries' `amount` is the ledger's, so a foreign invoice
 * gets nothing from it.
 */
function bookedSales(
  raw: Record<string, unknown>,
  total: number,
  currency: string,
): { lines: SalesInvoiceLineDto[]; vat: number } | null {
  if (!isLedgerCurrency(String(currency).toUpperCase())) return null;
  const entries: unknown[] = Array.isArray(raw['ledgerEntries']) ? raw['ledgerEntries'] : [];
  const legs = entries.map((entry) => {
    const leg = (entry ?? {}) as Record<string, unknown>;
    const account = String(leg['accountId'] ?? '').trim();
    const kind = isClearingAccount(account) ? 'receivable'
      : SALE_VAT_RATE[bookingVatRole(account)] !== undefined ? 'vat'
      : account === ORE_ROUNDING_ACCOUNT ? 'rounding'
      : isRevenueAccount(account) ? 'revenue'
      : null;
    return {
      account,
      kind,
      amount: typeof leg['amount'] === 'number' && Number.isFinite(leg['amount']) ? leg['amount'] : null,
      name: String(leg['accountName'] ?? '').trim() || String(leg['text'] ?? '').trim(),
    };
  });
  if (legs.length === 0 || legs.some((leg) => leg.kind === null || leg.amount === null)) return null;
  const sumOf = (kind?: string) =>
    sumOre(legs.filter((leg) => kind === undefined || leg.kind === kind).map((leg) => leg.amount as number));
  if (!isZeroOre(sumOf()) || !equalOre(sumOf('receivable'), total)) return null;
  const vatLegs = legs.filter((leg) => leg.kind === 'vat');

  // The VAT is the credit on the VAT legs. Legs that net to nothing are a sale
  // with no utgående moms, read no more than one without the legs.
  const vat = sumOre(vatLegs.map((leg) => -(leg.amount as number)));
  if (isZeroOre(vat)) return null;
  const rates = new Set(vatLegs.map((leg) => SALE_VAT_RATE[bookingVatRole(leg.account)]));
  const rate = rates.size === 1 ? [...rates][0] : undefined;
  const revenue = new Map<string, { net: number; name: string }>();
  for (const leg of legs.filter((l) => l.kind === 'revenue')) {
    const row = revenue.get(leg.account) ?? { net: 0, name: leg.name };
    revenue.set(leg.account, { net: row.net - (leg.amount as number), name: row.name || leg.name });
  }
  const lines: SalesInvoiceLineDto[] = [...revenue.entries()]
    .map(([account, row]) => ({ account, net: roundOre(row.net), name: row.name }))
    .filter((row) => !isZeroOre(row.net))
    .map((row, idx) => ({
      id: String(idx + 1),
      description: row.name || undefined,
      lineExtensionAmount: amount(row.net, currency),
      taxPercent: rate,
      accountNumber: row.account,
    }));
  const rowsVat = rate === undefined ? null
    : sumOre(lines.map((line) => lineVatFromPercent(line.lineExtensionAmount.value, rate) ?? 0));
  // Within the öre per row, and never a krona or more (oreSettlementResidual):
  // the import and the completion pass refuse rows further off their header.
  const rowsHoldTheVat = rowsVat !== null && Math.abs(rowsVat - vat) <= ONE_ORE * lines.length + ORE_TOLERANCE
    && (equalOre(rowsVat, vat) || oreSettlementResidual(rowsVat, vat) !== 0);
  // The 3740 legs are the gap between the total and its rows plus VAT: an
  // öresavrundning only when under a krona (oreSettlementResidual).
  const rounding = sumOf('rounding');
  const roundingOnly = rounding === 0 || oreSettlementResidual(rounding, 0) !== 0;
  return { lines: rowsHoldTheVat && roundingOnly ? lines : [], vat };
}

/**
 * Map BL Customer Invoice to SalesInvoiceDto.
 *
 * BL fields: entityId, invoiceNumber, invoiceDate, dueDate, currency,
 * customerId, customerName, amount, amountInLocalCurrency,
 * amountPaidInLocalCurrency, paid, preliminary, status, and on the detail
 * form ledgerEntries (bookedSales)
 */
export function mapBLToSalesInvoice(raw: Record<string, unknown>): SalesInvoiceDto {
  const currency = (raw['currency'] as string) ?? 'SEK';
  const totalAmount = (raw['amountInLocalCurrency'] as number) ?? (raw['amount'] as number) ?? 0;
  const paidAmount = (raw['amountPaidInLocalCurrency'] as number) ?? 0;
  // A payload that states its VAT outright is read as before; the voucher only
  // when it does not, so the header and the rows never take two VAT figures.
  const statedVat = readNumber(raw, BL_VAT_KEYS);
  const booked = statedVat === undefined ? bookedSales(raw, totalAmount, currency) : null;
  const doc = blDocumentState(raw, totalAmount);
  const statedPaid = isBLPaid(raw);
  const { paid, balance } = documentPayment(doc, totalAmount, {
    paid: statedPaid,
    balance: statedPaid ? 0 : totalAmount - paidAmount,
  });

  const customer: PartyDto = {
    name: (raw['customerName'] as string) ?? '',
    identifications: raw['customerId'] ? [{ id: String(raw['customerId']), schemeId: 'BL:CUSTOMER_ID' }] : [],
  };

  const vat = resolveVatTriple({
    gross: totalAmount,
    vat: statedVat ?? booked?.vat,
  });

  const legalMonetaryTotal: LegalMonetaryTotalDto = {
    // `amountInLocalCurrency` is the gross. Reporting it as the net is what
    // made every BL invoice look like a 0 kr VAT sale.
    lineExtensionAmount: vat.net !== undefined ? amount(vat.net, currency) : undefined,
    taxInclusiveAmount: amount(totalAmount, currency),
    payableAmount: amount(totalAmount, currency),
  };

  const paymentStatus: PaymentStatusDto = {
    paid,
    balance: amount(balance, currency),
  };

  return {
    id: String(raw['entityId'] ?? raw['invoiceNumber'] ?? ''),
    invoiceNumber: String(raw['invoiceNumber'] ?? ''),
    issueDate: (raw['invoiceDate'] as string) ?? '',
    dueDate: raw['dueDate'] as string | undefined,
    invoiceTypeCode: doc.invoiceTypeCode,
    currencyCode: currency,
    status: doc.status ?? deriveBLInvoiceStatus(raw, paid),
    supplier: { name: '', identifications: [] },
    customer,
    // The list form has no rows; the detail form's are its booked voucher's.
    lines: booked?.lines ?? [],
    taxTotal: vat.vat !== undefined ? { taxAmount: amount(vat.vat, currency) } : undefined,
    legalMonetaryTotal,
    paymentStatus,
    _raw: raw,
  };
}

/**
 * Map BL Supplier Invoice to SupplierInvoiceDto.
 *
 * BL fields: entityId, invoiceNumber, invoiceDate, dueDate, currency,
 * supplierId, supplierName, amountInLocalCurrency,
 * amountPaidInLocalCurrency, amountRemainingInLocalCurrency, paid, preliminary, status
 */
export function mapBLToSupplierInvoice(raw: Record<string, unknown>): SupplierInvoiceDto {
  const currency = (raw['currency'] as string) ?? 'SEK';
  const totalAmount = (raw['amountInLocalCurrency'] as number) ?? 0;
  const paidAmount = (raw['amountPaidInLocalCurrency'] as number) ?? 0;
  const remaining = (raw['amountRemainingInLocalCurrency'] as number) ?? (totalAmount - paidAmount);
  const doc = blDocumentState(raw, totalAmount);
  const statedPaid = isBLPaid(raw);
  const { paid, balance } = documentPayment(doc, totalAmount, {
    paid: statedPaid,
    balance: statedPaid ? 0 : remaining,
  });

  const supplier: PartyDto = {
    name: (raw['supplierName'] as string) ?? '',
    identifications: raw['supplierId'] ? [{ id: String(raw['supplierId']), schemeId: 'BL:SUPPLIER_ID' }] : [],
  };

  const vat = resolveVatTriple({
    gross: totalAmount,
    vat: readNumber(raw, BL_VAT_KEYS),
  });

  const legalMonetaryTotal: LegalMonetaryTotalDto = {
    // `amountInLocalCurrency` is the gross. Reporting it as the net is what
    // made every BL invoice look like a 0 kr VAT sale.
    lineExtensionAmount: vat.net !== undefined ? amount(vat.net, currency) : undefined,
    taxInclusiveAmount: amount(totalAmount, currency),
    payableAmount: amount(totalAmount, currency),
  };

  const paymentStatus: PaymentStatusDto = {
    paid,
    balance: amount(balance, currency),
  };

  return {
    id: String(raw['entityId'] ?? raw['invoiceNumber'] ?? ''),
    invoiceNumber: String(raw['invoiceNumber'] ?? ''),
    issueDate: (raw['invoiceDate'] as string) ?? '',
    dueDate: raw['dueDate'] as string | undefined,
    // The field list above names no credited invoice either, so a credit note
    // lands unpaired.
    invoiceTypeCode: doc.invoiceTypeCode,
    currencyCode: currency,
    status: doc.status ?? deriveBLInvoiceStatus(raw, paid),
    supplier,
    buyer: { name: '', identifications: [] },
    lines: [], // BL doesn't include line items in list responses
    taxTotal: vat.vat !== undefined ? { taxAmount: amount(vat.vat, currency) } : undefined,
    legalMonetaryTotal,
    paymentStatus,
    _raw: raw,
  };
}

/**
 * Map BL Customer to CustomerDto.
 *
 * BL fields: entityId, id, name, organisationNumber, street, box, zip, city,
 * country, phone, email, currency, vatNumber, paymentTerms, closed
 */
export function mapBLToCustomer(raw: Record<string, unknown>): CustomerDto {
  const name = (raw['name'] as string) ?? '';
  const orgNumber = raw['organisationNumber'] as string | undefined;

  const party: PartyDto = {
    name,
    identifications: orgNumber ? [{ id: orgNumber, schemeId: 'SE:ORGNR' }] : [],
    postalAddress: {
      streetName: raw['street'] as string | undefined,
      additionalStreetName: raw['box'] as string | undefined,
      postalZone: raw['zip'] as string | undefined,
      cityName: raw['city'] as string | undefined,
      countryCode: raw['country'] as string | undefined,
    },
    legalEntity: orgNumber ? {
      registrationName: name,
      companyId: orgNumber,
      companyIdSchemeId: 'SE:ORGNR',
    } : undefined,
    contact: {
      telephone: raw['phone'] as string | undefined,
      email: raw['email'] as string | undefined,
    },
  };

  return {
    id: String(raw['id'] ?? raw['entityId'] ?? ''),
    customerNumber: String(raw['id'] ?? ''),
    type: 'company',
    party,
    active: raw['closed'] !== true,
    vatNumber: raw['vatNumber'] as string | undefined,
    defaultPaymentTermsDays: raw['paymentTerms'] != null ? Number(raw['paymentTerms']) : undefined,
    _raw: raw,
  };
}

/**
 * Map BL Supplier to SupplierDto.
 *
 * BL fields: entityId, id, name, organisationId, address1, address2, zipCode, city,
 * countryCode, phone, email, bg, pg, iban, vatNr, paymentTerms, closed
 */
export function mapBLToSupplier(raw: Record<string, unknown>): SupplierDto {
  const name = (raw['name'] as string) ?? '';
  const orgNumber = raw['organisationId'] as string | undefined;

  const party: PartyDto = {
    name,
    identifications: orgNumber ? [{ id: orgNumber, schemeId: 'SE:ORGNR' }] : [],
    postalAddress: {
      streetName: raw['address1'] as string | undefined,
      additionalStreetName: raw['address2'] as string | undefined,
      postalZone: raw['zipCode'] as string | undefined,
      cityName: raw['city'] as string | undefined,
      countryCode: raw['countryCode'] as string | undefined,
    },
    legalEntity: orgNumber ? {
      registrationName: name,
      companyId: orgNumber,
      companyIdSchemeId: 'SE:ORGNR',
    } : undefined,
    contact: {
      telephone: raw['phone'] as string | undefined,
      email: raw['email'] as string | undefined,
    },
  };

  return {
    id: String(raw['id'] ?? raw['entityId'] ?? ''),
    supplierNumber: String(raw['id'] ?? ''),
    party,
    active: raw['closed'] !== true,
    vatNumber: raw['vatNr'] as string | undefined,
    bankGiro: raw['bg'] as string | undefined,
    plusGiro: raw['pg'] as string | undefined,
    bankAccount: raw['iban'] as string | undefined,
    defaultPaymentTermsDays: raw['paymentTerms'] != null ? Number(raw['paymentTerms']) : undefined,
    _raw: raw,
  };
}

/**
 * Map BL Journal/Ledger Entry to JournalDto.
 *
 * BL fields: entityId, journalId, journalEntryId, journalEntryDate,
 * journalEntryText, financialYearId, ledgerEntries[{ accountId, amount, text }],
 * totalCreditSum, totalDebitSum
 */
export function mapBLToJournal(raw: Record<string, unknown>): JournalDto {
  const rawEntries = (raw['ledgerEntries'] as Record<string, unknown>[] | undefined) ?? [];
  const entries: AccountingEntryDto[] = rawEntries.map((entry) => {
    // BL LedgerEntry has a single `amount` field: positive = debit, negative = credit
    const amt = (entry['amount'] as number) ?? 0;
    return {
      accountNumber: String(entry['accountId'] ?? ''),
      debit: amt > 0 ? amt : 0,
      credit: amt < 0 ? Math.abs(amt) : 0,
      description: entry['text'] as string | undefined,
    };
  });

  const totalCredit = (raw['totalCreditSum'] as number) ?? 0;
  const totalDebit = (raw['totalDebitSum'] as number) ?? entries.reduce((sum, e) => sum + e.debit, 0);

  return {
    id: String(raw['entityId'] ?? raw['journalEntryId'] ?? ''),
    journalNumber: String(raw['journalId'] ?? raw['journalEntryId'] ?? ''),
    description: raw['journalEntryText'] as string | undefined,
    registrationDate: (raw['journalEntryDate'] as string) ?? '',
    fiscalYear: raw['financialYearId'] != null ? Number(raw['financialYearId']) : undefined,
    entries,
    totalDebit: { value: totalDebit, currencyCode: 'SEK' },
    totalCredit: { value: totalCredit, currencyCode: 'SEK' },
    _raw: raw,
  };
}

/** BL's own account `type` values (sandbox-verified) → our AccountType. */
const BL_ACCOUNT_TYPE_MAP: Record<string, AccountType> = {
  asset: 'asset',
  liability: 'liability',
  income: 'revenue',
  cost: 'expense',
};

/**
 * Map BL Account to AccountingAccountDto.
 *
 * BL fields: entityId, id (account number), name, vatCode, sruCode, closed, type
 * BL sends an explicit `type` (asset|liability|income|cost): prefer it, since
 * it also covers off-plan accounts like 0099 "Konvertering"; fall back to BAS
 * number ranges when absent.
 */
export function mapBLToAccountingAccount(raw: Record<string, unknown>): AccountingAccountDto {
  const num = Number(raw['id']);

  let type: AccountType | undefined = BL_ACCOUNT_TYPE_MAP[String(raw['type'] ?? '').toLowerCase()];
  if (!type) {
    if (num >= 1000 && num < 2000) type = 'asset';
    else if (num >= 2000 && num < 3000) type = 'liability';
    else if (num >= 3000 && num < 4000) type = 'revenue';
    else if (num >= 4000 && num < 9000) type = 'expense';
  }

  return {
    accountNumber: String(raw['id'] ?? ''),
    name: (raw['name'] as string) ?? '',
    type,
    vatCode: raw['vatCode'] as string | undefined,
    sruCode: raw['sruCode'] != null ? String(raw['sruCode']) : undefined,
    active: raw['closed'] !== true,
    balanceCarriedForward: (raw['debit'] != null || raw['credit'] != null)
      ? (Number(raw['debit'] ?? 0) - Number(raw['credit'] ?? 0))
      : undefined,
    _raw: raw,
  };
}

/**
 * Map BL Company Details to CompanyInformationDto.
 *
 * BL fields: name, orgNumber, street, box, zip, city, country,
 * phone, email, bg, pg, iban, vatNumber, preferredSettings.currency
 */
export function mapBLToCompanyInformation(raw: Record<string, unknown>): CompanyInformationDto {
  const settings = raw['preferredSettings'] as Record<string, unknown> | undefined;

  return {
    companyName: (raw['name'] as string) ?? '',
    organizationNumber: raw['orgNumber'] as string | undefined,
    legalEntity: {
      registrationName: (raw['name'] as string) ?? '',
      companyId: raw['orgNumber'] as string | undefined,
      companyIdSchemeId: 'SE:ORGNR',
    },
    address: {
      streetName: raw['street'] as string | undefined,
      additionalStreetName: raw['box'] as string | undefined,
      postalZone: raw['zip'] as string | undefined,
      cityName: raw['city'] as string | undefined,
      countryCode: raw['country'] as string | undefined,
    },
    contact: {
      telephone: raw['phone'] as string | undefined,
      email: raw['email'] as string | undefined,
    },
    vatNumber: raw['vatNumber'] as string | undefined,
    baseCurrency: (settings?.['currency'] as string) ?? 'SEK',
    _raw: raw,
  };
}
