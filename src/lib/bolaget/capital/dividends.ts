/**
 * The dividend register: a vinstutdelning from the stämma's decision to the
 * payout, split per holder from the aktiebok and booked through the engine.
 *
 *   createDividend   records the decision (ABL 18 kap.) and splits it over
 *                    the holders on the decisive day; checks it against
 *                    fritt eget kapital (17:3) and warns; refuses an
 *                    årsstämma dividend above the board's proposal (18:1).
 *   bookDividend     books the decision (D 2098 or 2091 / K 2898) on the
 *                    decision day and freezes the split; refuses a dividend
 *                    above the fritt eget kapital, or with no balance sheet
 *                    before the decision to check it against, or one that
 *                    reaches a holder resident abroad (kupongskatt is not
 *                    handled, foreign-holders.ts).
 *   payDividend      links the payout verifikat already booked from the
 *                    bank, or books the payout (D 2898 / K bank); refuses to
 *                    book one while an unlinked verifikat already pays the
 *                    dividend's amount out of 2898, unless asked to.
 *   cancelDividend   withdraws a decided dividend; a booked or paid one is
 *                    undone by storno of its decision and payout verifikat.
 *   recordLedgerDividend
 *                    the one-time "who received" step for a dividend booked
 *                    before the aktiebok existed: recipients and amounts
 *                    against the payout already in the ledger (from 2898, or
 *                    straight from eget kapital), so KU31 can be filed for
 *                    it. listPayoutsAwaitingRecipients
 *                    lists those payouts with the aktiebok's split as the
 *                    start; the person confirms or changes it.
 *                    recordLedgerPayout takes one such payout by its
 *                    verifikat and starts where the step starts (the
 *                    machine door).
 *
 * The functions take plain inputs, so a stämma decision (W2) or an owner
 * tax view (W4) can call them. Every write is dry-runnable; the dry run
 * answers what the approver sees.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { addDaysIso, todayIsoStockholm } from '@/lib/dates/iso'
import { resolvePrimaryBankAccount } from '@/lib/bookkeeping/settlement-account'
import { findFiscalPeriod } from '@/lib/bookkeeping/engine'
import { generateTrialBalance } from '@/lib/reports/trial-balance'
import { fetchEntryLines } from '@/lib/bookkeeping/entry-lines'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { accountBalanceThrough } from '@/lib/bookkeeping/account-balance'
import { correctedOriginalOf, liveEntryOf } from '@/lib/core/bookkeeping/correction-chain'
import { negatesOriginal } from '@/lib/core/bookkeeping/correction-shape'
import { roundOre, sumOre } from '@/lib/money'
import { chunk } from '@/lib/utils'
import { ID_READ_CHUNK } from '@/lib/supabase/read-in-slices'
import { normalizeOrgNumber } from '@/lib/invariants/org-number'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import type { OperationContext, OperationOutcome, OperationWarning } from '@/lib/operations/types'
import { checkPartyRef, ensureRegisterParty, loadRegisterParties, loadRegisterPeople, matchRegisterPerson, PartyRefError, type PartyRef } from '../people'
import { loadShareRegisterData } from '../share-register'
import { HOLDING_KINDS, type RegisterParty } from '../types'
import { paidByRoundedTransfers, splitDividend, type DistributionRow } from './dividend-math'
import { checkFreeEquity, type FreeEquityCheck } from './free-equity'
import { isForeignHolder, kupongskattMessageSv } from './foreign-holders'
import { postingPort } from '@/lib/posting/port'
import { postedDespiteCommitError } from '@/lib/posting/commit-recovery'
import { dividendDecisionLines, dividendPayoutLines, draftCapitalEntry, isAlreadyReversed, reverseCapitalEntry, type CapitalLine } from './postings'
import { completeCapitalDeadlines, ku31DeadlineKey, settleKu31Deadline, syncKu31Deadline, upsertCapitalDeadline } from './deadlines'
import { ku31IncomeYear, ledgerPaymentDay } from './filing-year'
import { booksStartBefore, kuSignalLines, ledgerDividendAmount, openingDebtDay, type KuLedgerRow, type OtherYearDividend } from '@/lib/tax/ku-signal'
import {
  DIVIDEND_LIABILITY_ACCOUNT,
  DIVIDEND_SOURCE_ACCOUNTS,
  type DividendDecidedBy,
  type DividendSourceAccount,
  type DividendStatus,
  type RecordDateBasis,
} from './types'

export interface DividendRow {
  id: string
  company_id: string
  decided_on: string
  decided_by: DividendDecidedBy
  decision_id: string | null
  document_id: string | null
  origin: 'register' | 'ledger'
  share_class_ids: string[] | null
  amount_per_share: number | null
  total_amount: number
  record_date: string
  record_date_basis: RecordDateBasis
  payment_date: string
  source_account: DividendSourceAccount | null
  prudence_confirmed: boolean
  equity_check: Record<string, unknown>
  status: DividendStatus
  decision_entry_id: string | null
  payout_entry_id: string | null
  paid_on: string | null
  note: string | null
  created_at: string
  updated_at: string
}

export interface DistributionRecord {
  party_id: string
  share_count: number
  amount: number
  by_class: Array<{ share_class_id: string; code: string; shares: number }>
}


function normaliseDividend(row: Record<string, unknown>): DividendRow {
  return {
    ...(row as unknown as DividendRow),
    total_amount: Number(row.total_amount),
    amount_per_share: row.amount_per_share === null || row.amount_per_share === undefined ? null : Number(row.amount_per_share),
  }
}

function warning(code: string, sv: string, en: string): OperationWarning {
  return { code, message_sv: sv, message_en: en }
}

export async function loadDividends(supabase: SupabaseClient, companyId: string): Promise<DividendRow[]> {
  const rows = await fetchAllRows<Record<string, unknown>>(({ from, to }) =>
    supabase
      .from('dividends')
      .select('id, company_id, decided_on, decided_by, decision_id, document_id, origin, share_class_ids, amount_per_share, total_amount, record_date, record_date_basis, payment_date, source_account, prudence_confirmed, equity_check, status, decision_entry_id, payout_entry_id, paid_on, note, created_at, updated_at')
      .eq('company_id', companyId)
      // Two decided the same day come in one order on every read: the payout matching walks this order.
      .order('decided_on', { ascending: false })
      .order('id')
      .range(from, to),
  )
  return rows.map(normaliseDividend)
}

export async function loadDividend(supabase: SupabaseClient, companyId: string, id: string): Promise<DividendRow | null> {
  const { data, error } = await supabase.from('dividends').select('id, company_id, decided_on, decided_by, decision_id, document_id, origin, share_class_ids, amount_per_share, total_amount, record_date, record_date_basis, payment_date, source_account, prudence_confirmed, equity_check, status, decision_entry_id, payout_entry_id, paid_on, note, created_at, updated_at').eq('company_id', companyId).eq('id', id).maybeSingle()
  if (error) throw new Error(`dividends read failed: ${error.message}`)
  return data ? normaliseDividend(data as Record<string, unknown>) : null
}

export async function loadDistributions(supabase: SupabaseClient, companyId: string, dividendIds: string[]): Promise<Map<string, DistributionRecord[]>> {
  const out = new Map<string, DistributionRecord[]>()
  if (dividendIds.length === 0) return out
  // One row per holder and dividend: a company with many shareholders passes one page.
  const rows = await fetchAllRows<{ dividend_id: string; party_id: string; share_count: number | string; amount: number | string; by_class: DistributionRecord['by_class'] }>(({ from, to }) =>
    supabase
      .from('dividend_distributions')
      .select('dividend_id, party_id, share_count, amount, by_class')
      .eq('company_id', companyId)
      .in('dividend_id', dividendIds)
      .order('id')
      .range(from, to),
  )
  for (const row of rows) {
    const list = out.get(row.dividend_id) ?? []
    list.push({ party_id: row.party_id, share_count: Number(row.share_count), amount: Number(row.amount), by_class: row.by_class ?? [] })
    out.set(row.dividend_id, list)
  }
  for (const list of out.values()) list.sort((a, b) => b.amount - a.amount || a.party_id.localeCompare(b.party_id))
  return out
}

// ── The split ────────────────────────────────────────────────────────

interface SplitResult {
  rows: DistributionRow[]
  total: number
  totalShares: number
  amountPerShare: number | null
  parties: Map<string, RegisterParty>
  asOf: string
  warnings: OperationWarning[]
  isAvstamningsbolag: boolean
}

async function splitFromRegister(
  ctx: OperationContext,
  args: { recordDate: string; decidedOn: string; paymentDate: string; shareClassIds: string[] | null; amountPerShare: number | null; total: number | null },
): Promise<SplitResult> {
  const today = todayIsoStockholm()
  const asOf = args.recordDate > today ? today : args.recordDate
  const data = await loadShareRegisterData(ctx, asOf)
  const warnings: OperationWarning[] = []
  if (args.recordDate > today) {
    warnings.push(warning(
      'DIVIDEND_RECORD_DATE_AHEAD',
      `Avstämningen sker ${args.recordDate}; fördelningen bygger på aktieboken i dag. Byter aktier ägare före dess, kontrollera fördelningen innan utdelningen bokförs.`,
      `The decisive day is ${args.recordDate}; the split uses today's register. If shares change hands before then, check the split before booking.`,
    ))
  }
  const changed = data.events.some(
    (e) => HOLDING_KINDS.includes(e.kind) && e.event_date > args.decidedOn && e.event_date <= args.paymentDate && args.paymentDate !== args.decidedOn,
  )
  if (changed) {
    warnings.push(warning(
      'DIVIDEND_OWNERSHIP_CHANGED',
      'Aktier har bytt ägare mellan beslutsdagen och betalningsdagen. Kontrollera vilken dag som avgör vem som får utdelningen.',
      'Shares changed hands between the decision and the payment day. Check which day decides who receives the dividend.',
    ))
  }
  const split = splitDividend(
    data.summary.holders.map((h) => ({ party_id: h.party_id, by_class: h.by_class })),
    args.amountPerShare !== null ? { kind: 'per_share', amount_per_share: args.amountPerShare } : { kind: 'total', total: args.total ?? 0 },
    args.shareClassIds,
  )
  return {
    rows: split.rows,
    total: split.total,
    totalShares: split.total_shares,
    amountPerShare: split.amount_per_share,
    parties: data.parties,
    asOf,
    warnings,
    isAvstamningsbolag: data.is_avstamningsbolag,
  }
}

function equityWarnings(check: FreeEquityCheck, prudenceConfirmed: boolean, blocking: boolean): OperationWarning[] {
  const out: OperationWarning[] = []
  if (check.basis === 'unavailable') {
    out.push(warning(
      'DIVIDEND_EQUITY_UNCHECKED',
      'Det fria egna kapitalet kunde inte kontrolleras: det finns ingen balansräkning före beslutet här, varken ett tidigare räkenskapsår med bokföring eller ingående balanser. Utdelningen kan inte bokföras förrän den finns (17 kap. 3 § ABL).',
      'Free equity could not be checked: no balance sheet before the decision is in the books, neither an earlier fiscal year with bookkeeping nor opening balances. The dividend cannot be booked until there is one (ABL 17:3).',
    ))
  } else {
    if (!check.adopted_on && !check.fiscal_period_id) {
      out.push(warning(
        'DIVIDEND_BALANCE_SHEET_NOT_ADOPTED',
        `Beloppsspärren bygger på de ingående balanserna, balansräkningen per ${check.balance_date}. Utdelning får bara ske på grundval av en fastställd balansräkning: kontrollera att den är fastställd (17 kap. 3 § ABL).`,
        `The limit rests on the opening balances, the balance sheet at ${check.balance_date}. A dividend rests on an adopted balance sheet: check that it was adopted (ABL 17:3).`,
      ))
    } else if (!check.adopted_on) {
      out.push(warning(
        'DIVIDEND_BALANCE_SHEET_NOT_ADOPTED',
        `Inget datum för årsstämman är registrerat för räkenskapsåret som slutade ${check.balance_date}. Utdelning får bara ske på grundval av en fastställd balansräkning (17 kap. 3 § ABL).`,
        `No årsstämma date is recorded for the fiscal year ending ${check.balance_date}. A dividend rests on an adopted balance sheet (ABL 17:3).`,
      ))
    }
    if (check.exceeds && !blocking) {
      out.push(warning(
        'DIVIDEND_EXCEEDS_FREE_EQUITY',
        `Utdelningen (${check.amount} kr) överstiger det fria egna kapitalet som finns kvar (${check.available} kr). Den kan inte bokföras (17 kap. 3 § ABL).`,
        `The dividend (${check.amount} kr) exceeds the free equity left (${check.available} kr). It cannot be booked (ABL 17:3).`,
      ))
    }
  }
  if (!prudenceConfirmed) {
    out.push(warning(
      'DIVIDEND_PRUDENCE_UNCONFIRMED',
      'Bekräfta att utdelningen är försvarlig med hänsyn till bolagets kapitalbehov, likviditet och ställning (försiktighetsregeln, 17 kap. 3 § andra stycket ABL).',
      'Confirm the dividend is justifiable given the company\'s capital needs, liquidity and position (prudence rule, ABL 17:3 second paragraph).',
    ))
  }
  return out
}

/** The recipients resident abroad (kupongskatt, foreign-holders.ts), with their names. */
function foreignRecipients(rows: readonly DistributionRecord[], parties: Map<string, RegisterParty>): Array<{ party_id: string; name: string }> {
  return rows.filter((r) => isForeignHolder(parties.get(r.party_id))).map((r) => ({ party_id: r.party_id, name: parties.get(r.party_id)?.name ?? '' }))
}

function foreignRefusal(foreign: ReadonlyArray<{ party_id: string; name: string }>): Extract<OperationOutcome<never>, { ok: false }> {
  return { ok: false, code: 'DIVIDEND_FOREIGN_HOLDER', details: { party_ids: foreign.map((f) => f.party_id) }, messageSv: kupongskattMessageSv(foreign.map((f) => f.name)) }
}

function identityWarnings(rows: readonly DistributionRecord[], parties: Map<string, RegisterParty>): OperationWarning[] {
  const foreign = foreignRecipients(rows, parties)
  const out: OperationWarning[] = foreign.length > 0
    ? [warning(
        'DIVIDEND_FOREIGN_HOLDER',
        kupongskattMessageSv(foreign.map((f) => f.name)),
        `${foreign.length} recipient(s) are resident abroad: the dividend carries kupongskatt (30 percent, withheld at the payout), which Accounted does not handle yet, so it cannot be booked here.`,
      )]
    : []
  const missing = rows.filter((r) => parties.get(r.party_id)?.kind === 'person' && !parties.get(r.party_id)?.personnummer_masked && !isForeignHolder(parties.get(r.party_id)))
  if (missing.length === 0) return out
  return [...out, warning(
    'DIVIDEND_HOLDER_IDENTITY_MISSING',
    `${missing.length === 1 ? 'En mottagare' : `${missing.length} mottagare`} saknar personnummer. Lägg till det under Aktiebok innan kontrolluppgiften KU31 skapas.`,
    `${missing.length} recipient(s) have no personnummer. Add it under Aktiebok before the KU31 file is made.`,
  )]
}

function previewHolders(rows: readonly DistributionRecord[], parties: Map<string, RegisterParty>) {
  return rows.map((r) => {
    const p = parties.get(r.party_id)
    return {
      party_id: r.party_id,
      name: p?.name ?? '',
      kind: p?.kind ?? 'person',
      identity: p ? (p.kind === 'company' ? p.org_number : p.personnummer_masked) : null,
      share_count: r.share_count,
      amount: r.amount,
    }
  })
}

/**
 * ABL 18:1 second paragraph: the stämma may decide a larger dividend than
 * the board proposed or approved only under a duty in the bolagsordning or
 * on a minority's demand (18:11). The bound read here is the board's
 * proposal recorded with the årsredovisning of the year the årsstämma
 * adopts (arsredovisning_narratives.proposed_dividend of the year the
 * decision rests on), for every dividend that årsstämma decides together.
 * No proposal recorded, no check; 0 counts as none, since the årsredovisning
 * saves 0 for a field left empty. Answers the refusal, or null.
 */
async function aboveBoardProposal(
  ctx: OperationContext,
  dividend: { id: string | null; decided_on: string; decided_by: DividendDecidedBy; total: number },
  check: FreeEquityCheck,
): Promise<Extract<OperationOutcome<never>, { ok: false }> | null> {
  if (dividend.decided_by !== 'arsstamma' || !check.fiscal_period_id) return null
  const { data, error } = await ctx.supabase
    .from('arsredovisning_narratives')
    .select('proposed_dividend')
    .eq('company_id', ctx.companyId)
    .eq('fiscal_period_id', check.fiscal_period_id)
    .maybeSingle()
  if (error) throw new Error(`arsredovisning_narratives read failed: ${error.message}`)
  const proposed = roundOre(Number((data as { proposed_dividend: number | string | null } | null)?.proposed_dividend ?? 0))
  if (!(proposed > 0)) return null
  const same = await ctx.supabase
    .from('dividends')
    .select('id, total_amount, status')
    .eq('company_id', ctx.companyId)
    .eq('decided_by', 'arsstamma')
    .eq('decided_on', dividend.decided_on)
  if (same.error) throw new Error(`dividends read failed: ${same.error.message}`)
  const others = ((same.data ?? []) as Array<{ id: string; total_amount: number | string; status: string }>)
    .filter((d) => d.status !== 'cancelled' && d.id !== dividend.id)
    .map((d) => Number(d.total_amount))
  const decided = sumOre([dividend.total, ...others])
  if (decided <= proposed) return null
  return {
    ok: false,
    code: 'DIVIDEND_ABOVE_BOARD_PROPOSAL',
    details: { proposed_dividend: proposed, decided_total: decided, fiscal_period_id: check.fiscal_period_id },
    messageSv: `Årsstämman beslutade ${decided} kr i utdelning, mer än styrelsens förslag i årsredovisningen (${proposed} kr). Stämman får besluta om mer än styrelsen föreslagit eller godkänt bara om bolagsordningen kräver det eller en minoritet begärt det (18 kap. 1 och 11 §§ ABL). Har styrelsen godkänt det högre beloppet, ändra förslaget i årsredovisningen först.`,
  }
}

function equitySummary(check: FreeEquityCheck) {
  return {
    basis: check.basis,
    balance_date: check.balance_date,
    adopted_on: check.adopted_on,
    free_equity: check.free_equity,
    later_transfers: check.later_transfers,
    available: check.available,
    exceeds: check.exceeds,
  }
}

/** The split of a dividend just recorded. Booking replaces it in the same transaction as it claims the dividend (claim_dividend_booking). */
async function insertDistributions(ctx: OperationContext, dividendId: string, rows: readonly DistributionRecord[]): Promise<void> {
  // One insert per holder, as a literal row the schema guard can check (a company has few holders).
  for (const r of rows) {
    const { error } = await ctx.supabase.from('dividend_distributions').insert({
      company_id: ctx.companyId,
      dividend_id: dividendId,
      party_id: r.party_id,
      share_count: r.share_count,
      amount: r.amount,
      by_class: r.by_class,
    })
    if (error) throw new Error(`dividend_distributions insert failed: ${error.message}`)
  }
}

/**
 * Whether a conditional update (status still where the caller found it)
 * moved the row: the claim that keeps two approvals from both posting.
 * False when another call got there first.
 */
function claimed(result: { data: unknown; error: { message: string } | null }): boolean {
  if (result.error) throw new Error(`dividends update failed: ${result.error.message}`)
  return Array.isArray(result.data) && result.data.length > 0
}

// ── A step and its verifikat ─────────────────────────────────────────
//
// A step (the decision booked, the payout booked) is claimed on the row, its
// verifikat is drafted and named there, and only then posted. So a step that
// stopped halfway never hides a posted verifikat: one that names none, or a
// draft, has posted nothing, whichever answer was lost on the way. It is taken
// back only then: the claim and its draft's name go in one write, which
// dividends_guard refuses unless that draft is cancelled for good.

/** The step a booked (decision) or paid (payout) dividend claimed last. */
type DividendStep = 'decision' | 'payout'

/** Minutes after which nobody can still be working on a claimed step: above the longest a request may run. */
const STEP_SETTLES_MINUTES = 15

/** Moves a claimed step back, when it names the draft given (null: none yet). */
function takeStepBack(ctx: OperationContext, dividendId: string, step: DividendStep, draftId: string | null) {
  const dividends = ctx.supabase.from('dividends')
  const claim =
    step === 'decision'
      ? dividends.update({ status: 'decided', decision_entry_id: null }).eq('company_id', ctx.companyId).eq('id', dividendId).eq('status', 'booked')
      : dividends.update({ status: 'booked', paid_on: null, payout_entry_id: null }).eq('company_id', ctx.companyId).eq('id', dividendId).eq('status', 'paid')
  const column = step === 'decision' ? 'decision_entry_id' : 'payout_entry_id'
  return draftId === null ? claim.is(column, null) : claim.eq(column, draftId)
}

/** Cancels a draft; a verifikat posted meanwhile is left as it is. */
function cancelDraft(ctx: OperationContext, draftId: string) {
  return ctx.supabase.from('journal_entries').update({ status: 'cancelled' }).eq('company_id', ctx.companyId).eq('id', draftId).eq('status', 'draft')
}

/**
 * Posts the verifikat of a step this call has claimed: drafted, named on the
 * row while the claim still stands as it was made (`claimed`), then posted.
 * Null when the claim is somebody else's by now, with nothing posted. When the
 * engine refuses, the step is taken back and the refusal thrown. An error to
 * the posting is no refusal when the verifikat stands: its answer was lost.
 */
async function postStep(
  ctx: OperationContext,
  dividendId: string,
  claim: { step: 'decision'; total: number; source: DividendSourceAccount } | { step: 'payout'; paidOn: string },
  entry: { entryDate: string; description: string; lines: CapitalLine[] },
): Promise<{ id: string } | null> {
  /** Takes the claim back; false only when it is sure that no row stood as asked. */
  const undo = async (draftId: string | null, named: boolean): Promise<boolean> => {
    const cancelled = draftId === null ? null : await cancelDraft(ctx, draftId)
    const back = await takeStepBack(ctx, dividendId, claim.step, named ? draftId : null).select('id')
    const error = cancelled?.error ?? back.error
    if (error) ctx.log.error('[bolaget] dividend claim not released', new Error(error.message), { companyId: ctx.companyId, dividendId })
    return back.error !== null || claimed(back)
  }
  let draft: { id: string }
  try {
    draft = await draftCapitalEntry({
      supabase: ctx.supabase,
      companyId: ctx.companyId,
      userId: ctx.userId,
      ...entry,
      category: 'owner.transfer',
      pendingOperationId: ctx.pendingOperationId ?? null,
    })
  } catch (error) {
    await undo(null, false)
    throw error
  }
  const dividends = ctx.supabase.from('dividends')
  const named = await (claim.step === 'decision'
    ? dividends
        .update({ decision_entry_id: draft.id })
        .eq('company_id', ctx.companyId)
        .eq('id', dividendId)
        .eq('status', 'booked')
        .eq('total_amount', claim.total)
        .eq('source_account', claim.source)
        .is('decision_entry_id', null)
        .select('id')
    : dividends
        .update({ payout_entry_id: draft.id })
        .eq('company_id', ctx.companyId)
        .eq('id', dividendId)
        .eq('status', 'paid')
        .eq('paid_on', claim.paidOn)
        .is('payout_entry_id', null)
        .select('id'))
  if (named.error) {
    // The name may be written all the same: taken back by the name first. Only when the row did not have it is the
    // claim still one without a name; taken back already, a claim without a name is somebody else's.
    if (!(await undo(draft.id, true))) await undo(null, false)
    throw new Error(`dividends update failed: ${named.error.message}`)
  }
  if (!claimed(named)) {
    const { error } = await cancelDraft(ctx, draft.id)
    if (error) ctx.log.error('[bolaget] dividend draft not cancelled', new Error(error.message), { companyId: ctx.companyId, dividendId, entryId: draft.id })
    return null
  }
  try {
    return await postingPort.commitJournalEntry({ supabase: ctx.supabase, companyId: ctx.companyId, userId: ctx.userId, entryId: draft.id })
  } catch (error) {
    const posted = await postedDespiteCommitError(ctx.supabase, draft.id)
    if (posted) {
      ctx.log.warn('[bolaget] the posting answered an error but the verifikat stands', { companyId: ctx.companyId, dividendId, entryId: draft.id })
      return posted
    }
    await undo(draft.id, true)
    throw error
  }
}

/** Whether a draft lies in a locked or closed year, where the database lets nobody cancel it (enforce_period_lock). */
async function isDraftInLockedYear(ctx: OperationContext, draftId: string): Promise<boolean> {
  const { data, error } = await ctx.supabase
    .from('journal_entries')
    .select('status, fiscal_periods!journal_entries_fiscal_period_id_fkey(is_closed, locked_at)')
    .eq('company_id', ctx.companyId)
    .eq('id', draftId)
    .maybeSingle()
  if (error) throw new Error(`journal_entries read failed: ${error.message}`)
  const draft = data as { status: string; fiscal_periods: { is_closed: boolean | null; locked_at: string | null } | null } | null
  return draft?.status === 'draft' && (draft.fiscal_periods?.is_closed === true || !!draft.fiscal_periods?.locked_at)
}

type UnpostedDividend = Pick<DividendRow, 'id' | 'origin' | 'status' | 'decision_entry_id' | 'payout_entry_id'>

/**
 * The steps that are claimed but have no posted verifikat, by dividend: never
 * one recorded from the ledger, whose verifikat are the ledger's own. A
 * verifikat that cannot be read is taken to stand.
 */
export async function unpostedSteps(supabase: SupabaseClient, companyId: string, dividends: readonly UnpostedDividend[]): Promise<Map<string, { step: DividendStep; draftId: string | null }>> {
  const steps = dividends.flatMap((d) => {
    if (d.origin !== 'register' || (d.status !== 'booked' && d.status !== 'paid')) return []
    const step: DividendStep = d.status === 'booked' ? 'decision' : 'payout'
    return [{ id: d.id, step, draftId: step === 'decision' ? d.decision_entry_id : d.payout_entry_id }]
  })
  const named = steps.flatMap((s) => (s.draftId === null ? [] : [s.draftId]))
  const states = new Map<string, EntryState>()
  for (const ids of chunk(named, ID_READ_CHUNK)) for (const [id, state] of await entryStates(supabase, companyId, ids)) states.set(id, state)
  return new Map(
    steps
      .filter((s) => s.draftId === null || ['draft', 'cancelled'].includes(states.get(s.draftId)?.status ?? ''))
      .map(({ id, step, draftId }) => [id, { step, draftId }]),
  )
}

/**
 * Posted verifikat that may be the decision of a dividend that names none: its
 * text or, for one that was claimed, its amount on 2898, posted since the
 * dividend was recorded and named by no dividend. Until the verifikat was named
 * before it was posted, one could be left behind like that, also by a dividend
 * set back to decided. The amount alone says nothing of one nobody has tried to
 * book: it may be a decision booked by hand.
 */
async function unnamedDecisions(ctx: OperationContext, dividend: DividendRow): Promise<string[]> {
  type Line = { journal_entry_id: string; credit_amount: number | string; journal_entries: Pick<EntryState, 'voucher_series' | 'voucher_number'> & { description: string | null; entry_date: string } }
  const lines = await fetchEntryLines<Line>({
    supabase: ctx.supabase,
    entryColumns: 'id, voucher_series, voucher_number, entry_date, description',
    lineColumns: 'journal_entry_id, credit_amount',
    filterEntries: (q) => q.eq('company_id', ctx.companyId).eq('status', 'posted').not('source_type', 'in', `(${NO_PAYOUT_SOURCES.join(',')})`).gte('created_at', dividend.created_at),
    filterLines: (q) => q.eq('account_number', DIVIDEND_LIABILITY_ACCOUNT).gt('credit_amount', 0),
  })
  const claimedBefore = dividend.status !== 'decided'
  const like = lines.filter(
    (l) => l.journal_entries.description === decisionText(dividend) || (claimedBefore && roundOre(Number(l.credit_amount)) === roundOre(dividend.total_amount)),
  )
  if (like.length === 0) return []
  const named = await linkedEntryIds(ctx.supabase, ctx.companyId)
  const own = like.filter((l) => !named.has(l.journal_entry_id))
  return [...new Set(own.map((l) => `${formatVoucher(l.journal_entries)} (${l.journal_entries.entry_date})`))]
}

/** The refusal when the decision of a dividend seems to be in the ledger already, in verifikat it does not name. */
const alreadyInLedger = (vouchers: string[]): Refusal => ({
  ok: false,
  code: 'DIVIDEND_VOUCHER_UNLINKED',
  details: { vouchers },
  messageSv: `Utdelningen verkar redan vara bokförd i ${vouchers.join(', ')}, men är inte kopplad dit. Den bokförs inte en gång till. Kontrollera om det är den här utdelningen. Återför i så fall det som bokförts under Verifikationer, så kan utdelningen bokföras igen eller avbrytas här.`,
  messageEn: `The dividend seems to be booked already in ${vouchers.join(', ')}, but is not linked to it. It is not booked a second time. Check whether it is this dividend. If so, reverse it under Vouchers, and the dividend can be booked again or cancelled here.`,
})

const decisionText = (dividend: Pick<DividendRow, 'decided_on'>) => `Beslutad utdelning ${dividend.decided_on}`

type Refusal = Extract<OperationOutcome<never>, { ok: false }>

/**
 * The dividend as it stands when a step that never got its verifikat is taken
 * back, or a refusal: while the step may still be under way, when a verifikat
 * that may be its own stands in the ledger, or when its draft lies in a year
 * locked since, where it cannot be cancelled. A dry run answers the same and
 * writes nothing.
 */
async function withoutUnpostedStep(ctx: OperationContext, dividend: DividendRow, dryRun: boolean): Promise<{ dividend: DividendRow } | { refusal: Refusal }> {
  if (dividend.status === 'decided' && dividend.origin === 'register') {
    const left = await unnamedDecisions(ctx, dividend)
    return left.length > 0 ? { refusal: alreadyInLedger(left) } : { dividend }
  }
  const unposted = (await unpostedSteps(ctx.supabase, ctx.companyId, [dividend])).get(dividend.id)
  if (!unposted) return { dividend }
  const { step, draftId } = unposted
  // A time that cannot be read is no proof that the step is over.
  if (!(Date.now() - Date.parse(dividend.updated_at) >= STEP_SETTLES_MINUTES * 60_000)) return { refusal: { ok: false, code: 'DIVIDEND_STEP_IN_PROGRESS' } }
  const vouchers = step === 'decision' ? await unnamedDecisions(ctx, dividend) : []
  if (vouchers.length > 0) return { refusal: alreadyInLedger(vouchers) }
  if (draftId !== null && (await isDraftInLockedYear(ctx, draftId))) return { refusal: { ok: false, code: 'DIVIDEND_STEP_PERIOD_LOCKED' } }
  if (!dryRun) {
    if (draftId !== null) {
      const { error } = await cancelDraft(ctx, draftId)
      if (error) throw new Error(`journal_entries update failed: ${error.message}`)
    }
    // Only the claim as it was read: one made since is somebody else's.
    if (!claimed(await takeStepBack(ctx, dividend.id, step, draftId).eq('updated_at', dividend.updated_at).select('id'))) return { refusal: { ok: false, code: 'DIVIDEND_STATUS_INVALID' } }
    ctx.log.warn('[bolaget] a dividend step without a verifikat was taken back', { companyId: ctx.companyId, dividendId: dividend.id, step, entryId: draftId })
  }
  return {
    dividend: step === 'decision' ? { ...dividend, status: 'decided', decision_entry_id: null } : { ...dividend, status: 'booked', paid_on: null, payout_entry_id: null },
  }
}

// ── Create ───────────────────────────────────────────────────────────

export interface DividendInput {
  decided_on: string
  decided_by: DividendDecidedBy
  decision_id?: string | null
  document_id?: string | null
  /** One of the two: the amount per share (ABL 18:3), or a total to split. */
  amount_per_share?: number | null
  total_amount?: number | null
  /** The classes the dividend is paid on; all when empty. */
  share_class_ids?: string[] | null
  record_date_basis?: RecordDateBasis | null
  /** Required when the basis is 'other'. */
  record_date?: string | null
  /** The betalningsdag (ABL 18:3); the decision day when absent. */
  payment_date?: string | null
  prudence_confirmed?: boolean | null
  note?: string | null
}

export interface DividendCreated {
  dividend_id: string
  status: DividendStatus
  total_amount: number
  record_date: string
  payment_date: string
  distributions: Array<{ party_id: string; share_count: number; amount: number }>
}

export function resolveDividendDates(input: Pick<DividendInput, 'decided_on' | 'payment_date' | 'record_date_basis' | 'record_date'>):
  | { ok: true; paymentDate: string; recordDate: string; basis: RecordDateBasis }
  | { ok: false; messageSv: string } {
  const paymentDate = input.payment_date ?? input.decided_on
  if (paymentDate < input.decided_on) return { ok: false, messageSv: 'Betalningsdagen kan inte ligga före beslutsdagen.' }
  const basis: RecordDateBasis = input.record_date_basis ?? 'decision_date'
  if (basis === 'other' && !input.record_date) return { ok: false, messageSv: 'Ange vilken dag som avgör vem som får utdelningen.' }
  const recordDate = basis === 'decision_date' ? input.decided_on : basis === 'payment_date' ? paymentDate : input.record_date!
  return { ok: true, paymentDate, recordDate, basis }
}

export async function createDividend(ctx: OperationContext, input: DividendInput, { dryRun }: { dryRun: boolean }): Promise<OperationOutcome<DividendCreated>> {
  const today = todayIsoStockholm()
  if (input.decided_on > today) return { ok: false, code: 'BOLAGET_DATES_INVALID', messageSv: 'Beslutsdagen kan inte ligga i framtiden.' }
  const hasPerShare = typeof input.amount_per_share === 'number'
  const hasTotal = typeof input.total_amount === 'number'
  if (hasPerShare === hasTotal) {
    return { ok: false, code: 'VALIDATION_ERROR', messageSv: 'Ange antingen belopp per aktie eller ett totalbelopp.' }
  }
  const dates = resolveDividendDates(input)
  if (!dates.ok) return { ok: false, code: 'BOLAGET_DATES_INVALID', messageSv: dates.messageSv }
  const shareClassIds = input.share_class_ids && input.share_class_ids.length > 0 ? [...new Set(input.share_class_ids)] : null

  const split = await splitFromRegister(ctx, {
    recordDate: dates.recordDate,
    decidedOn: input.decided_on,
    paymentDate: dates.paymentDate,
    shareClassIds,
    amountPerShare: hasPerShare ? input.amount_per_share! : null,
    total: hasTotal ? input.total_amount! : null,
  })
  if (split.isAvstamningsbolag) return { ok: false, code: 'SHARE_REGISTER_AVSTAMNINGSBOLAG' }
  if (split.rows.length === 0 || split.total <= 0) return { ok: false, code: 'DIVIDEND_NO_HOLDERS' }

  const check = await checkFreeEquity(ctx.supabase, ctx.companyId, input.decided_on, split.total)
  const aboveProposal = await aboveBoardProposal(ctx, { id: null, decided_on: input.decided_on, decided_by: input.decided_by, total: split.total }, check)
  if (aboveProposal) return aboveProposal
  const warnings = [
    ...split.warnings,
    ...equityWarnings(check, input.prudence_confirmed === true, false),
    ...identityWarnings(split.rows, split.parties),
  ]
  if (input.decided_by === 'extra_stamma') {
    warnings.push(warning(
      'DIVIDEND_EXTRA_STAMMA_REGISTRATION',
      'Ett beslut om utdelning på en extra bolagsstämma ska genast anmälas till Bolagsverket för registrering (18 kap. 10 § ABL).',
      'A dividend decided at an extra general meeting is filed with Bolagsverket for registration at once (ABL 18:10).',
    ))
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      preview: {
        decided_on: input.decided_on,
        decided_by: input.decided_by,
        record_date: dates.recordDate,
        record_date_basis: dates.basis,
        payment_date: dates.paymentDate,
        register_as_of: split.asOf,
        amount_per_share: split.amountPerShare,
        total_amount: split.total,
        total_shares: split.totalShares,
        holders: previewHolders(split.rows, split.parties),
        equity: equitySummary(check),
        warnings: warnings.map((w) => w.message_sv),
      },
    }
  }

  const { data, error } = await ctx.supabase
    .from('dividends')
    .insert({
      company_id: ctx.companyId,
      decided_on: input.decided_on,
      decided_by: input.decided_by,
      decision_id: input.decision_id ?? null,
      document_id: input.document_id ?? null,
      origin: 'register',
      share_class_ids: shareClassIds,
      amount_per_share: split.amountPerShare,
      total_amount: split.total,
      record_date: dates.recordDate,
      record_date_basis: dates.basis,
      payment_date: dates.paymentDate,
      prudence_confirmed: input.prudence_confirmed === true,
      equity_check: equitySummary(check),
      status: 'decided',
      note: input.note?.trim() || null,
      created_by: ctx.userId,
    })
    .select('id')
    .single()
  if (error) throw new Error(`dividends insert failed: ${error.message}`)
  const dividendId = (data as { id: string }).id
  await insertDistributions(ctx, dividendId, split.rows)

  if (input.decided_by === 'extra_stamma') {
    await upsertCapitalDeadline(ctx, {
      sourceKey: `bolaget:dividend:${dividendId}:registration`,
      title: 'Anmäl utdelningsbeslutet från extra bolagsstämma till Bolagsverket',
      dueOn: input.decided_on,
      priority: 'important',
      notes: `Utdelning beslutad på extra bolagsstämma ${input.decided_on}. Beslutet ska genast anmälas för registrering (18 kap. 10 § ABL).`,
    })
  }

  return {
    ok: true,
    data: {
      dividend_id: dividendId,
      status: 'decided',
      total_amount: split.total,
      record_date: dates.recordDate,
      payment_date: dates.paymentDate,
      distributions: split.rows.map((r) => ({ party_id: r.party_id, share_count: r.share_count, amount: r.amount })),
    },
    created: true,
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

// ── Book the decision ────────────────────────────────────────────────

/** 2098 while it holds the result the dividend is taken from (before the stämma moved it to 2091), else 2091. */
export async function chooseSourceAccount(supabase: SupabaseClient, companyId: string, decidedOn: string, total: number): Promise<DividendSourceAccount> {
  const periodId = await findFiscalPeriod(supabase, companyId, decidedOn)
  if (!periodId) return '2091'
  const tb = await generateTrialBalance(supabase, companyId, periodId, { closingEntry: 'include', toDate: decidedOn })
  const row = tb.rows.find((r) => r.account_number === '2098')
  const credit = row ? roundOre(row.closing_credit - row.closing_debit) : 0
  return credit >= roundOre(total) ? '2098' : '2091'
}

export interface BookDividendInput {
  dividend_id: string
  source_account?: DividendSourceAccount | null
  /** Confirms the prudence assessment (ABL 17:3 second paragraph) at booking. */
  prudence_confirmed?: boolean | null
}

export interface DividendBooked {
  dividend_id: string
  status: DividendStatus
  decision_entry_id: string
  source_account: DividendSourceAccount
  total_amount: number
}

export async function bookDividend(ctx: OperationContext, input: BookDividendInput, { dryRun }: { dryRun: boolean }): Promise<OperationOutcome<DividendBooked>> {
  const loaded = await loadDividend(ctx.supabase, ctx.companyId, input.dividend_id)
  if (!loaded) return { ok: false, code: 'DIVIDEND_NOT_FOUND' }
  // A booking that stopped before its verifikat was posted starts over.
  const standing = loaded.status === 'paid' ? { dividend: loaded } : await withoutUnpostedStep(ctx, loaded, dryRun)
  if ('refusal' in standing) return standing.refusal
  const { dividend } = standing
  if (dividend.status !== 'decided') return { ok: false, code: 'DIVIDEND_STATUS_INVALID', details: { status: dividend.status } }

  // A record from the ledger (recordLedgerDividend) saved by half: its verifikat are posted already, so booking it would post the decision twice.
  if (dividend.origin === 'ledger') {
    return {
      ok: false,
      code: 'DIVIDEND_STATUS_INVALID',
      details: { status: dividend.status, origin: dividend.origin },
      messageSv: 'Utdelningen finns redan i bokföringen, men uppgiften om vem som fick den sparades inte färdigt. Bokför den inte igen: avbryt den och ange mottagarna på nytt under Bolaget, Kapital, Mer, Utdelning som redan är bokförd.',
      messageEn: 'The dividend is already in the ledger, but the record of who received it was not saved in full. Do not book it again: cancel it and record the recipients anew.',
    }
  }

  const split = await splitFromRegister(ctx, {
    recordDate: dividend.record_date,
    decidedOn: dividend.decided_on,
    paymentDate: dividend.payment_date,
    shareClassIds: dividend.share_class_ids,
    amountPerShare: dividend.amount_per_share,
    total: dividend.amount_per_share === null ? dividend.total_amount : null,
  })
  if (split.rows.length === 0) return { ok: false, code: 'DIVIDEND_NO_HOLDERS' }
  const { rows, total, parties } = split
  const warnings: OperationWarning[] = [...split.warnings]

  // Kupongskatt is not handled: a dividend that reaches a holder resident abroad is not booked here.
  const foreign = foreignRecipients(rows, parties)
  if (foreign.length > 0) return foreignRefusal(foreign)

  const check = await checkFreeEquity(ctx.supabase, ctx.companyId, dividend.decided_on, total, dividend.id)
  if (check.basis === 'unavailable') return { ok: false, code: 'CAPITAL_EQUITY_UNCHECKED', details: { balance_date: check.balance_date } }
  const aboveProposal = await aboveBoardProposal(ctx, { id: dividend.id, decided_on: dividend.decided_on, decided_by: dividend.decided_by, total }, check)
  if (aboveProposal) return aboveProposal
  if (check.exceeds) {
    return {
      ok: false,
      code: 'DIVIDEND_EXCEEDS_FREE_EQUITY',
      details: { amount: check.amount, available: check.available, free_equity: check.free_equity, later_transfers: check.later_transfers, balance_date: check.balance_date },
    }
  }
  const prudence = dividend.prudence_confirmed || input.prudence_confirmed === true
  warnings.push(...equityWarnings(check, prudence, true), ...identityWarnings(rows, parties))

  const source = input.source_account ?? (await chooseSourceAccount(ctx.supabase, ctx.companyId, dividend.decided_on, total))
  const lines = dividendDecisionLines(source, total)

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      preview: {
        dividend_id: dividend.id,
        entry_date: dividend.decided_on,
        source_account: source,
        total_amount: total,
        lines: lines.map((l) => ({ account_number: l.account_number, debit: l.debit_amount, credit: l.credit_amount })),
        holders: previewHolders(rows, parties),
        equity: equitySummary(check),
        warnings: warnings.map((w) => w.message_sv),
      },
    }
  }

  // Claim the step before posting, with the split as booked in the same transaction: of two
  // approvals racing each other one posts, and the other leaves the dividend as it is.
  const booking = await ctx.supabase.rpc('claim_dividend_booking', {
    p_company_id: ctx.companyId,
    p_dividend_id: dividend.id,
    p_source_account: source,
    p_total_amount: total,
    p_prudence_confirmed: prudence,
    p_equity_check: equitySummary(check),
    p_distributions: rows.map((r) => ({ party_id: r.party_id, share_count: r.share_count, amount: r.amount, by_class: r.by_class })),
  })
  if (booking.error) throw new Error(`claim_dividend_booking failed: ${booking.error.message}`)
  if (booking.data !== true) return { ok: false, code: 'DIVIDEND_STATUS_INVALID' }
  const entry = await postStep(ctx, dividend.id, { step: 'decision', total, source }, { entryDate: dividend.decided_on, description: decisionText(dividend), lines })
  if (!entry) return { ok: false, code: 'DIVIDEND_STATUS_INVALID' }
  // A KU31 counts a dividend once it is booked: one filed before did not have it.
  await syncKu31Deadline(ctx, ku31IncomeYear(dividend.payment_date), Infinity)
  return {
    ok: true,
    data: { dividend_id: dividend.id, status: 'booked', decision_entry_id: entry.id, source_account: source, total_amount: total },
    ...(warnings.length > 0 ? { warnings } : {}),
  }
}

// ── Pay ──────────────────────────────────────────────────────────────

export interface PayDividendInput {
  dividend_id: string
  /** The day the money left; the betalningsdag when absent. */
  paid_on?: string | null
  /** The bank account the payout is booked from (19xx). */
  bank_account?: string | null
  /** A payout verifikat already booked (D 2898 / K bank): linked, nothing new is booked. */
  journal_entry_id?: string | null
  /**
   * Book a new payout although posted verifikat not linked to any dividend
   * already pay it on 2898, one or several adding up to its amount, rounded or not
   * (dividendPayoutCandidates).
   * Without it such a payout is refused: the bank feed booked it already.
   */
  book_new?: boolean | null
}

export interface DividendPaid {
  dividend_id: string
  status: DividendStatus
  payout_entry_id: string
  paid_on: string
  linked: boolean
}

interface PayoutLine {
  journal_entry_id: string
  account_number: string
  debit_amount: number | string
  credit_amount: number | string
  journal_entries: { id: string; voucher_series: string | null; voucher_number: number | null; entry_date: string; description: string | null; source_type: string | null; status?: string }
}

/**
 * The 2898 lines of posted verifikat of this company, read entry first
 * (lib/bookkeeping/entry-lines.ts); between two days also of the ones reversed
 * here. A storno is never a payout: the storno of a decision debits 2898 too.
 */
async function payoutLines(
  supabase: SupabaseClient,
  companyId: string,
  filter: { entryId: string } | { from: string; to: string },
): Promise<PayoutLine[]> {
  return fetchEntryLines<PayoutLine>({
    supabase,
    entryColumns: 'id, voucher_series, voucher_number, entry_date, description, source_type, status',
    lineColumns: 'journal_entry_id, account_number, debit_amount, credit_amount',
    filterEntries: (q) => {
      const base = q.eq('company_id', companyId).neq('source_type', 'storno')
      return 'entryId' in filter
        ? base.eq('status', 'posted').eq('id', filter.entryId)
        : base.in('status', ['posted', 'reversed']).gte('entry_date', filter.from).lte('entry_date', filter.to)
    },
    filterLines: (q) => q.eq('account_number', DIVIDEND_LIABILITY_ACCOUNT),
  })
}

/** The 2898 debit of a posted verifikat of this company and its date, or null when it is not one. */
async function payoutEntry(supabase: SupabaseClient, companyId: string, entryId: string): Promise<{ debit: number; entry_date: string } | null> {
  const lines = await payoutLines(supabase, companyId, { entryId })
  if (lines.length === 0) return null
  return { debit: sumOre(lines.map((l) => Number(l.debit_amount))), entry_date: lines[0]!.journal_entries?.entry_date ?? '' }
}

/** Verifikat a dividend in the register that is not cancelled already names: its decision and its payout. */
async function linkedEntryIds(supabase: SupabaseClient, companyId: string): Promise<Set<string>> {
  const rows = await fetchAllRows<{ status: string; decision_entry_id: string | null; payout_entry_id: string | null }>(({ from, to }) =>
    supabase
      .from('dividends')
      .select('id, status, decision_entry_id, payout_entry_id')
      .eq('company_id', companyId)
      .or('decision_entry_id.not.is.null,payout_entry_id.not.is.null')
      .order('id')
      .range(from, to),
  )
  const out = new Set<string>()
  for (const d of rows) {
    if (d.status === 'cancelled') continue
    if (d.decision_entry_id) out.add(d.decision_entry_id)
    if (d.payout_entry_id) out.add(d.payout_entry_id)
  }
  return out
}

/**
 * Whether another dividend that is not cancelled already names this
 * verifikat as its decision or payout: one verifikat is one dividend's, or
 * KU31 reports the same money twice. The unique indexes on
 * dividends.payout_entry_id and decision_entry_id hold the same line.
 */
async function entryTaken(supabase: SupabaseClient, companyId: string, entryId: string, exceptDividendId: string | null): Promise<boolean> {
  const { data, error } = await supabase
    .from('dividends')
    .select('id, status')
    .eq('company_id', companyId)
    .or(`decision_entry_id.eq.${entryId},payout_entry_id.eq.${entryId}`)
  if (error) throw new Error(`dividends read failed: ${error.message}`)
  return ((data ?? []) as Array<{ id: string; status: string }>).some((d) => d.status !== 'cancelled' && d.id !== exceptDividendId)
}

/** A write the unique index on the dividend's verifikat refused. */
function isEntryTakenError(error: { code?: string; message?: string } | null): boolean {
  return error?.code === '23505'
}

/** In the order they were booked: by day, then by voucher (V77 before V110). */
function inBookedOrder(a: LedgerPayout, b: LedgerPayout): number {
  return a.entry_date.localeCompare(b.entry_date) || a.voucher.localeCompare(b.voucher, 'sv', { numeric: true })
}

/** Whether the accounts a verifikat credits are all eget kapital (20xx): a decision undone by hand (D 2898 / K 2098), not money paid out. */
function creditsOnlyEquity(credited: readonly string[]): boolean {
  return credited.length > 0 && credited.every((account) => account.startsWith('20'))
}

/** A verifikat that books 2898. As a payout its amount is the debet there. */
interface LiabilityEntry {
  payout: LedgerPayout
  credit: number
  source_type: string | null
  /** Reversed here, by Accounted's own storno. */
  reversed: boolean
}

/** What a verifikat adds to the debt on 2898: kredit less debet. */
const addedDebt = ({ payout, credit }: LiabilityEntry): number => roundOre(credit - payout.amount)

/**
 * The verifikat of these payouts that a posted verifikat dated on or after
 * them undoes line for line (negatesOriginal: the same accounts and amounts
 * with debet and kredit swapped), and the undoing verifikat themselves. An
 * annulment imported by SIE from another program ("Annullering av V77") looks
 * like that: no storno links the two, so both stay posted. `undos` are the
 * verifikat that add to the debt on 2898, and both lists are in booked order:
 * each undo takes one payout, the last booked before it. A payout reversed here
 * as well is taken first, or its annulment would take another holder's payout
 * of the same amount, which was made. A verifikat that books anything else (a
 * decision D 2098 / K 2898 of the same amount) undoes nothing, nor does a
 * decision booked again undo the verifikat that took it back
 * (creditsOnlyEquity). Payout and undo are paired by their net on 2898, so a
 * verifikat that books 2898 on more than one line still pairs; the lines are
 * read only when such a pair exists. Each payout undone comes with the others
 * the same undo fits: the ledger does not say which of them it is of.
 */
async function undonePayouts(supabase: SupabaseClient, companyId: string, payouts: readonly LiabilityEntry[], undos: readonly LiabilityEntry[]): Promise<Map<string, string[]>> {
  const pairs = (undo: LiabilityEntry) => payouts.filter((p) => roundOre(addedDebt(p) + addedDebt(undo)) === 0 && p.payout.entry_date <= undo.payout.entry_date)
  const involved = new Set(undos.flatMap((undo) => pairs(undo).flatMap((p) => [p.payout.journal_entry_id, undo.payout.journal_entry_id])))
  const undone = new Map<string, string[]>()
  if (involved.size === 0) return undone
  const byEntry = new Map<string, EntryLine[]>()
  for (const line of await entryLinesOf(supabase, companyId, [...involved], { alsoReversed: true })) byEntry.set(line.journal_entry_id, [...(byEntry.get(line.journal_entry_id) ?? []), line])
  const linesOf = (e: LiabilityEntry) => byEntry.get(e.payout.journal_entry_id) ?? []
  const credited = (e: LiabilityEntry) => linesOf(e).filter((l) => Number(l.credit_amount) > 0).map((l) => l.account_number)
  for (const undo of undos) {
    const mirrored = pairs(undo).filter((p) => !undone.has(p.payout.journal_entry_id) && !creditsOnlyEquity(credited(p)) && negatesOriginal(linesOf(undo), linesOf(p)))
    const before = mirrored.filter((p) => inBookedOrder(p.payout, undo.payout) <= 0)
    // Booked the same day with a later number, a payout can still be the other half: one booked with debet and kredit swapped first.
    const payout = mirrored.filter((p) => p.reversed).at(-1) ?? before.at(-1) ?? mirrored.at(-1)
    if (!payout) continue
    undone.set(payout.payout.journal_entry_id, mirrored.filter((p) => p !== payout).map((p) => p.payout.journal_entry_id))
    // An undo that also debits 2898 on a line of its own is no payout either.
    undone.set(undo.payout.journal_entry_id, [])
  }
  return undone
}

/** What 2898 holds between two days (ledgerDividendPayouts). */
interface LiabilityDays {
  /** The payouts no dividend in the register names yet, one per verifikat in booked order, less `annulled`. */
  unlinked: LedgerPayout[]
  /** Those of them that another verifikat of these days undoes line for line. */
  annulled: LedgerPayout[]
  /** Every verifikat of such a pair: the payout, one a dividend names too, with the other payouts the undo fits, and what undoes it. */
  undone: ReadonlyMap<string, readonly string[]>
  /** Every posted verifikat that books 2898, in booked order. */
  entries: LiabilityEntry[]
}

/** The verifikat that book 2898 between two days, also those reversed here, in booked order. */
async function liabilityEntries(supabase: SupabaseClient, companyId: string, from: string, to: string): Promise<LiabilityEntry[]> {
  const byEntry = new Map<string, LiabilityEntry>()
  for (const line of await payoutLines(supabase, companyId, { from, to })) {
    const entry = line.journal_entries
    const current = byEntry.get(line.journal_entry_id) ?? {
      payout: {
        journal_entry_id: line.journal_entry_id,
        voucher: formatVoucher(entry ?? {}),
        entry_date: entry?.entry_date ?? '',
        description: entry?.description ?? '',
        amount: 0,
        account: DIVIDEND_LIABILITY_ACCOUNT,
      },
      credit: 0,
      source_type: entry?.source_type ?? null,
      reversed: entry?.status === 'reversed',
    }
    current.payout.amount = roundOre(current.payout.amount + Number(line.debit_amount))
    current.credit = roundOre(current.credit + Number(line.credit_amount ?? 0))
    byEntry.set(line.journal_entry_id, current)
  }
  return [...byEntry.values()].sort((a, b) => inBookedOrder(a.payout, b.payout))
}

/**
 * The 2898 payouts posted between two days, and the pairs that undo each other
 * line for line (undonePayouts). Payouts a dividend names take part in that
 * matching: the undo of one takes that one, when it is the last booked before it.
 * So do those of the year before: what came back in January can be a transfer
 * of December, and then no payout of January as large is undone. An undo after
 * `undoneBy` is not seen: what it undoes stood on that day.
 */
export async function ledgerDividendPayouts(supabase: SupabaseClient, companyId: string, from: string, to: string, undoneBy = to): Promise<LiabilityDays> {
  const [ofDays, taken] = await Promise.all([liabilityEntries(supabase, companyId, from, to), linkedEntryIds(supabase, companyId)])
  const isTaken = (e: LiabilityEntry) => taken.has(e.payout.journal_entry_id)
  // A verifikat a dividend names is its decision, never an undo.
  const undosIn = (entries: readonly LiabilityEntry[]) => entries.filter((e) => !e.reversed && addedDebt(e) > 0 && e.payout.entry_date <= undoneBy && !isTaken(e))
  // Nearly no company has any beside the decisions its register names, and then the year before is not read: every verifikat of it would be.
  const before = undosIn(ofDays).length === 0 ? [] : await liabilityEntries(supabase, companyId, `${Number(from.slice(0, 4)) - 1}-01-01`, addDaysIso(from, -1))
  const all = [...before, ...ofDays]
  const undone = await undonePayouts(supabase, companyId, all.filter((e) => e.payout.amount > 0), undosIn(all))
  const entries = ofDays.filter((e) => !e.reversed)
  const open = entries.filter((e) => e.payout.amount > 0 && !isTaken(e)).map((e) => e.payout)
  return { unlinked: open.filter((p) => !undone.has(p.journal_entry_id)), annulled: open.filter((p) => undone.has(p.journal_entry_id)), undone, entries }
}

/** The eget kapital accounts a dividend is taken from (DIVIDEND_SOURCE_ACCOUNTS). */
const EQUITY_PAYOUT_ACCOUNTS: readonly string[] = DIVIDEND_SOURCE_ACCOUNTS

interface EntryLine {
  journal_entry_id: string
  account_number: string
  debit_amount: number | string
  credit_amount: number | string
  journal_entries: { id: string; voucher_series: string | null; voucher_number: number | null; entry_date: string; description: string | null } | null
}

/**
 * A storno, an opening balance (a loss carried forward debits 2091), a
 * year-end entry and one the system books (an asset, leasing or K3 transition
 * entry): none of them pays a holder or decides a dividend.
 */
const NO_PAYOUT_SOURCES: readonly string[] = ['storno', 'opening_balance', 'year_end', 'system']

/**
 * Every line of these posted verifikat of this company, and with `alsoReversed`
 * of the ones reversed here, but for those that pay no holder
 * (NO_PAYOUT_SOURCES). Read in slices of ID_READ_CHUNK verifikat: the entry
 * filter puts the ids in the request URL.
 */
async function entryLinesOf(supabase: SupabaseClient, companyId: string, entryIds: readonly string[], { alsoReversed = false } = {}): Promise<EntryLine[]> {
  const lines: EntryLine[] = []
  for (const ids of chunk(entryIds, ID_READ_CHUNK)) {
    lines.push(
      ...(await fetchEntryLines<EntryLine>({
        supabase,
        entryColumns: 'id, voucher_series, voucher_number, entry_date, description',
        lineColumns: 'journal_entry_id, account_number, debit_amount, credit_amount',
        filterEntries: (q) => {
          const own = q.eq('company_id', companyId)
          return (alsoReversed ? own.in('status', ['posted', 'reversed']) : own.eq('status', 'posted')).not('source_type', 'in', `(${NO_PAYOUT_SOURCES.join(',')})`).in('id', ids)
        },
      })),
    )
  }
  return lines
}

/**
 * Of these lines (every line of each verifikat), the verifikat that pay a
 * dividend straight from eget kapital, with no 2898 between the decision and
 * the payout: a debit on 2091 or 2098 and every credit on an asset (class 1:
 * the bank, or a placement the money was paid from). One with a 2898 line is
 * a decision or a 2898 payout (ledgerDividendPayouts), never this. The amount is
 * the debit on 2091 and 2098. Such a verifikat is a value transfer (ABL 17
 * kap. 1 §): usually a vinstutdelning, but it can be another kind or an
 * earlier year's error corrected against eget kapital, so it is offered and
 * warned about, never assumed (ku31.ts).
 */
function equityPayoutsIn(lines: readonly EntryLine[]): LedgerPayout[] {
  const byEntry = new Map<string, EntryLine[]>()
  for (const line of lines) byEntry.set(line.journal_entry_id, [...(byEntry.get(line.journal_entry_id) ?? []), line])
  const out: LedgerPayout[] = []
  for (const [id, entryLines] of byEntry) {
    if (entryLines.some((l) => l.account_number === DIVIDEND_LIABILITY_ACCOUNT)) continue
    const credits = entryLines.filter((l) => Number(l.credit_amount) > 0)
    if (credits.length === 0 || !credits.every((l) => l.account_number.startsWith('1'))) continue
    const debited = entryLines.filter((l) => EQUITY_PAYOUT_ACCOUNTS.includes(l.account_number) && Number(l.debit_amount) > 0)
    const amount = sumOre(debited.map((l) => Number(l.debit_amount)))
    if (!(amount > 0)) continue
    const entry = entryLines[0]!.journal_entries
    out.push({
      journal_entry_id: id,
      voucher: formatVoucher(entry ?? {}),
      entry_date: entry?.entry_date ?? '',
      description: entry?.description ?? '',
      amount,
      account: [...new Set(debited.map((l) => l.account_number))].sort().join(', '),
    })
  }
  return out.sort((a, b) => a.entry_date.localeCompare(b.entry_date))
}

/** Posted payouts straight from eget kapital between two days (equityPayoutsIn) that no dividend in the register names yet. */
async function unlinkedEquityPayouts(supabase: SupabaseClient, companyId: string, from: string, to: string): Promise<LedgerPayout[]> {
  const [debits, taken] = await Promise.all([
    fetchEntryLines<Pick<EntryLine, 'journal_entry_id' | 'account_number' | 'debit_amount'>>({
      supabase,
      lineColumns: 'journal_entry_id, account_number, debit_amount',
      filterEntries: (q) => q.eq('company_id', companyId).eq('status', 'posted').gte('entry_date', from).lte('entry_date', to),
      filterLines: (q) => q.in('account_number', [...EQUITY_PAYOUT_ACCOUNTS]).gt('debit_amount', 0),
    }),
    linkedEntryIds(supabase, companyId),
  ])
  const ids = new Set(
    debits
      .filter((l) => EQUITY_PAYOUT_ACCOUNTS.includes(l.account_number) && Number(l.debit_amount) > 0 && !taken.has(l.journal_entry_id))
      .map((l) => l.journal_entry_id),
  )
  if (ids.size === 0) return []
  return equityPayoutsIn(await entryLinesOf(supabase, companyId, [...ids]))
}

/**
 * The payout a "who received" record may name: a posted verifikat's 2898
 * debit (payoutEntry), or its debit on eget kapital when it pays a dividend
 * straight from there (equityPayoutsIn). Null when it is neither.
 */
async function ledgerPayoutEntry(supabase: SupabaseClient, companyId: string, entryId: string): Promise<{ debit: number; entry_date: string; account: string } | null> {
  const liability = await payoutEntry(supabase, companyId, entryId)
  if (liability !== null) return { ...liability, account: DIVIDEND_LIABILITY_ACCOUNT }
  const [equity] = equityPayoutsIn(await entryLinesOf(supabase, companyId, [entryId]))
  return equity ? { debit: equity.amount, entry_date: equity.entry_date, account: equity.account } : null
}

/**
 * The payout verifikat already in the ledger for a booked dividend: posted
 * from the decision day on, debiting 2898, named by no dividend yet, and
 * either of its whole amount or, with others, adding up to it, as a transfer
 * to each holder does (matchLedgerPayouts). What the bank feed's "Utbetald
 * utdelning" books; the payout step offers to link one instead of booking a
 * second payout, and the others of a set pay the rest. A payout of the whole
 * amount is offered also when the matching gives it to another dividend: two
 * of the same amount cannot be told apart, and the person can. So is one
 * undone line for line when the undo fits another payout as well.
 *
 * When none of them pays it to the öre, those that do but for their rounding
 * are offered (roundedPayoutsPaying), of the payouts the matching gives no
 * other dividend, and as there those before the next decision first, booked
 * or only in the register: later ones may be the next dividend's. That is a guess, for the person to settle
 * here: KU31 and K10 never pass over a payout for it.
 */
export async function dividendPayoutCandidates(supabase: SupabaseClient, companyId: string, dividend: Pick<DividendRow, 'id' | 'decided_on' | 'total_amount'>): Promise<LedgerPayout[]> {
  const today = todayIsoStockholm()
  const [{ unlinked, annulled, undone }, dividends] = await Promise.all([ledgerDividendPayouts(supabase, companyId, dividend.decided_on, today), loadDividends(supabase, companyId)])
  const { paying, left } = await matchLedgerPayouts(supabase, companyId, dividend.decided_on, today, dividends)
  const own = paying.filter((m) => m.dividend.id === dividend.id).flatMap((m) => m.payouts)
  const ownIds = new Set(own.map((p) => p.journal_entry_id))
  const whole = (p: LedgerPayout) => p.amount === roundOre(dividend.total_amount)
  const toTheOre = [...unlinked.filter((p) => ownIds.has(p.journal_entry_id) || whole(p)), ...annulled.filter((p) => whole(p) && undone.get(p.journal_entry_id)!.length > 0)]
  if (toTheOre.length > 0) return toTheOre.sort(inBookedOrder)
  const standing = left.filter((p) => p.entry_date >= dividend.decided_on && p.account === DIVIDEND_LIABILITY_ACCOUNT).sort(inBookedOrder)
  if (standing.length === 0) return []
  const total = roundOre(dividend.total_amount)
  const decisionDays = [...(await liabilityCreditDays(supabase, companyId, dividend.decided_on, today, undone)), ...dividends.filter((d) => d.status !== 'cancelled').map((d) => d.decided_on)]
  const next = decisionDays.filter((day) => day > dividend.decided_on).sort()[0]
  const beforeNext = next === undefined ? [] : roundedPayoutsPaying(standing.filter((p) => p.entry_date < next), total)
  return beforeNext.length > 0 ? beforeNext : roundedPayoutsPaying(standing, total)
}

/**
 * The KU31 reminders of a dividend that names its payout. A reminder moves, it
 * is never just gone: the payout's own year loses the one the payout raised
 * while nobody had said which dividend it pays (raiseLedgerKu31Deadlines) only
 * when the year the dividend could be drawn has its own.
 *
 * That one is open, also when it was closed before the register got this
 * dividend (`since`, in ms): the KU31 filed then did not have it. `reported`
 * is the person's answer that the year's KU31 is filed with every dividend of
 * the year, this one included, which is all its reminder asks for. Completed,
 * not left out, so nothing raises it again. But beside another one in the
 * register (`besideOther`), which somebody may have said is on none, an open
 * reminder stays.
 */
async function remindersOfPaidDividend(
  ctx: OperationContext,
  dividend: { payment_date: string; since: number },
  payoutDay: string,
  { reported = null, besideOther = false }: { reported?: boolean | null; besideOther?: boolean } = {},
): Promise<void> {
  const year = ku31IncomeYear(dividend.payment_date)
  const payoutYear = ku31IncomeYear(payoutDay)
  const toReport = reported === false || (reported === null && payoutYear !== year)
  const reminded = await syncKu31Deadline(ctx, year, toReport ? dividend.since : 0)
  if (reported && !besideOther) await completeCapitalDeadlines(ctx, ku31DeadlineKey(year), 'submitted')
  if (payoutYear !== year && (reminded || reported)) await settleKu31Deadline(ctx, payoutYear)
}

export async function payDividend(ctx: OperationContext, input: PayDividendInput, { dryRun }: { dryRun: boolean }): Promise<OperationOutcome<DividendPaid>> {
  const loaded = await loadDividend(ctx.supabase, ctx.companyId, input.dividend_id)
  if (!loaded) return { ok: false, code: 'DIVIDEND_NOT_FOUND' }
  // The debt the payout settles is not in the books while the decision has no verifikat.
  if (loaded.status === 'booked' && (await unpostedSteps(ctx.supabase, ctx.companyId, [loaded])).has(loaded.id)) return { ok: false, code: 'DIVIDEND_NOT_BOOKED' }
  const standing = await withoutUnpostedStep(ctx, loaded, dryRun)
  if ('refusal' in standing) return standing.refusal
  const { dividend } = standing
  if (dividend.status !== 'booked') return { ok: false, code: 'DIVIDEND_STATUS_INVALID', details: { status: dividend.status } }
  const datesInvalid = (paidOn: string): OperationOutcome<DividendPaid> | null => {
    if (paidOn > todayIsoStockholm()) return { ok: false, code: 'BOLAGET_DATES_INVALID', messageSv: 'Utbetalningsdagen kan inte ligga i framtiden.' }
    if (paidOn < dividend.decided_on) return { ok: false, code: 'BOLAGET_DATES_INVALID', messageSv: 'Utbetalningen kan inte ligga före beslutet.' }
    return null
  }
  const warnings: OperationWarning[] = []

  if (input.journal_entry_id) {
    const payout = await payoutEntry(ctx.supabase, ctx.companyId, input.journal_entry_id)
    if (payout === null || payout.debit <= 0) return { ok: false, code: 'DIVIDEND_PAYOUT_ENTRY_INVALID' }
    // The money left the day the linked verifikat says, unless stated.
    const paidOn = input.paid_on ?? (payout.entry_date || dividend.payment_date)
    const invalid = datesInvalid(paidOn)
    if (invalid) return invalid
    const debit = payout.debit
    if (await entryTaken(ctx.supabase, ctx.companyId, input.journal_entry_id, dividend.id)) return { ok: false, code: 'DIVIDEND_ENTRY_TAKEN' }
    if (roundOre(debit) !== roundOre(dividend.total_amount)) {
      warnings.push(warning(
        'DIVIDEND_PAYOUT_AMOUNT_DIFFERS',
        `Verifikatet debiterar 2898 med ${debit} kr, utdelningen är ${dividend.total_amount} kr. Kontrollera att hela utdelningen är utbetald.`,
        `The verifikat debits 2898 by ${debit} kr; the dividend is ${dividend.total_amount} kr. Check the whole dividend was paid.`,
      ))
    }
    if (dryRun) {
      return { ok: true, dryRun: true, preview: { dividend_id: dividend.id, paid_on: paidOn, link_entry_id: input.journal_entry_id, total_amount: dividend.total_amount, debit_2898: debit, warnings: warnings.map((w) => w.message_sv) } }
    }
    const link = await ctx.supabase
      .from('dividends')
      .update({ status: 'paid', paid_on: paidOn, payout_entry_id: input.journal_entry_id })
      .eq('company_id', ctx.companyId)
      .eq('id', dividend.id)
      .eq('status', 'booked')
      .select('id')
    if (isEntryTakenError(link.error)) return { ok: false, code: 'DIVIDEND_ENTRY_TAKEN' }
    if (!claimed(link)) return { ok: false, code: 'DIVIDEND_STATUS_INVALID' }
    await remindersOfPaidDividend(ctx, { payment_date: dividend.payment_date, since: Date.parse(dividend.created_at) }, payout.entry_date)
    return { ok: true, data: { dividend_id: dividend.id, status: 'paid', payout_entry_id: input.journal_entry_id, paid_on: paidOn, linked: true }, ...(warnings.length ? { warnings } : {}) }
  }

  const paidOn = input.paid_on ?? dividend.payment_date
  const invalid = datesInvalid(paidOn)
  if (invalid) return invalid
  // The bank feed may have booked the payout already ("Utbetald utdelning", D 2898 / K bank):
  // a second payout is booked only when the person says so.
  if (input.book_new !== true) {
    const candidates = await dividendPayoutCandidates(ctx.supabase, ctx.companyId, dividend)
    if (candidates.length > 0) {
      const vouchers = candidates.map((c) => `${c.voucher} (${c.entry_date})`).join(', ')
      const one = candidates.length === 1
      return {
        ok: false,
        code: 'DIVIDEND_PAYOUT_ALREADY_BOOKED',
        details: { candidates: candidates.map((c) => ({ journal_entry_id: c.journal_entry_id, voucher: c.voucher, entry_date: c.entry_date, amount: c.amount })) },
        messageSv: paidByRoundedTransfers(candidates, dividend.total_amount)
          ? `Utbetalningen ser ut att redan vara bokförd, avrundad, i ${vouchers}. Kontrollera om ${one ? 'verifikatet' : 'de'} betalar den här utdelningen och koppla ${one ? 'det i så fall' : 'i så fall ett av dem'} i stället för att bokföra en ny utbetalning.${one ? '' : ' Så länge beloppen inte stämmer på öret kan de andra ändå spärra KU31 och K10. Ange inga mottagare för dem om de betalar den här utdelningen, annars räknas den två gånger.'}`
          : `Utbetalningen finns redan bokförd i ${vouchers}. Koppla ${one ? 'det verifikatet' : 'ett av dem'} i stället för att bokföra en ny utbetalning.${one ? '' : ' Betalar de utdelningen tillsammans räcker det med ett.'}`,
      }
    }
  }
  // A payout booked here is the gross amount: with a holder resident abroad kupongskatt would be withheld from it.
  const split = (await loadDistributions(ctx.supabase, ctx.companyId, [dividend.id])).get(dividend.id) ?? []
  const foreign = foreignRecipients(split, await loadRegisterParties(ctx.companyId, split.map((r) => r.party_id)))
  if (foreign.length > 0) return foreignRefusal(foreign)
  const bank = input.bank_account ?? (await resolvePrimaryBankAccount(ctx.supabase, ctx.companyId, ctx.log))
  const lines = dividendPayoutLines(bank, dividend.total_amount)
  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      preview: {
        dividend_id: dividend.id,
        paid_on: paidOn,
        total_amount: dividend.total_amount,
        lines: lines.map((l) => ({ account_number: l.account_number, debit: l.debit_amount, credit: l.credit_amount })),
        warnings: [],
      },
    }
  }
  const payout = await ctx.supabase
    .from('dividends')
    .update({ status: 'paid', paid_on: paidOn })
    .eq('company_id', ctx.companyId)
    .eq('id', dividend.id)
    .eq('status', 'booked')
    .select('id')
  if (!claimed(payout)) return { ok: false, code: 'DIVIDEND_STATUS_INVALID' }
  const entry = await postStep(ctx, dividend.id, { step: 'payout', paidOn }, { entryDate: paidOn, description: `Utbetald utdelning (beslut ${dividend.decided_on})`, lines })
  if (!entry) return { ok: false, code: 'DIVIDEND_STATUS_INVALID' }
  await remindersOfPaidDividend(ctx, { payment_date: dividend.payment_date, since: Date.parse(dividend.created_at) }, paidOn)
  return { ok: true, data: { dividend_id: dividend.id, status: 'paid', payout_entry_id: entry.id, paid_on: paidOn, linked: false } }
}

// ── Cancel ───────────────────────────────────────────────────────────

export interface CancelDividendInput {
  dividend_id: string
}

export interface DividendCancelled {
  dividend_id: string
  status: DividendStatus
  /** The storno of the decision verifikat; null when nothing was booked. */
  decision_reversal_entry_id: string | null
  /** The storno of the payout verifikat; null when nothing was paid. */
  payout_reversal_entry_id: string | null
}

interface EntryState {
  id: string
  status: string
  reversed_by_id: string | null
  voucher_series: string | null
  voucher_number: number | null
  entry_date: string
}

async function entryStates(supabase: SupabaseClient, companyId: string, ids: string[]): Promise<Map<string, EntryState>> {
  const { data, error } = await supabase
    .from('journal_entries')
    .select('id, status, reversed_by_id, voucher_series, voucher_number, entry_date')
    .eq('company_id', companyId)
    .in('id', ids)
  if (error) throw new Error(`journal_entries read failed: ${error.message}`)
  return new Map(((data ?? []) as EntryState[]).map((e) => [e.id, e]))
}

/** Posted rättelser of a reversed verifikat: what it was replaced with, if anything. */
async function postedCorrectionsOf(supabase: SupabaseClient, companyId: string, entryId: string): Promise<EntryState[]> {
  const { data, error } = await supabase
    .from('journal_entries')
    .select('id, status, reversed_by_id, voucher_series, voucher_number, entry_date')
    .eq('company_id', companyId)
    .eq('correction_of_id', entryId)
    .eq('status', 'posted')
  if (error) throw new Error(`journal_entries read failed: ${error.message}`)
  return (data ?? []) as EntryState[]
}

/**
 * Cancel a dividend. A decided one is withdrawn. A booked one from the
 * register is undone the one way the law allows (BFL 5 kap. 5 §): the
 * decision verifikat is reversed by storno through the engine, and the
 * storno is recorded on the row as it moves to cancelled (the guard allows
 * exactly that write). A paid one is refused while its payout verifikat
 * stands: the money has left the company, so the owners repay it (ABL 17
 * kap. 6 §) as a booking of its own, and KU31 reports what was paid. A
 * payout recorded by mistake is reversed under Verifikationer first; the
 * cancel then takes that storno and reverses the decision. A dividend
 * recorded from the ledger ("who received") posted nothing of its own: its
 * record is withdrawn and the verifikat stay as booked.
 *
 * A cancelled dividend leaves KU31, the K10 underlag and the fritt eget
 * kapital check. Resumable: a verifikat reversed by an earlier attempt is
 * taken with its storno; one already corrected by a rättelse is refused,
 * since the rättelse would keep the dividend in the books.
 */
export async function cancelDividend(ctx: OperationContext, input: CancelDividendInput, { dryRun }: { dryRun: boolean }): Promise<OperationOutcome<DividendCancelled>> {
  const loaded = await loadDividend(ctx.supabase, ctx.companyId, input.dividend_id)
  if (!loaded) return { ok: false, code: 'DIVIDEND_NOT_FOUND' }
  if (loaded.status === 'paid' && (await unpostedSteps(ctx.supabase, ctx.companyId, [loaded])).has(loaded.id)) {
    // Cancelled now, a payout that is in the ledger would stand with no dividend to belong to.
    const payouts = await dividendPayoutCandidates(ctx.supabase, ctx.companyId, loaded)
    if (payouts.length > 0) {
      const vouchers = payouts.map((p) => `${p.voucher} (${p.entry_date})`).join(', ')
      return {
        ok: false,
        code: 'DIVIDEND_PAYOUT_ALREADY_BOOKED',
        details: { candidates: payouts.map((p) => ({ journal_entry_id: p.journal_entry_id, voucher: p.voucher, entry_date: p.entry_date, amount: p.amount })) },
        messageSv: `Utbetalningen ser ut att vara bokförd i ${vouchers}, men är inte kopplad dit. Markera utdelningen som utbetald igen och koppla verifikatet innan du avbryter den.`,
        messageEn: `The payout seems to be booked in ${vouchers}, but is not linked to it. Mark the dividend paid again and link the voucher before you cancel it.`,
      }
    }
  }
  const standing = await withoutUnpostedStep(ctx, loaded, dryRun)
  if ('refusal' in standing) return standing.refusal
  const { dividend } = standing
  if (dividend.status === 'cancelled') return { ok: false, code: 'DIVIDEND_STATUS_INVALID', details: { status: dividend.status } }
  const year = ku31IncomeYear(dividend.payment_date)
  const cancelled: DividendCancelled = { dividend_id: dividend.id, status: 'cancelled', decision_reversal_entry_id: null, payout_reversal_entry_id: null }

  if (dividend.status === 'decided' || dividend.origin === 'ledger') {
    const warnings = dividend.origin === 'ledger' && dividend.status !== 'decided'
      ? [warning(
          'DIVIDEND_LEDGER_RECORD_WITHDRAWN',
          'Uppgiften om vem som fick utdelningen tas bort. Verifikaten i bokföringen ändras inte, och utbetalningen kan registreras på nytt.',
          'The record of who received the dividend is withdrawn. The vouchers in the ledger do not change, and the payout can be recorded again.',
        )]
      : []
    if (dryRun) return { ok: true, dryRun: true, preview: { dividend_id: dividend.id, status: dividend.status, reversals: [], warnings: warnings.map((w) => w.message_sv) } }
    // Withdrawn, the payout waits for its recipients again, in its own year. Read before the claim: a failed read withdraws nothing.
    const payout = dividend.status !== 'decided' && dividend.payout_entry_id ? await ledgerPayoutEntry(ctx.supabase, ctx.companyId, dividend.payout_entry_id) : null
    const result = await ctx.supabase
      .from('dividends')
      .update({ status: 'cancelled' })
      .eq('company_id', ctx.companyId)
      .eq('id', dividend.id)
      .eq('status', dividend.status)
      .select('id')
    if (!claimed(result)) return { ok: false, code: 'DIVIDEND_STATUS_INVALID' }
    if (dividend.status !== 'decided') {
      // The reminder moves back the way it came (remindersOfPaidDividend): the payout is new to its own year when it was another's.
      const payoutYear = payout ? ku31IncomeYear(payout.entry_date) : null
      const reminded = payoutYear === null || (await syncKu31Deadline(ctx, payoutYear, payoutYear === year ? 0 : Infinity))
      if (reminded) await settleKu31Deadline(ctx, year)
    }
    return { ok: true, data: cancelled, ...(warnings.length > 0 ? { warnings } : {}) }
  }

  if (!dividend.decision_entry_id) return { ok: false, code: dividend.status === 'booked' ? 'DIVIDEND_NOT_BOOKED' : 'DIVIDEND_STATUS_INVALID' }
  const targets: Array<{ role: 'payout' | 'decision'; entryId: string }> = [
    ...(dividend.status === 'paid' && dividend.payout_entry_id ? [{ role: 'payout' as const, entryId: dividend.payout_entry_id }] : []),
    { role: 'decision', entryId: dividend.decision_entry_id },
  ]
  const states = await entryStates(ctx.supabase, ctx.companyId, targets.map((t) => t.entryId))
  for (const target of targets) {
    const state = states.get(target.entryId)
    if (!state || (state.status !== 'posted' && state.status !== 'reversed')) return { ok: false, code: 'DIVIDEND_PAYOUT_ENTRY_INVALID', details: { journal_entry_id: target.entryId } }
    if (target.role === 'payout' && state.status === 'posted') {
      return {
        ok: false,
        code: 'DIVIDEND_PAID_NOT_CANCELLABLE',
        details: { journal_entry_id: target.entryId },
        messageSv: `Utdelningen är utbetald (${formatVoucher(state)}) och avbryts inte här. Ska ägarna betala tillbaka pengarna bokförs det som en återbetalning (17 kap. 6 § ABL), och KU31 redovisar det som betalades ut. Registrerades utbetalningen av misstag, återför verifikat ${formatVoucher(state)} under Verifikationer först, så kan utdelningen avbrytas.`,
      }
    }
    if (state.status === 'reversed') {
      const corrections = await postedCorrectionsOf(ctx.supabase, ctx.companyId, target.entryId)
      if (corrections.length > 0) {
        return {
          ok: false,
          code: 'DIVIDEND_CANCEL_CORRECTED',
          details: { journal_entry_id: target.entryId, corrections: corrections.map((c) => c.id) },
          messageSv: `Verifikat ${formatVoucher(state)} har rättats med ${corrections.map((c) => formatVoucher(c)).join(', ')}. Återför rättelsen under Verifikationer först, så kan utdelningen avbrytas.`,
        }
      }
    }
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      preview: {
        dividend_id: dividend.id,
        status: dividend.status,
        total_amount: dividend.total_amount,
        reversals: targets.map((t) => {
          const state = states.get(t.entryId)!
          return { role: t.role, journal_entry_id: t.entryId, voucher: formatVoucher(state), entry_date: state.entry_date, already_reversed: state.status === 'reversed' }
        }),
        warnings: ['Utdelningen tas bort ur kontrolluppgiften KU31 och K10-underlaget.'],
      },
    }
  }

  const reversalOf = new Map<string, string>()
  for (const target of targets) {
    const state = states.get(target.entryId)!
    if (state.status === 'reversed' && state.reversed_by_id) {
      reversalOf.set(target.entryId, state.reversed_by_id)
      continue
    }
    try {
      const storno = await reverseCapitalEntry({ supabase: ctx.supabase, companyId: ctx.companyId, userId: ctx.userId, entryId: target.entryId })
      reversalOf.set(target.entryId, storno.id)
    } catch (error) {
      if (!isAlreadyReversed(error)) {
        if (reversalOf.size > 0) ctx.log.warn('[bolaget] dividend cancel stopped after a storno; calling again resumes', { companyId: ctx.companyId, dividendId: dividend.id })
        throw error
      }
      const again = (await entryStates(ctx.supabase, ctx.companyId, [target.entryId])).get(target.entryId)
      if (!again?.reversed_by_id) throw error
      reversalOf.set(target.entryId, again.reversed_by_id)
    }
  }
  const decisionReversal = reversalOf.get(dividend.decision_entry_id) ?? null
  const payoutReversal = dividend.status === 'paid' && dividend.payout_entry_id ? reversalOf.get(dividend.payout_entry_id) ?? null : null
  const result = await ctx.supabase
    .from('dividends')
    .update({ status: 'cancelled', decision_reversal_entry_id: decisionReversal, payout_reversal_entry_id: payoutReversal })
    .eq('company_id', ctx.companyId)
    .eq('id', dividend.id)
    .eq('status', dividend.status)
    .select('id')
  if (result.error || !Array.isArray(result.data) || result.data.length === 0) {
    ctx.log.error('[bolaget] dividend reversed but not marked cancelled', new Error(result.error?.message ?? 'no row moved'), { companyId: ctx.companyId, dividendId: dividend.id })
    return { ok: false, code: 'DIVIDEND_UPDATE_FAILED', partialPostedIds: { ...(decisionReversal ? { decision_reversal_entry_id: decisionReversal } : {}), ...(payoutReversal ? { payout_reversal_entry_id: payoutReversal } : {}) } }
  }
  await syncKu31Deadline(ctx, year)
  // The daily job only looks at the inkomstår to file: an earlier year this leaves without a dividend is settled here.
  await settleKu31Deadline(ctx, year)
  return { ok: true, data: { ...cancelled, decision_reversal_entry_id: decisionReversal, payout_reversal_entry_id: payoutReversal } }
}

// ── Who received (dividends booked before the aktiebok) ──────────────

export interface LedgerPayout {
  journal_entry_id: string
  voucher: string
  entry_date: string
  description: string
  amount: number
  /** The account the payout was taken from: 2898, or the eget kapital account(s) it was paid straight from ("2091", "2098" or "2091, 2098"). */
  account: string
}

/**
 * Of these posted verifikat, the ones whose credits are all on eget kapital
 * (20xx): a decision undone by hand (D 2898 / K 2098), not money paid out.
 */
async function equityOnlyEntries(supabase: SupabaseClient, companyId: string, entryIds: readonly string[]): Promise<Set<string>> {
  if (entryIds.length === 0) return new Set()
  const lines = await fetchEntryLines<{ journal_entry_id: string; account_number: string }>({
    supabase,
    lineColumns: 'journal_entry_id, account_number, credit_amount',
    filterEntries: (q) => q.eq('company_id', companyId).in('id', [...entryIds]),
    filterLines: (q) => q.gt('credit_amount', 0),
  })
  const credited = new Map<string, string[]>()
  for (const line of lines) credited.set(line.journal_entry_id, [...(credited.get(line.journal_entry_id) ?? []), line.account_number])
  return new Set([...credited].filter(([, accounts]) => creditsOnlyEquity(accounts)).map(([id]) => id))
}

/**
 * The days between two days that a posted verifikat credits 2898, in order:
 * each a dividend decided, in the register or only in the ledger. Never a
 * storno (the storno of a payout credits 2898 too), nor what undoes a payout
 * line for line (`undone`), an opening balance (it carries a dividend unpaid
 * at year-end into the next year), a year-end entry or one the system books:
 * none of them decides a dividend.
 */
async function liabilityCreditDays(supabase: SupabaseClient, companyId: string, from: string, to: string, undone: ReadonlyMap<string, unknown>): Promise<string[]> {
  const lines = await fetchEntryLines<{ journal_entry_id: string; credit_amount: number | string; journal_entries: { entry_date: string } | null }>({
    supabase,
    entryColumns: 'id, entry_date',
    lineColumns: 'journal_entry_id, credit_amount',
    filterEntries: (q) =>
      q
        .eq('company_id', companyId)
        .eq('status', 'posted')
        .not('source_type', 'in', `(${NO_PAYOUT_SOURCES.join(',')})`)
        .gte('entry_date', from)
        .lte('entry_date', to),
    filterLines: (q) => q.eq('account_number', DIVIDEND_LIABILITY_ACCOUNT).gt('credit_amount', 0),
  })
  const days = lines.filter((l) => Number(l.credit_amount) > 0 && !undone.has(l.journal_entry_id)).map((l) => l.journal_entries?.entry_date ?? '')
  return [...new Set(days.filter((day) => day !== ''))].sort()
}

/** The most payouts searched for a set that pays a dividend together; past it only a payout of the whole amount, or all of them together, is matched. */
const MAX_PAYOUTS_SEARCHED = 12

/**
 * Of these payouts (in date order, any that came back last), the ones that
 * pay `amount` to the öre:
 * one payout of the whole amount when there is one (what the pay step
 * links), else all of them when they add up to it, however many holders there
 * are, else the first set adding up to it exactly, as a dividend paid with a
 * transfer to each holder is. None when nothing adds up: such a payout pays
 * no dividend in the register and waits for its recipients.
 */
function payoutsPaying(candidates: readonly LedgerPayout[], amount: number): Set<string> {
  const whole = candidates.find((p) => p.amount === amount)
  if (whole) return new Set([whole.journal_entry_id])
  if (sumOre(candidates.map((p) => p.amount)) === amount) return new Set(candidates.map((p) => p.journal_entry_id))
  if (candidates.length > MAX_PAYOUTS_SEARCHED) return new Set()
  const search = (from: number, rest: number): LedgerPayout[] | null => {
    for (let i = from; i < candidates.length; i++) {
      const payout = candidates[i]!
      if (payout.amount === rest) return [payout]
      if (payout.amount < rest) {
        const more = search(i + 1, roundOre(rest - payout.amount))
        if (more) return [payout, ...more]
      }
    }
    return null
  }
  return new Set((search(0, amount) ?? []).map((p) => p.journal_entry_id))
}

/**
 * Of these payouts (in date order), the ones that pay `amount` but for their
 * rounding: together less than a krona from it for each of them, as when every
 * holder is sent whole kronor (100 000 kr to three is 99 999 kr sent) or the
 * öre are dropped. The closest set, of one or several; past what is searched
 * (MAX_PAYOUTS_SEARCHED), one of them or all together.
 */
function roundedPayoutsPaying(candidates: readonly LedgerPayout[], amount: number): LedgerPayout[] {
  let closest: LedgerPayout[] = []
  let apart = Infinity
  const consider = (payouts: LedgerPayout[], rest: number) => {
    const off = Math.abs(rest)
    if (off < payouts.length && off < apart) [closest, apart] = [payouts, off]
  }
  if (candidates.length > MAX_PAYOUTS_SEARCHED) {
    for (const p of candidates) consider([p], roundOre(amount - p.amount))
    consider([...candidates], roundOre(amount - sumOre(candidates.map((p) => p.amount))))
    return closest
  }
  const search = (from: number, rest: number, chosen: LedgerPayout[]) => {
    for (let i = from; i < candidates.length; i++) {
      const payouts = [...chosen, candidates[i]!]
      const left = roundOre(rest - candidates[i]!.amount)
      consider(payouts, left)
      search(i + 1, left, payouts)
    }
  }
  search(0, amount, [])
  return closest
}

/** A dividend in the register as the matching of payouts reads it. */
type MatchedDividend = Pick<DividendRow, 'origin' | 'status' | 'decided_on' | 'total_amount' | 'payout_entry_id'>

/** Which payouts each dividend in the register is paid with (matchLedgerPayouts). */
type PaidWith<D> = Array<{ dividend: D; payouts: LedgerPayout[] }>

/**
 * The matching payoutsAwaitingRecipients describes, for the payouts between
 * two days: those no dividend in the register pays (read from the earliest
 * decision day on, a decision undone by hand dropped), the payouts each
 * dividend is paid with, the rest of those undone line for line
 * (ledgerDividendPayouts, `undoneBy` and `undone` with it), and the dividends
 * still `open`: those with payouts to look at since their decision that do not
 * add up to what is unpaid of them. A payout undone pays nothing, but a
 * transfer of several that came back leaves the others short of the dividend:
 * when nothing else before the next decision adds up to it, they are matched
 * with that one, and the dividend is open for what came back, the payout it
 * names included. Payouts undone alone do not pay a dividend only decided: they
 * may be all that says another one is missing. A payout one of these dividends
 * names is never matched, so a link can be tried before it is saved
 * (voucherThatSettles). One matching for KU31, K10, the payout step and the
 * "who received" step.
 */
async function matchLedgerPayouts<D extends MatchedDividend>(
  supabase: SupabaseClient,
  companyId: string,
  from: string,
  to: string,
  dividends: ReadonlyArray<D>,
  undoneBy = to,
): Promise<{ left: LedgerPayout[]; paying: PaidWith<D>; open: Array<{ dividend: D; unpaid: number }>; annulled: LedgerPayout[]; undone: LiabilityDays['undone'] }> {
  // A record from the ledger names its own payout and no other.
  const register = dividends.filter((d) => d.status !== 'cancelled' && d.origin !== 'ledger' && d.decided_on <= to)
  const since = register.reduce((earliest, d) => (d.decided_on < earliest ? d.decided_on : earliest), from)
  const [{ unlinked, annulled, undone }, fromEquity] = await Promise.all([ledgerDividendPayouts(supabase, companyId, since, to, undoneBy), unlinkedEquityPayouts(supabase, companyId, since, to)])
  if (![...unlinked, ...annulled, ...fromEquity].some((p) => p.entry_date >= from)) return { left: [], paying: [], open: [], annulled: [], undone }
  const takenBack = await equityOnlyEntries(supabase, companyId, unlinked.map((p) => p.journal_entry_id))
  const linked = new Set(register.map((d) => d.payout_entry_id))
  let left = [...unlinked.filter((p) => !takenBack.has(p.journal_entry_id) && !linked.has(p.journal_entry_id)), ...fromEquity].sort((a, b) => a.entry_date.localeCompare(b.entry_date))
  let cameBack = annulled.filter((p) => !linked.has(p.journal_entry_id))
  const paying: PaidWith<D> = []
  const open: Array<{ dividend: D; unpaid: number }> = []
  let decisionDays: string[] | null = null
  for (const d of register) {
    const candidates = left.filter((p) => p.entry_date >= d.decided_on && p.account === DIVIDEND_LIABILITY_ACCOUNT)
    // Those that stand first: a set is searched in this order, and one of them left over is asked about.
    const withCameBack = [...candidates, ...cameBack.filter((p) => p.entry_date >= d.decided_on)]
    if (withCameBack.length === 0) continue
    const own = d.payout_entry_id ? await payoutEntry(supabase, companyId, d.payout_entry_id) : null
    const unpaid = roundOre(Number(d.total_amount) - (own?.debit ?? 0))
    // Paid with a transfer that came back since: that much is unpaid as well.
    const ownBack = own && undone.has(d.payout_entry_id!) ? own.debit : 0
    if (unpaid <= 0) {
      if (ownBack > 0) open.push({ dividend: d, unpaid: ownBack })
      continue
    }
    decisionDays ??= await liabilityCreditDays(supabase, companyId, since, to, undone)
    const next = decisionDays.find((day) => day > d.decided_on)
    const beforeNext = (payouts: LedgerPayout[]) => (next === undefined ? payouts : payouts.filter((p) => p.entry_date < next))
    const matched = [beforeNext(candidates), beforeNext(withCameBack), candidates, withCameBack]
      .map((payouts) => payoutsPaying(payouts, unpaid))
      .find((ids) => ids.size > 0 && (d.status !== 'decided' || candidates.some((p) => ids.has(p.journal_entry_id))))
    if (!matched) {
      open.push({ dividend: d, unpaid: sumOre([unpaid, ownBack]) })
      continue
    }
    const payouts = withCameBack.filter((p) => matched.has(p.journal_entry_id))
    paying.push({ dividend: d, payouts })
    const returned = sumOre([ownBack, ...payouts.filter((p) => undone.has(p.journal_entry_id)).map((p) => p.amount)])
    if (returned > 0) open.push({ dividend: d, unpaid: returned })
    left = left.filter((p) => !matched.has(p.journal_entry_id))
    cameBack = cameBack.filter((p) => !matched.has(p.journal_entry_id))
  }
  return { left, paying, open, annulled: cameBack, undone }
}

/**
 * Whether K10 counts a dividend as received in an inkomstår: booked or paid,
 * with its betalningsdag in the year. Any other dividend is 0 kr there.
 */
export function countedAsReceivedIn(dividend: Pick<DividendRow, 'status' | 'payment_date'>, year: number): boolean {
  return (dividend.status === 'booked' || dividend.status === 'paid') && ku31IncomeYear(dividend.payment_date) === year
}

/**
 * Whether a dividend with its betalningsdag in an inkomstår is still only
 * decided: not booked, or recorded from the ledger and saved by half. KU31 and
 * K10 both have it at 0 kr, so both wait until it is booked or cancelled.
 */
export function unbookedIn(dividend: Pick<DividendRow, 'status' | 'payment_date'>, year: number): boolean {
  return dividend.status === 'decided' && ku31IncomeYear(dividend.payment_date) === year
}

/** What is left of a dividend the ledger has decided on 2898 (dividendsStillOwed). */
interface OwedDividend {
  decided_on: string
  left: number
  /** Decided before the books begin, as the debt they begin with (openingDebtDay). */
  before_books: boolean
}

/**
 * What is left, when an inkomstår ends, of each dividend the ledger has
 * decided on 2898 that the register's own do not account for: kredit on 2898
 * that no later payout settles, read from the start of the year before (a
 * dividend decided then may be payable this year). `paying` are the payouts
 * the matching gives the register's dividends. A payout pays the last dividend
 * decided before it, then older ones, never one that comes after it. The
 * register accounts for its own amount of its decision verifikat, no more. Of
 * a payout accounted for only the debet is left out: the same verifikat can
 * have decided the dividend it paid. Neither a payout undone line for line nor
 * what undoes it decides or pays anything, and stornos, opening balances and
 * the like are not read (NO_PAYOUT_SOURCES).
 */
async function dividendsStillOwed(
  supabase: SupabaseClient,
  companyId: string,
  year: number,
  dividends: ReadonlyArray<MatchedDividend & Pick<DividendRow, 'decision_entry_id'>>,
  paying: PaidWith<MatchedDividend>,
): Promise<OwedDividend[]> {
  const since = `${year - 1}-01-01`
  const booked = (d: MatchedDividend) => d.origin !== 'ledger' && (d.status === 'booked' || d.status === 'paid')
  // What the ledger holds of the register's own dividends, and of those decided before `since`.
  const inRegister = dividends.filter((d) => booked(d) || d.decided_on < since)
  const { entries, undone } = await ledgerDividendPayouts(supabase, companyId, since, `${year}-12-31`)
  const rows = entries.map(({ payout, credit, source_type }) => ({
    journal_entry_id: payout.journal_entry_id,
    account_number: DIVIDEND_LIABILITY_ACCOUNT,
    debit_amount: payout.amount,
    credit_amount: credit,
    journal_entries: { entry_date: payout.entry_date, source_type },
  }))
  let debtDay = openingDebtDay(rows, since)
  if (debtDay && (await booksStartBefore(supabase, companyId, since))) debtDay = null
  const beginsBooks = ({ payout, source_type }: LiabilityEntry) => source_type === 'opening_balance' && payout.entry_date === debtDay
  // A record from the ledger has the amount of one payout, not of the decision.
  const decided = new Map(inRegister.map((d) => [d.decision_entry_id, d.origin === 'ledger' ? Infinity : Number(d.total_amount)]))
  const payouts = new Set([
    ...inRegister.map((d) => d.payout_entry_id),
    ...paying.filter(({ dividend }) => booked(dividend)).flatMap((p) => p.payouts.map(({ journal_entry_id }) => journal_entry_id)),
  ])
  const movements = entries
    .filter((entry) => !undone.has(entry.payout.journal_entry_id) && (beginsBooks(entry) || !NO_PAYOUT_SOURCES.includes(entry.source_type ?? '')))
    .map((entry) => {
      const { payout, credit } = entry
      const own = decided.get(payout.journal_entry_id)
      const owed = own !== undefined ? roundOre(Math.max(0, credit - own)) : payouts.has(payout.journal_entry_id) ? credit : addedDebt(entry)
      return { day: payout.entry_date, owed, before_books: beginsBooks(entry) }
    })
    // Decided and paid the same day: the decision comes first.
    .sort((a, b) => a.day.localeCompare(b.day) || b.owed - a.owed)
  const owed: OwedDividend[] = []
  for (const m of movements) {
    let paid = Math.max(0, -m.owed)
    for (const dividend of [...owed].reverse()) {
      const now = Math.min(dividend.left, paid)
      dividend.left = roundOre(dividend.left - now)
      paid = roundOre(paid - now)
    }
    if (m.owed > 0) owed.push({ decided_on: m.day, left: m.owed, before_books: m.before_books })
  }
  return owed.filter((dividend) => dividend.left > 0)
}

/**
 * What the 2898 payouts of an inkomstår pay, read to today, since the rest of
 * a dividend can be paid after the year has ended (the pairs undone are those
 * of the year's own books), and what the ledger still owed when it ended. With
 * the payouts undone line for line that KU31 and K10 still name. One undone
 * reached no one and is left out, as one reversed here is. But its dividend is
 * income on the day it could be drawn, paid or not (IL 42 kap. 12 §): when
 * exactly what they would have paid is left of one decided before them that
 * the register does not have (dividendsStillOwed), they are what says that it
 * is missing. So is one whose undo fits a payout of the register's as well,
 * when that much is left: it may be the one that was made.
 */
async function payoutsAcrossYearEnd<D extends MatchedDividend & Pick<DividendRow, 'decision_entry_id'>>(
  supabase: SupabaseClient,
  companyId: string,
  year: number,
  dividends: ReadonlyArray<D>,
): Promise<{ paying: PaidWith<D>; undone: LiabilityDays['undone']; owed: OwedDividend[]; named: LedgerPayout[] }> {
  const from = `${year}-01-01`
  const yearEnd = `${year}-12-31`
  const today = todayIsoStockholm()
  const { paying, annulled, undone } = await matchLedgerPayouts(supabase, companyId, from, today > yearEnd ? today : yearEnd, dividends, yearEnd)
  const owed = await dividendsStillOwed(supabase, companyId, year, dividends, paying)
  const ofRegister = new Set([...dividends.filter((d) => d.origin !== 'ledger').map((d) => d.payout_entry_id), ...paying.flatMap(({ payouts }) => payouts.map((p) => p.journal_entry_id))])
  const mayBeMade = (p: LedgerPayout) => undone.get(p.journal_entry_id)!.some((id) => ofRegister.has(id))
  const named = new Set<string>()
  for (const { decided_on, left } of owed) {
    const since = annulled.filter((p) => p.entry_date >= from && p.entry_date >= decided_on && !named.has(p.journal_entry_id))
    for (const id of payoutsPaying(since, left)) named.add(id)
    for (const p of since) if (p.amount <= left && mayBeMade(p)) named.add(p.journal_entry_id)
  }
  return { paying, undone, owed, named: annulled.filter((p) => named.has(p.journal_entry_id)) }
}

/**
 * The 2898 payouts of a year K10 waits for: every one no dividend in the
 * register names, less those the matching KU31 reads gives to a dividend that
 * accounts for them: one K10 counts as received in the year
 * (countedAsReceivedIn), or one of an earlier year marked paid, whose other
 * transfers left late (it is in that year's K10). Of those undone line for
 * line, the ones payoutsAcrossYearEnd names.
 *
 * The matching goes by amounts, and a K10 that lacks a dividend is a wrong tax
 * return. So all of them wait while K10 has another dividend at 0 kr that any
 * of them may be paying: one of the year only decided in the register, or one
 * the ledger owes beside the register's (dividendsStillOwed). The debt the
 * books begin with does not say of which year it is, and counts only when a
 * dividend lacks a transfer that came back: a payout of that debt may have
 * been matched in its place.
 */
export async function payoutsNotCountedAsReceived(
  supabase: SupabaseClient,
  companyId: string,
  year: number,
  dividends: ReadonlyArray<MatchedDividend & Pick<DividendRow, 'payment_date' | 'decision_entry_id'>>,
): Promise<LedgerPayout[]> {
  const { unlinked, annulled } = await ledgerDividendPayouts(supabase, companyId, `${year}-01-01`, `${year}-12-31`)
  const open = [...unlinked, ...annulled]
  // Nearly every company: no payout is open, and nothing more is read.
  if (open.length === 0) return open
  const { paying, undone, owed, named } = await payoutsAcrossYearEnd(supabase, companyId, year, dividends)
  const accounts = (d: (typeof dividends)[number]) => countedAsReceivedIn(d, year) || (d.status === 'paid' && ku31IncomeYear(d.payment_date) < year)
  const accountedFor = new Set(paying.filter(({ dividend }) => accounts(dividend)).flatMap(({ payouts }) => payouts.map((p) => p.journal_entry_id)))
  const lacksOne = paying.some(({ payouts }) => payouts.some((p) => undone.has(p.journal_entry_id)))
  const another = dividends.some((d) => unbookedIn(d, year)) || owed.some((d) => lacksOne || !d.before_books)
  const standing = open.filter((p) => !undone.has(p.journal_entry_id))
  return [...(another ? standing : standing.filter((p) => !accountedFor.has(p.journal_entry_id))), ...named].sort(inBookedOrder)
}

/**
 * The payouts of a year in the ledger that KU31 still lacks the recipients
 * of: the unlinked ones (ledgerDividendPayouts) less a decision undone by hand
 * (only eget kapital credited) and less what a dividend in the register pays,
 * on or after its decision day: recording recipients for those would report
 * the same money twice. A dividend names one payout verifikat when it is marked
 * paid, but the bank feed books one per transfer, and a dividend is often
 * paid with a transfer to each holder: what its own verifikat (none until
 * it is paid) leaves of its amount is paid by the payouts that add up to it.
 * Those are matched from its decision day on, across the years since, so a
 * transfer that paid it in an earlier year is never matched again against
 * one of this year. They are looked for first before the next dividend was
 * decided on 2898: a later payout of the same amount pays that dividend, not
 * this one, which transfers before it may have paid already. Only when
 * nothing before it adds up are the payouts after it matched too, as for a
 * dividend still being paid after the next was decided.
 *
 * A payout undone line for line is left out, but for those that
 * payoutsAcrossYearEnd names: the same as in K10.
 *
 * A payout straight from eget kapital (equityPayoutsIn) is one of them too,
 * and is never matched against a dividend in the register: the register
 * books and pays its dividends through 2898, so a payout from 2091 hidden
 * behind one of them could be neither linked there nor reported.
 */
export async function payoutsAwaitingRecipients(
  supabase: SupabaseClient,
  companyId: string,
  year: number,
  dividends: ReadonlyArray<MatchedDividend & Pick<DividendRow, 'decision_entry_id'>>,
): Promise<LedgerPayout[]> {
  const from = `${year}-01-01`
  const { left, undone } = await matchLedgerPayouts(supabase, companyId, from, `${year}-12-31`, dividends)
  const awaiting = left.filter((p) => p.entry_date >= from)
  if (undone.size === 0) return awaiting
  return [...awaiting, ...(await payoutsAcrossYearEnd(supabase, companyId, year, dividends)).named].sort(inBookedOrder)
}

/**
 * The payouts of a year straight from eget kapital (equityPayoutsIn) that no
 * dividend in the register names: the ones payoutsAwaitingRecipients has, for
 * K10, which reads its 2898 payouts through payoutsNotCountedAsReceived.
 */
export async function equityPayoutsAwaitingRecipients(supabase: SupabaseClient, companyId: string, year: number): Promise<LedgerPayout[]> {
  return unlinkedEquityPayouts(supabase, companyId, `${year}-01-01`, `${year}-12-31`)
}

/** Dividends of an inkomstår that only the ledger has, and what was unpaid of them when it ended. */
export interface UnpaidDividends {
  /** What was unpaid of them together. */
  amount: number
  /** The verifikat that decided them, in booked order. Several when the ledger does not say which of them the amount is of. */
  decisions: Array<{ voucher: string; decided_on: string }>
}

/** The fritt eget kapital a dividend is decided from, whoever booked it. Not 2093: a shareholder's contribution repaid is no dividend. */
const DECIDED_FROM_ACCOUNTS: readonly string[] = ['2090', '2091', '2097', '2098', '2099']

/**
 * The dividends decided on 2898 in an inkomstår that no dividend in the
 * register stands for, when they were unpaid as the year ended. KU31 and K10
 * count the register's dividends and wait for the payouts of others, so one
 * nobody had paid yet is in neither, though a dividend is income of the year
 * it could be drawn (IL 42 kap. 12 §). Null when there is none, and until the
 * year has ended: it can still be paid in it.
 *
 * A decision is a posted verifikat that moves fritt eget kapital to 2898, for
 * as much as it moves: never a transfer that came back (D 1930) or another
 * debt. The register's own are known by their verifikat, and account for their
 * own amount of it, also when it was corrected to more. A rättelse stands for
 * the verifikat it corrects; one behind a lock leaves the original posted
 * (correctEntry), and then the original stands, with the amount it was
 * corrected to.
 *
 * The rest are paid by the year's debits on 2898 that are not the register's
 * own, and by what the register has for the year without one: recipients
 * entered on a payout made after it or one that came back, and a dividend only
 * decided. Recipients are the year's when the dividend was decided in it, or
 * before it and could be drawn in it (payment_date): then they pay the debt the
 * year began with when that covers them. Each other payment pays the
 * decision its record names, else the year's when the
 * person entered a decision day in it, else the one before it of exactly its
 * amount, else any before it, the debt the year began with included, and only
 * then one after it: a payout can be booked before its decision. Less than a
 * krona for each payout is rounding, not a dividend.
 */
export async function dividendsUnpaidAtYearEnd(
  supabase: SupabaseClient,
  companyId: string,
  year: number,
  dividends: ReadonlyArray<MatchedDividend & Pick<DividendRow, 'payment_date' | 'decision_entry_id'>>,
): Promise<UnpaidDividends | null> {
  const from = `${year}-01-01`
  const yearEnd = `${year}-12-31`
  const today = todayIsoStockholm()
  if (today <= yearEnd) return null
  const { entries, undone } = await ledgerDividendPayouts(supabase, companyId, from, yearEnd)
  const standing = entries.filter((e) => !undone.has(e.payout.journal_entry_id) && !NO_PAYOUT_SOURCES.includes(e.source_type ?? ''))
  const register = dividends.filter((d) => d.status !== 'cancelled')
  const own = new Map(register.filter((d) => d.origin !== 'ledger' && d.decision_entry_id).map((d) => [d.decision_entry_id!, Number(d.total_amount)]))
  // Nearly every company: no dividend was decided in the year, and nothing more is read.
  if (!standing.some((e) => e.credit > 0)) return null

  const { originals, ofStanding } = await correctedIn(supabase, companyId, standing)
  const original = (e: LiabilityEntry) => originals.get(e.payout.journal_entry_id) ?? e.payout.journal_entry_id
  const booked = standing.filter((e) => !ofStanding.has(e.payout.journal_entry_id))
  // The register's own too: one behind a lock can have been corrected to more than the register has.
  const credits = booked.filter((e) => e.credit > 0)
  const decided = await decidedAmounts(supabase, companyId, credits.map((e) => e.payout.journal_entry_id))
  const decisions = credits
    .map((e) => ({
      ids: [e.payout.journal_entry_id, original(e)],
      voucher: e.payout.voucher,
      decided_on: e.payout.entry_date,
      left: roundOre((decided.get(e.payout.journal_entry_id) ?? 0) - (own.get(original(e)) ?? 0)),
      mayBeUnpaid: false,
    }))
    .filter((d) => d.left > 0)
  if (decisions.length === 0) return null
  const owedOn = async (day: string) => {
    const balance = await accountBalanceThrough(supabase, companyId, DIVIDEND_LIABILITY_ACCOUNT, day)
    if (balance === null) throw new Error('2898 balance read failed')
    return roundOre(-balance)
  }
  // Nothing on 2898 was unpaid, however it was settled, but for what a rättelse after the year raised a decision by.
  const correctedHere = new Set([...ofStanding].map((id) => originals.get(id)))
  const raisedSince = sumOre(credits.filter((e) => !correctedHere.has(e.payout.journal_entry_id)).map((e) => Math.max(0, roundOre((decided.get(e.payout.journal_entry_id) ?? 0) - e.credit))))
  const most = (await owedOn(yearEnd)) > 0 ? Infinity : raisedSince
  if (most <= 0) return null

  /** Recipients entered from the ledger for a dividend that could be drawn in the year, decided in it or before. */
  const drawnInYear = (d: (typeof dividends)[number]) => d.origin === 'ledger' && ku31IncomeYear(d.payment_date) === year
  const ofYear = (d: (typeof dividends)[number]) =>
    (d.decided_on >= from && d.decided_on <= yearEnd) || drawnInYear(d) || decisions.some(({ ids }) => d.decision_entry_id !== null && ids.includes(d.decision_entry_id))
  // The register has a dividend whose decision was reversed here: the same amount booked again by hand is that one.
  for (const d of register) {
    if (d.origin === 'ledger' || d.status === 'decided' || !ofYear(d) || booked.some((e) => original(e) === d.decision_entry_id)) continue
    const again = decisions.find((decision) => decision.left === roundOre(d.total_amount))
    if (again) again.left = 0
  }

  const { paying } = await matchLedgerPayouts(supabase, companyId, from, today, dividends, yearEnd)
  const ownPaying = paying.filter(({ dividend }) => dividend.origin !== 'ledger')
  const ofRegister = new Set([...register.filter((d) => d.origin !== 'ledger').map((d) => d.payout_entry_id), ...ownPaying.flatMap(({ payouts }) => payouts.map((p) => p.journal_entry_id))])

  // What the year began with on 2898 beside the register's own, or what was paid ahead of a decision then.
  const before = await owedOn(addDaysIso(from, -1))
  const [first] = entries
  const began = before === 0 && first?.source_type === 'opening_balance' ? addedDebt(first) : before
  const ownBefore = register.filter((d) => d.origin !== 'ledger' && d.status !== 'decided' && d.decided_on < from)
  const paidOn = await entryStates(supabase, companyId, ownBefore.flatMap((d) => d.payout_entry_id ?? []))
  const ownOwed = sumOre(
    ownBefore.map((d) => {
      if (d.payout_entry_id && (paidOn.get(d.payout_entry_id)?.entry_date ?? '') < from) return 0
      const paidBefore = ownPaying.filter((m) => m.dividend === d).flatMap((m) => m.payouts.filter((p) => p.entry_date < from))
      return roundOre(Number(d.total_amount) - sumOre(paidBefore.map((p) => p.amount)))
    }),
  )
  const BEGAN = 'began'
  const debts = [{ ids: [BEGAN], voucher: '', decided_on: '', left: Math.max(0, roundOre(began - ownOwed)), mayBeUnpaid: false }, ...decisions]

  const debits = booked.filter((e) => e.payout.amount > 0)
  const inYear = new Set(debits.map(original))
  const records = register.filter((d) => d.origin === 'ledger' && d.payout_entry_id !== null)
  const elsewhere = records.filter((d) => ofYear(d) && !inYear.has(d.payout_entry_id!))
  // One paid straight from eget kapital is another dividend, with no debt on 2898, unless it is of that very decision.
  const fromEquity = new Set(equityPayoutsIn(elsewhere.length > 0 ? await entryLinesOf(supabase, companyId, elsewhere.map((d) => d.payout_entry_id!), { alsoReversed: true }) : []).map((p) => p.journal_entry_id))
  const decisionOf = (d: (typeof dividends)[number]): string | null => {
    if (!fromEquity.has(d.payout_entry_id!)) return d.decision_entry_id
    return decisions.find(({ ids, decided_on, left }) => ids.includes(d.decision_entry_id ?? '') || (decided_on === d.decided_on && left === roundOre(d.total_amount)))?.ids[0] ?? null
  }
  // A decision day the same as the payout's is what the form fills in: it says something only when a decision has that day.
  const entered = (d: (typeof dividends)[number], paidOn: string) => (d.decided_on !== paidOn || decisions.some((x) => x.decided_on === d.decided_on) ? d.decided_on : null)
  const payments: Array<{ day: string; amount: number; of: string | null; entered: string | null }> = [
    ...(began < 0 ? [{ day: from, amount: -began, of: null, entered: null }] : []),
    ...debits
      .filter((e) => !ofRegister.has(original(e)) && !ofRegister.has(e.payout.journal_entry_id))
      .map((e) => {
        const record = records.find((d) => d.payout_entry_id === original(e))
        return { day: e.payout.entry_date, amount: e.payout.amount, of: record && !ofYear(record) ? BEGAN : (record?.decision_entry_id ?? null), entered: record ? entered(record, e.payout.entry_date) : null }
      }),
    ...elsewhere.map((d) => ({ day: yearEnd, amount: Number(d.total_amount), of: decisionOf(d), entered: d.decided_on })).filter((p, i) => p.of !== null || !fromEquity.has(elsewhere[i]!.payout_entry_id!)),
    ...register.filter((d) => d.origin !== 'ledger' && d.status === 'decided' && ofYear(d)).map((d) => ({ day: yearEnd, amount: Number(d.total_amount), of: null, entered: d.decided_on })),
  ].sort((a, b) => Number(a.of === null) - Number(b.of === null) || a.day.localeCompare(b.day))
  for (const payment of payments) {
    let amount = payment.amount
    const pay = (paid: typeof debts) => {
      if (amount <= 0) return
      const exact = paid.filter((d) => d.left === amount)
      for (const d of exact.length === 1 ? exact : paid) {
        const now = Math.min(d.left, amount)
        d.left = roundOre(d.left - now)
        amount = roundOre(amount - now)
        if (paid.length > 1 && exact.length !== 1) d.mayBeUnpaid = true
      }
    }
    const its = debts.filter((d) => payment.of !== null && d.ids.includes(payment.of))
    if (its.length > 0) {
      pay(its)
      continue
    }
    // Decided before the year: the debt it began with first. When that does not cover it, one of the year booked no later than its payout.
    const earlier = payment.entered !== null && payment.entered < from
    if (earlier) {
      if (debts[0]!.left >= amount) pay(debts.slice(0, 1))
    } else if (payment.entered !== null) {
      pay(decisions.filter((d) => d.left > 0 && d.decided_on === payment.entered))
      pay(decisions.filter((d) => d.left > 0))
    }
    pay(debts.filter((d) => d.left > 0 && d.decided_on <= payment.day))
    if (!earlier) pay(debts.filter((d) => d.left > 0 && d.decided_on > payment.day))
  }
  const amount = Math.min(most, sumOre(decisions.map((d) => d.left)))
  if (amount < Math.max(1, payments.length)) return null
  return { amount, decisions: decisions.filter((d) => d.left > 0 || d.mayBeUnpaid).map(({ voucher, decided_on }) => ({ voucher, decided_on })) }
}

/**
 * Of these verifikat, the original each rättelse corrects, and the rättelser
 * whose original still stands: one behind a lock is never written to, and it
 * is the one that counts (correctEntry).
 */
async function correctedIn(supabase: SupabaseClient, companyId: string, entries: readonly LiabilityEntry[]): Promise<{ originals: Map<string, string>; ofStanding: Set<string> }> {
  const originals = new Map<string, string>()
  const ofStanding = new Set<string>()
  for (const { payout, source_type } of entries) {
    if (source_type !== 'correction') continue
    const { data, error } = await supabase.from('journal_entries').select('correction_of_id').eq('company_id', companyId).eq('id', payout.journal_entry_id).maybeSingle()
    if (error) throw new Error(`journal_entries read failed: ${error.message}`)
    const original = await correctedOriginalOf(supabase, companyId, { id: payout.journal_entry_id, correction_of_id: (data as { correction_of_id: string | null } | null)?.correction_of_id })
    if (!original) continue
    originals.set(payout.journal_entry_id, original.id)
    if ((await entryStates(supabase, companyId, [original.id])).get(original.id)?.status === 'posted') ofStanding.add(payout.journal_entry_id)
  }
  return { originals, ofStanding }
}

/**
 * What each of these posted verifikat moves from fritt eget kapital to 2898.
 * For one a storno takes back all the same (behind a lock the original stays
 * posted), what its rättelse moves, followed to the one that is posted now: 0
 * when it was only reversed.
 */
async function decidedAmounts(supabase: SupabaseClient, companyId: string, entryIds: readonly string[]): Promise<Map<string, number>> {
  const moved = async (ids: readonly string[]) => {
    const fromEquity = new Map<string, number>()
    const credited = new Map<string, number>()
    const add = (to: Map<string, number>, id: string, amount: number) => to.set(id, roundOre((to.get(id) ?? 0) + amount))
    for (const line of ids.length > 0 ? await entryLinesOf(supabase, companyId, ids) : []) {
      if (DECIDED_FROM_ACCOUNTS.includes(line.account_number)) add(fromEquity, line.journal_entry_id, Number(line.debit_amount) - Number(line.credit_amount))
      if (line.account_number === DIVIDEND_LIABILITY_ACCOUNT) add(credited, line.journal_entry_id, Number(line.credit_amount))
    }
    return new Map([...fromEquity].map(([id, amount]) => [id, Math.max(0, Math.min(amount, credited.get(id) ?? 0))]))
  }
  const amounts = await moved(entryIds)
  if (amounts.size === 0) return amounts
  const { data, error } = await supabase.from('journal_entries').select('reverses_id').eq('company_id', companyId).eq('status', 'posted').in('reverses_id', [...amounts.keys()])
  if (error) throw new Error(`journal_entries read failed: ${error.message}`)
  for (const { reverses_id } of (data ?? []) as Array<{ reverses_id: string }>) {
    const { data: corrections, error: failed } = await supabase.from('journal_entries').select('id').eq('company_id', companyId).eq('correction_of_id', reverses_id).in('status', ['posted', 'reversed'])
    if (failed) throw new Error(`journal_entries read failed: ${failed.message}`)
    const live: string[] = []
    for (const { id } of (corrections ?? []) as Array<{ id: string }>) {
      const now = await liveEntryOf(supabase, companyId, id)
      if ('id' in now) live.push(now.id)
    }
    amounts.set(reverses_id, sumOre([...(await moved(live)).values()]))
  }
  return amounts
}

/** The verifikat of such dividends, as the KU31 page and the sentence below name them: "A12 (2026-06-01), A31 (2026-12-10)". */
export function unpaidDecisions({ decisions }: UnpaidDividends): string {
  return decisions.map((d) => `${d.voucher} (${d.decided_on})`).join(', ')
}

/** What KU31 and K10 say about them. `lacks` is what they are missing from. The ledger has the debt, not the day it could be drawn. */
export function unpaidDividendsSv(year: number, unpaid: UnpaidDividends, lacks: string): string {
  const one = unpaid.decisions.length === 1
  return `${krSv(unpaid.amount)} av ${one ? 'utdelningen' : 'utdelningarna'} som bokfördes som ${one ? 'beslutad' : 'beslutade'} i verifikat ${unpaidDecisions(unpaid)} var inte utbetalt när ${year} tog slut. Det hör inte till någon utdelning som registret har för ${year}, så det är inte med i ${lacks}. Kunde pengarna tas ut redan ${year} är de inkomst det året, även om de betalas ut senare. Ange då vem som fick dem under Bolaget, Kapital, på utbetalningen, med dagen utdelningen beslutades och en betalningsdag ${year}. Är de redan inlagda med senare dagar, avbryt den utdelningen först. Är de inte utbetalda än, räkna med dem för hand i det som lämnas till Skatteverket.`
}

/**
 * What KU31 and K10 say about dividends still only decided (unbookedIn): which
 * they are, and the way on. One recorded from the ledger and saved by half is
 * in the books already, so it can only be cancelled and entered again.
 */
export function unbookedDividendsSv(year: number, count: number): { which: string; fix: string } {
  const one = count === 1
  return {
    which: `${one ? 'en utdelning' : `${count} utdelningar`} med betalningsdag ${year} står som ${one ? 'beslutad' : 'beslutade'} under Kapital`,
    fix: `Bokför eller avbryt ${one ? 'den' : 'dem'} där. Visas bara knappen Avbryt finns utdelningen redan i bokföringen: avbryt den och ange mottagarna på nytt under Mer, Utdelning som redan är bokförd.`,
  }
}

const krSv = (amount: number) => `${new Intl.NumberFormat('sv-SE', { maximumFractionDigits: 2 }).format(amount).replace(/\u00a0/g, ' ')} kr`

/** What KU31 and K10 say about such payouts, each by its verifikat. `joins` is what recording the recipients takes it into. */
export function equityPayoutsSv(year: number, payouts: readonly LedgerPayout[], joins: string): string {
  const list = payouts
    .map((p) => `${p.voucher} ${p.entry_date} (${krSv(p.amount)} från ${p.account})`)
    .join(', ')
  return `${payouts.length === 1 ? 'Ett verifikat' : `${payouts.length} verifikat`} under ${year} minskar eget kapital mot en tillgång utan att någon mottagare finns i utdelningsregistret: ${list}. Är det en utdelning som inte redan finns i registret, ange vem som fick den under Bolaget, Kapital, så kommer den med i ${joins}.`
}

/**
 * The dividends of the register whose KU31 inkomstår (ku31IncomeYear) is not
 * one of `from` to `to`, and the verifikat each accounts for: none of what
 * they move there is a dividend of those years, up to the dividend's own
 * amount. An earlier year's accounts for its payout too: the money left late,
 * the kontrolluppgift did not move with it. A later year's (decided now,
 * drawn next year) only for its decision. Only the verifikat it names: one
 * that merely has the same amount can be another dividend's, and a reminder
 * too many is better than a KU31 that is never filed. Neither a cancelled one
 * nor one saved by half (a ledger record still 'decided') accounts for any.
 */
export function dividendsOfOtherYears(
  dividends: ReadonlyArray<OtherYearDividend & Pick<DividendRow, 'status' | 'payment_date'>>,
  from: number,
  to = Infinity,
): OtherYearDividend[] {
  return dividends
    .filter((d) => d.status === 'booked' || d.status === 'paid')
    .flatMap((d) => {
      const year = ku31IncomeYear(d.payment_date)
      if (year < from) return [d]
      return year > to ? [{ ...d, payout_entry_id: null }] : []
    })
}

/**
 * Whether an inkomstår may have a dividend to report on KU31, which is what
 * its reminder stands on. One of:
 *   - a dividend in the register, not cancelled, with its payment_date (the
 *     day it could be disposed of) in the year;
 *   - a payout, a decision or a debt on 2898 in the year that the dividends of
 *     other years do not account for (ledgerDividendAmount, openingDebtDay);
 *   - a verifikat that debits 2091 or 2098 and leaves eget kapital and the
 *     debt on 2898 smaller together: a payout straight from eget kapital, or a
 *     dividend set against the owner's loan account.
 * It says what nobody has accounted for, not what is missing on the KU31
 * page: payoutsAwaitingRecipients also gives a dividend the payouts that add
 * up to it, and a late one nobody has linked keeps the reminder until it is.
 */
export async function ku31YearHasDividend(supabase: SupabaseClient, companyId: string, year: number): Promise<boolean> {
  const dividends = await loadDividends(supabase, companyId)
  if (dividends.some((d) => d.status !== 'cancelled' && ku31IncomeYear(d.payment_date) === year)) return true
  const from = `${year}-01-01`
  const rows = await fetchEntryLines<KuLedgerRow>({
    supabase,
    entryColumns: 'id, entry_date, source_type',
    lineColumns: 'journal_entry_id, account_number, debit_amount, credit_amount',
    filterEntries: (q) => q.eq('company_id', companyId).eq('status', 'posted').neq('source_type', 'storno').gte('entry_date', from).lte('entry_date', `${year}-12-31`),
    filterLines: (q) => q.or(`account_number.eq.${DIVIDEND_LIABILITY_ACCOUNT},and(account_number.gte.2000,account_number.lte.2099)`),
  })
  const otherYears = dividendsOfOtherYears(dividends, year, year)

  let debtDay = openingDebtDay(rows, from)
  if (debtDay && (await booksStartBefore(supabase, companyId, from))) debtDay = null
  if (ledgerDividendAmount(kuSignalLines(rows, debtDay), otherYears) > 0) return true

  const payable = rows.filter((r) => !NO_PAYOUT_SOURCES.includes(r.journal_entries.source_type ?? ''))
  const fromEquity = new Set(payable.filter((r) => EQUITY_PAYOUT_ACCOUNTS.includes(r.account_number) && Number(r.debit_amount) > 0).map((r) => r.journal_entry_id))
  return [...fromEquity].some((entryId) => {
    const taken = sumOre(payable.filter((r) => r.journal_entry_id === entryId).map((r) => Number(r.debit_amount) - Number(r.credit_amount)))
    const accountedFor = sumOre(otherYears.filter((d) => d.payout_entry_id === entryId || d.decision_entry_id === entryId).map((d) => d.total_amount))
    return taken > accountedFor
  })
}

/** Who received a payout, as the aktiebok splits it: where "who received" starts. */
export interface LedgerRecipientSuggestion {
  /** The aktiebok day the split rests on: the payout's day, or today when the aktiebok has no holders on it. */
  as_of: string
  rows: Array<{ party_id: string; name: string; share_count: number; amount: number }>
}

export interface LedgerPayoutAwaiting extends LedgerPayout {
  suggestion: LedgerRecipientSuggestion
}

async function suggestLedgerRecipients(ctx: OperationContext, payout: LedgerPayout): Promise<LedgerRecipientSuggestion> {
  const on = (day: string) =>
    splitFromRegister(ctx, { recordDate: day, decidedOn: day, paymentDate: day, shareClassIds: null, amountPerShare: null, total: payout.amount })
  let split = await on(payout.entry_date)
  // An aktiebok set up after the payout has no holders on its day: today's holders are the better start.
  if (split.rows.length === 0) split = await on(todayIsoStockholm())
  return {
    as_of: split.asOf,
    rows: split.rows.map((r) => ({ party_id: r.party_id, name: split.parties.get(r.party_id)?.name ?? '', share_count: r.share_count, amount: r.amount })),
  }
}

/**
 * The payouts of a year awaiting recipients (payoutsAwaitingRecipients),
 * each with the split the aktiebok gives it: the payout as a total over the
 * holders' shares, in whole öre summing to the payout (splitDividend). A
 * suggestion the person checks and changes before it is saved; no holders
 * gives no rows.
 */
export async function listPayoutsAwaitingRecipients(ctx: OperationContext, year: number): Promise<LedgerPayoutAwaiting[]> {
  const dividends = await loadDividends(ctx.supabase, ctx.companyId)
  const payouts = await payoutsAwaitingRecipients(ctx.supabase, ctx.companyId, year, dividends)
  const out: LedgerPayoutAwaiting[] = []
  for (const payout of payouts) out.push({ ...payout, suggestion: await suggestLedgerRecipients(ctx, payout) })
  return out
}

export interface LedgerDividendInput {
  decided_on: string
  decided_by: DividendDecidedBy
  /**
   * The day the dividend could be disposed of (the stämma day unless the
   * stämma decided a later betalningsdag), whose year is the KU31 inkomstår.
   * Never in a year after the payout verifikat.
   */
  paid_on: string
  /** The payout verifikat in the ledger: D 2898, or straight from eget kapital (D 2091 or 2098 / K an asset). */
  payout_entry_id: string
  /** The verifikat the decision was booked with, when the ledger has one. */
  decision_entry_id?: string | null
  recipients: Array<PartyRef & { amount: number; share_count?: number | null }>
  note?: string | null
  /**
   * Whether the KU31 of the payment day's year is filed with every dividend of
   * that year, this one included, as when it was filed before the books moved
   * here: true keeps the year's reminder as done, but leaves an open one open
   * beside another dividend of the year in the register; false has it open.
   * Absent when nobody was asked.
   */
  ku31_already_filed?: boolean | null
}

/** How many dividends the register has for an inkomstår, cancelled ones left out. */
async function dividendsInYear(ctx: OperationContext, year: number): Promise<number> {
  return (await loadDividends(ctx.supabase, ctx.companyId)).filter((d) => d.status !== 'cancelled' && ku31IncomeYear(d.payment_date) === year).length
}

/**
 * What the preview of a payout straight from eget kapital says when the
 * register already holds dividends with a payment day in the same year: such
 * a verifikat is often the same money booked again (a payout from 2898
 * corrected by storno, or booked by hand beside one already recorded), and
 * recording it as well reports it twice in KU31.
 */
async function sameYearDividends(ctx: OperationContext, paidOn: string): Promise<string[]> {
  const year = ku31IncomeYear(paidOn)
  const count = await dividendsInYear(ctx, year)
  if (count === 0) return []
  return [
    `Utdelningsregistret har redan ${count === 1 ? 'en utdelning' : `${count} utdelningar`} med betalningsdag ${year}. Är det här samma pengar bokförda en gång till, till exempel efter en rättelse, ska de inte anges igen: då kommer de med två gånger i KU31.`,
  ]
}

/**
 * What the preview of a 2898 payout says when it may be part of a dividend
 * already in the register: one decided by then that the payouts up to the end
 * of the year, matched as KU31 matches them, do not add up to (one transfer in
 * December and the rest in January, say). Amounts cannot tell whose the money
 * is, only the person can, and recorded here too it is in KU31 and K10 twice.
 * One payout can pay several dividends, so when none has room for it alone,
 * those that have it together are named. A krona is allowed for rounding. One
 * that came back after the end of the year stands in KU31 of that year beside
 * what was sent instead, so every dividend it can have been a part of is named.
 */
async function registeredDividendsItMayPay(ctx: OperationContext, payout: { id: string; entry_date: string; debit: number }): Promise<string[]> {
  const year = payout.entry_date.slice(0, 4)
  const dividends = await loadDividends(ctx.supabase, ctx.companyId)
  const inRegister = dividends.filter((d) => d.status !== 'cancelled' && d.origin !== 'ledger' && d.decided_on <= payout.entry_date)
  if (inRegister.length === 0) return []
  const { open, undone } = await matchLedgerPayouts(ctx.supabase, ctx.companyId, `${year}-01-01`, `${year}-12-31`, dividends)
  const cameBackLater = async () =>
    !undone.has(payout.id) && (await ledgerDividendPayouts(ctx.supabase, ctx.companyId, `${year}-01-01`, todayIsoStockholm())).undone.has(payout.id)
  const since = open.filter((o) => inRegister.includes(o.dividend))
  const fits = (unpaid: number) => roundOre(payout.debit - unpaid) < 1
  const alone = since.filter((o) => fits(o.unpaid))
  let named = (alone.length > 0 ? alone : fits(sumOre(since.map((o) => o.unpaid))) ? since : []).map((o) => o.dividend)
  if (named.length === 0 && (await cameBackLater())) named = inRegister.filter((d) => fits(d.total_amount))
  if (named.length === 0) return []
  const voucher = named.length === 1 ? await voucherThatSettles(ctx, named[0]!, payout, dividends) : null
  return [
    `Under Kapital finns redan ${named.length === 1 ? 'en utdelning' : `${named.length} utdelningar`} som utbetalningen kan höra till: ${named.map((d) => `${krSv(d.total_amount)} beslutad ${d.decided_on}`).join(', ')}. Gör den det, ange inte mottagarna här: då kommer pengarna med två gånger i KU31 och K10.${voucher ? ` Koppla i stället verifikat ${voucher} till den utdelningen under Markera utbetald.` : ''}`,
  ]
}

/**
 * The voucher, with its day, that linked to this booked dividend in its payout
 * step has KU31 count every payout of it as the dividend's: one of those the
 * matching to today gives the dividend (what the step offers,
 * dividendPayoutCandidates). KU31 reads to the end of the year, so it is the
 * only one on its side of New Year. The link is tried on KU31 and K10 first,
 * for every year from its decision to today: an unrelated payout of
 * just the rest can take the place of the dividend's own. One that came back is
 * never named: the step does not offer it. Null when every link would leave one
 * of them waiting, or have KU31 or K10 ask about a payout it did not.
 */
async function voucherThatSettles(
  ctx: OperationContext,
  dividend: DividendRow,
  payout: { id: string; entry_date: string },
  dividends: readonly DividendRow[],
): Promise<string | null> {
  if (dividend.status !== 'booked') return null
  const today = todayIsoStockholm()
  const { paying, undone } = await matchLedgerPayouts(ctx.supabase, ctx.companyId, payout.entry_date, today, dividends)
  const payouts = (paying.find((m) => m.dividend.id === dividend.id)?.payouts ?? []).filter((p) => !undone.has(p.journal_entry_id))
  if (!payouts.some((p) => p.journal_entry_id === payout.id)) return null
  const inYear = payouts.filter((p) => p.entry_date.slice(0, 4) <= payout.entry_date.slice(0, 4))
  const later = payouts.filter((p) => !inYear.includes(p))
  const links = [inYear, later].filter((side) => side.length === 1).map((side) => side[0]!)
  if (links.length === 0) return null
  const own = new Set(payouts.map((p) => p.journal_entry_id))
  const decidedIn = Number(dividend.decided_on.slice(0, 4))
  const years = Array.from({ length: Number(today.slice(0, 4)) - decidedIn + 1 }, (_, i) => decidedIn + i)
  const waiting = (register: readonly DividendRow[]) =>
    Promise.all(
      years.map(async (year) => {
        const [ku31, k10] = await Promise.all([payoutsAwaitingRecipients(ctx.supabase, ctx.companyId, year, register), payoutsNotCountedAsReceived(ctx.supabase, ctx.companyId, year, register)])
        return { ku31: ku31.map((p) => p.journal_entry_id), k10: k10.map((p) => p.journal_entry_id) }
      }),
    )
  const before = await waiting(dividends)
  for (const link of links) {
    const after = await waiting(dividends.map((d) => (d.id === dividend.id ? { ...d, status: 'paid' as const, payout_entry_id: link.journal_entry_id } : d)))
    const settled = after.every(
      ({ ku31, k10 }, i) => ku31.every((id) => !own.has(id) && before[i]!.ku31.includes(id)) && k10.every((id) => id === link.journal_entry_id || before[i]!.k10.includes(id)),
    )
    if (settled) return `${link.voucher} (${link.entry_date})`
  }
  return null
}

/**
 * Record who received a dividend the ledger already holds: the recipients
 * and their amounts are entered by hand (names here; personnummer in the
 * app's person form). Nothing is booked: the decision and the payout are
 * the verifikat already posted.
 */
export async function recordLedgerDividend(
  ctx: OperationContext,
  input: LedgerDividendInput,
  { dryRun }: { dryRun: boolean },
): Promise<OperationOutcome<DividendCreated>> {
  if (input.paid_on < input.decided_on) return { ok: false, code: 'BOLAGET_DATES_INVALID', messageSv: 'Betalningsdagen kan inte ligga före beslutet.' }
  if (input.paid_on > todayIsoStockholm()) return { ok: false, code: 'BOLAGET_DATES_INVALID', messageSv: 'Betalningsdagen kan inte ligga i framtiden.' }
  if (input.recipients.length === 0) return { ok: false, code: 'DIVIDEND_NO_HOLDERS' }
  const payout = await ledgerPayoutEntry(ctx.supabase, ctx.companyId, input.payout_entry_id)
  if (payout === null || payout.debit <= 0) return { ok: false, code: 'DIVIDEND_PAYOUT_ENTRY_INVALID' }
  if (input.paid_on.slice(0, 4) > payout.entry_date.slice(0, 4)) {
    return {
      ok: false,
      code: 'BOLAGET_DATES_INVALID',
      details: { paid_on: input.paid_on, payout_entry_date: payout.entry_date },
      messageSv: `Betalningsdagen kan inte ligga ett senare år än utbetalningens verifikat (${payout.entry_date}): utdelningen kunde disponeras senast när den betalades ut, och det året avgör vilken KU31 den redovisas i.`,
      messageEn: `The payment day cannot be in a later year than the payout's verifikat (${payout.entry_date}): the dividend could be disposed of when it was paid out at the latest, and that year decides which KU31 reports it.`,
    }
  }
  // The decision's verifikat is this company's too.
  if (input.decision_entry_id && (await entryStates(ctx.supabase, ctx.companyId, [input.decision_entry_id])).size === 0) {
    return { ok: false, code: 'JOURNAL_ENTRY_NOT_FOUND' }
  }
  const debit = payout.debit
  for (const entryId of [input.payout_entry_id, input.decision_entry_id].filter((id): id is string => Boolean(id))) {
    if (await entryTaken(ctx.supabase, ctx.companyId, entryId, null)) return { ok: false, code: 'DIVIDEND_ENTRY_TAKEN' }
  }
  // Checked as recorded: each amount to the öre, the distribution row it becomes.
  const amounts = input.recipients.map((r) => roundOre(r.amount))
  const total = sumOre(amounts)
  if (total !== roundOre(debit)) {
    return {
      ok: false,
      code: 'DIVIDEND_RECIPIENTS_MISMATCH',
      details: { recipients_total: total, payout: debit },
      messageSv: `Mottagarnas belopp (${total} kr) stämmer inte med utbetalningen i verifikatet (${debit} kr).`,
    }
  }
  if (amounts.some((a) => !(a > 0))) return { ok: false, code: 'VALIDATION_ERROR', messageSv: 'Varje mottagare ska ha ett belopp över noll.' }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      preview: {
        decided_on: input.decided_on,
        paid_on: input.paid_on,
        payout_entry_id: input.payout_entry_id,
        total_amount: total,
        recipients: input.recipients.map((r) => ({ party_id: r.party_id ?? null, name: r.name ?? null, amount: roundOre(r.amount) })),
        warnings:
          payout.account === DIVIDEND_LIABILITY_ACCOUNT
            ? await registeredDividendsItMayPay(ctx, { id: input.payout_entry_id, entry_date: payout.entry_date, debit })
            : await sameYearDividends(ctx, input.paid_on),
      },
    }
  }

  // Read before anything is written: a failed read records nothing.
  const besideOther = input.ku31_already_filed === true && (await dividendsInYear(ctx, ku31IncomeYear(input.paid_on))) > 0
  const partyIds: string[] = []
  for (const r of input.recipients) partyIds.push(await ensureRegisterParty(ctx, r))
  if (new Set(partyIds).size !== partyIds.length) return { ok: false, code: 'VALIDATION_ERROR', messageSv: 'Samma mottagare finns med två gånger.' }

  const { data, error } = await ctx.supabase
    .from('dividends')
    .insert({
      company_id: ctx.companyId,
      decided_on: input.decided_on,
      decided_by: input.decided_by,
      origin: 'ledger',
      total_amount: total,
      record_date: input.decided_on,
      record_date_basis: 'decision_date',
      payment_date: input.paid_on,
      status: 'decided',
      decision_entry_id: input.decision_entry_id ?? null,
      // Named on insert, so the unique index refuses a payout another record took meanwhile before anything is written.
      payout_entry_id: input.payout_entry_id,
      note: input.note?.trim() || null,
      created_by: ctx.userId,
    })
    .select('id')
    .single()
  if (isEntryTakenError(error)) return { ok: false, code: 'DIVIDEND_ENTRY_TAKEN' }
  if (error) throw new Error(`dividends insert failed: ${error.message}`)
  const dividendId = (data as { id: string }).id
  const rows = input.recipients.map((r, i) => ({ party_id: partyIds[i]!, share_count: r.share_count ?? 0, amount: roundOre(r.amount), by_class: [] }))
  await insertDistributions(ctx, dividendId, rows)
  const { error: paidError } = await ctx.supabase
    .from('dividends')
    .update({ status: 'paid', paid_on: input.paid_on })
    .eq('company_id', ctx.companyId)
    .eq('id', dividendId)
  if (paidError) throw new Error(`dividends update failed: ${paidError.message}`)
  await remindersOfPaidDividend(ctx, { payment_date: input.paid_on, since: Infinity }, payout.entry_date, { reported: input.ku31_already_filed, besideOther })
  return {
    ok: true,
    data: {
      dividend_id: dividendId,
      status: 'paid',
      total_amount: total,
      record_date: input.decided_on,
      payment_date: input.paid_on,
      distributions: rows.map((r) => ({ party_id: r.party_id, share_count: r.share_count, amount: r.amount })),
    },
    created: true,
  }
}

export interface LedgerPayoutRecordInput {
  /** The payout verifikat in the ledger (D 2898, or straight from eget kapital), one the "who received" step offers. */
  payout_entry_id: string
  decided_by: DividendDecidedBy
  /** The payout's day when omitted, as the app's step starts. */
  decided_on?: string | null
  /**
   * The day the dividend could be disposed of, whose year is the KU31
   * inkomstår: the stämma day unless the stämma decided a later
   * betalningsdag. Never in a year after the payout verifikat; the decision
   * day when omitted, or the payout's day when that is omitted too
   * (ledgerPaymentDay).
   */
  paid_on?: string | null
  /** The aktiebok's split on the payout's day when omitted (listPayoutsAwaitingRecipients). */
  recipients?: LedgerDividendInput['recipients'] | null
  note?: string | null
}

/**
 * The "who received" step for one payout, as a machine door stages it: the
 * payout named by its verifikat, the days and the recipients starting where
 * the app's step starts them (the payout's day, the aktiebok's split), then
 * recordLedgerDividend. Only a payout the step offers is taken: not one
 * already linked to a dividend, one that undoes a decision, or one an unpaid
 * dividend in the register pays with its own pay step (recording recipients
 * for it would report the same money twice). KU31 reports a dividend in the
 * year of its payment_date (ku31.ts), the year it could be disposed of: the
 * stämma day unless the stämma decided a later betalningsdag (Skatteverket,
 * KU31; IL 42 kap. 12 §), and at the latest the day the money left. So the
 * payment day may lie before the payout verifikat, back to the decision (a
 * dividend decided in December and paid out in January is reported for
 * December's year), but never in a year after it. The dry run checks every
 * recipient the commit would register, once each, and previews each with its
 * name, the payout's voucher and the stämma that decided.
 */
export async function recordLedgerPayout(
  ctx: OperationContext,
  input: LedgerPayoutRecordInput,
  { dryRun }: { dryRun: boolean },
): Promise<OperationOutcome<DividendCreated>> {
  const entry = await ledgerPayoutEntry(ctx.supabase, ctx.companyId, input.payout_entry_id)
  if (entry === null || entry.debit <= 0) return { ok: false, code: 'DIVIDEND_PAYOUT_ENTRY_INVALID' }
  const year = Number(entry.entry_date.slice(0, 4))
  const payout = (await listPayoutsAwaitingRecipients(ctx, year)).find((p) => p.journal_entry_id === input.payout_entry_id)
  if (!payout) {
    if (await entryTaken(ctx.supabase, ctx.companyId, input.payout_entry_id, null)) return { ok: false, code: 'DIVIDEND_ENTRY_TAKEN' }
    const { left: unclaimed, annulled } = await matchLedgerPayouts(ctx.supabase, ctx.companyId, `${year}-01-01`, `${year}-12-31`, [])
    if (annulled.some((p) => p.journal_entry_id === input.payout_entry_id)) {
      return {
        ok: false,
        code: 'DIVIDEND_PAYOUT_ENTRY_INVALID',
        messageSv: 'Ett annat verifikat bokar tillbaka utbetalningen rad för rad, så den räknas inte. Var det en annan, lika stor utbetalning som kom tillbaka, ange mottagaren på den som står kvar i listan.',
        messageEn: 'Another voucher reverses this payout line by line, so it does not count. If it was another payout of the same amount that came back, enter the recipient on the one still in the list.',
      }
    }
    if (!unclaimed.some((p) => p.journal_entry_id === input.payout_entry_id)) return { ok: false, code: 'DIVIDEND_PAYOUT_ENTRY_INVALID' }
    return {
      ok: false,
      code: 'DIVIDEND_ENTRY_TAKEN',
      details: { register_dividend_unpaid: true },
      messageSv: 'Utbetalningen betalar en utdelning i registret, ensam eller tillsammans med andra utbetalningar efter beslutet, och redovisas därifrån. Är utdelningen inte markerad som utbetald, markera den och koppla verifikatet där.',
      messageEn: 'The payout pays a dividend in the register, alone or together with other payouts after the decision, and is reported from there. If that dividend is not marked paid, mark it paid and link this voucher there.',
    }
  }

  const recipients: LedgerDividendInput['recipients'] =
    input.recipients && input.recipients.length > 0
      ? input.recipients
      : payout.suggestion.rows.map((r) => ({ party_id: r.party_id, name: r.name, share_count: r.share_count, amount: r.amount }))
  // Who each one is, before anything is staged: a party of this company, or
  // a name the commit registers (never a personnummer, checkPartyRef).
  const known = await loadRegisterParties(ctx.companyId, recipients.flatMap((r) => (r.party_id ? [r.party_id] : [])))
  try {
    for (const r of recipients) {
      if (r.party_id && !known.has(r.party_id)) return { ok: false, code: 'BOLAGET_PARTY_NOT_FOUND' }
      if (!r.party_id) checkPartyRef(r, 'mottagaren')
    }
  } catch (error) {
    if (error instanceof PartyRefError) return { ok: false, code: error.code, messageSv: error.message }
    throw error
  }
  const repeated = await repeatedRecipient(ctx, recipients, known)
  if (repeated !== null) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      details: { recipient: repeated },
      messageSv: `Samma mottagare finns med två gånger (${repeated}).`,
      messageEn: `The same recipient is listed twice (${repeated}).`,
    }
  }
  const named = recipients.map((r) => ({ ...r, name: (r.party_id ? known.get(r.party_id)?.name : null) ?? r.name ?? null }))

  // A day before the decision, or in a year after the payout, is refused by recordLedgerDividend.
  const paidOn = input.paid_on ?? ledgerPaymentDay(input.decided_on, payout.entry_date)

  const ledgerInput: LedgerDividendInput = {
    decided_on: input.decided_on ?? payout.entry_date,
    decided_by: input.decided_by,
    paid_on: paidOn,
    payout_entry_id: input.payout_entry_id,
    recipients: named,
    note: input.note ?? null,
  }
  let outcome: OperationOutcome<DividendCreated>
  try {
    outcome = await recordLedgerDividend(ctx, ledgerInput, { dryRun })
  } catch (error) {
    // A party removed or renamed between the preview and the approval.
    if (error instanceof PartyRefError) return { ok: false, code: error.code, messageSv: error.message }
    throw error
  }
  if (!outcome.ok || !outcome.dryRun) return outcome
  return {
    ok: true,
    dryRun: true,
    preview: {
      ...outcome.preview,
      voucher: payout.voucher,
      decided_by: input.decided_by,
      recipients: named.map((r) => ({
        party_id: r.party_id ?? null,
        name: r.name,
        kind: r.kind ?? null,
        org_number: r.org_number ?? null,
        share_count: r.share_count ?? null,
        amount: roundOre(r.amount),
      })),
    },
  }
}

/**
 * The first recipient the commit would register as somebody already in the
 * list, by its name, or null when each is somebody else. Mirrors
 * ensureRegisterParty in the commit's order, without writing: a party_id; a
 * person's name matched against the register people and the names before it
 * (matchRegisterPerson); a company's organisationsnummer, which ensure_party
 * finds. A company without one is always new.
 */
async function repeatedRecipient(
  ctx: OperationContext,
  recipients: LedgerDividendInput['recipients'],
  known: Map<string, RegisterParty>,
): Promise<string | null> {
  const isPerson = (r: PartyRef) => !r.party_id && r.kind !== 'company' && !r.org_number
  const people = recipients.some(isPerson) ? await loadRegisterPeople(ctx.supabase, ctx.companyId) : []
  const byOrg = new Map<string, string>()
  for (const p of known.values()) {
    const org = normalizeOrgNumber(p.org_number)
    if (org) byOrg.set(org, p.party_id)
  }
  const seen = new Set<string>()
  for (const [i, r] of recipients.entries()) {
    let id: string
    if (r.party_id) id = r.party_id
    else if (isPerson(r)) {
      const match = matchRegisterPerson(people, r.name ?? '')
      id = match?.id ?? `new-person:${i}`
      if (!match) people.push({ id, display_name: (r.name ?? '').trim() })
    } else {
      // ensure_party finds a company by a valid organisationsnummer only (createRegisterParty).
      const org = normalizeOrgNumber(r.org_number)
      id = org ? (byOrg.get(org) ?? `org:${org}`) : `new-company:${i}`
    }
    if (seen.has(id)) return (r.party_id ? known.get(r.party_id)?.name : null) ?? r.name ?? id
    seen.add(id)
  }
  return null
}
