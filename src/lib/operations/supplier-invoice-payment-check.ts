/**
 * The payment of a supplier invoice past its due date, looked for when the
 * company's supplier invoice list or Att göra is read, bound to the rules it
 * reuses: which invoices are past due (filterSupplierInvoicesByReportedStatus,
 * the supplier-invoices block), and the look itself
 * (proposeSupplierInvoicePayments, the invoicing block's retroactive match,
 * the one registration runs). The two blocks may not import each other, so
 * they meet here, as the inbox's match on arrival does
 * (lib/operations/inbox-bank-match.ts).
 *
 * The bank feed proposes a payment only when its row arrives, and
 * registration looks once. An invoice whose row came first, or while another
 * open invoice tied with it, read Förfallen for months beside the row that
 * paid it. This looks again, a few invoices at a time, after the answer: the
 * invoices that were overdue before it ran heal as the pages are read,
 * without a backfill, and an invoice that has just passed its due date is
 * looked at first. A proposal is a hint a person confirms; nothing is booked.
 *
 * Bounded per company and read: at most OVERDUE_CHECKS_PER_READ invoices,
 * most recently due first, and one run per company per
 * OVERDUE_CHECK_COOLDOWN_MS. An invoice looked at is left alone for
 * OVERDUE_RECHECK_MS, so successive reads move down the list. Both are kept
 * in this server instance's memory, not in the database: a mark on the
 * invoice row would enter its audit trail, and the run only proposes. A
 * fresh instance starts again from the most recently due.
 *
 * Also binds the matcher's level for the payment state's proof
 * (SUPPLIER_PAYMENT_PROOF_RULES, lib/supplier-invoices/payment-facts.ts).
 */
import { after } from 'next/server'
import type { SupabaseClient } from '@supabase/supabase-js'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { supplierInvoiceMatchLevel } from '@/lib/invoices/supplier-invoice-matching'
import { proposeSupplierInvoicePayments } from '@/lib/invoices/supplier-invoice-retro-match'
import { createLogger, type Logger } from '@/lib/logger'
import type { SupplierPaymentProofRules } from '@/lib/supplier-invoices/payment-facts'
import { filterSupplierInvoicesByReportedStatus } from '@/lib/supplier-invoices/reported-status'

const defaultLog = createLogger('supplier-invoices.payment-check')

/** The supplier invoice matcher's level, for the payment state's proof (payment-facts.ts). */
export const SUPPLIER_PAYMENT_PROOF_RULES: SupplierPaymentProofRules = {
  evidenceLevel: supplierInvoiceMatchLevel,
}

/** Invoices one read looks at, at most. */
export const OVERDUE_CHECKS_PER_READ = 10
/** One run per company per this span. */
export const OVERDUE_CHECK_COOLDOWN_MS = 60_000
/** An invoice looked at is not looked at again for this long. */
export const OVERDUE_RECHECK_MS = 24 * 60 * 60_000
/** The overdue invoices read per run, most recently due first: the ones further down wait for a later run. */
export const OVERDUE_SCAN_LIMIT = 500
/** Invoices remembered at most; the oldest are forgotten first. */
const MEMORY_LIMIT = 20_000

/** What the runs of this server instance remember. */
export interface OverdueCheckMemory {
  lastRunByCompany: Map<string, number>
  /** Invoice id to when it was looked at (ms). */
  checkedAt: Map<string, number>
}

export function newOverdueCheckMemory(): OverdueCheckMemory {
  return { lastRunByCompany: new Map(), checkedAt: new Map() }
}

const instanceMemory = newOverdueCheckMemory()

/**
 * The overdue invoices a run looks at: in the order given (most recently due
 * first), the first `limit` not looked at within OVERDUE_RECHECK_MS.
 */
export function overdueToCheck(
  overdueIds: readonly string[],
  checkedAt: ReadonlyMap<string, number>,
  now: number,
  limit: number = OVERDUE_CHECKS_PER_READ,
): string[] {
  return overdueIds
    .filter((id) => {
      const at = checkedAt.get(id)
      return at === undefined || now - at >= OVERDUE_RECHECK_MS
    })
    .slice(0, limit)
}

function remember(memory: OverdueCheckMemory, ids: readonly string[], now: number): void {
  for (const id of ids) {
    // Re-inserted, so the map's order stays oldest first.
    memory.checkedAt.delete(id)
    memory.checkedAt.set(id, now)
  }
  for (const id of memory.checkedAt.keys()) {
    if (memory.checkedAt.size <= MEMORY_LIMIT) break
    memory.checkedAt.delete(id)
  }
}

/**
 * Look for the payment of a few of the company's overdue supplier invoices
 * (see the file header). Never throws; returns the ids of the invoices a
 * proposal was written for.
 */
export async function checkOverdueSupplierInvoicePayments(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  {
    log = defaultLog,
    now = Date.now(),
    memory = instanceMemory,
  }: { log?: Pick<Logger, 'warn'>; now?: number; memory?: OverdueCheckMemory } = {},
): Promise<string[]> {
  const last = memory.lastRunByCompany.get(companyId)
  if (last !== undefined && now - last < OVERDUE_CHECK_COOLDOWN_MS) return []
  memory.lastRunByCompany.set(companyId, now)
  try {
    const { data, error } = await filterSupplierInvoicesByReportedStatus(
      supabase.from('supplier_invoices').select('id').eq('company_id', companyId),
      'overdue',
      todayIsoStockholm(new Date(now)),
    )
      .order('due_date', { ascending: false })
      .order('id', { ascending: true })
      .limit(OVERDUE_SCAN_LIMIT)
    if (error) throw new Error(error.message)
    const ids = overdueToCheck(((data ?? []) as Array<{ id: string }>).map((row) => row.id), memory.checkedAt, now)
    if (ids.length === 0) return []
    remember(memory, ids, now)
    const proposals = await proposeSupplierInvoicePayments(supabase, companyId, ids, { userId, log })
    return proposals.map((proposal) => proposal.invoiceId)
  } catch (err) {
    log.warn('overdue supplier invoice payment check failed', { companyId, reason: err instanceof Error ? err.message : String(err) })
    return []
  }
}

/**
 * Run checkOverdueSupplierInvoicePayments after the response of a read of
 * the company's supplier invoices or Att göra: never part of the answer,
 * never its failure. Outside a request (a test, a script) nothing runs.
 */
export function scheduleOverdueSupplierPaymentCheck(ctx: {
  supabase: SupabaseClient
  companyId: string
  user: { id: string }
  log?: Pick<Logger, 'warn'>
}): void {
  try {
    after(() => checkOverdueSupplierInvoicePayments(ctx.supabase, ctx.companyId, ctx.user.id, { log: ctx.log }).then(() => undefined))
  } catch {
    // Outside a request scope: the read answers as before.
  }
}
