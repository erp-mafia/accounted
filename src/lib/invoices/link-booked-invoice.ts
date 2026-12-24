/**
 * "Koppla till verifikat" on a customer invoice: an issued invoice without a
 * verifikat, whose sale is already in the books, is linked to the verifikat
 * that booked it. Nothing is written to the journal. Bokför on such an
 * invoice would book the sale and the utgående moms a second time.
 *
 * The verifikat's own rules and the write are registerBookedInvoice's: asked
 * about an invoice the register already holds without a verifikat, it links
 * that row and changes nothing else on it. This door names the row by its id,
 * takes the invoices Bokför takes (book-service.ts) in SEK, and asks one
 * thing more. The invoice keeps the rows typed here, and a kreditfaktura
 * reverses them, so the verifikat must book what Bokför would have booked
 * (differsFromBokfor).
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { itemHasAccrual } from '@/lib/bookkeeping/accruals/account-suggestions'
import {
  findBookedVouchers,
  isAnInvoicesOwnVoucher,
  rankBookedVouchers,
  type BookedVoucherCandidate,
} from '@/lib/bookkeeping/booked-voucher-candidates'
import { isCreditNoteDocument } from '@/lib/bookkeeping/credit-note-state'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { CUSTOMER_RECEIVABLE_DEFAULT_ACCOUNT, isCustomerReceivableAccount } from '@/lib/bookkeeping/customer-receivable-lines'
import { coerceDimensionsBag, dimensionsBagKey } from '@/lib/bookkeeping/dimension-resolver'
import { buildInvoiceRegistrationLines } from '@/lib/bookkeeping/invoice-lines'
import { isBasRevenueAccount } from '@/lib/bookkeeping/result-account-ranges'
import { resolveCompanyEntityType } from '@/lib/company/entity-type'
import { anchorCustomerInvoiceDocument } from '@/lib/core/documents/customer-invoice-underlag'
import { standingStornoOf } from '@/lib/core/bookkeeping/storno-target'
import { dbError } from '@/lib/errors/db-error'
import { ORE_ROUNDING_ACCOUNT, ORE_TOLERANCE, roundOre } from '@/lib/money'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { ACCOUNT_TO_BOX } from '@/lib/vat/moms-box-mapping'
import { formatCurrency } from '@/lib/utils'
import type { EntityType, Invoice, InvoiceItem } from '@/types'
import { ROT_RUT_RECEIVABLE_ACCOUNT } from './apply-invoice-payment'
import { invoiceAwaitsBooking } from './awaits-booking'
import { standingSaleOf } from './book-invoice-deferred'
import {
  isReceivableOf,
  planBookedInvoiceRegistration,
  receivableForeignCurrency,
  registerBookedInvoice,
  type BookedInvoiceVoucherLine,
  type RegisterBookedInvoiceInput,
} from './register-booked-invoice'
import { REGISTER_BOOKED_INVOICE_MODE } from './register-booked-invoice-mode'
import { registrationVoucherLabel, voucherCorroborationWarnings } from './register-booked-rules'

type Failure = Extract<OperationOutcome<never>, { ok: false }>
type LinkableInvoice = Invoice & { customer_id: string; invoice_number: string; items: InvoiceItem[] }

async function readLinkableInvoice(
  supabase: SupabaseClient,
  companyId: string,
  invoiceId: string,
): Promise<{ ok: true; invoice: LinkableInvoice; entityType: EntityType } | Failure> {
  const [invoiceRes, settingsRes] = await Promise.all([
    supabase
      .from('invoices')
      .select('*, items:invoice_items(*)')
      .eq('id', invoiceId)
      .eq('company_id', companyId)
      .maybeSingle(),
    supabase.from('company_settings').select('accounting_method, entity_type').eq('company_id', companyId).maybeSingle(),
  ])
  if (invoiceRes.error) throw dbError(invoiceRes.error)
  if (settingsRes.error) throw dbError(settingsRes.error)

  const invoice = invoiceRes.data as LinkableInvoice | null
  if (!invoice) return { ok: false, code: 'INVOICE_NOT_FOUND' }
  if (invoice.journal_entry_id) return { ok: false, code: 'INVOICE_BOOK_ALREADY_BOOKED' }
  // A received självfaktura carries the customer's number, not one of ours,
  // and the registration finds an invoice by ours.
  if ((invoice.document_type ?? 'invoice') !== 'invoice' || isCreditNoteDocument(invoice) || !invoice.invoice_number || !invoice.customer_id) {
    return { ok: false, code: 'INVOICE_BOOK_NOT_BOOKABLE' }
  }
  // Of what the Bokför step asks, only the status is left.
  if (!invoiceAwaitsBooking(invoice)) {
    return { ok: false, code: 'INVOICE_BOOK_INVALID_STATUS', details: { currentStatus: invoice.status } }
  }
  const settings = settingsRes.data as { accounting_method: string | null; entity_type: EntityType | null } | null
  if (settings?.accounting_method === 'cash') return { ok: false, code: 'INVOICE_REGISTER_CASH_METHOD' }
  // An SIE verifikat books the receivable in kronor only, so it cannot say
  // that it is the invoice's own in another currency.
  if (!isLedgerCurrency(invoice.currency)) {
    return {
      ok: false,
      code: 'INVOICE_REGISTER_FOREIGN_CURRENCY',
      details: { currency: invoice.currency },
      messageSv: 'Fakturan är i utländsk valuta. Än så länge kan bara fakturor i SEK kopplas till ett verifikat.',
      messageEn: 'The invoice is in a foreign currency. Only invoices in SEK can be linked to a voucher for now.',
    }
  }
  // Its periodisering is created with its own verifikat, and a kreditfaktura
  // takes the amount from the 29xx account that verifikat would have used.
  if ((invoice.items ?? []).some(itemHasAccrual)) {
    return {
      ok: false,
      code: 'INVOICE_BOOK_NOT_BOOKABLE',
      messageSv: 'Fakturan har periodiserade rader. Den kan inte kopplas till ett verifikat än.',
      messageEn: 'The invoice has accrued rows. It cannot be linked to a voucher yet.',
    }
  }
  const entityType = await resolveCompanyEntityType(supabase, companyId, settings?.entity_type)
  return { ok: true, invoice: { ...invoice, items: invoice.items ?? [] }, entityType }
}

/** BAS 26xx: every VAT account. */
const VAT_PREFIX = '26'

type SaleLine = Pick<BookedInvoiceVoucherLine, 'account_number' | 'debit_amount' | 'credit_amount'> & { dimensions?: unknown }

/**
 * What a line says of a sale: the customer's part of the receivable or
 * Skatteverket's (ROT/RUT), the moms of one ruta, the revenue, or for any
 * other account the account itself, which no sale of ours books. The
 * öresavrundning counts with the receivable, whose other half it is: 1510 at
 * 1 250 less 0,25 on 3740 is an invoice of 1 249,75.
 */
function partOf(account: string): string {
  if (account === ORE_ROUNDING_ACCOUNT) return 'receivable'
  if (isCustomerReceivableAccount(account)) return account === ROT_RUT_RECEIVABLE_ACCOUNT ? account : 'receivable'
  return isBasRevenueAccount(account) ? 'revenue' : (ACCOUNT_TO_BOX[account] ?? account)
}

/** The net credit of the lines per key; lines whose key is null are left out. */
function netCreditBy(lines: readonly SaleLine[], keyOf: (account: string, line: SaleLine) => string | null): Map<string, number> {
  const nets = new Map<string, number>()
  for (const line of lines) {
    const key = keyOf(String(line.account_number), line)
    if (key !== null) nets.set(key, roundOre((nets.get(key) ?? 0) + Number(line.credit_amount ?? 0) - Number(line.debit_amount ?? 0)))
  }
  return nets
}

/** Whether any key's net differs by more than the slack. */
const netsDiffer = (ours: ReadonlyMap<string, number>, theirs: ReadonlyMap<string, number>, slack: number): boolean =>
  [...new Set([...ours.keys(), ...theirs.keys()])].some((key) => Math.abs(roundOre((ours.get(key) ?? 0) - (theirs.get(key) ?? 0))) > slack)

const UNSTATED = 'unstated'
/** The kind of sale a revenue account states by its ruta (05 with moms, 35 to 42 without); an account of the company's own states none. */
const kindOf = (account: string) => (partOf(account) === 'revenue' ? (ACCOUNT_TO_BOX[account] ?? UNSTATED) : null)

/** The lines Bokför would post for the invoice, at its exact total (no accrued rows: readLinkableInvoice). */
const bokforLines = (invoice: LinkableInvoice, entityType: EntityType) => buildInvoiceRegistrationLines(invoice, entityType)

/** At most half an öre for each row, and half for the sum. */
const roundingSlackOf = (invoice: LinkableInvoice) => (invoice.items.length + 1) * ORE_TOLERANCE

/**
 * Whether the verifikat books something else than Bokför would for the
 * invoice: another share on Skatteverket, moms at another rate or amount,
 * another revenue, or an account no sale books (a refund puts 1510 against
 * the bank). Nor another kind of sale: what one side states must be stated,
 * or left unstated, on the other. Which account the revenue is on may differ,
 * and so may the öre between moms rounded per row, as here, and on the sum.
 */
function differsFromBokfor(invoice: LinkableInvoice, expected: readonly SaleLine[], booked: readonly SaleLine[]): boolean {
  const roundingSlack = roundingSlackOf(invoice)
  const differ = (keyOf: (account: string) => string | null, slackKey?: string) => {
    const [ours, theirs] = [netCreditBy(expected, keyOf), netCreditBy(booked, keyOf)]
    return [...new Set([...ours.keys(), ...theirs.keys()])].some((key) => {
      if (key === slackKey) return false
      const gap = roundOre((ours.get(key) ?? 0) - (theirs.get(key) ?? 0))
      // A rabatt on an account that states no kind nets below zero, and explains no gap.
      const unstated = slackKey ? Math.max(0, (gap > 0 ? theirs : ours).get(slackKey) ?? 0) : 0
      return Math.abs(gap) > unstated + roundingSlack
    })
  }
  return differ(partOf) || differ(kindOf, UNSTATED)
}

/** The verifikat the invoice can be linked to, the likeliest first. */
export async function invoiceBookedVouchers(
  supabase: SupabaseClient,
  companyId: string,
  invoiceId: string,
): Promise<{ ok: true; candidates: BookedVoucherCandidate[] } | Failure> {
  const read = await readLinkableInvoice(supabase, companyId, invoiceId)
  if (!read.ok) return read
  const { invoice, entityType } = read

  const expected = bokforLines(invoice, entityType)
  const found = await findBookedVouchers(supabase, companyId, {
    ledger: 'customer',
    isAmount: (net) => isReceivableOf({ ...invoice, total: Number(invoice.total) }, net),
    invoiceDate: invoice.invoice_date,
  })
  const booksInvoice = found.filter(({ lines }) => !receivableForeignCurrency(lines) && !differsFromBokfor(invoice, expected, lines))
  if (booksInvoice.length === 0) return { ok: true, candidates: [] }

  const { data: holders, error } = await readInSlices<{ journal_entry_id: string }>(
    booksInvoice.map(({ entry }) => entry.id),
    (ids) => supabase.from('invoices').select('journal_entry_id').eq('company_id', companyId).in('journal_entry_id', ids),
  )
  if (error) throw dbError(error)
  const taken = new Set(holders.map((row) => row.journal_entry_id))

  const candidates = booksInvoice
    .filter(({ entry }) => !taken.has(entry.id))
    .map(({ entry, lines, warnings: takenBack }): BookedVoucherCandidate => {
      const label = registrationVoucherLabel(entry)
      return {
        journal_entry_id: entry.id,
        label,
        entry_date: entry.entry_date,
        description: entry.description,
        warnings: [
          ...takenBack,
          ...voucherCorroborationWarnings({
            label,
            entryDate: entry.entry_date,
            invoiceDate: invoice.invoice_date,
            texts: [entry.description, ...lines.map((line) => line.line_description)],
            references: [invoice.invoice_number],
          }),
          ...accountWarnings(label, expected, lines, roundingSlackOf(invoice)),
        ],
      }
    })
  return { ok: true, candidates: rankBookedVouchers(candidates, invoice.invoice_date) }
}

/**
 * What stays behind once the invoice is paid or credited here, said before the
 * link: both clear 1510 whatever 151x account the sale stands on, and a
 * kreditfaktura reverses the invoice's own revenue account, moms, and projects
 * and kostnadsställen.
 */
function accountWarnings(
  label: string,
  expected: readonly SaleLine[],
  booked: readonly SaleLine[],
  roundingSlack: number,
): BookedVoucherCandidate['warnings'] {
  const warnings: BookedVoucherCandidate['warnings'] = []
  const netByReceivable = netCreditBy(booked, (account) =>
    isCustomerReceivableAccount(account) && account !== ROT_RUT_RECEIVABLE_ACCOUNT ? account : null,
  )
  const otherReceivables = [...netByReceivable]
    .filter(([account, net]) => account !== CUSTOMER_RECEIVABLE_DEFAULT_ACCOUNT && Math.abs(net) > ORE_TOLERANCE)
    .map(([account]) => account)
    .sort()
    .join(', ')
  if (otherReceivables) {
    warnings.push({
      code: 'LINK_RECEIVABLE_ACCOUNT',
      message_sv: `Verifikation ${label} bokför kundfordran på ${otherReceivables}, men betalningar och kreditfakturor i Accounted bokförs mot ${CUSTOMER_RECEIVABLE_DEFAULT_ACCOUNT}: saldot står kvar tills det förs över till ${CUSTOMER_RECEIVABLE_DEFAULT_ACCOUNT}.`,
      message_en: `Verifikat ${label} books the receivable on ${otherReceivables}, but payments and credit notes in Accounted clear ${CUSTOMER_RECEIVABLE_DEFAULT_ACCOUNT}: that balance stays until it is moved to ${CUSTOMER_RECEIVABLE_DEFAULT_ACCOUNT}.`,
    })
  }

  const revenueBy = (keyOf: (account: string, line: SaleLine) => string) =>
    [expected, booked].map((lines) => netCreditBy(lines, (account, line) => (partOf(account) === 'revenue' ? keyOf(account, line) : null)))
  const [ourRevenue, theirRevenue] = revenueBy((account) => account)
  if (netsDiffer(ourRevenue, theirRevenue, roundingSlack)) {
    const accountsOf = (nets: ReadonlyMap<string, number>) => [...nets.keys()].sort().join(', ')
    // The same accounts with other amounts: the amounts are what tells them apart.
    const sameAccounts = accountsOf(ourRevenue) === accountsOf(theirRevenue)
    const stated = (nets: ReadonlyMap<string, number>) =>
      sameAccounts ? [...nets.keys()].sort().map((account) => `${account} (${formatCurrency(nets.get(account) ?? 0)})`).join(', ') : accountsOf(nets)
    const [ours, theirs] = [stated(ourRevenue), stated(theirRevenue)]
    warnings.push({
      code: 'LINK_REVENUE_ACCOUNT',
      message_sv: `Verifikation ${label} bokför försäljningen på ${theirs}, men fakturans rader står på ${ours}: krediterar du fakturan i Accounted vänds ${ours}.`,
      message_en: `Verifikat ${label} books the sale on ${theirs}, but the invoice's rows are on ${ours}: a credit note in Accounted reverses ${ours}.`,
    })
  }

  // The öre differsFromBokfor lets through.
  const vatOf = (lines: readonly SaleLine[]) => netCreditBy(lines, (account) => (account.startsWith(VAT_PREFIX) ? VAT_PREFIX : null)).get(VAT_PREFIX) ?? 0
  const [ourVat, theirVat] = [vatOf(expected), vatOf(booked)]
  if (ourVat !== theirVat) {
    warnings.push({
      code: 'LINK_VAT_AMOUNT',
      message_sv: `Verifikation ${label} bokför ${formatCurrency(theirVat)} i moms, men fakturan har ${formatCurrency(ourVat)}: krediterar du fakturan i Accounted vänds ${formatCurrency(ourVat)}.`,
      message_en: `Verifikat ${label} books ${formatCurrency(theirVat)} of VAT, but the invoice has ${formatCurrency(ourVat)}: a credit note in Accounted reverses ${formatCurrency(ourVat)}.`,
    })
  }

  // The revenue only: it is what a report per project or kostnadsställe reads,
  // and an SIE file often leaves the receivable and the moms untagged.
  const [ourSplit, theirSplit] = revenueBy((_account, line) => dimensionsBagKey(coerceDimensionsBag(line.dimensions)))
  if (netsDiffer(ourSplit, theirSplit, roundingSlack)) {
    warnings.push({
      code: 'LINK_DIMENSIONS',
      message_sv: `Verifikation ${label} bokför inte försäljningen på samma projekt eller kostnadsställe som fakturans rader: krediterar du fakturan i Accounted vänds det som står på fakturan.`,
      message_en: `Verifikat ${label} does not book the sale on the same project or cost centre as the invoice's rows: a credit note in Accounted reverses what the invoice says.`,
    })
  }
  return warnings
}

/** Why the verifikat, as it stands now, does not book the invoice's sale; null when it does. */
async function saleRefusal(
  supabase: SupabaseClient,
  companyId: string,
  { invoice, entityType }: { invoice: LinkableInvoice; entityType: EntityType },
  journalEntryId: string,
): Promise<Failure | null> {
  const [entryRes, linesRes, storno] = await Promise.all([
    supabase.from('journal_entries').select('status, source_type, source_id').eq('id', journalEntryId).eq('company_id', companyId).maybeSingle(),
    supabase.from('journal_entry_lines').select('account_number, debit_amount, credit_amount, currency').eq('journal_entry_id', journalEntryId),
    standingStornoOf(supabase, companyId, journalEntryId),
  ])
  if (entryRes.error) throw dbError(entryRes.error)
  if (linesRes.error) throw dbError(linesRes.error)
  const entry = entryRes.data as { status: string; source_type: string | null; source_id: string | null } | null
  if (entry?.status !== 'posted' || storno) return { ok: false, code: 'INVOICE_REGISTER_VOUCHER_NOT_POSTED' }
  if (isAnInvoicesOwnVoucher('customer', entry)) return { ok: false, code: 'INVOICE_REGISTER_VOUCHER_TAKEN' }
  const lines = (linesRes.data ?? []) as BookedInvoiceVoucherLine[]
  const currency = receivableForeignCurrency(lines)
  if (currency) return { ok: false, code: 'INVOICE_REGISTER_FOREIGN_CURRENCY', details: { currency } }
  if (!differsFromBokfor(invoice, bokforLines(invoice, entityType), lines)) return null
  return {
    ok: false,
    code: 'INVOICE_REGISTER_VOUCHER_NOT_SALE',
    messageSv: 'Verifikatet bokför inte samma försäljning som fakturan: momsen, ROT/RUT-delen eller kontona skiljer sig. Välj fakturans eget verifikat.',
    messageEn: 'The voucher does not book the same sale as the invoice: the VAT, the ROT/RUT share or the accounts differ. Pick the invoice\'s own voucher.',
  }
}

export async function linkInvoiceToBookedVoucher(
  ctx: OperationContext,
  invoiceId: string,
  journalEntryId: string,
): Promise<{ ok: true; journalEntryId: string; voucher: string } | Failure> {
  const { supabase, companyId, userId, log } = ctx
  const read = await readLinkableInvoice(supabase, companyId, invoiceId)
  if (!read.ok) return read
  const { invoice } = read

  // Its own sale can stand while the invoice names none; Bokför hands it back.
  const standing = await standingSaleOf(supabase, companyId, invoice, log)
  if (!standing.ok) {
    return standing.refusal
      ? { ok: false, code: standing.refusal.code, details: { ...standing.refusal.details } }
      : { ok: false, code: 'INVOICE_BOOK_FAILED' }
  }
  if (standing.entry) return { ok: false, code: 'INVOICE_BOOK_ALREADY_BOOKED' }

  const total = Number(invoice.total)
  const input: RegisterBookedInvoiceInput = {
    mode: REGISTER_BOOKED_INVOICE_MODE,
    customer_id: invoice.customer_id,
    invoice_number: invoice.invoice_number,
    invoice_date: invoice.invoice_date,
    due_date: invoice.due_date,
    journal_entry_id: journalEntryId,
    total,
    // The row keeps its own payments: a linked invoice takes nothing but the link.
    remaining_amount: total,
  }
  const planned = await planBookedInvoiceRegistration(supabase, companyId, input)
  if (!planned.ok) return { ok: false, code: planned.code, details: planned.details }

  const refusal = await saleRefusal(supabase, companyId, read, journalEntryId)
  if (refusal) return refusal

  const registered = await registerBookedInvoice(supabase, companyId, userId, input)
  if (!registered.ok) return { ok: false, code: registered.code, details: registered.details }

  // Asked once more now that the link is written: its foreign key waits for a
  // radrättelse or the undo of an SIE import that holds the verifikat (both
  // lock it FOR UPDATE), so what one of them changed since the check above is
  // seen here, and the link is taken back. Also when the answer cannot be
  // read: a link nobody has checked would refuse the retry as already booked.
  const takeBack = async () => {
    const clear = () =>
      supabase
        .from('invoices')
        .update({ journal_entry_id: null })
        .eq('id', invoiceId)
        .eq('company_id', companyId)
        .eq('journal_entry_id', journalEntryId)
    let { error } = await clear()
    if (error) ({ error } = await clear())
    if (!error) return
    log.error('take-back of a voucher link failed: the invoice may name a verifikat that does not book it', error, { companyId, invoiceId, journalEntryId })
    throw dbError(error)
  }
  let changed: Failure | null
  try {
    changed = await saleRefusal(supabase, companyId, read, journalEntryId)
  } catch (err) {
    await takeBack()
    throw err
  }
  if (changed) {
    await takeBack()
    return changed
  }

  // The delivered PDF becomes the verifikat's underlag, as after Bokför.
  await anchorCustomerInvoiceDocument(supabase, companyId, invoiceId, userId)

  return { ok: true, journalEntryId, voucher: registered.plan.voucher.label }
}
