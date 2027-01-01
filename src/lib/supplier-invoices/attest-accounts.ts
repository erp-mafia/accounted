/**
 * The accounts a supplier invoice's cost was on when it was attested, and
 * whether it has moved since. A yes stands when the account is changed later:
 * the invoice says so (getSupplierInvoiceAttestState) and the attester is told
 * once (attest-account-mail.ts).
 *
 * The yes keeps the accounts it was given for (supplier_invoice_attestations.
 * accounts), so a change counts whatever door made it: Byt konto on a row, a
 * rättelse on the verifikat, a storno.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { readInSlices } from '@/lib/supabase/read-in-slices'
import { costAccountsOf, type CostLine, type CostRow } from './account-reason'
import { currentRound, type AttestationRecord } from './attest-policy'

interface AccountsRow {
  id: string
  items: CostRow[] | null
  entry: { lines: CostLine[] | null } | Array<{ lines: CostLine[] | null }> | null
}

/** The accounts each invoice's cost is on now, the largest first, by invoice id. Throws on a failed read. */
export async function loadCostAccounts(supabase: SupabaseClient, companyId: string, invoiceIds: readonly string[]): Promise<Map<string, string[]>> {
  const { data, error } = await readInSlices<AccountsRow>([...new Set(invoiceIds)], (slice) =>
    supabase
      .from('supplier_invoices')
      .select(
        'id, items:supplier_invoice_items(account_number, line_total, accrual_balance_account), entry:journal_entries!registration_journal_entry_id(lines:journal_entry_lines(account_number, debit_amount, credit_amount))',
      )
      .eq('company_id', companyId)
      .in('id', slice),
  )
  if (error) throw error
  return new Map(
    data.map((row) => {
      const entry = Array.isArray(row.entry) ? row.entry[0] : row.entry
      return [row.id, costAccountsOf(row.items ?? [], entry?.lines ?? null).accounts.map((cost) => cost.account)]
    }),
  )
}

/** Keep with a yes the accounts it was given for. */
export async function recordAttestAccounts(service: SupabaseClient, companyId: string, invoiceId: string, attestationId: string): Promise<void> {
  const accounts = (await loadCostAccounts(service, companyId, [invoiceId])).get(invoiceId)
  if (!accounts?.length) return
  const { error } = await service.from('supplier_invoice_attestations').update({ accounts }).eq('company_id', companyId).eq('id', attestationId)
  if (error) throw error
}

const sameAccounts = (a: readonly string[], b: readonly string[]) => new Set(a).size === new Set(b).size && a.every((account) => b.includes(account))

/** The standing approvals given for other accounts than the cost is on now, oldest first. */
export function approvalsForOtherAccounts(
  attestations: readonly AttestationRecord[],
  now: readonly string[],
): Array<AttestationRecord & { accounts: string[] }> {
  if (now.length === 0) return []
  return currentRound(attestations).filter(
    (row): row is AttestationRecord & { accounts: string[] } => row.decision === 'approved' && !!row.accounts?.length && !sameAccounts(row.accounts, now),
  )
}

/** Who moved the invoice's cost last since `since`, and when; null where nothing on record says. */
export async function lastAccountMove(
  supabase: SupabaseClient,
  companyId: string,
  invoiceId: string,
  since: string,
): Promise<{ by: string | null; at: string } | null> {
  const { data: invoice, error } = await supabase
    .from('supplier_invoices')
    .select('registration_journal_entry_id, items:supplier_invoice_items(id)')
    .eq('company_id', companyId)
    .eq('id', invoiceId)
    .maybeSingle()
  if (error) throw error
  const row = invoice as { registration_journal_entry_id: string | null; items: Array<{ id: string }> | null } | null
  if (!row) return null
  const [moved, corrected] = await Promise.all([
    supabase
      .from('audit_log')
      .select('actor_id, created_at')
      .eq('company_id', companyId)
      .eq('table_name', 'supplier_invoice_items')
      .in('record_id', (row.items ?? []).map((item) => item.id))
      .gt('created_at', since)
      .order('created_at', { ascending: false })
      .limit(1),
    row.registration_journal_entry_id
      ? supabase
          .from('journal_entry_rattelse_log')
          .select('actor, created_at')
          .eq('company_id', companyId)
          .eq('journal_entry_id', row.registration_journal_entry_id)
          .eq('rattelse_type', 'lines')
          .gt('created_at', since)
          .order('created_at', { ascending: false })
          .limit(1)
      : { data: [], error: null },
  ])
  if (moved.error) throw moved.error
  if (corrected.error) throw corrected.error
  const moves = [
    ...((moved.data ?? []) as Array<{ actor_id: string | null; created_at: string }>).map((m) => ({ by: m.actor_id, at: m.created_at })),
    ...((corrected.data ?? []) as Array<{ actor: string | null; created_at: string }>).map((m) => ({ by: m.actor, at: m.created_at })),
  ]
  return moves.sort((a, b) => b.at.localeCompare(a.at))[0] ?? null
}
