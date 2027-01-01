/**
 * The personbil question before bank rows are booked without typed lines:
 * leasing or hire of a personbil booked with more than half its moms as
 * ingående moms, or a refund of one that takes back more than half
 * (personbilVatAboveHalf in lib/bookkeeping/voucher-plausibility.ts, the one
 * rule).
 *
 * A typed verifikat is asked by the confirm-before-posting guard
 * (lib/bookkeeping/voucher-warnings-guard.ts). The dashboard's categorize and
 * samlingsverifikat doors build their lines on the server, so they ask here
 * and book once the person has confirmed. An agent and an integration have no
 * person at the click: a proposal carries the same text as a note for the
 * one who approves it, and a v1 booking goes through with it in its answer,
 * never a refusal.
 *
 * The cheap question comes first: only a booking that names a personbil
 * account pays for the dry run.
 *
 * A check that cannot be made is null, logged: it never stops a booking a
 * person or an integration asked for. The autopilot asks with
 * personbilVatOfCategorize, which throws, or says that there were no lines to
 * judge: a row nobody chose to book waits.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { mappingRuleAccount } from '@/lib/bookkeeping/bank-leg'
import { isPersonbilLeaseOrHireAccount } from '@/lib/bookkeeping/personbil-accounts'
import { personbilVatAboveHalf, type VoucherWarning } from '@/lib/bookkeeping/voucher-plausibility'
import type { OperationContext } from '@/lib/operations/types'
import type { BookingTemplateLibraryLine, LinePatternEntry } from '@/types'
import type { BulkBookInput } from './bulk-book'
import { bulkBookLines, bulkBookPreviewLines } from './bulk-book-lines'
import { categorizeBookingLines, type CategorizeBookingLinesOptions } from './categorize-booking-lines'
import type { CategorizeInput } from './categorize-core'

/**
 * The warning the person has to confirm before one bank row is booked, or
 * null: the booking names no personbil account, would post nothing or be
 * refused anyway, or deducts or takes back what the rule allows.
 */
export async function personbilVatCategorizeWarning(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  transactionId: string,
  booking: CategorizeInput,
  options: CategorizeBookingLinesOptions,
): Promise<VoucherWarning | null> {
  try {
    const asked = await personbilVatOfCategorize(supabase, userId, companyId, transactionId, booking, options)
    return asked === 'no_lines' ? null : asked
  } catch (err) {
    options.log.warn('personbil VAT check failed before a category booking (continuing)', {
      transactionId,
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}

/**
 * The same warning, for a caller that must not book when it cannot be read: a
 * failed check throws, and a booking on a personbil account whose dry run gives
 * no lines (refused, or nothing to post) is 'no_lines', not a no.
 */
export async function personbilVatOfCategorize(
  supabase: SupabaseClient,
  userId: string,
  companyId: string,
  transactionId: string,
  booking: CategorizeInput,
  options: CategorizeBookingLinesOptions,
): Promise<VoucherWarning | 'no_lines' | null> {
  if (!(await accountsNamed(supabase, companyId, booking)).some(isPersonbilLeaseOrHireAccount)) return null
  const lines = await categorizeBookingLines(supabase, userId, companyId, transactionId, booking, options)
  if (!lines) return 'no_lines'
  return personbilVatAboveHalf(lines, isPersonbilLeaseOrHireAccount)
}

/**
 * The warning before bank rows are booked into a new samlingsverifikat, or
 * null. Typed lines are judged as they are, a saved template's once the
 * booking's own dry run has built them.
 */
export async function personbilVatBulkBookWarning(ctx: OperationContext, body: BulkBookInput): Promise<VoucherWarning | null> {
  if (body.manual_lines) return personbilVatAboveHalf(body.manual_lines, isPersonbilLeaseOrHireAccount)
  if (!body.template_id) return null
  try {
    const { data, error } = await ctx.supabase.from('booking_template_library').select('lines').eq('id', body.template_id).maybeSingle()
    if (error) throw new Error(error.message)
    const template = data as { lines: BookingTemplateLibraryLine[] | null } | null
    if (!template?.lines?.some((line) => isPersonbilLeaseOrHireAccount(line.account))) return null
    const lines = await bulkBookLines(ctx, body)
    return lines && personbilVatAboveHalf(lines, isPersonbilLeaseOrHireAccount)
  } catch (err) {
    ctx.log.warn('personbil VAT check failed before a samlingsverifikat (continuing)', {
      txCount: body.tx_ids.length,
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}

/** The same warning on a samlingsverifikat already dry-run (a preview, a staged proposal). Pure. */
export function personbilVatPreviewWarning(preview: Record<string, unknown>): VoucherWarning | null {
  const lines = bulkBookPreviewLines(preview)
  return lines && personbilVatAboveHalf(lines, isPersonbilLeaseOrHireAccount)
}

/**
 * The accounts a category booking itself names: a learned rule's, or the one
 * the person or the assistant chose. A category's own account is never a
 * personbil's, and the catalog templates that book such a hire (Billeasing,
 * Hyrbil) deduct half by themselves.
 */
async function accountsNamed(supabase: SupabaseClient, companyId: string, booking: CategorizeInput): Promise<(string | null)[]> {
  if (!booking.counterparty_template_id) return [booking.account_override ?? null]
  const { data, error } = await supabase
    .from('categorization_templates')
    .select('debit_account, credit_account, line_pattern')
    .eq('id', booking.counterparty_template_id)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) throw new Error(error.message)
  const learned = data as { debit_account: string; credit_account: string; line_pattern: LinePatternEntry[] | null } | null
  return learned ? [mappingRuleAccount(learned), ...(learned.line_pattern ?? []).map((line) => line.account)] : []
}
