/**
 * Tells an attester that the account changed after their yes. The yes stands
 * (attest-accounts.ts); this is how they get to know, once per change.
 *
 * Runs daily, after the attest follow-up. Never twice: the accounts told are
 * claimed on the invoice (supplier_invoice_attest_mail_state.accounts_told)
 * before anything is sent, and given back only when no mail about it went out.
 * Not told: whoever made the change, who has turned the attest mails off, and
 * who is no longer a member.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { isAttestRole } from '@/lib/auth/invoicer-role'
import { ofLiveCompanies } from '@/lib/company/live-company'
import type { AttestAccountEmailInvoice } from '@/lib/email/attest-account-templates'
import { getBaseUrlForCompany } from '@/lib/email/brand-sender'
import { sendAttestAccountMail } from '@/lib/email/send-attest-batch'
import type { Logger } from '@/lib/logger'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { approvalsForOtherAccounts, lastAccountMove, loadCostAccounts } from './attest-accounts'
import { loadAttestAudience } from './attest-audience'
import { isMissingColumnError, loadAttestPolicy, loadAttestTrails } from './attest-policy-read'

interface AttestedRow {
  supplier_invoice_id: string
  company_id: string
  invoice: {
    supplier_invoice_number: string | null
    arrival_number: number
    total: number | string
    currency: string
    supplier: { name: string | null } | null
  }
}

/** One invoice whose cost has moved since someone's yes, and who is told what. */
interface Moved {
  id: string
  row: AttestedRow
  now: string[]
  /** What the attesters were last told; undefined without a state row. */
  told: string[] | null | undefined
  recipients: Map<string, string[]>
}

export interface AttestAccountMailResult {
  skipped: 'schema_missing' | null
  mails_sent: number
  companies_deferred: number
  failed_companies: number
}

const same = (a: readonly string[] | null | undefined, b: readonly string[]) => !!a && a.length === b.length && a.every((account) => b.includes(account))

/** A text[] as PostgREST reads it in a filter. */
const arrayLiteral = (list: readonly string[]) => `{${list.join(',')}}`

/** Take the telling of `now` on one invoice; false when another run has it, or the state moved on. */
async function claim(service: SupabaseClient, companyId: string, moved: Moved): Promise<boolean> {
  const table = service.from('supplier_invoice_attest_mail_state')
  if (moved.told === undefined) {
    // asked_at set: the row is no request waiting to be sent.
    const { data, error } = await table
      .upsert(
        { supplier_invoice_id: moved.id, company_id: companyId, asked_at: new Date().toISOString(), accounts_told: moved.now },
        { onConflict: 'supplier_invoice_id', ignoreDuplicates: true },
      )
      .select('supplier_invoice_id')
    if (error) throw error
    return (data ?? []).length > 0
  }
  const update = table.update({ accounts_told: moved.now }).eq('company_id', companyId).eq('supplier_invoice_id', moved.id)
  const { data, error } = await (moved.told === null ? update.is('accounts_told', null) : update.eq('accounts_told', arrayLiteral(moved.told))).select(
    'supplier_invoice_id',
  )
  if (error) throw error
  return (data ?? []).length > 0
}

async function release(service: SupabaseClient, companyId: string, moved: Moved): Promise<void> {
  const { error } = await service
    .from('supplier_invoice_attest_mail_state')
    .update({ accounts_told: moved.told ?? null })
    .eq('company_id', companyId)
    .eq('supplier_invoice_id', moved.id)
    .eq('accounts_told', arrayLiteral(moved.now))
  if (error) throw error
}

/** The invoices of one company to tell about, each with whom to tell and the accounts their yes was for. */
async function movedInvoices(service: SupabaseClient, companyId: string, rows: ReadonlyMap<string, AttestedRow>): Promise<Moved[]> {
  const ids = [...rows.keys()]
  const [accounts, trails, { data: states, error: stateError }, { data: memberRows, error: memberError }] = await Promise.all([
    loadCostAccounts(service, companyId, ids),
    loadAttestTrails(service, companyId, ids),
    service.from('supplier_invoice_attest_mail_state').select('supplier_invoice_id, accounts_told').eq('company_id', companyId).in('supplier_invoice_id', ids),
    service.from('company_members').select('user_id, role').eq('company_id', companyId),
  ])
  if (stateError) throw stateError
  if (memberError) throw memberError
  const told = new Map(((states ?? []) as Array<{ supplier_invoice_id: string; accounts_told: string[] | null }>).map((s) => [s.supplier_invoice_id, s.accounts_told]))
  const members = ((memberRows ?? []) as Array<{ user_id: string; role: string }>).filter((m) => isAttestRole(m.role)).map((m) => m.user_id)
  const { data: optOuts, error: optOutError } = await service
    .from('notification_settings')
    .select('user_id')
    .in('user_id', members)
    .eq('attest_request_email_enabled', false)
  if (optOutError) throw optOutError
  const silent = new Set(((optOuts ?? []) as Array<{ user_id: string }>).map((row) => row.user_id))
  const mailed = new Set(members.filter((id) => !silent.has(id)))

  const out: Moved[] = []
  for (const [id, row] of rows) {
    const now = accounts.get(id) ?? []
    const approvals = approvalsForOtherAccounts(trails.get(id) ?? [], now).filter((approval) => mailed.has(approval.user_id))
    if (approvals.length === 0 || same(told.get(id), now)) continue
    const mover = (await lastAccountMove(service, companyId, id, approvals[0].decided_at))?.by
    const recipients = new Map(approvals.filter((approval) => approval.user_id !== mover).map((approval) => [approval.user_id, approval.accounts]))
    if (recipients.size > 0) out.push({ id, row, now, told: told.get(id), recipients })
  }
  return out
}

const mailInvoice = ({ row, now }: Moved, from: string[]): AttestAccountEmailInvoice => ({
  supplierName: row.invoice.supplier?.name ?? 'Leverantören',
  invoiceNumber: row.invoice.supplier_invoice_number,
  arrivalNumber: row.invoice.arrival_number,
  total: Number(row.invoice.total),
  currency: row.invoice.currency,
  from,
  to: now,
})

async function tellCompany(service: SupabaseClient, companyId: string, rows: ReadonlyMap<string, AttestedRow>, log: Logger): Promise<number> {
  // With the attest step off a yes holds nothing back: nobody needs to hear about it.
  if (!(await loadAttestPolicy(service, companyId)).enabled) return 0
  const moved = await movedInvoices(service, companyId, rows)
  if (moved.length === 0) return 0
  const audience = await loadAttestAudience(service, companyId, moved.flatMap((m) => [...m.recipients.keys()]))
  const baseUrl = await getBaseUrlForCompany(companyId)

  const claimed: Moved[] = []
  for (const invoice of moved) {
    const reaches = [...invoice.recipients.keys()].some((id) => audience.reachable.has(id))
    if (reaches && (await claim(service, companyId, invoice))) claimed.push(invoice)
  }
  const byPerson = new Map<string, Moved[]>()
  for (const invoice of claimed) {
    for (const id of invoice.recipients.keys()) byPerson.set(id, [...(byPerson.get(id) ?? []), invoice])
  }
  let sent = 0
  const wentOut = new Set<Moved>()
  for (const [userId, invoices] of byPerson) {
    const email = audience.people.get(userId)?.email
    if (!email) continue
    const { outcome } = await sendAttestAccountMail({
      companyId,
      email,
      data: {
        companyName: audience.companyName,
        invoices: invoices.map((invoice) => mailInvoice(invoice, invoice.recipients.get(userId) ?? [])),
        url: invoices.length === 1 ? `${baseUrl}/supplier-invoices/${invoices[0].id}` : `${baseUrl}/supplier-invoices`,
      },
      log,
    })
    if (outcome === 'sent') sent++
    // Refused is the one outcome worth another try: the rest went out, may have, or never will.
    if (outcome !== 'refused') for (const invoice of invoices) wentOut.add(invoice)
  }
  for (const invoice of claimed) if (!wentOut.has(invoice)) await release(service, companyId, invoice)
  return sent
}

/** Tell every attester whose yes was given for another account than the cost is on now. `mayStart` says whether the run still has time for one more company. */
export async function runAttestAccountMails(service: SupabaseClient, log: Logger, mayStart: () => boolean = () => true): Promise<AttestAccountMailResult> {
  const result: AttestAccountMailResult = { skipped: null, mails_sent: 0, companies_deferred: 0, failed_companies: 0 }
  let rows: AttestedRow[]
  try {
    rows = await fetchAllRows<AttestedRow>(
      ({ from, to }) =>
        ofLiveCompanies(
          service
            .from('supplier_invoice_attestations')
            .select(
              'supplier_invoice_id, company_id, invoice:supplier_invoices!inner(status, supplier_invoice_number, arrival_number, total, currency, supplier:suppliers(name)), companies!inner(archived_at)',
            ),
        )
          .eq('decision', 'approved')
          .not('accounts', 'is', null)
          .in('invoice.status', ['registered', 'approved', 'overdue'])
          .order('id', { ascending: true })
          .range(from, to) as unknown as PromiseLike<{ data: AttestedRow[] | null; error: { message: string } | null }>,
    )
  } catch (error) {
    // Until migration 20261230190600 has reached the database no yes has any accounts.
    if (isMissingColumnError(error as { code?: string })) return { ...result, skipped: 'schema_missing' }
    throw error
  }
  const companies = new Map<string, Map<string, AttestedRow>>()
  for (const row of rows) {
    const invoices = companies.get(row.company_id) ?? new Map<string, AttestedRow>()
    invoices.set(row.supplier_invoice_id, row)
    companies.set(row.company_id, invoices)
  }
  for (const [companyId, invoices] of companies) {
    if (!mayStart()) {
      result.companies_deferred++
      continue
    }
    try {
      result.mails_sent += await tellCompany(service, companyId, invoices, log)
    } catch (error) {
      result.failed_companies++
      log.error('attest account mail failed for a company', error instanceof Error ? error : new Error(String(error)), { companyId })
    }
  }
  return result
}
