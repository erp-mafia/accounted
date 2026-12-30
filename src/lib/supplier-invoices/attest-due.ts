/**
 * The supplier invoices that wait for one person's attest now: the one read
 * behind their Att göra rows (lib/worklist/categories.ts, capped and
 * soft-failing), the attest page of the app (./attest-queue.ts) and what its
 * document route may show.
 *
 * Server-only.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isAttestRole } from '@/lib/auth/invoicer-role'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import type { SupplierInvoiceAttestDue } from '@/lib/worklist/types'
import { attestsAtAnyStep, invoiceNeedsAttest, ruleOnApproval } from './attest-policy'
import { loadAttestLimits, loadAttestPolicy, loadAttestTrails, loadInvoiceProjects, withProjects } from './attest-policy-read'
import { companyAttestsSupplierInvoices } from './lifecycle'

const COLUMNS =
  'id, user_id, supplier_id, supplier_invoice_number, arrival_number, total, total_sek, exchange_rate, currency, due_date, is_credit_note, supplier:suppliers(name)'

type Row = {
  id: string
  user_id: string
  supplier_id: string
  supplier_invoice_number: string | null
  arrival_number: number
  total: number
  total_sek: number | null
  exchange_rate: number | null
  currency: string
  due_date: string
  is_credit_note: boolean
  supplier: { name: string | null } | null
}

export interface SupplierInvoiceAttestsDue {
  /** The company attests supplier invoices and its policy names the person at some step. */
  attests: boolean
  /** Soonest due first. */
  due: SupplierInvoiceAttestDue[]
}

export interface AttestsDueOptions {
  /** Read only this many invoices awaiting attest, soonest due first. Left out: every one of them. */
  scanCap?: number
  /** Ask about these invoices only. */
  invoiceIds?: readonly string[]
}

/**
 * Who and what counts: listSupplierInvoiceAttestsDue. Throws when anything
 * could not be read, so a page never shows an outage as "nothing waits".
 */
export async function loadSupplierInvoiceAttestsDue(
  supabase: SupabaseClient,
  companyId: string,
  userId: string,
  options: AttestsDueOptions = {},
): Promise<SupplierInvoiceAttestsDue> {
  const none: SupplierInvoiceAttestsDue = { attests: false, due: [] }
  const policy = await loadAttestPolicy(supabase, companyId)
  if (!policy.enabled || !attestsAtAnyStep(policy, userId)) return none
  const [{ data: settings, error: settingsError }, { data: memberRows, error: memberError }, limits] = await Promise.all([
    supabase.from('company_settings').select('accounting_method').eq('company_id', companyId).maybeSingle(),
    supabase.from('company_members').select('user_id, role').eq('company_id', companyId),
    loadAttestLimits(supabase, companyId),
  ])
  if (settingsError) throw settingsError
  if (memberError) throw memberError
  const accountingMethod = (settings as { accounting_method?: string | null } | null)?.accounting_method
  // The company's members whose attest can count, a viewer or an attester the policy names among them (attest-service's loadAttestMembers).
  const attesters = new Set(
    ((memberRows ?? []) as Array<{ user_id: string; role: string }>).filter((m) => isAttestRole(m.role)).map((m) => m.user_id),
  )
  if (!attesters.has(userId) || !companyAttestsSupplierInvoices(accountingMethod, policy.enabled)) return none

  const awaiting = () => {
    const read = supabase
      .from('supplier_invoices')
      .select(COLUMNS)
      .eq('company_id', companyId)
      .in('status', ['registered', 'overdue'])
      .is('approved_at', null)
      .eq('is_credit_note', false)
    return (options.invoiceIds ? read.in('id', [...options.invoiceIds]) : read).order('due_date', { ascending: true })
  }
  let invoices: Row[]
  if (options.scanCap !== undefined) {
    const { data, error } = await awaiting().limit(options.scanCap)
    if (error) throw error
    invoices = (data ?? []) as unknown as Row[]
  } else {
    invoices = await fetchAllRows<Row>(
      ({ from, to }) =>
        awaiting().order('id', { ascending: true }).range(from, to) as unknown as PromiseLike<{ data: Row[] | null; error: { message: string } | null }>,
    )
  }

  const governed = invoices.filter((row) => {
    const facts = { ...row, total: Number(row.total) }
    return invoiceNeedsAttest(policy, accountingMethod, facts) && (policy.preparer_may_attest || facts.user_id !== userId)
  })
  if (governed.length === 0) return { attests: true, due: [] }
  const ids = governed.map((c) => c.id)
  const [projects, byInvoice] = await Promise.all([loadInvoiceProjects(supabase, companyId, policy, ids), loadAttestTrails(supabase, companyId, ids)])
  const due = governed
    .map((c) => withProjects(c, projects))
    .filter(
      (c) =>
        ruleOnApproval(policy, accountingMethod, { ...c, total: Number(c.total) }, byInvoice.get(c.id) ?? [], userId, attesters, { limits }).kind ===
        'record',
    )
    .map((c) => ({
      supplier_invoice_id: c.id,
      supplier_name: c.supplier?.name ?? null,
      supplier_invoice_number: c.supplier_invoice_number,
      arrival_number: c.arrival_number,
      total: Number(c.total),
      currency: c.currency,
      due_date: c.due_date,
    }))
  return { attests: true, due }
}
