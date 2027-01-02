/**
 * The underlag of a repayment of the owner's debt: when a bank payment is
 * booked against an owner account, the verifikat gets an avräkning saying what
 * was owed, what was paid and what is left, with the account's rows behind it.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { createServiceClientNoCookies } from '@/lib/auth/api-keys'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { linkBasisColumns } from '@/lib/links/stamp'
import { uploadDocument } from '@/lib/core/documents/document-service'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { createLogger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import type { JournalEntry } from '@/types'
import { readOwnerDebtSettings } from './settings'
import { loadOwnerDebtStatement, type StatementAccount } from './statement'
import { renderOwnerDebtStatementPdf, type RepaymentSummary } from './statement-pdf'

const log = createLogger('owner-debt/repayment-underlag')

/** The owner accounts a bank booking pays down: debited by it, on the net. */
export function repaidAccounts(entry: Pick<JournalEntry, 'source_type' | 'lines'>, ownerAccounts: readonly string[]): string[] {
  if (entry.source_type !== 'bank_transaction') return []
  return ownerAccounts.filter((account) => {
    const net = (entry.lines ?? [])
      .filter((l) => l.account_number === account)
      .reduce((n, l) => n + Number(l.debit_amount || 0) - Number(l.credit_amount || 0), 0)
    return roundOre(net) > 0
  })
}

/** Before, paid and left per repaid account, read from the statement's own row for the verifikat. */
export function repaymentSummary(accounts: readonly StatementAccount[], voucher: string, date: string): RepaymentSummary[] {
  return accounts.flatMap((a) => {
    const row = a.rows.find((r) => r.voucher === voucher && r.date === date)
    if (!row) return []
    return [{ account: a.account, name: a.name, before: roundOre(row.balance + row.decrease - row.increase), paid: roundOre(row.decrease - row.increase), left: row.balance }]
  })
}

async function renderRepaymentPdf(
  supabase: SupabaseClient,
  companyId: string,
  input: { voucher: string; date: string; accounts: StatementAccount[]; repayment: RepaymentSummary[] },
): Promise<Uint8Array> {
  const company = await supabase.from('company_settings').select('company_name, org_number').eq('company_id', companyId).maybeSingle()
  if (company.error) throw new Error(company.error.message)
  return renderOwnerDebtStatementPdf({
    company: { name: company.data?.company_name ?? '', orgNumber: company.data?.org_number ?? null },
    from: `${input.date.slice(0, 4)}-01-01`,
    through: input.date,
    accounts: input.accounts,
    repayment: { voucher: input.voucher, date: input.date, rows: input.repayment },
    computedAt: todayIsoStockholm(),
  })
}

/** What stands in the verifikat column before the booking has a number. */
const PREVIEW_VOUCHER = 'förslag'

/** The statement's accounts with a payment not yet booked added as each repaid account's last row. */
export function withProposedPayments(
  accounts: readonly StatementAccount[],
  payments: readonly { account: string; amount: number }[],
  date: string,
  text: string,
): StatementAccount[] {
  return payments.map(({ account, amount }) => {
    const read = accounts.find((a) => a.account === account) ?? { account, name: null, opening: 0, rows: [], closing: 0 }
    const balance = roundOre(read.closing - amount)
    return { ...read, rows: [...read.rows, { date, voucher: PREVIEW_VOUCHER, text, increase: 0, decrease: amount, balance }], closing: balance }
  })
}

/**
 * The underlag a bank booking would get, before it is booked: the same figures
 * and PDF, with the proposed payment as the last row. Null when it would get
 * none (Ägarskuld off, or no owner account among the payments). Writes nothing.
 */
export async function previewRepaymentUnderlag(
  supabase: SupabaseClient,
  companyId: string,
  input: { date: string; text: string; payments: readonly { account: string; amount: number }[] },
): Promise<{ rows: RepaymentSummary[]; render: () => Promise<Uint8Array> } | null> {
  const settings = await readOwnerDebtSettings(supabase, companyId)
  if (!settings?.enabled) return null
  const payments = input.payments.filter((p) => settings.accounts.includes(p.account) && p.amount > 0)
  if (payments.length === 0) return null
  const statement = await loadOwnerDebtStatement(supabase, companyId, payments.map((p) => p.account), `${input.date.slice(0, 4)}-01-01`, input.date)
  if (!statement.ok) return null
  const accounts = withProposedPayments(statement.accounts, payments, input.date, input.text)
  const rows = repaymentSummary(accounts, PREVIEW_VOUCHER, input.date)
  return { rows, render: () => renderRepaymentPdf(supabase, companyId, { voucher: PREVIEW_VOUCHER, date: input.date, accounts, repayment: rows }) }
}

export async function attachRepaymentUnderlag(payload: { entry: JournalEntry; userId: string; companyId: string }): Promise<void> {
  const { entry, userId, companyId } = payload
  if (entry.source_type !== 'bank_transaction') return
  try {
    const supabase = createServiceClientNoCookies()
    const settings = await readOwnerDebtSettings(supabase, companyId)
    if (!settings?.enabled) return
    const repaid = repaidAccounts(entry, settings.accounts)
    if (repaid.length === 0) return

    const voucher = formatVoucher(entry)
    const statement = await loadOwnerDebtStatement(supabase, companyId, repaid, `${entry.entry_date.slice(0, 4)}-01-01`, entry.entry_date)
    if (!statement.ok) {
      log.warn('no repayment underlag', { companyId, journalEntryId: entry.id, reason: statement.reason })
      return
    }
    const repayment = repaymentSummary(statement.accounts, voucher, entry.entry_date)
    if (repayment.length === 0) return

    const pdf = await renderRepaymentPdf(supabase, companyId, { voucher, date: entry.entry_date, accounts: statement.accounts, repayment })
    await uploadDocument(
      supabase,
      userId,
      companyId,
      { name: `Avrakning agarskuld ${voucher} ${entry.entry_date}.pdf`, buffer: pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength) as ArrayBuffer, type: 'application/pdf' },
      { upload_source: 'system', journal_entry_id: entry.id, linkBasis: linkBasisColumns('user_created'), extractionOwner: 'none' },
    )
  } catch (err) {
    // The verifikat stands; a missing underlag shows on it and the specification can be attached by hand.
    log.error('repayment underlag failed', err, { companyId, journalEntryId: entry.id })
  }
}
