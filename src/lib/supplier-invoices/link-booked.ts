/**
 * "Koppla till verifikat" on a supplier invoice: an invoice registered here
 * without a verifikat, whose purchase is already in the books (an SIE file
 * brought it, or it was booked by hand), is linked to the verifikat that
 * booked it. Nothing is written to the journal. Bokför on such an invoice
 * would book the cost and the ingående moms a second time.
 *
 * The end state is the one registerBookedSupplierInvoice writes for an
 * invoice that is not here yet, and the verifikat is judged by the same rule
 * (judgeSupplierVoucher). The invoice therefore takes the verifikat's rows,
 * net, moms and dimensions in place of its own: a kreditfaktura reverses the
 * rows, so rows typed on another account than the verifikat booked would
 * credit the wrong one. Its total, dates, supplier, numbers and document
 * stay. One database function writes it all or nothing.
 *
 * Which invoices: the ones Bokför takes (book-service.ts), in SEK and under
 * faktureringsmetoden, without periodised rows. Not a självfaktura: its rows
 * are the document we issued. Nor a link that would take away a förattest an unattested invoice
 * needs, which the project on its rows decides.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import {
  findBookedVouchers,
  isAnInvoicesOwnVoucher,
  rankBookedVouchers,
  type BookedVoucherCandidate,
} from '@/lib/bookkeeping/booked-voucher-candidates'
import { itemHasAccrual } from '@/lib/bookkeeping/accruals/account-suggestions'
import { isLedgerCurrency } from '@/lib/bookkeeping/currency-utils'
import { anchorSupplierInvoiceDocument } from '@/lib/core/documents/supplier-invoice-underlag'
import { dbError } from '@/lib/errors/db-error'
import { ORE_TOLERANCE } from '@/lib/money'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import type { SupplierInvoice, SupplierInvoiceItem } from '@/types'
import { invoiceNeedsAttest, invoiceProjects, policyRoutesProjects, preAttestGroups } from './attest-policy'
import { loadAttestPolicy } from './attest-policy-read'
import { SUPPLIER_INVOICE_BOOKABLE_STATUSES } from './book-service'
import {
  judgeSupplierVoucher,
  type BookedSupplierInvoiceVoucherLine,
  type JudgedSupplierVoucher,
  type SupplierInvoiceToMatch,
  type SupplierVoucherHolder,
  type SupplierVoucherRow,
} from './register-booked'
import { findStandingRegistration } from './standing-registration'

type Failure = Extract<OperationOutcome<never>, { ok: false }>

type LinkableInvoice = Pick<
  SupplierInvoice,
  | 'id'
  | 'user_id'
  | 'supplier_id'
  | 'status'
  | 'is_credit_note'
  | 'is_self_billed'
  | 'currency'
  | 'total'
  | 'total_sek'
  | 'exchange_rate'
  | 'supplier_invoice_number'
  | 'payment_reference'
  | 'invoice_date'
  | 'registration_journal_entry_id'
  | 'approved_at'
  | 'default_dimensions'
  | 'updated_at'
> & { items: Array<Pick<SupplierInvoiceItem, 'dimensions' | 'accrual_period_start' | 'accrual_period_end'>> | null }

async function readLinkableInvoice(
  supabase: SupabaseClient,
  companyId: string,
  supplierInvoiceId: string,
): Promise<{ ok: true; invoice: LinkableInvoice; accountingMethod: string | null } | Failure> {
  const [invoiceRes, settingsRes] = await Promise.all([
    supabase
      .from('supplier_invoices')
      .select(
        'id, user_id, supplier_id, status, is_credit_note, is_self_billed, currency, total, total_sek, exchange_rate, supplier_invoice_number, payment_reference, invoice_date, registration_journal_entry_id, approved_at, default_dimensions, updated_at, items:supplier_invoice_items(dimensions, accrual_period_start, accrual_period_end)',
      )
      .eq('id', supplierInvoiceId)
      .eq('company_id', companyId)
      .maybeSingle(),
    supabase.from('company_settings').select('accounting_method').eq('company_id', companyId).maybeSingle(),
  ])
  if (invoiceRes.error) throw dbError(invoiceRes.error)
  if (settingsRes.error) throw dbError(settingsRes.error)

  const invoice = invoiceRes.data as LinkableInvoice | null
  if (!invoice) return { ok: false, code: 'SI_NOT_FOUND' }
  if (invoice.registration_journal_entry_id) return { ok: false, code: 'SI_BOOK_ALREADY_BOOKED' }
  if (invoice.is_credit_note) return { ok: false, code: 'SI_BOOK_NOT_BOOKABLE' }
  if (invoice.is_self_billed) {
    return {
      ok: false,
      code: 'SI_BOOK_NOT_BOOKABLE',
      messageSv: 'En självfaktura kan inte kopplas till ett verifikat: dess rader är fakturan som leverantören har fått.',
      messageEn: 'A self-billing invoice cannot be linked to a voucher: its rows are the invoice the supplier received.',
    }
  }
  // Its periodisering is created with its own verifikat, from the rows a link replaces.
  if ((invoice.items ?? []).some(itemHasAccrual)) {
    return {
      ok: false,
      code: 'SI_BOOK_NOT_BOOKABLE',
      messageSv: 'Fakturan har periodiserade rader. Den kan inte kopplas till ett verifikat än.',
      messageEn: 'The invoice has accrued rows. It cannot be linked to a voucher yet.',
    }
  }
  if (!SUPPLIER_INVOICE_BOOKABLE_STATUSES.includes(invoice.status)) {
    return { ok: false, code: 'SI_BOOK_INVALID_STATUS', details: { currentStatus: invoice.status } }
  }
  const accountingMethod = (settingsRes.data as { accounting_method: string | null } | null)?.accounting_method ?? null
  if (accountingMethod === 'cash') {
    return { ok: false, code: 'SI_REGISTER_CASH_METHOD' }
  }
  if (!isLedgerCurrency(invoice.currency)) {
    return { ok: false, code: 'SI_REGISTER_FOREIGN_CURRENCY', details: { currency: invoice.currency } }
  }
  return { ok: true, invoice, accountingMethod }
}

/**
 * The invoice as a verifikat is judged against it. A number the supplier
 * reuses is stored as the payment reference. The ankomstnummer is Accounted's
 * own here, so a verifikat from another system that holds it means another one.
 */
function toMatch(invoice: LinkableInvoice): SupplierInvoiceToMatch {
  return {
    total: Number(invoice.total),
    invoiceDate: invoice.invoice_date,
    references: [invoice.supplier_invoice_number, invoice.payment_reference].filter(Boolean),
  }
}

/** The supplier invoices that already name one of the verifikat as their registration, by verifikat. */
async function holdersOf(
  supabase: SupabaseClient,
  companyId: string,
  journalEntryIds: string[],
): Promise<Map<string, SupplierVoucherHolder>> {
  const { data, error } = await readInSlices<SupplierVoucherHolder & { registration_journal_entry_id: string }>(journalEntryIds, (ids) =>
    supabase
      .from('supplier_invoices')
      .select('id, supplier_invoice_number, arrival_number, registration_journal_entry_id')
      .eq('company_id', companyId)
      .in('registration_journal_entry_id', ids),
  )
  if (error) throw dbError(error)
  return new Map(data.map((row) => [row.registration_journal_entry_id, row]))
}

/** The verifikat the invoice can be linked to, the likeliest first. */
export async function supplierInvoiceBookedVouchers(
  supabase: SupabaseClient,
  companyId: string,
  supplierInvoiceId: string,
): Promise<{ ok: true; candidates: BookedVoucherCandidate[] } | Failure> {
  const read = await readLinkableInvoice(supabase, companyId, supplierInvoiceId)
  if (!read.ok) return read
  const match = toMatch(read.invoice)

  const found = await findBookedVouchers(supabase, companyId, {
    ledger: 'supplier',
    isAmount: (net) => Math.abs(net - match.total) <= ORE_TOLERANCE,
    invoiceDate: match.invoiceDate,
  })
  if (found.length === 0) return { ok: true, candidates: [] }
  const [holders, dropsPreAttest] = await Promise.all([
    holdersOf(supabase, companyId, found.map(({ entry }) => entry.id)),
    preAttestCheck(supabase, companyId, read),
  ])

  const candidates: BookedVoucherCandidate[] = []
  for (const { entry, lines, warnings: takenBack } of found) {
    const verdict = judgeSupplierVoucher(entry.id, entry, lines, holders.get(entry.id), match)
    if (!verdict.ok) continue
    const { voucher } = verdict.judged
    const warnings = [...takenBack, ...verdict.judged.warnings]
    candidates.push({
      journal_entry_id: voucher.journalEntryId,
      label: voucher.label,
      entry_date: voucher.entryDate,
      description: voucher.description,
      // Offered all the same: left out, the dialog would say that no verifikat fits.
      warnings: dropsPreAttest(verdict.judged)
        ? [...warnings, { code: 'LINK_PRE_ATTEST', message_sv: PRE_ATTEST_REFUSAL.messageSv, message_en: PRE_ATTEST_REFUSAL.messageEn }]
        : warnings,
    })
  }
  return { ok: true, candidates: rankBookedVouchers(candidates, match.invoiceDate) }
}

/** Said in the dialog before the click, and the link's refusal. */
const PRE_ATTEST_REFUSAL = {
  messageSv: 'Verifikatet bokför inte fakturan på samma projekt som fakturans rader, och projektet avgör vem som ska förattestera den. Attestera fakturan först och koppla den sedan.',
  messageEn: 'The voucher does not book the invoice on the same project as its own rows, and the project decides who must pre-approve it. Approve the invoice first, then link it.',
}

/** Tells whether a förattest that the projects on the invoice's own rows ask for falls away with a verifikat's rows. */
async function preAttestCheck(
  supabase: SupabaseClient,
  companyId: string,
  { invoice, accountingMethod }: { invoice: LinkableInvoice; accountingMethod: string | null },
): Promise<(judged: JudgedSupplierVoucher) => boolean> {
  if (invoice.approved_at) return () => false
  const policy = await loadAttestPolicy(supabase, companyId)
  if (!policyRoutesProjects(policy) || !invoiceNeedsAttest(policy, accountingMethod, { ...invoice, total: Number(invoice.total) })) return () => false
  const groups = (dimensions: unknown, rows: ReadonlyArray<{ dimensions?: unknown }>) =>
    preAttestGroups(policy, { projects: invoiceProjects(dimensions, rows) }).map((group) => JSON.stringify(group))
  const needed = groups(invoice.default_dimensions, invoice.items ?? [])
  return (judged) => {
    const kept = new Set(groups(judged.defaultDimensions, judged.rows))
    return needed.some((group) => !kept.has(group))
  }
}

export async function linkSupplierInvoiceToBookedVoucher(
  { supabase, companyId }: OperationContext,
  supplierInvoiceId: string,
  journalEntryId: string,
): Promise<{ ok: true; journalEntryId: string; voucher: string } | Failure> {
  const read = await readLinkableInvoice(supabase, companyId, supplierInvoiceId)
  if (!read.ok) return read
  const { invoice } = read

  // Its own registration can stand while the invoice names none; Bokför hands
  // it back (standing-registration.ts), and a second verifikat is never put
  // beside it.
  if (await findStandingRegistration(supabase, companyId, supplierInvoiceId)) {
    return { ok: false, code: 'SI_BOOK_ALREADY_BOOKED' }
  }

  const [voucherRes, linesRes, holders] = await Promise.all([
    supabase
      .from('journal_entries')
      .select('id, voucher_series, voucher_number, entry_date, description, status, source_type, source_id')
      .eq('id', journalEntryId)
      .eq('company_id', companyId)
      .maybeSingle(),
    // Read with the entry, used only once the entry is known to be this company's.
    supabase
      .from('journal_entry_lines')
      .select('id, account_number, debit_amount, credit_amount, currency, line_description, dimensions')
      .eq('journal_entry_id', journalEntryId)
      .order('sort_order', { ascending: true }),
    holdersOf(supabase, companyId, [journalEntryId]),
  ])
  if (voucherRes.error) throw dbError(voucherRes.error)
  if (linesRes.error) throw dbError(linesRes.error)

  const voucher = voucherRes.data as (SupplierVoucherRow & { source_id: string | null }) | null
  const lines = (linesRes.data ?? []) as Array<BookedSupplierInvoiceVoucherLine & { id: string }>
  const verdict = judgeSupplierVoucher(journalEntryId, voucher, lines, holders.get(journalEntryId), toMatch(invoice))
  if (!verdict.ok) return { ok: false, code: verdict.code, details: verdict.details }
  if (voucher && isAnInvoicesOwnVoucher('supplier', voucher)) return { ok: false, code: 'SI_REGISTER_VOUCHER_TAKEN' }
  const { judged } = verdict

  const dropsPreAttest = await preAttestCheck(supabase, companyId, read)
  if (dropsPreAttest(judged)) return { ok: false, code: 'SI_BOOK_NOT_BOOKABLE', ...PRE_ATTEST_REFUSAL }

  const { data: refusal, error } = await supabase.rpc('link_supplier_invoice_registration_voucher', {
    p_company_id: companyId,
    p_supplier_invoice_id: supplierInvoiceId,
    p_journal_entry_id: journalEntryId,
    // The lines judged above, each with its dimensions: a radrättelse or a
    // changed dimension since then is refused.
    p_lines: Object.fromEntries(lines.map((line) => [line.id, line.dimensions ?? {}])),
    // The invoice judged above: one that changed since, as when it was moved to
    // another supplier, is refused.
    p_updated_at: invoice.updated_at,
    p_statuses: SUPPLIER_INVOICE_BOOKABLE_STATUSES,
    p_subtotal: judged.subtotal,
    p_vat_amount: judged.vatAmount,
    p_vat_treatment: judged.vatTreatment,
    p_default_dimensions: judged.defaultDimensions,
    p_rows: judged.rows.map(({ description, amount, account_number, dimensions }) => ({
      description,
      amount,
      account_number,
      dimensions,
    })),
  })
  if (error) throw dbError(error)
  if (refusal === 'SI_BOOK_CONFLICT') {
    return {
      ok: false,
      code: refusal,
      messageSv: 'Fakturan eller verifikatet ändrades samtidigt av någon annan. Ladda om sidan och försök igen.',
      messageEn: 'The invoice or the voucher was changed at the same time by someone else. Reload the page and try again.',
    }
  }
  if (refusal) return { ok: false, code: refusal as string }

  // The supplier's document becomes the verifikat's underlag, as after Bokför.
  await anchorSupplierInvoiceDocument(supabase, companyId, supplierInvoiceId)

  return { ok: true, journalEntryId, voucher: judged.voucher.label }
}
