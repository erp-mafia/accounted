/**
 * The salary run's Ägarskuld step (components/owner-debt/OwnerInterestRunStep):
 * books the kontoförd ränta for the new period through a day, computed on
 * the server from the ledger, with the computation as underlag (pdf.ts).
 * Booked D 84xx gross / K 2710 tax / K owner account net; the month's sum is
 * what the arbetsgivardeklaration reports in FK492/FK496 (withholding.ts).
 *
 * Corrections of earlier periods are booked by hand, with a description
 * starting CORRECTION_PREFIX (ledger.ts) so they are not read as a period.
 *
 * Nothing to book refuses: a credit through a day not after the last booked
 * one, or an amount that rounds to 0. A second click therefore finds nothing
 * left rather than booking twice.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { findFiscalPeriod } from '@/lib/bookkeeping/engine'
import { manualVoucherBusinessEvent } from '@/lib/bookkeeping/ledger-business-events'
import { uploadDocument } from '@/lib/core/documents/document-service'
import { linkBasisColumns } from '@/lib/links/stamp'
import { postingPort } from '@/lib/posting/port'
import type { Logger } from '@/lib/logger'
import type { CreateJournalEntryLineInput } from '@/types'
import type { CreditedAmount, ScheduleStep } from './credited-interest'
import { ownerLoanRatePct } from './ledger'
import { renderOwnerDebtPdf } from './pdf'
import { computeOwnerDebt } from './view'

export type OwnerDebtVoucherOutcome =
  | { ok: true; journalEntryId: string; description: string; entryDate: string; amount: CreditedAmount; documentId: string | null }
  | { ok: false; code: 'OWNER_DEBT_DISABLED' | 'NOTHING_TO_BOOK' | 'NO_OPEN_FISCAL_PERIOD' | 'MISSING_RATE' | 'DATE_NOT_AFTER_LAST_BOOKED'; message: string }

export function voucherLines(amount: CreditedAmount, accounts: { interest: string; credit: string }, text: string): CreateJournalEntryLineInput[] {
  const side = (account: string, debitWhenPositive: boolean, value: number, line: string): CreateJournalEntryLineInput => {
    const debit = debitWhenPositive ? value > 0 : value < 0
    return { account_number: account, debit_amount: debit ? Math.abs(value) : 0, credit_amount: debit ? 0 : Math.abs(value), line_description: line }
  }
  return [
    side(accounts.interest, true, amount.gross, `${text}: ränta brutto`),
    side('2710', false, amount.tax, `${text}: avdragen skatt 30 %`),
    side(accounts.credit, false, amount.net, `${text}: krediteras ägaren`),
  ].filter((l) => l.debit_amount !== 0 || l.credit_amount !== 0)
}


export async function createOwnerDebtVoucher(
  ctx: { supabase: SupabaseClient; companyId: string; userId: string; log: Logger },
  args: { date: string; today: string },
): Promise<OwnerDebtVoucherOutcome> {
  const { supabase, companyId, userId, log } = ctx
  const computed = await computeOwnerDebt(supabase, companyId, args.date, args.today)
  const { settings, schedule, lastBooked } = computed
  if (!settings.enabled) {
    return { ok: false, code: 'OWNER_DEBT_DISABLED', message: 'Ägarskuld är avstängd. Slå på den på sidan Ägarskuld först.' }
  }
  if (schedule.missingRateYears.length > 0) {
    return { ok: false, code: 'MISSING_RATE', message: `Statslåneräntan saknas för ${schedule.missingRateYears.join(', ')}.` }
  }

  if (lastBooked !== null && args.date <= lastBooked) {
    return { ok: false, code: 'DATE_NOT_AFTER_LAST_BOOKED', message: `Kontoförd ränta är redan bokförd t.o.m. ${lastBooked}.` }
  }
  const period = schedule.periods[schedule.periods.length - 1]
  if (!period || period.booked !== null || period.correct.gross <= 0) {
    return { ok: false, code: 'NOTHING_TO_BOOK', message: 'Räntan för perioden avrundas till 0 kr.' }
  }
  const amount: CreditedAmount = period.correct
  const description = `Kontoförd ränta lån ägare ${period.from} – ${period.through}`
  const steps: ScheduleStep[] = schedule.steps.filter((s) => s.date > period.from && s.date <= period.through)

  const fiscalPeriodId = await findFiscalPeriod(supabase, companyId, args.date)
  if (!fiscalPeriodId) return { ok: false, code: 'NO_OPEN_FISCAL_PERIOD', message: `Inget öppet räkenskapsår för ${args.date}.` }

  const lines = voucherLines(amount, { interest: settings.interest_account, credit: settings.credit_account }, 'Kontoförd ränta')
  const input = {
    fiscal_period_id: fiscalPeriodId,
    entry_date: args.date,
    description,
    source_type: 'manual' as const,
    notes: 'Beräknad av Accounted från huvudboken (Ägarskuld); uträkningen är bifogad som underlag.',
    lines,
  }
  const event = () => manualVoucherBusinessEvent({ sourceType: 'manual', entryDate: args.date, linkBasis: linkBasisColumns('user_created') })
  const entry = await postingPort.postJournalEntry({ supabase, companyId, userId, event, input })

  let documentId: string | null = null
  try {
    const { data: company } = await supabase.from('companies').select('name, org_number').eq('id', companyId).maybeSingle()
    const adjustments = settings.adjustments.map((a) => ({
      ref: `konto ${a.account}, ${a.note ?? `verifikat ${a.entry_id.slice(0, 8)}`}`,
      text: a.exclude ? 'räknas inte' : `räknas från ${a.effective_date}`,
    }))
    const rates: { year: number; ratePct: number | null }[] = []
    for (let y = Number(settings.from.slice(0, 4)); y <= Number(args.date.slice(0, 4)); y++) rates.push({ year: y, ratePct: ownerLoanRatePct(y, settings.margin_pct) })
    const pdf = await renderOwnerDebtPdf({
      company: { name: (company as { name?: string } | null)?.name ?? '', orgNumber: (company as { org_number?: string | null } | null)?.org_number ?? null },
      entryDate: args.date,
      description,
      amount,
      accounts: { interest: settings.interest_account, tax: '2710', credit: settings.credit_account },
      ownerAccounts: settings.accounts,
      rates,
      marginPct: settings.margin_pct,
      periods: schedule.periods,
      steps,
      adjustments,
      computedAt: new Date().toISOString().slice(0, 16).replace('T', ' '),
    })
    const name = `Underlag kontoförd ränta ${args.date}.pdf`
    const doc = await uploadDocument(
      supabase,
      userId,
      companyId,
      { name, buffer: pdf.buffer.slice(pdf.byteOffset, pdf.byteOffset + pdf.byteLength) as ArrayBuffer, type: 'application/pdf' },
      { upload_source: 'system', journal_entry_id: entry.id, linkBasis: linkBasisColumns('user_created'), extractionOwner: 'none' },
    )
    documentId = (doc as { id?: string } | null)?.id ?? null
  } catch (err) {
    // The verifikat stands; the missing underlag is shown on it and can be generated again.
    log.error('owner debt underlag failed', err, { companyId, journalEntryId: entry.id })
  }
  return { ok: true, journalEntryId: entry.id, description, entryDate: args.date, amount, documentId }
}
