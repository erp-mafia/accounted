/**
 * The duplicate shapes of a typed verifikat, read against the books as
 * they are before it is posted.
 *
 *   - POSSIBLE_DUPLICATE_VOUCHER: a posted verifikat on the same date with the
 *     same text and the same amounts. The accounts are left out of the
 *     comparison on purpose: the duplicate the 2026-10-26 sweep confirmed was
 *     an agent re-posting a batch 90 minutes later with 2641 where the first
 *     run had 2640, instead of correcting the first run.
 *   - BANK_MOVEMENT_ALREADY_BOOKED: a line on a bank account whose money a
 *     bank row of that account already books, within the window the bank
 *     side's own guard uses. The bank booking guard
 *     (lib/transactions/booking-duplicate-detection.ts) covers the order
 *     "voucher first, bank row later"; this covers the other order, which is
 *     46 of the 49 cross-path double bookings the sweep found.
 *
 *   - POSSIBLE_DUPLICATE_VOUCHER again, for a draft a partner connection wrote
 *     (a card issuer's export): a posted verifikat somebody else made with the
 *     same amount on the same bank or card account, a few days apart. The text
 *     is left out there, since the partner writes the merchant's name its own
 *     way and never the one a person typed.
 *
 * All are warnings, never refusals: four fishing permits sold on one day are
 * four identical vouchers, and two equal payments in a week are real.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { createLogger } from '@/lib/logger'
import { roundOre } from '@/lib/money'
import { chunk, formatAmount } from '@/lib/utils'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { isBankRangeAccount } from '@/lib/transactions/booking-duplicate-detection'
import { CASH_OR_CARD_LEDGER_PATTERN } from '@/lib/cash-accounts/card-ledger'
import { addDaysIso } from '@/lib/dates/iso'
import { lineBalance } from './line-balance'
import { partnerBehindDraft } from './partner-draft'
import type { PlausibilityLine, VoucherWarning } from './voucher-plausibility'

const log = createLogger('bookkeeping/voucher-duplicate-check')

export interface DuplicateCheckInput {
  entry_date: string
  description: string
  lines: readonly PlausibilityLine[]
}

/** ± days a booked bank row may lie from the voucher date and still be the same money (the bank guard's voucher window). */
const BANK_ROW_WINDOW_DAYS = 7
/** ± days between a card issuer's date for a purchase and the date a person booked it on. */
const PARTNER_TWIN_WINDOW_DAYS = 3
/** Posted verifikat of one amount on one account read inside that window. */
const PARTNER_TWIN_LIMIT = 50
/** Posted verifikat on one date read for the same-voucher comparison. */
const SAME_DAY_LIMIT = 500
/**
 * Rows read inside the window for all the lines of one voucher, booked or
 * not: far past what a company has of its amounts, there so that one check's
 * work is bounded. Without a booked row among them, reaching it is a check
 * that failed, never "not booked".
 */
const BANK_ROW_CEILING = 5000

function normalizedText(text: string): string {
  return text.trim().replace(/\s+/g, ' ').toLowerCase()
}

/** The verifikat's amounts as a sorted multiset in öre, accounts left out. */
function amountKey(lines: ReadonlyArray<{ debit_amount: number | string; credit_amount: number | string }>): string {
  return lines
    .map((l) => {
      const debit = Math.round(Number(l.debit_amount) * 100)
      return debit > 0 ? `D${debit}` : `C${Math.round(Number(l.credit_amount) * 100)}`
    })
    .sort()
    .join(',')
}

async function findSameVoucher(
  supabase: SupabaseClient,
  companyId: string,
  input: DuplicateCheckInput,
  excludeJournalEntryId: string | undefined,
): Promise<VoucherWarning | null> {
  const text = normalizedText(input.description)
  if (!text) return null
  const { data, error } = await supabase
    .from('journal_entries')
    .select('id, voucher_series, voucher_number, description, lines:journal_entry_lines(debit_amount, credit_amount)')
    .eq('company_id', companyId)
    .eq('entry_date', input.entry_date)
    .eq('status', 'posted')
    .order('created_at', { ascending: true })
    .limit(SAME_DAY_LIMIT)
  if (error) throw new Error(`same-day vouchers: ${error.message}`)

  const key = amountKey(input.lines)
  type Row = { id: string; voucher_series: string | null; voucher_number: number | null; description: string | null; lines: Array<{ debit_amount: number; credit_amount: number }> | null }
  const twin = ((data ?? []) as Row[]).find(
    (row) => row.id !== excludeJournalEntryId && normalizedText(row.description ?? '') === text && amountKey(row.lines ?? []) === key,
  )
  if (!twin) return null
  const voucher = formatVoucher(twin)
  return {
    code: 'POSSIBLE_DUPLICATE_VOUCHER',
    message_sv: `Verifikation ${voucher} har samma datum, text och belopp. Bokför inte samma affärshändelse två gånger: är den befintliga fel, rätta den i stället för att bokföra en ny.`,
    message_en: `Voucher ${voucher} has the same date, text and amounts. Do not book one business event twice: if the existing voucher is wrong, correct it instead of booking a new one.`,
    details: { journal_entry_id: twin.id, voucher, entry_date: input.entry_date },
  }
}

type BankRow = { id: string; date: string }

/**
 * The first of the rows a live verifikat books, however it is anchored. A
 * slice of rows at a time, so the reads stop at the slice that answers; paged,
 * because a row several verifikat book has one anchor per verifikat.
 */
async function firstBookedRow(
  supabase: SupabaseClient,
  companyId: string,
  rows: readonly BankRow[],
): Promise<{ row: BankRow; journalEntryId: string } | null> {
  for (const slice of chunk(rows, ID_READ_CHUNK)) {
    const anchors = await fetchAllRows<{ transaction_id: string; journal_entry_id: string }>(({ from, to }) =>
      supabase
        .from('bank_row_anchors')
        .select('transaction_id, journal_entry_id')
        .eq('company_id', companyId)
        .in('transaction_id', slice.map((row) => row.id))
        .order('transaction_id', { ascending: true })
        .order('journal_entry_id', { ascending: true })
        .range(from, to),
    )
    const anchorOf = new Map(anchors.map((a) => [a.transaction_id, a.journal_entry_id]))
    const row = slice.find((candidate) => anchorOf.has(candidate.id))
    if (row) return { row, journalEntryId: anchorOf.get(row.id)! }
  }
  return null
}

async function findBookedBankRow(
  supabase: SupabaseClient,
  companyId: string,
  input: DuplicateCheckInput,
): Promise<VoucherWarning | null> {
  const bankLines = input.lines.filter((l) => isBankRangeAccount(l.account_number))
  if (bankLines.length === 0) return null

  const accounts = [...new Set(bankLines.map((l) => l.account_number))]
  const { data: cashAccounts, error: cashError } = await supabase
    .from('cash_accounts')
    .select('id, ledger_account')
    .eq('company_id', companyId)
    .in('ledger_account', accounts)
  if (cashError) throw new Error(`cash accounts: ${cashError.message}`)

  let rowsLeft = BANK_ROW_CEILING
  const asked = new Set<string>()
  for (const line of bankLines) {
    const signed = roundOre((Number(line.debit_amount) || 0) - (Number(line.credit_amount) || 0))
    // Two lines of one account and amount ask the same question.
    const question = `${line.account_number}:${signed}`
    if (asked.has(question)) continue
    asked.add(question)
    const cashIds = ((cashAccounts ?? []) as Array<{ id: string; ledger_account: string }>)
      .filter((c) => c.ledger_account === line.account_number)
      .map((c) => c.id)
    if (signed === 0 || cashIds.length === 0) continue

    // Every such row: a shop with one price has far more of them in two weeks
    // than one answer should assume, and the booked one can be any of them.
    const candidates = await fetchAllRows<BankRow>(({ from, to }) =>
      supabase
        .from('transactions')
        .select('id, date')
        .eq('company_id', companyId)
        .in('cash_account_id', cashIds)
        .eq('amount', signed)
        .or('currency.is.null,currency.eq.SEK')
        .gte('date', addDaysIso(input.entry_date, -BANK_ROW_WINDOW_DAYS))
        .lte('date', addDaysIso(input.entry_date, BANK_ROW_WINDOW_DAYS))
        .order('date', { ascending: true })
        .order('id', { ascending: true })
        .range(from, to),
      { maxRows: rowsLeft },
    )
    const booked = await firstBookedRow(supabase, companyId, candidates)
    if (!booked) {
      rowsLeft -= candidates.length
      if (rowsLeft <= 0) throw new Error('bank rows: more of the same amounts than one check reads')
      continue
    }
    const { row: hit, journalEntryId } = booked

    const { data: entry, error: entryError } = await supabase
      .from('journal_entries')
      .select('id, voucher_series, voucher_number')
      .eq('company_id', companyId)
      .eq('id', journalEntryId)
      .maybeSingle()
    if (entryError) throw new Error(`bank row vouchers: ${entryError.message}`)
    if (!entry) continue

    const voucher = formatVoucher(entry as { voucher_series: string | null; voucher_number: number | null })
    const amount = `${formatAmount(Math.abs(signed))} kr`
    return {
      code: 'BANK_MOVEMENT_ALREADY_BOOKED',
      message_sv: `Bankraden ${hit.date} på ${amount} på konto ${line.account_number} är redan bokförd som ${voucher}. Samma pengar bokförs bara en gång: hör underlaget till den raden, koppla det till ${voucher} i stället.`,
      message_en: `The bank row of ${hit.date} for ${amount} on account ${line.account_number} is already booked as ${voucher}. The same money is booked once: if the underlag belongs to that row, attach it to ${voucher} instead.`,
      details: { transaction_id: hit.id, transaction_date: hit.date, amount: signed, account: line.account_number, journal_entry_id: journalEntryId, voucher },
    }
  }
  return null
}

/**
 * A draft a partner connection wrote, against what others already booked: the
 * same amount, on the same side of the same bank or card account, within
 * PARTNER_TWIN_WINDOW_DAYS. The partner's own verifikat never count: two equal
 * purchases in one export are two purchases. Nor does a reversed verifikat
 * (its status is no longer posted) or the storno that reversed it.
 */
async function findTwinOfPartnerDraft(
  supabase: SupabaseClient,
  companyId: string,
  input: DuplicateCheckInput,
  draftId: string | undefined,
): Promise<VoucherWarning | null> {
  if (!draftId) return null
  const moneyLines = input.lines.filter((l) => CASH_OR_CARD_LEDGER_PATTERN.test(l.account_number))
  if (moneyLines.length === 0) return null
  const partner = await partnerBehindDraft(companyId, draftId)
  if (!partner) return null

  for (const line of moneyLines) {
    // As journal_entry_lines stores them, so the filters below meet the stored amounts.
    const { totalDebit: debit, totalCredit: credit, difference } = lineBalance([line])
    if (difference === 0) continue

    const { data, error } = await supabase
      .from('journal_entries')
      .select(
        'id, voucher_series, voucher_number, entry_date, committed_actor_type, committed_actor_label, journal_entry_lines!inner(account_number, debit_amount, credit_amount)',
      )
      .eq('company_id', companyId)
      .eq('status', 'posted')
      .is('reverses_id', null)
      .neq('id', draftId)
      .gte('entry_date', addDaysIso(input.entry_date, -PARTNER_TWIN_WINDOW_DAYS))
      .lte('entry_date', addDaysIso(input.entry_date, PARTNER_TWIN_WINDOW_DAYS))
      .eq('journal_entry_lines.account_number', line.account_number)
      .eq('journal_entry_lines.debit_amount', debit)
      .eq('journal_entry_lines.credit_amount', credit)
      .order('entry_date', { ascending: true })
      .order('id', { ascending: true })
      .limit(PARTNER_TWIN_LIMIT)
    if (error) throw new Error(`partner draft twins: ${error.message}`)

    type Row = {
      id: string
      voucher_series: string | null
      voucher_number: number | null
      entry_date: string
      committed_actor_type: string | null
      committed_actor_label: string | null
    }
    const twin = ((data ?? []) as unknown as Row[]).find(
      (row) => !(row.committed_actor_type === 'mcp_oauth' && row.committed_actor_label === partner),
    )
    if (!twin) continue

    const voucher = formatVoucher(twin)
    const amount = `${formatAmount(debit || credit)} kr`
    return {
      code: 'POSSIBLE_DUPLICATE_VOUCHER',
      message_sv: `Verifikation ${voucher} den ${twin.entry_date} har samma belopp, ${amount}, på konto ${line.account_number}. Är det samma köp är det redan bokfört: ta bort utkastet från ${partner} i stället för att bokföra det.`,
      message_en: `Voucher ${voucher} of ${twin.entry_date} has the same amount, ${amount}, on account ${line.account_number}. If it is the same purchase it is already booked: delete the draft from ${partner} instead of booking it.`,
      details: { journal_entry_id: twin.id, voucher, entry_date: twin.entry_date, amount: difference, account: line.account_number, partner },
    }
  }
  return null
}

export async function detectVoucherDuplicates(
  supabase: SupabaseClient,
  companyId: string,
  input: DuplicateCheckInput,
  options: { excludeJournalEntryId?: string } = {},
): Promise<VoucherWarning[]> {
  // What could not be read. A warning found beside it is still given.
  const failed: unknown[] = []
  const keepOthers = (err: unknown): null => {
    failed.push(err)
    return null
  }
  const [sameVoucher, bankRow, partnerTwin] = await Promise.all([
    findSameVoucher(supabase, companyId, input, options.excludeJournalEntryId).catch(keepOthers),
    findBookedBankRow(supabase, companyId, input).catch(keepOthers),
    // On its own: a failed read here never costs the two checks above.
    findTwinOfPartnerDraft(supabase, companyId, input, options.excludeJournalEntryId).catch((err) => {
      log.warn('partner draft duplicate check failed (continuing)', err as Error)
      return null
    }),
  ])
  if (failed.length > 0) {
    if (!sameVoucher && !bankRow && !partnerTwin) throw failed[0]
    log.warn('one voucher duplicate check failed (the others warned)', failed[0] as Error)
  }
  // One verifikat is named once: the two other checks say more about it.
  const named = [sameVoucher, bankRow].map((w) => w?.details.journal_entry_id)
  const twin = partnerTwin && !sameVoucher && !named.includes(partnerTwin.details.journal_entry_id) ? partnerTwin : null
  return [sameVoucher, bankRow, twin].filter((w): w is VoucherWarning => w !== null)
}
