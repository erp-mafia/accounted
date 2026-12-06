/**
 * Which line of a posted verifikat settles a customer invoice.
 *
 * The rule lives once, in the SQL function `invoice_settlement_side`
 * (migration 20261018131110), and the `link_invoice_to_voucher` RPC reads the
 * very same function. The candidate matcher and the pre-stage validator
 * (./voucher-matching.ts) ask it through this module, so what the dialog
 * offers and what the RPC accepts cannot drift apart. The supplier side has
 * had the same shape since 20260921190300 (./supplier-settlement-side.ts).
 *
 *   bank_debit  the debit where the money landed. A kontantmetod company's
 *               invoice with no booking verifikat (journal_entry_id IS NULL):
 *               the voucher that received the payment, Dr 19xx / Cr 30xx +
 *               26xx, IS the whole booking. The money may also have reached
 *               the owner privately (a private account or wallet, crm#1580):
 *               Dr 2013 Övriga egna uttag / Cr 30xx + 26xx, the verifikat the
 *               mark-paid dialog books for such a payment. A card sale booked
 *               when the card was charged settles the same way on the claim
 *               on the card acquirer: Dr 1686 (1580 in a BAS 2025 ledger) /
 *               Cr 30xx + 26xx. Which lines count is settlesOnAccount, the
 *               twin of invoice_settlement_line() (20261031225028,
 *               20261206220000). The verifikat must also book the
 *               invoice's sale or receivable, not a private withdrawal or an
 *               owner's deposit: voucherBooksSale, the twin of
 *               invoice_voucher_books_sale() (#146).
 *   ar_credit   the 151x credit. Every other invoice: faktureringsmetoden,
 *               an invoice booked at issue before a switch to kontantmetoden,
 *               and a kontantmetod invoice carried over the year end
 *               (årsomföring, #3440), whose receivable sits on 1510.
 *
 * Before #3440 the customer side chose by the company's method alone, so a
 * carried invoice accepted a revenue-and-moms cash voucher (the moms a second
 * time) and refused the correct Dr 19xx / Cr 1510 clearing.
 *
 * The function takes the invoice id and reads the row itself, on purpose:
 * the routes and MCP tools hand the matcher a narrow invoice projection that
 * does not contain journal_entry_id, and a projection must not be able to
 * flip the side. `invoiceSettlementSideFor` is the TypeScript twin of the SQL
 * rule, used only when the function cannot be read; a pg-real parity test
 * (__tests__/invoice-settlement-side.pg.test.ts) pins the two together.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { PINNED_JURISDICTION, resolveAccountRole } from '@/lib/bookkeeping/account-roles'
import { SE_BAS_2025_ROLE_ACCOUNTS } from '@/lib/bookkeeping/account-roles/se-bas'
import { fetchLinesByEntryIds } from '@/lib/bookkeeping/entry-lines'
import { SE_ENSKILD_FIRMA } from '@/lib/company/forms/se-enskild-firma'
import { createLogger } from '@/lib/logger'
import { oreSettlementResidual } from '@/lib/bookkeeping/ore-rounding'
import { ORE_ROUNDING_ACCOUNT, roundOre } from '@/lib/money'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { bookingVatRole, type BookingVatRole } from '@/lib/vat/moms-box-mapping'

const log = createLogger('invoice-settlement-side')

export type InvoiceSettlementSideName = 'bank_debit' | 'ar_credit'

export interface InvoiceSettlementSide {
  side: InvoiceSettlementSideName
  /** BAS account prefix of the settlement line: '19' or '151'. */
  accountPrefix: string
  /** Which ledger column carries the settlement amount. */
  entrySide: 'debit' | 'credit'
}

export const AR_CREDIT_SIDE: InvoiceSettlementSide = {
  side: 'ar_credit',
  accountPrefix: '151',
  entrySide: 'credit',
}

export const BANK_DEBIT_SIDE: InvoiceSettlementSide = {
  side: 'bank_debit',
  accountPrefix: '19',
  entrySide: 'debit',
}

/**
 * The enskild firma's uttag account (BAS 2026 2013 Övriga egna uttag): under
 * kontantmetoden a customer who paid the owner privately settles the invoice
 * on this debit (crm#1580). invoice_settlement_line() names the same account.
 */
export const OWNER_PRIVATE_FUNDS_ACCOUNT = SE_ENSKILD_FIRMA.equity.settlement.withdrawal

/**
 * The claim on a card acquirer or payment provider (Stripe, Klarna, a card
 * terminal) from a sale until its payout: BAS 2026 1686 Fordringar för
 * kontokort och kuponger, and 1580, the same account's number in BAS 2025,
 * which a ledger kept on that chart or moved in from another system still
 * books on (swedish-daily-bookkeeping, payment-providers §2). Under
 * kontantmetoden a card sale is booked when the card is charged, Dr 1686 /
 * Cr 30xx + 26xx: the customer has paid and is discharged, so that debit
 * settles the invoice. invoice_settlement_line() names the same accounts.
 */
export const CARD_ACQUIRER_RECEIVABLE_ACCOUNTS: readonly string[] = [
  resolveAccountRole(PINNED_JURISDICTION, 'payment_provider_balance'),
  SE_BAS_2025_ROLE_ACCOUNTS.payment_provider_balance,
].filter((account): account is string => !!account)

/**
 * Accounts that settle on a side besides its accountPrefix: the owner's
 * private funds and the claim on a card acquirer on the bank_debit side.
 */
export const SETTLEMENT_ACCOUNTS_BEYOND_PREFIX: Readonly<Record<InvoiceSettlementSideName, readonly string[]>> = {
  bank_debit: [OWNER_PRIVATE_FUNDS_ACCOUNT, ...CARD_ACQUIRER_RECEIVABLE_ACCOUNTS],
  ar_credit: [],
}

/**
 * Whether a verifikat line on `accountNumber` is on the settlement side: the
 * TypeScript twin of invoice_settlement_line() (20261031225028,
 * 20261206220000), which the link_invoice_to_voucher RPC reads. 19xx, 2013,
 * 1686 or 1580 on bank_debit, 151x on ar_credit.
 */
export function settlesOnAccount(
  side: InvoiceSettlementSide,
  accountNumber: string | null | undefined,
): boolean {
  if (!accountNumber) return false
  return accountNumber.startsWith(side.accountPrefix) ||
    SETTLEMENT_ACCOUNTS_BEYOND_PREFIX[side.side].includes(accountNumber)
}

/** One line of a verifikat, as voucherBooksSale reads it. */
export interface SaleCheckLine {
  account_number: string | null
  debit_amount: number | string | null
  credit_amount: number | string | null
}

/** BAS class 3, rörelsens inkomster: a credit there books a sale. */
const SALE_ACCOUNT_PREFIX = '3'

/**
 * Whether a verifikat read on the bank_debit side books this invoice's sale
 * or its receivable (#146): the TypeScript twin of invoice_voucher_books_sale()
 * (20261109060100, 20261206220000), which link_invoice_to_voucher reads. A
 * pg-real parity test pins the two together.
 *
 * Accepted: a credit on revenue (3xxx), on kundfordringar (151x, a receivable
 * booked elsewhere, such as a migrated year-end carry or a manual Dr 1510),
 * or on an account the invoice's own lines post to (`invoiceLineAccounts`,
 * invoice_items.revenue_account: an outlay, a deposit on 2420, interest on
 * 8xxx). Refused: a verifikat with none of those credits, such as a private
 * withdrawal (Dr 2013 / Cr 19xx) or an owner deposit (Dr 19xx / Cr 2018);
 * any verifikat that debits 2013 while crediting 19xx: firm money moved to
 * the owner, which the 2013 debit would count as the customer's payment; and
 * any verifikat that credits the claim on a card acquirer (1686, 1580) while
 * debiting 19xx or 2013: the claim paid out in the same verifikat, whose
 * payout debit would count the card sale's money a second time.
 *
 * Adding line accounts can only turn a refusal into an acceptance, so a
 * caller may ask with none first and read the invoice's lines only when that
 * answer is false.
 */
export function voucherBooksSale(
  lines: readonly SaleCheckLine[],
  invoiceLineAccounts: readonly string[],
): boolean {
  const booksSale = lines.some((line) =>
    !!line.account_number &&
    Number(line.credit_amount) > 0 &&
    (line.account_number.startsWith(SALE_ACCOUNT_PREFIX) ||
      line.account_number.startsWith(AR_CREDIT_SIDE.accountPrefix) ||
      invoiceLineAccounts.includes(line.account_number)))
  if (!booksSale) return false
  const ownerWithdrawal = lines.some((line) =>
    line.account_number === OWNER_PRIVATE_FUNDS_ACCOUNT && Number(line.debit_amount) > 0)
  const paidFromFunds = lines.some((line) =>
    !!line.account_number &&
    line.account_number.startsWith(BANK_DEBIT_SIDE.accountPrefix) &&
    Number(line.credit_amount) > 0)
  if (ownerWithdrawal && paidFromFunds) return false
  const cardClaimPaidOut = lines.some((line) =>
    !!line.account_number &&
    CARD_ACQUIRER_RECEIVABLE_ACCOUNTS.includes(line.account_number) &&
    Number(line.credit_amount) > 0)
  const fundsOrOwnerReceived = lines.some((line) =>
    !!line.account_number &&
    (line.account_number.startsWith(BANK_DEBIT_SIDE.accountPrefix) ||
      line.account_number === OWNER_PRIVATE_FUNDS_ACCOUNT) &&
    Number(line.debit_amount) > 0)
  return !(cardClaimPaidOut && fundsOrOwnerReceived)
}

/**
 * The remainder under one krona that a verifikat read on the bank_debit side
 * wrote off itself (20261130035000), else 0. `remaining` is what the invoice
 * still owes and `paid` what the verifikat debited on its settlement side
 * (settlesOnAccount: 19xx, 2013, 1686, 1580). The gap between them counts
 * when it is inside the öre band (oreSettlementResidual: more than nothing,
 * strictly under one krona) and
 * the verifikat debits exactly that gap to an account that neither settles
 * nor is a kundfordran (151x): 3740 Öres- och kronutjämning, or a write-off
 * account. The link then settles the invoice in full and books nothing: the
 * gap is already in the verifikat. The TypeScript twin of the check in
 * link_invoice_to_voucher.
 */
export function writtenOffRemainder(
  lines: readonly SaleCheckLine[],
  remaining: number,
  paid: number,
): number {
  const gap = oreSettlementResidual(remaining, paid)
  if (gap <= 0) return 0
  const writesOff = lines.some((line) =>
    !!line.account_number &&
    !settlesOnAccount(BANK_DEBIT_SIDE, line.account_number) &&
    !line.account_number.startsWith(AR_CREDIT_SIDE.accountPrefix) &&
    roundOre(Number(line.debit_amount) || 0) === gap)
  return writesOff ? gap : 0
}

/**
 * Whether a line of a kreditfaktura's refund verifikat is on the side the
 * money went back from: liquid funds (19xx), or the claim on a card acquirer
 * (CARD_ACQUIRER_RECEIVABLE_ACCOUNTS, 1686 / 1580) when the acquirer refunded
 * the card and the refund was booked against that claim, Dr 30xx + 26xx /
 * Cr 1686 (swedish-daily-bookkeeping, payment-providers §10). The refund's
 * mirror of a card sale settling on the bank_debit side (settlesOnAccount).
 */
export function refundLeavesFromAccount(accountNumber: string | null | undefined): boolean {
  if (!accountNumber) return false
  return accountNumber.startsWith(BANK_DEBIT_SIDE.accountPrefix) ||
    CARD_ACQUIRER_RECEIVABLE_ACCOUNTS.includes(accountNumber)
}

/**
 * Whether a verifikat takes back a sale and does nothing else: the mirror of
 * voucherBooksSale for the refund of a kreditfaktura under kontantmetoden,
 * where the money going back books the credit too (Dr 30xx + 26xx / Cr 19xx,
 * or Cr 1686 / 1580 when the card acquirer refunded the card; BFL 5 kap 2 §
 * third paragraph lets the books wait until payment).
 *
 * Besides the lines the money left from (refundLeavesFromAccount, read by the
 * caller), every debit is on
 * revenue (3xxx), on utgående moms, or on an account the original's lines post
 * to (`invoiceLineAccounts`), and at least one is on revenue other than the
 * öresavrundning or on such a line account; the only other credit is the
 * öresavrundning. So a verifikat of another affärshändelse that happens to
 * debit 3740 (a supplier payment, an expense) is not taken for a refund, and
 * neither is a debit on 151x, which clears a receivable: the refund of a
 * credit booked elsewhere, not the credit itself.
 *
 * Refused too, the mirror of voucherBooksSale's card guard: a verifikat that
 * debits the claim on a card acquirer (1686, 1580) while crediting 19xx or
 * 2013. That is the claim paid back to the acquirer in the same verifikat:
 * the money that went back leaves once on the claim and again on 19xx, and
 * the verifikat is the settlement with the acquirer as much as the refund.
 */
export function voucherReversesSale(
  lines: readonly SaleCheckLine[],
  invoiceLineAccounts: readonly string[],
): boolean {
  const claimPaidBack = lines.some((line) =>
    !!line.account_number &&
    CARD_ACQUIRER_RECEIVABLE_ACCOUNTS.includes(line.account_number) &&
    Number(line.debit_amount) > 0)
  const fundsOrOwnerPaid = lines.some((line) =>
    !!line.account_number &&
    (line.account_number.startsWith(BANK_DEBIT_SIDE.accountPrefix) ||
      line.account_number === OWNER_PRIVATE_FUNDS_ACCOUNT) &&
    Number(line.credit_amount) > 0)
  if (claimPaidBack && fundsOrOwnerPaid) return false
  const saleAccount = (account: string) =>
    account.startsWith(SALE_ACCOUNT_PREFIX) || invoiceLineAccounts.includes(account)
  const outputVat = (account: string) => OUTPUT_VAT_ROLES.has(bookingVatRole(account))
  let takesBackSale = false
  for (const line of lines) {
    const account = line.account_number
    if (!account) return false
    if (refundLeavesFromAccount(account)) continue
    if (Number(line.debit_amount) > 0) {
      if (!saleAccount(account) && !outputVat(account)) return false
      if (saleAccount(account) && account !== ORE_ROUNDING_ACCOUNT) takesBackSale = true
    }
    if (Number(line.credit_amount) > 0 && account !== ORE_ROUNDING_ACCOUNT) return false
  }
  return takesBackSale
}

/** The utgående moms roles a sale's VAT is booked on, per rate. */
const OUTPUT_VAT_ROLES: ReadonlySet<BookingVatRole> = new Set(['standard_25', 'reduced_12', 'reduced_6'])

/**
 * The accounts the invoice's own lines post to (invoice_items.revenue_account),
 * as invoice_voucher_books_sale() is handed them. A line without one books a
 * class 3 account derived from its VAT treatment, which voucherBooksSale
 * accepts anyway. Throws on a failed read.
 */
export async function invoiceLinePostingAccounts(
  supabase: SupabaseClient,
  invoiceId: string,
): Promise<string[]> {
  const rows = await fetchAllRows<{ id: string; revenue_account: string | null }>(
    ({ from, to }) =>
      supabase
        .from('invoice_items')
        .select('id, revenue_account')
        .eq('invoice_id', invoiceId)
        .order('id', { ascending: true })
        .range(from, to),
    { dedupeBy: (row) => row.id },
  )
  return [...new Set(rows.map((row) => row.revenue_account).filter((a): a is string => !!a))]
}

/**
 * The vouchers among `entryIds` that book the sale or the receivable of
 * `invoiceId` (voucherBooksSale), for the bank_debit candidate search. Every
 * line of every voucher is read, chunked and paginated (fetchLinesByEntryIds),
 * so a wide window cannot drop a voucher at PostgREST's row cap. The invoice's
 * line accounts are read only when some voucher needs them. Throws on a
 * failed read.
 */
export async function vouchersBookingSale(
  supabase: SupabaseClient,
  invoiceId: string,
  entryIds: readonly string[],
): Promise<Set<string>> {
  if (entryIds.length === 0) return new Set()
  const lines = await fetchLinesByEntryIds<SaleCheckLine & { id: string; journal_entry_id: string }>(
    supabase,
    [...entryIds],
    'id, journal_entry_id, account_number, debit_amount, credit_amount',
  )
  const linesByEntry = new Map<string, SaleCheckLine[]>()
  for (const line of lines) {
    const list = linesByEntry.get(line.journal_entry_id) ?? []
    list.push(line)
    linesByEntry.set(line.journal_entry_id, list)
  }
  const sales = new Set<string>()
  const undecided: string[] = []
  for (const [entryId, entryLines] of linesByEntry) {
    if (voucherBooksSale(entryLines, [])) sales.add(entryId)
    else undecided.push(entryId)
  }
  if (undecided.length > 0) {
    const lineAccounts = await invoiceLinePostingAccounts(supabase, invoiceId)
    for (const entryId of undecided) {
      if (voucherBooksSale(linesByEntry.get(entryId) ?? [], lineAccounts)) sales.add(entryId)
    }
  }
  return sales
}

/**
 * The TypeScript twin of invoice_settlement_side(): the 19xx debit for a
 * kontantmetod company's invoice that was never booked, the 151x credit for
 * every other invoice. A missing settings row is faktureringsmetoden, as in
 * the SQL COALESCE.
 */
export function invoiceSettlementSideFor(
  accountingMethod: string | null | undefined,
  journalEntryId: string | null | undefined,
): InvoiceSettlementSide {
  return (accountingMethod ?? 'accrual') === 'cash' && !journalEntryId
    ? BANK_DEBIT_SIDE
    : AR_CREDIT_SIDE
}

interface SettlementSideRow {
  settlement_side?: string | null
  account_prefix?: string | null
  entry_side?: string | null
}

/**
 * Ask the database which side settles `invoiceId`. When the function cannot
 * be read (a deploy that reaches the app before the migration, a transient
 * error), the twin answers from a direct read of the same two facts. When
 * even that read fails, the 151x credit: the side the RPC itself defaults
 * to, and a candidate list the RPC would never contradict with a moms-bearing
 * cash voucher.
 */
export async function resolveInvoiceSettlementSide(
  supabase: SupabaseClient,
  companyId: string,
  invoiceId: string,
): Promise<InvoiceSettlementSide> {
  const { data, error } = await supabase
    .rpc('invoice_settlement_side', {
      p_invoice_id: invoiceId,
      p_company_id: companyId,
    })
    .maybeSingle()

  const row = data as SettlementSideRow | null
  if (!error && row) {
    if (row.settlement_side === 'bank_debit') return BANK_DEBIT_SIDE
    if (row.settlement_side === 'ar_credit') return AR_CREDIT_SIDE
  }

  log.warn('invoice_settlement_side unavailable; deciding with the TypeScript twin', {
    companyId,
    invoiceId,
    message: error?.message,
  })

  const [{ data: settings, error: settingsError }, { data: invoice, error: invoiceError }] =
    await Promise.all([
      supabase
        .from('company_settings')
        .select('accounting_method')
        .eq('company_id', companyId)
        .maybeSingle(),
      supabase
        .from('invoices')
        .select('id, journal_entry_id')
        .eq('id', invoiceId)
        .eq('company_id', companyId)
        .maybeSingle(),
    ])
  if (settingsError || invoiceError || !invoice) {
    log.warn('settlement side fallback read failed; using the 151x credit', {
      companyId,
      invoiceId,
      message: settingsError?.message ?? invoiceError?.message,
    })
    return AR_CREDIT_SIDE
  }
  return invoiceSettlementSideFor(
    (settings as { accounting_method?: string | null } | null)?.accounting_method,
    (invoice as { journal_entry_id?: string | null }).journal_entry_id,
  )
}
