/**
 * The attest of each open row of the supplier invoice list, named
 * (list-attest.ts decides what it says), for GET /api/supplier-invoices
 * with attest=1. Grouped reads, never one per row: the policy and the
 * accounting method; then, for the invoices still waiting for attest, their
 * decisions, the attest limits, the members whose attest counts and the
 * projects the förattest routes by; then one read of the names everyone
 * named. Null for a company without an attest step: the list then shows no
 * attest at all.
 */

import type { SupabaseClient } from '@supabase/supabase-js'
import { createServiceClient } from '@/lib/supabase/server'
import { invoiceNeedsAttest, type AttestationRecord, type AttestLimits } from './attest-policy'
import { loadAttestLimits, loadAttestPolicy, loadAttestTrails, loadInvoiceProjects, withProjects } from './attest-policy-read'
import { loadAttestMembers, loadAttestPeople } from './attest-service'
import { canApproveSupplierInvoice, companyAttestsSupplierInvoices } from './lifecycle'
import {
  attestFirstName,
  listAttestOf,
  listAttestPeople,
  nameListAttest,
  type ListAttest,
  type ListAttestRow,
} from './list-attest'

/** Throws on a failed read: the caller decides how the list degrades. */
export async function loadListAttest(
  supabase: SupabaseClient,
  companyId: string,
  rows: readonly ListAttestRow[],
): Promise<Map<string, ListAttest> | null> {
  const [policy, { data: settings, error: settingsError }] = await Promise.all([
    loadAttestPolicy(supabase, companyId),
    supabase.from('company_settings').select('accounting_method').eq('company_id', companyId).maybeSingle(),
  ])
  if (settingsError) throw settingsError
  const accountingMethod = (settings as { accounting_method?: string | null } | null)?.accounting_method ?? null
  if (!companyAttestsSupplierInvoices(accountingMethod, policy.enabled)) return null

  const invoices = rows.map((row) => ({ ...row, total: Number(row.total) }))
  // Only an invoice that waits for attest needs its trail, the members and the limits.
  const waitingIds = invoices
    .filter((row) => !row.is_credit_note && canApproveSupplierInvoice(row) && invoiceNeedsAttest(policy, accountingMethod, row))
    .map((row) => row.id)
  const service = createServiceClient()
  const waits = waitingIds.length > 0
  const [projects, limits, attestations, members] = await Promise.all([
    loadInvoiceProjects(supabase, companyId, policy, waitingIds),
    waits ? loadAttestLimits(supabase, companyId) : Promise.resolve<AttestLimits>(new Map()),
    waits ? loadAttestTrails(supabase, companyId, waitingIds) : Promise.resolve(new Map<string, AttestationRecord[]>()),
    waits ? loadAttestMembers(service, companyId) : Promise.resolve(null),
  ])
  const company = {
    policy,
    accountingMethod,
    attesters: members?.attesters ?? new Set<string>(),
    limits,
    attestations,
    // The mail's opt-outs decide who is mailed, not whom an invoice waits for.
    optedOut: new Set<string>(),
  }

  const byId = new Map<string, ListAttest>()
  for (const invoice of invoices) {
    const attest = listAttestOf(company, withProjects(invoice, projects))
    if (attest) byId.set(invoice.id, attest)
  }
  // Profiles are private to their owner under RLS: the names are read as the service role.
  // No one named reads nothing (loadAttestPeople returns at once).
  const attests = [...byId.values()]
  const decided = attests.filter((attest) => attest.kind !== 'waiting').flatMap(listAttestPeople)
  const names = await loadAttestPeople(service, companyId, [...new Set(attests.flatMap(listAttestPeople))], decided)
  const firstNameOf = (userId: string) => attestFirstName(names.get(userId)?.name)
  return new Map([...byId].map(([id, attest]): [string, ListAttest] => [id, nameListAttest(attest, firstNameOf)]))
}
