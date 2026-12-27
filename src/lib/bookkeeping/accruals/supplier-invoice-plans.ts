/**
 * The periodiseringar of a supplier invoice follow its registration
 * verifikat, which put the amount on the interim account (17xx/29xx) that the
 * plans spread:
 *
 * - the registration is reversed (Återför): the storno took the amount off
 *   the interim account, so the plans end and the months they posted are
 *   stornoed, as crediting the invoice does. Bokför plans the lines anew, as
 *   they read then;
 * - the registration stands again (Ångra kreditering, or Radera on its
 *   storno): the lines whose plan was ended get a new one.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { correctedVouchersOf } from '@/lib/core/bookkeeping/correction-chain'
import { dbError } from '@/lib/errors/db-error'
import { createLogger } from '@/lib/logger'
import type { AccrualSchedule, JournalEntry, SupplierInvoice, SupplierInvoiceItem } from '@/types'
import { itemHasAccrual } from './account-suggestions'
import { createSchedulesForSupplierInvoice, type ScheduleCreationResult } from './from-invoices'
import { cancelSchedules, type CancelSchedulesResult } from './service'
import { undoWrittenDown, type UndoneMonth } from './unfinished-undo'

const log = createLogger('bookkeeping.accruals.supplier-invoice-plans')

/**
 * End the supplier invoice plans whose registration `reversed` is, or whose
 * registration it corrects: a rättelse keeps the plans on the verifikat it
 * replaced. Read by the plan's origin, never by the invoice, so the storno of
 * a registration that lost its race against another one ends nothing.
 */
export async function cancelSupplierInvoicePlansOfRegistration(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  reversed: Pick<JournalEntry, 'id' | 'correction_of_id'>,
  options: { reversalDate?: string } = {},
): Promise<CancelSchedulesResult> {
  const corrected = reversed.correction_of_id ? await correctedVouchersOf(supabase, companyId, reversed) : []
  if (!corrected) throw new Error('supplier invoice periodisering: the corrected registration could not be followed')
  const { data, error } = await supabase
    .from('accrual_schedules')
    .select('*')
    .eq('company_id', companyId)
    .eq('source_kind', 'invoice')
    .not('supplier_invoice_id', 'is', null)
    .in('origin_journal_entry_id', [reversed.id, ...corrected.map((entry) => entry.id)])
    .neq('status', 'cancelled')
  if (error) throw dbError(error, 'supplier invoice periodiseringar of a reversed registration')
  const plans = (data ?? []) as AccrualSchedule[]
  if (plans.length === 0) return { cancelledSchedules: 0, reversedEntries: 0, failedReversals: 0 }
  return cancelSchedules(supabase, companyId, userId, plans, {
    reversalDate: options.reversalDate,
    failurePrefix: 'Storno när fakturans bokföring återfördes misslyckades',
  })
}

/**
 * Plan the lines of an invoice whose registration stands again. A line a
 * living plan covers is left alone; a plan whose end stopped half way books
 * no month (hasUnfinishedUndo), so it is ended first. Never throws: the
 * registration already stands, so what could not be planned is counted for
 * the caller to say.
 */
export async function planSupplierInvoiceAgain(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  supplierInvoiceId: string,
): Promise<ScheduleCreationResult> {
  const { data, error } = await supabase
    .from('supplier_invoices')
    .select('*, items:supplier_invoice_items(*)')
    .eq('id', supplierInvoiceId)
    .eq('company_id', companyId)
    .maybeSingle()
  if (error) {
    log.error('supplier invoice not read; its periodisering is not planned again', error, { companyId, supplierInvoiceId })
    return { created: 0, failed: 1 }
  }
  const invoice = data as (SupplierInvoice & { items?: SupplierInvoiceItem[] | null }) | null
  const items = (invoice?.items ?? []).filter(itemHasAccrual)
  if (!invoice?.registration_journal_entry_id || items.length === 0) return { created: 0, failed: 0 }
  let unended = 0
  try {
    unended = await endHalfEndedPlans(supabase, companyId, userId, supplierInvoiceId)
  } catch (err) {
    log.error('half ended periodisering of a supplier invoice not ended', err, { companyId, supplierInvoiceId })
    unended = 1
  }
  const planned = await createSchedulesForSupplierInvoice(
    supabase, companyId, userId, invoice, items, invoice.registration_journal_entry_id,
  )
  return { ...planned, failed: planned.failed + unended }
}

/**
 * The storno of `reversedEntryId` was deleted, which posted that verifikat
 * again. When it is a supplier invoice's registration, the invoice points at
 * it again (delete_last_voucher) and its lines are planned again. Never
 * throws, as planSupplierInvoiceAgain.
 */
export async function planAgainAfterStornoDeleted(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  reversedEntryId: string,
): Promise<ScheduleCreationResult> {
  const { data, error } = await supabase
    .from('supplier_invoices')
    .select('id')
    .eq('company_id', companyId)
    .eq('registration_journal_entry_id', reversedEntryId)
    .maybeSingle()
  if (error) {
    log.error('supplier invoice of a verifikat posted again not read', error, { companyId, reversedEntryId })
    return { created: 0, failed: 1 }
  }
  const invoice = data as { id: string } | null
  return invoice ? planSupplierInvoiceAgain(supabase, companyId, userId, invoice.id) : { created: 0, failed: 0 }
}

/** Ends the invoice's plans whose undo is written down and not through; answers how many months still stand. */
async function endHalfEndedPlans(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  supplierInvoiceId: string,
): Promise<number> {
  const { data, error } = await supabase
    .from('accrual_schedules')
    .select('*, installments:accrual_schedule_installments(status, last_error)')
    .eq('company_id', companyId)
    .eq('supplier_invoice_id', supplierInvoiceId)
    .neq('status', 'cancelled')
  if (error) throw dbError(error, 'supplier invoice periodiseringar')
  const halfEnded = ((data ?? []) as Array<AccrualSchedule & { installments?: UndoneMonth[] | null }>)
    .filter((plan) => undoWrittenDown(plan.installments ?? []))
  if (halfEnded.length === 0) return 0
  const ended = await cancelSchedules(supabase, companyId, userId, halfEnded, {
    failurePrefix: 'Storno när fakturans periodisering startade om misslyckades',
  })
  return ended.failedReversals
}
