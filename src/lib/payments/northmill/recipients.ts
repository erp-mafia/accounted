import type { SupabaseClient } from '@supabase/supabase-js'
import { z } from 'zod'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { resolveDomesticBankAccount } from '@/lib/payments/bank-account'

export const transferRecipientInput = z.object({
  name: z.string().trim().min(1).max(140), clearing: z.string().max(12), account: z.string().max(30),
}).strict()

export type TransferRecipient = {
  key: string
  source: 'saved' | 'employee' | 'supplier' | 'previous'
  /** The saved row, when it can be removed from the list. */
  id: string | null
  name: string
  clearing: string
  account: string
}
export type RecipientCheck = { status: 'known' | 'new' } | { status: 'changed'; previous: string }

type Named = { name: string; clearing: string | null; account: string | null }
type PaidOrder = { payee_name: string; payee_clearing: string | null; payee_account: string | null; transfer_snapshot: { kind?: string } | null }

/** One entry per account. The first source that names it wins: employee, saved, supplier, earlier payment. */
export function mergeRecipients(saved: (Named & { id: string })[], employees: Named[], suppliers: Named[], previous: Named[]): TransferRecipient[] {
  const found = new Map<string, TransferRecipient>()
  const add = (source: TransferRecipient['source'], rows: (Named & { id?: string })[]) => {
    for (const row of rows) {
      const routing = resolveDomesticBankAccount(row.clearing ?? '', row.account ?? '')
      if (!routing.ok) continue
      const key = `${routing.clearing}-${routing.account}`
      if (!found.has(key)) found.set(key, { key, source, id: row.id ?? null, name: row.name, clearing: routing.clearing, account: routing.account })
    }
  }
  add('employee', employees); add('saved', saved); add('supplier', suppliers); add('previous', previous)
  return [...found.values()].sort((a, b) => a.name.localeCompare(b.name, 'sv'))
}

/** Payments the bank accepted, newest first. Salaries are left out: those accounts are the employees' own. */
async function paidOrders(supabase: SupabaseClient, companyId: string): Promise<PaidOrder[]> {
  const rows = await fetchAllRows<PaidOrder>(({ from, to }) => supabase.from('payment_orders')
    .select('payee_name, payee_clearing, payee_account, transfer_snapshot')
    .eq('company_id', companyId).eq('payee_type', 'bank_account').in('purpose', ['account_transfer', 'supplier_invoice'])
    .in('status', ['accepted', 'executed']).order('created_at', { ascending: false }).order('id').range(from, to))
  return rows.filter(row => row.transfer_snapshot?.kind !== 'internal')
}

/** Name and account only: nothing else on the employee card leaves this read. */
async function employeeAccounts(supabase: SupabaseClient, companyId: string): Promise<Named[]> {
  const rows = await fetchAllRows<{ first_name: string; last_name: string; clearing_number: string | null; bank_account_number: string | null }>(({ from, to }) => supabase.from('employees')
    .select('first_name, last_name, clearing_number, bank_account_number').eq('company_id', companyId).eq('is_active', true)
    .not('bank_account_number', 'is', null).order('id').range(from, to))
  return rows.map(row => ({ name: `${row.first_name} ${row.last_name}`.trim(), clearing: row.clearing_number, account: row.bank_account_number }))
}

/** Whether an active employee is paid to this account. */
export async function isEmployeeAccount(supabase: SupabaseClient, companyId: string, recipient: { clearing: string; account: string }): Promise<boolean> {
  return mergeRecipients([], await employeeAccounts(supabase, companyId), [], []).some(row => row.key === `${recipient.clearing}-${recipient.account}`)
}

export async function listTransferRecipients(supabase: SupabaseClient, companyId: string): Promise<TransferRecipient[]> {
  const [saved, employees, suppliers, paid] = await Promise.all([
    fetchAllRows<{ id: string; name: string; clearing_number: string; account_number: string }>(({ from, to }) => supabase.from('transfer_recipients')
      .select('id, name, clearing_number, account_number').eq('company_id', companyId).order('id').range(from, to)),
    employeeAccounts(supabase, companyId),
    fetchAllRows<{ name: string; clearing_number: string | null; account_number: string | null }>(({ from, to }) => supabase.from('suppliers')
      .select('name, clearing_number, account_number').eq('company_id', companyId).is('archived_at', null)
      .not('account_number', 'is', null).order('id').range(from, to)),
    paidOrders(supabase, companyId),
  ])
  return mergeRecipients(
    saved.map(row => ({ id: row.id, name: row.name, clearing: row.clearing_number, account: row.account_number })),
    employees,
    suppliers.map(row => ({ name: row.name, clearing: row.clearing_number, account: row.account_number })),
    paid.filter(row => row.transfer_snapshot).map(row => ({ name: row.payee_name, clearing: row.payee_clearing, account: row.payee_account })),
  )
}

const sameName = (a: string, b: string) => a.trim().toLocaleLowerCase('sv') === b.trim().toLocaleLowerCase('sv')

/** Whether money to this name has gone to this account before, or only to another one. */
export function checkRecipient(recipient: { name: string; clearing: string; account: string }, paid: Omit<PaidOrder, 'transfer_snapshot'>[]): RecipientCheck {
  const earlier = paid.filter(row => sameName(row.payee_name, recipient.name))
  if (earlier.length === 0) return { status: 'new' }
  if (earlier.some(row => row.payee_clearing === recipient.clearing && row.payee_account === recipient.account)) return { status: 'known' }
  return { status: 'changed', previous: `${earlier[0]!.payee_clearing}-${earlier[0]!.payee_account}` }
}

export async function checkTransferRecipient(supabase: SupabaseClient, companyId: string, recipient: { name: string; clearing: string; account: string }): Promise<RecipientCheck> {
  return checkRecipient(recipient, await paidOrders(supabase, companyId))
}
