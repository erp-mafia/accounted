import type {
  SalesInvoiceDto, SalesInvoiceLineDto, InvoiceStatusCode,
  LegalMonetaryTotalDto, PaymentStatusDto,
  SupplierInvoiceDto, SupplierInvoiceLineDto, SourceVoucherRefDto,
  CustomerDto,
  SupplierDto,
  JournalDto, AccountingEntryDto,
  AccountingAccountDto, AccountType,
  CompanyInformationDto,
  AmountType, PartyDto,
} from '../dto';
import { documentPayment, documentState, type DocumentState } from '../document-state';
import { lineVatFromPercent, readNumber, resolveVatTriple } from '../amounts';
import { sourceVoucherFromParts } from '../source-voucher';
import { equalOre, isZeroOre, ORE_ROUNDING_ACCOUNT, ORE_TOLERANCE, roundOre, sumOre } from '@/lib/money';
import { oreSettlementResidual } from '@/lib/bookkeeping/ore-rounding';
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils';
import { clearingLedger } from '@/lib/bookkeeping/invoice-clearing';
import { isResultatkonto, isRevenueAccount } from '@/lib/bookkeeping/bas-data/result-accounts';
import { LEGAL_VAT_RATES } from '@/lib/vat/supplier-invoice-line-checks';
import { allocateDocumentVat } from '@/lib/vat/document-vat';
import { HIGHEST_VAT_RATE, netVat } from '@/lib/bookkeeping/gross-split';
import { ISO_DATE_RE } from '@/lib/invariants';
import { bookingVatRole, VILANDE_VAT_ACCOUNTS, type BookingVatRole } from '@/lib/vat/moms-box-mapping';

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

/** A leg of a BL invoice's own voucher: its total, its VAT, its öresavrundning or one of its rows. */
interface VoucherLeg {
  account: string;
  kind: 'clearing' | 'rounding' | 'vat' | 'row';
  amount: number;
  name: string;
}

/**
 * The legs of a BL invoice's own booked voucher, or null unless they are that
 * voucher whole and nothing but the invoice.
 *
 * BL's invoices carry no article rows. Their published schema (Customer
 * invoice, GET /customerinvoice/{invoiceNumber}; SupplierInvoice, GET
 * /supplierinvoice/byId/{id}) carries the header and `ledgerEntries`, the rows
 * of the invoice's verifikat, signed debit positive as on a journal entry
 * (mapBLToJournal). This mapper used to state no rows for either detail form
 * as for the lists: the completion pass read every BL sales invoice as one the
 * provider holds no rows for (provider_empty), and the import refused every BL
 * supplier invoice as one without rows.
 *
 * Read only in kronor (the entries' `amount` is the ledger's, so a foreign
 * invoice gets nothing) and only when every entry has an account and an
 * amount and is the invoice's total (clearingLedger: the kundfordran of a
 * customer invoice, the leverantörsskuld of a supplier invoice, never the
 * other ledger), the öresavrundning, or what `kindOf` says is its VAT or one
 * of its rows; the entries balance; and the clearing legs come to the
 * invoice's total. Anything else (the payment, a kvittning against the other
 * ledger, a periodisering, part of a voucher) means the ledger holds more
 * than the invoice, and nothing is read.
 */
function plainVoucherLegs(
  raw: Record<string, unknown>,
  total: number,
  currency: string,
  ledger: 'receivables' | 'payables',
  kindOf: (account: string) => 'vat' | 'row' | null,
): VoucherLeg[] | null {
  if (!isLedgerCurrency(String(currency).toUpperCase())) return null;
  // The sign the invoice's total carries on its clearing legs: a kundfordran
  // is debited, a leverantörsskuld credited.
  const side = ledger === 'receivables' ? 1 : -1;
  const entries: unknown[] = Array.isArray(raw['ledgerEntries']) ? raw['ledgerEntries'] : [];
  const legs = entries.map((entry) => {
    const leg = (entry ?? {}) as Record<string, unknown>;
    const account = String(leg['accountId'] ?? '').trim();
    const clears = clearingLedger(account);
    return {
      account,
      kind: clears === ledger ? 'clearing' as const
        : clears !== null ? null
        : account === ORE_ROUNDING_ACCOUNT ? 'rounding' as const
        : kindOf(account),
      amount: typeof leg['amount'] === 'number' && Number.isFinite(leg['amount']) ? leg['amount'] : null,
      name: String(leg['accountName'] ?? '').trim() || String(leg['text'] ?? '').trim(),
    };
  });
  if (legs.length === 0 || legs.some((leg) => leg.kind === null || leg.amount === null)) return null;
  const read = legs as VoucherLeg[];
  if (!isZeroOre(sumLegs(read)) || !equalOre(side * sumLegs(read, 'clearing'), total)) return null;
  return read;
}

function sumLegs(legs: VoucherLeg[], kind?: VoucherLeg['kind']): number {
  return sumOre(legs.filter((leg) => kind === undefined || leg.kind === kind).map((leg) => leg.amount));
}

/**
 * Each row account once, at its net over all its legs as `side` signs it (a
 * leg reversed and booked again counts once), named by the account, else by
 * its legs' text. BL's detail form can send neither: the name is then empty
 * here, and the row, marked `voucherRow`, is named by its account where the
 * company's chart is at hand (the importer's nameVoucherRows).
 */
function rowsByAccount(legs: VoucherLeg[], side: 1 | -1): { account: string; net: number; name: string }[] {
  const rows = new Map<string, { net: number; name: string }>();
  for (const leg of legs.filter((l) => l.kind === 'row')) {
    const row = rows.get(leg.account) ?? { net: 0, name: leg.name };
    rows.set(leg.account, { net: row.net + side * leg.amount, name: row.name || leg.name });
  }
  return [...rows.entries()]
    .map(([account, row]) => ({ account, net: roundOre(row.net), name: row.name }))
    .filter((row) => !isZeroOre(row.net));
}

/** A gap under a krona is rounding (oreSettlementResidual); the import and the completion pass refuse rows further off their header. */
function underAKrona(a: number, b: number): boolean {
  return equalOre(a, b) || oreSettlementResidual(a, b) !== 0;
}

/**
 * The 3740 legs are the gap between the total and its rows plus VAT, as a
 * Fortnox invoice's rows leave its öresavrundning out: an öresavrundning only
 * when under a krona.
 */
function roundingOnly(legs: VoucherLeg[]): boolean {
  return underAKrona(sumLegs(legs, 'rounding'), 0);
}

/**
 * A customer invoice's rows and VAT, read off its own voucher (plainVoucherLegs).
 *
 * Only a plain taxed sale: besides the kundfordran and the öresavrundning,
 * every leg is utgående moms on a sale (bookingVatRole: 25, 12 or 6 %) or a
 * revenue account (class 3), and the utgående moms comes to more than nothing.
 * A stock or excise leg gives nothing, and so does a sale with no utgående
 * moms: the voucher says it carried none, not whether it was momsfri, an EU
 * sale or an export, and that treatment is what a later kreditfaktura copies.
 *
 * The utgående moms legs are the VAT and each revenue account is a row, its
 * net the credit (a debited account, such as a rabatt, is a negative row). A
 * row's VAT is not on the voucher, only each rate's sum. The rows take the
 * rate of the utgående moms legs and are kept when it gives each row its share
 * of the VAT the voucher booked, to the öre per row. Rows under two rates, or a
 * momsfri row beside taxed ones, cannot be told apart, and rows that contradict
 * their header are worse than none: the import refuses them
 * (MIGRATION_ROWS_MISMATCH) and the completion pass leaves them alone. Such an
 * invoice keeps its VAT and gets no rows.
 */
function bookedSales(
  raw: Record<string, unknown>,
  total: number,
  currency: string,
): { lines: SalesInvoiceLineDto[]; vat: number } | null {
  const legs = plainVoucherLegs(raw, total, currency, 'receivables', (account) =>
    SALE_VAT_RATE[bookingVatRole(account)] !== undefined ? 'vat' : isRevenueAccount(account) ? 'row' : null);
  if (!legs) return null;
  const vatLegs = legs.filter((leg) => leg.kind === 'vat');
  // The VAT is the credit on the VAT legs. Legs that net to nothing are a sale
  // with no utgående moms, read no more than one without the legs.
  const vat = sumOre(vatLegs.map((leg) => -leg.amount));
  if (isZeroOre(vat)) return null;
  const rates = new Set(vatLegs.map((leg) => SALE_VAT_RATE[bookingVatRole(leg.account)]));
  const rate = rates.size === 1 ? [...rates][0] : undefined;
  const lines: SalesInvoiceLineDto[] = rowsByAccount(legs, -1).map((row, idx) => ({
    id: String(idx + 1),
    description: row.name || undefined,
    lineExtensionAmount: amount(row.net, currency),
    taxPercent: rate,
    accountNumber: row.account,
    voucherRow: true,
  }));
  const rowsVat = rate === undefined ? null
    : sumOre(lines.map((line) => lineVatFromPercent(line.lineExtensionAmount.value, rate) ?? 0));
  const rowsHoldTheVat = rowsVat !== null && Math.abs(rowsVat - vat) <= ONE_ORE * lines.length + ORE_TOLERANCE
    && underAKrona(rowsVat, vat);
  return { lines: rowsHoldTheVat && roundingOnly(legs) ? lines : [], vat };
}

/** What a purchase is booked to: a resultatkonto that is not revenue (classes 4 to 8). */
function isPurchaseAccount(account: string): boolean {
  return isResultatkonto(account) && !isRevenueAccount(account);
}

/**
 * Ingående moms the purchase deducted: not a reverse-charge or import leg
 * (bookingVatRole), and not vilande moms (VILANDE_VAT_ACCOUNTS), which waits
 * for a later event and so says the invoice's booking is not done.
 */
function isDeductedInputVat(account: string): boolean {
  return bookingVatRole(account) === 'input' && !VILANDE_VAT_ACCOUNTS.has(account);
}

/**
 * The rate of a purchase's rows and each row's share of the VAT the voucher
 * booked, or null when the voucher does not say. Ingående moms is one account
 * for every rate, so the rate is read off the amounts:
 *
 *   - none booked: every row at 0 %;
 *   - one row: the legal rate (LEGAL_VAT_RATES) nearest the VAT booked, within
 *     a krona, and the row carries that VAT as booked (a supplier's own
 *     rounding stays its own);
 *   - several rows: only the highest rate, which no mix of rates reaches
 *     (HIGHEST_VAT_RATE), with the VAT spread onto the rows by
 *     allocateDocumentVat, the one rule for a received document's VAT. Any
 *     other figure could be a mix of rates, and rows at a guessed rate are
 *     worse than none.
 */
function purchaseRowVat(nets: number[], vat: number): { rate: number; lineVat: number[] } | null {
  if (nets.length === 0) return null;
  if (isZeroOre(vat)) return { rate: 0, lineVat: nets.map(() => 0) };
  if (nets.length === 1) {
    const net = nets[0];
    const rate = LEGAL_VAT_RATES.filter((candidate) => candidate > 0)
      .reduce((best, candidate) => Math.abs(netVat(net, candidate) - vat) < Math.abs(netVat(net, best) - vat) ? candidate : best);
    return underAKrona(netVat(net, rate), vat) ? { rate, lineVat: [vat] } : null;
  }
  if (!nets.every((net) => Math.sign(net) === Math.sign(vat))) return null;
  const spread = allocateDocumentVat(
    nets.map((net) => ({ lineTotal: net, rate: HIGHEST_VAT_RATE })),
    [{ rate: HIGHEST_VAT_RATE, vatAmount: vat }],
  );
  return spread.ok ? { rate: HIGHEST_VAT_RATE, lineVat: spread.lineVat } : null;
}

/**
 * A supplier invoice's rows and VAT, read off its own voucher (plainVoucherLegs).
 *
 * Only a plain purchase: besides the leverantörsskuld and the öresavrundning,
 * every leg is deducted ingående moms (isDeductedInputVat) or a cost account
 * (isPurchaseAccount). A periodisering, a stock or asset leg, the skattekonto,
 * the bank, vilande moms or a reverse-charge pair give nothing. Unlike a sale,
 * a purchase with no ingående moms is read: the voucher deducted none, and that
 * is all its rows need to say.
 *
 * The ingående moms legs are the VAT and each cost account is a row, its net
 * the debit, carrying its share of the VAT (purchaseRowVat). A voucher whose
 * VAT no rate gives its rows keeps its VAT and gets no rows, and the import
 * refuses it as it refused every BL supplier invoice before.
 */
function bookedPurchase(
  raw: Record<string, unknown>,
  total: number,
  currency: string,
): { lines: SupplierInvoiceLineDto[]; vat: number } | null {
  const legs = plainVoucherLegs(raw, total, currency, 'payables', (account) =>
    isDeductedInputVat(account) ? 'vat' : isPurchaseAccount(account) ? 'row' : null);
  if (!legs) return null;
  const vat = sumLegs(legs, 'vat');
  const rows = rowsByAccount(legs, 1);
  const split = roundingOnly(legs) ? purchaseRowVat(rows.map((row) => row.net), vat) : null;
  return {
    lines: split ? rows.map((row, idx) => ({
      id: String(idx + 1),
      description: row.name || undefined,
      lineExtensionAmount: amount(row.net, currency),
      taxPercent: split.rate,
      taxAmount: amount(split.lineVat[idx], currency),
      accountNumber: row.account,
      voucherRow: true,
    })) : [],
    vat,
  };
}

/**
 * The invoice's own verifikat as the source numbers it (journalId, the series,
 * and journalEntryId, dated journalEntryDate). The import resolves it to the
 * copy the SIE import made (link-migrated-registration-vouchers), so a payment
 * clears the leverantörsskuld instead of booking the purchase a second time.
 */
function blSourceVoucher(raw: Record<string, unknown>): SourceVoucherRefDto | undefined {
  const ref = sourceVoucherFromParts(raw['journalId'], raw['journalEntryId']);
  if (!ref) return undefined;
  const date = typeof raw['journalEntryDate'] === 'string' ? raw['journalEntryDate'].slice(0, 10) : '';
  return ISO_DATE_RE.test(date) ? { ...ref, date } : ref;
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
 * amountPaidInLocalCurrency, amountRemainingInLocalCurrency, paid, preliminary, status,
 * and on the detail form ledgerEntries (bookedPurchase)
 */
export function mapBLToSupplierInvoice(raw: Record<string, unknown>): SupplierInvoiceDto {
  const currency = (raw['currency'] as string) ?? 'SEK';
  const totalAmount = (raw['amountInLocalCurrency'] as number) ?? 0;
  const paidAmount = (raw['amountPaidInLocalCurrency'] as number) ?? 0;
  const remaining = (raw['amountRemainingInLocalCurrency'] as number) ?? (totalAmount - paidAmount);
  // As for a sale: a payload that states its VAT outright is read without the voucher.
  const statedVat = readNumber(raw, BL_VAT_KEYS);
  const booked = statedVat === undefined ? bookedPurchase(raw, totalAmount, currency) : null;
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
    // The field list above names no credited invoice either, so a credit note
    // lands unpaired.
    invoiceTypeCode: doc.invoiceTypeCode,
    currencyCode: currency,
    status: doc.status ?? deriveBLInvoiceStatus(raw, paid),
    supplier,
    buyer: { name: '', identifications: [] },
    // The list form has no rows; the detail form's are its booked voucher's.
    lines: booked?.lines ?? [],
    taxTotal: vat.vat !== undefined ? { taxAmount: amount(vat.vat, currency) } : undefined,
    legalMonetaryTotal,
    paymentStatus,
    sourceVoucher: blSourceVoucher(raw),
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
