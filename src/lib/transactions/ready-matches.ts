/**
 * Att bokföra's ready-made matches: the open bank rows whose proposed match
 * can be confirmed as it stands, gathered so a person reviews them in one
 * list and confirms the ticked ones with one press.
 *
 * Which rows qualify. The match a row shows (pickToBookSuggestion, the order
 * Bankrader's row uses) and only three kinds of it:
 *   - a customer invoice or a supplier invoice the row pays in full: same
 *     currency, and the row's amount is to the öre what the invoice still
 *     owes. A payment short of it (a part payment), above it (an excess, a
 *     provider's fee) or in another currency asks a question the row's own
 *     match dialog answers, so it stays there;
 *   - a verifikat the matcher proposed at the bar the single-row matcher
 *     picks a proposal by itself (isStrongMatch: exact amount within a few
 *     days of the verifikat, or an OCR reference). A fuzzy amount waits for
 *     the row's own matcher.
 * A pointer at an invoice now settled, or a verifikat no longer posted, is
 * stale: the reads behind the list revalidate every pointer, so a stale one
 * finds no counterpart and the row is left out. Two open rows proposed the
 * same counterpart are both left out: which of them paid it is the person's
 * call, on the row.
 *
 * Then the questions the single-row doors ask before they confirm, on reads
 * made for the rows that are left (applyReadyMatchChecks): a supplier invoice
 * the bank still holds a signed or unsigned payment order for
 * (checkBankHeldPayments, via bank_row) stays with the row's own dialog,
 * which warns that the bank pays again if this row is not that payment; a
 * verifikat another row already holds on this bank account in this
 * direction, or whose movement on the account is not the row's amount (a
 * samlingsverifikat), is left out with the reason the confirm would refuse
 * it with (lib/reconciliation/suggestion-checks.ts, the confirm's own
 * checks). A check that could not run leaves its rows out too.
 *
 * Confirming runs the doors a single row is confirmed through, nothing new:
 * the verifikat proposals through the bulk confirm route that revalidates
 * each pair (POST /api/reconciliation/bank/confirm-suggestions), naming the
 * verifikat each row was reviewed with so a suggestion rewritten since is
 * skipped instead of linked unseen, the invoices
 * one row at a time through the match routes (POST
 * /api/transactions/[id]/match-invoice, .../match-supplier-invoice). A pair
 * that went stale between the list and the press is refused by its route and
 * reported with the reason; the rest go on. A company switch in another tab
 * refuses every write left the same way, so the first such refusal stops the
 * run and the rows not sent are said to be so.
 */
import { roundOre } from '@/lib/money'
import { pickToBookSuggestion, type ToBookBankRow, type ToBookSuggestionSources } from '@/lib/bookkeeping/to-book'
import { ACTIVE_COMPANY_CHANGED, noteActiveCompanyChanged } from '@/lib/company/active-company-changed'
import { isStrongMatch } from '@/lib/reconciliation/match-strength'
import { MAX_CONFIRM_SUGGESTION_IDS } from '@/lib/reconciliation/limits'
import {
  suggestionAmountProblem,
  suggestionSettlementAccount,
  suggestionVoucherConsumed,
  type SettlementCashAccount,
} from '@/lib/reconciliation/suggestion-checks'
import type { LedgerLineAmount } from '@/lib/bookkeeping/ledger-line-amount'
import type { BankLegHolder } from './voucher-bank-leg'

export type ReadyMatchKind = 'invoice' | 'supplier_invoice' | 'voucher'

/** A customer or supplier invoice a row's pointer names, as the revalidating read answers it. */
export interface ReadyCounterpartInvoice {
  id: string
  /** The invoice's number (the supplier's own number for a supplier invoice), if it has one. */
  number: string | null
  /** The customer's or supplier's name. */
  counterparty: string | null
  date: string | null
  /** What the invoice still owes, in its own currency. */
  remaining: number
  currency: string
}

/** A posted verifikat a row's pointer names. */
export interface ReadyCounterpartVoucher {
  id: string
  /** Its label, A-12. */
  voucher: string
  date: string
}

/**
 * The counterparts the open rows' pointers name and that still take a match,
 * keyed by their own id: an invoice the read found settled, or a verifikat
 * no longer posted, is not here.
 */
export interface ReadyMatchCounterparts {
  invoices: ReadonlyMap<string, ReadyCounterpartInvoice>
  supplierInvoices: ReadonlyMap<string, ReadyCounterpartInvoice>
  vouchers: ReadonlyMap<string, ReadyCounterpartVoucher>
}

export const NO_READY_MATCH_COUNTERPARTS: ReadyMatchCounterparts = {
  invoices: new Map(),
  supplierInvoices: new Map(),
  vouchers: new Map(),
}

/** One row of the review list: the bank row and the match it is confirmed to. */
export interface ReadyMatch {
  transactionId: string
  date: string
  description: string
  amount: number
  currency: string
  /** The row's cash account: the bank account a verifikat is confirmed on. */
  cashAccountId: string | null
  kind: ReadyMatchKind
  counterpartId: string
  /** The invoice's number or the verifikat's label; null for an invoice without a number. */
  reference: string | null
  /** The customer or supplier; null for a verifikat. */
  counterparty: string | null
  counterpartDate: string | null
}

/**
 * Why a row with a proposal is not among the ready ones: its pointer is
 * stale, the payment does not settle the invoice exactly, the verifikat
 * proposal is below the bar, another open row has the same proposal, the
 * bank holds a payment order for the supplier invoice, another row already
 * holds the verifikat on this account, the verifikat's movement on the
 * account is not the row's amount, or a check behind it could not run.
 */
export type ReadyMatchLeftOut =
  | 'stale'
  | 'amount_differs'
  | 'weak'
  | 'shared'
  | 'held_payment'
  | 'voucher_consumed'
  | 'amount_mismatch'
  | 'unchecked'

export interface ReadyMatchSelection {
  /** Newest first, as Att bokföra lists its rows. */
  ready: ReadyMatch[]
  leftOut: Array<{ transactionId: string; reason: ReadyMatchLeftOut }>
}

/** The row pays exactly what the invoice still owes, in its currency. */
function settlesExactly(paid: number, currency: string, invoice: ReadyCounterpartInvoice): boolean {
  return invoice.currency === currency && roundOre(paid) === roundOre(invoice.remaining)
}

/** Whether the row points at something the read no longer finds open. */
function hasPointer(row: ToBookBankRow): boolean {
  return Boolean(
    (!row.invoice_id && row.potential_invoice_id) ||
      (!row.supplier_invoice_id && row.potential_supplier_invoice_id) ||
      row.potential_journal_entry_id,
  )
}

function candidateOf(
  row: ToBookBankRow,
  found: ToBookSuggestionSources,
  counterparts: ReadyMatchCounterparts,
): ReadyMatch | ReadyMatchLeftOut | null {
  const shown = pickToBookSuggestion(row.id, found)
  const currency = row.currency ?? 'SEK'
  const base = {
    transactionId: row.id,
    date: row.date,
    description: row.description,
    amount: row.amount,
    currency,
    cashAccountId: row.cash_account_id,
  }
  switch (shown?.kind) {
    case 'invoice': {
      const invoice = !row.invoice_id && row.potential_invoice_id ? counterparts.invoices.get(row.potential_invoice_id) : undefined
      if (!invoice) return 'stale'
      if (row.amount <= 0 || !settlesExactly(row.amount, currency, invoice)) return 'amount_differs'
      return { ...base, kind: 'invoice', counterpartId: invoice.id, reference: invoice.number, counterparty: invoice.counterparty, counterpartDate: invoice.date }
    }
    case 'supplier_invoice': {
      const invoice =
        !row.supplier_invoice_id && row.potential_supplier_invoice_id
          ? counterparts.supplierInvoices.get(row.potential_supplier_invoice_id)
          : undefined
      if (!invoice) return 'stale'
      if (row.amount >= 0 || !settlesExactly(-row.amount, currency, invoice)) return 'amount_differs'
      return {
        ...base,
        kind: 'supplier_invoice',
        counterpartId: invoice.id,
        reference: invoice.number,
        counterparty: invoice.counterparty,
        counterpartDate: invoice.date,
      }
    }
    case 'voucher': {
      const voucher = row.potential_journal_entry_id ? counterparts.vouchers.get(row.potential_journal_entry_id) : undefined
      if (!voucher) return 'stale'
      if (!isStrongMatch(row.potential_match_confidence)) return 'weak'
      return { ...base, kind: 'voucher', counterpartId: voucher.id, reference: voucher.voucher, counterparty: null, counterpartDate: voucher.date }
    }
    case undefined:
      // No match shown, though the row points at one: it was settled or
      // reversed since the matcher wrote the pointer.
      return hasPointer(row) ? 'stale' : null
    default:
      // A ROT/RUT payout, an utlägg, a salary run or the imported ledger:
      // each is confirmed in its own dialog.
      return null
  }
}

/** The open rows whose proposed match is ready to confirm, and why the other proposals are not. */
export function selectReadyMatches(
  rows: readonly ToBookBankRow[],
  found: ToBookSuggestionSources,
  counterparts: ReadyMatchCounterparts,
): ReadyMatchSelection {
  const candidates: ReadyMatch[] = []
  const leftOut: ReadyMatchSelection['leftOut'] = []
  for (const row of rows) {
    if (row.journal_entry_id || row.is_ignored) continue
    const candidate = candidateOf(row, found, counterparts)
    if (candidate === null) continue
    if (typeof candidate === 'string') leftOut.push({ transactionId: row.id, reason: candidate })
    else candidates.push(candidate)
  }
  const claims = new Map<string, number>()
  const claimKey = (m: ReadyMatch) => `${m.kind}:${m.counterpartId}`
  for (const m of candidates) claims.set(claimKey(m), (claims.get(claimKey(m)) ?? 0) + 1)
  const ready: ReadyMatch[] = []
  for (const m of candidates) {
    if ((claims.get(claimKey(m)) ?? 0) > 1) leftOut.push({ transactionId: m.transactionId, reason: 'shared' })
    else ready.push(m)
  }
  ready.sort((a, b) => (a.date === b.date ? 0 : a.date < b.date ? 1 : -1))
  return { ready, leftOut }
}

/** A proposed verifikat's line on one of the company's bank accounts. */
export interface ReadyVoucherLine extends LedgerLineAmount {
  journal_entry_id: string
  account_number: string
}

/**
 * What the reads made for the selected rows answered: null where a read
 * could not run, which leaves the rows it was for out ('unchecked').
 */
export interface ReadyMatchChecks {
  /** The supplier invoices the bank holds a payment order for (checkBankHeldPayments, via bank_row). */
  bankHeldSupplierInvoices: ReadonlySet<string> | null
  /** The other rows holding each proposed verifikat (readBankLegHolders, the proposing rows left out). */
  voucherHolders: ReadonlyMap<string, readonly BankLegHolder[]> | null
  /** The proposed verifikat's lines on the company's bank accounts. */
  voucherLines: readonly ReadyVoucherLine[] | null
  /** The company's cash accounts: which ledger account a row is confirmed on. */
  cashAccounts: readonly SettlementCashAccount[] | null
}

function checkedOut(match: ReadyMatch, checks: ReadyMatchChecks): ReadyMatchLeftOut | null {
  if (match.kind === 'supplier_invoice') {
    if (!checks.bankHeldSupplierInvoices) return 'unchecked'
    return checks.bankHeldSupplierInvoices.has(match.counterpartId) ? 'held_payment' : null
  }
  // A customer invoice is paid to the company: no payment order of its own
  // can pay it a second time.
  if (match.kind !== 'voucher') return null
  const { voucherHolders, voucherLines, cashAccounts } = checks
  if (!voucherHolders || !voucherLines || !cashAccounts) return 'unchecked'
  const row = { amount: match.amount, currency: match.currency, cash_account_id: match.cashAccountId }
  if (suggestionVoucherConsumed(voucherHolders.get(match.counterpartId) ?? [], row)) return 'voucher_consumed'
  const account = suggestionSettlementAccount(match.cashAccountId, cashAccounts)
  const lines = voucherLines.filter((l) => l.journal_entry_id === match.counterpartId && l.account_number === account)
  return suggestionAmountProblem(lines, row, account) === null ? null : 'amount_mismatch'
}

/** The selection with the rows the single-row doors' own questions would stop moved out. */
export function applyReadyMatchChecks(selection: ReadyMatchSelection, checks: ReadyMatchChecks): ReadyMatchSelection {
  const ready: ReadyMatch[] = []
  const leftOut = [...selection.leftOut]
  for (const match of selection.ready) {
    const reason = checkedOut(match, checks)
    if (reason) leftOut.push({ transactionId: match.transactionId, reason })
    else ready.push(match)
  }
  return { ready, leftOut }
}

export const CONFIRM_SUGGESTIONS_URL = '/api/reconciliation/bank/confirm-suggestions'

/** The single-row door a match of an invoice kind is confirmed through, and what it is sent. */
export function invoiceMatchRequest(match: ReadyMatch): { url: string; body: Record<string, unknown> } {
  return match.kind === 'supplier_invoice'
    ? { url: `/api/transactions/${match.transactionId}/match-supplier-invoice`, body: { supplier_invoice_id: match.counterpartId } }
    : { url: `/api/transactions/${match.transactionId}/match-invoice`, body: { invoice_id: match.counterpartId } }
}

/** A route's answer, as the caller's fetch read it. */
export interface ReadyMatchAnswer {
  ok: boolean
  status: number
  body: unknown
}

export type ReadyMatchOutcome =
  | { transactionId: string; status: 'matched' }
  /**
   * Refused or failed. reason: the confirm route's skip reason for a
   * verifikat (voucher_consumed, amount_mismatch, ...) or the match route's
   * error code; message: a sentence for the person, when there is one.
   */
  | { transactionId: string; status: 'skipped'; reason: string | null; message: string | null }
  /** Never sent: a company switch in another tab stopped the run first. */
  | { transactionId: string; status: 'not_sent' }

export interface ReadyMatchRun {
  /** One per match, in the order the matches were given. */
  outcomes: ReadyMatchOutcome[]
  /** The run stopped at a company switch. */
  stopped: boolean
}

function errorCodeOf(body: unknown): string | null {
  const code = (body as { error?: { code?: unknown } } | null)?.error?.code
  return typeof code === 'string' ? code : null
}

/**
 * Confirm the ticked matches through the single-row doors. `post` sends one
 * request; `describe` writes a refused answer as a sentence for the person
 * (the caller's locale-aware error reader). Never throws: a request that
 * fails skips its rows.
 */
export async function confirmReadyMatches(
  matches: readonly ReadyMatch[],
  post: (url: string, body: Record<string, unknown>) => Promise<ReadyMatchAnswer>,
  describe: (answer: ReadyMatchAnswer) => string,
): Promise<ReadyMatchRun> {
  const outcomes = new Map<string, ReadyMatchOutcome>()
  let stopped = false
  const send = async (url: string, body: Record<string, unknown>): Promise<ReadyMatchAnswer | null> => {
    try {
      return await post(url, body)
    } catch {
      // A request that never got an answer (the network): its rows are
      // reported as not matched, and each can be matched on its own row.
      return null
    }
  }
  // The answer is a company switch: the tab guard is asked to check, and the run stops.
  const switched = (answer: ReadyMatchAnswer | null): boolean => {
    const code = answer && !answer.ok ? errorCodeOf(answer.body) : null
    if (code !== ACTIVE_COMPANY_CHANGED) return false
    noteActiveCompanyChanged(code)
    return true
  }
  const refused = (id: string, answer: ReadyMatchAnswer | null): ReadyMatchOutcome => ({
    transactionId: id,
    status: 'skipped',
    reason: answer ? errorCodeOf(answer.body) : null,
    message: answer ? describe(answer) : null,
  })

  const vouchers = matches.filter((m) => m.kind === 'voucher')
  for (let i = 0; i < vouchers.length && !stopped; i += MAX_CONFIRM_SUGGESTION_IDS) {
    const part = vouchers.slice(i, i + MAX_CONFIRM_SUGGESTION_IDS)
    const ids = part.map((m) => m.transactionId)
    // The verifikat each row was reviewed with: a suggestion the matcher has
    // rewritten since is skipped, never linked unseen.
    const answer = await send(CONFIRM_SUGGESTIONS_URL, {
      transaction_ids: ids,
      action: 'confirm',
      expected_journal_entry_ids: Object.fromEntries(part.map((m) => [m.transactionId, m.counterpartId])),
    })
    if (switched(answer)) {
      stopped = true
      break
    }
    if (!answer?.ok) {
      for (const id of ids) outcomes.set(id, refused(id, answer))
      continue
    }
    const data = (answer.body as {
      data?: {
        confirmed?: string[]
        skipped?: Array<{ transaction_id: string; reason?: string; message?: string }>
        stopped?: string
      }
    } | null)?.data
    for (const id of data?.confirmed ?? []) outcomes.set(id, { transactionId: id, status: 'matched' })
    for (const skip of data?.skipped ?? []) {
      outcomes.set(skip.transaction_id, {
        transactionId: skip.transaction_id,
        status: 'skipped',
        reason: skip.reason ?? null,
        message: skip.message ?? null,
      })
    }
    // The server stopped part-way at a company switch: the rows it named
    // neither way were not sent on, and the run stops.
    if (data?.stopped === ACTIVE_COMPANY_CHANGED) {
      noteActiveCompanyChanged(data.stopped)
      stopped = true
      break
    }
    // An id the answer names neither way was not linked.
    for (const id of ids) if (!outcomes.has(id)) outcomes.set(id, refused(id, null))
  }

  for (const match of matches) {
    if (stopped) break
    if (match.kind === 'voucher') continue
    const { url, body } = invoiceMatchRequest(match)
    const answer = await send(url, body)
    if (switched(answer)) {
      stopped = true
      break
    }
    outcomes.set(
      match.transactionId,
      answer?.ok ? { transactionId: match.transactionId, status: 'matched' } : refused(match.transactionId, answer),
    )
  }

  return {
    outcomes: matches.map((m): ReadyMatchOutcome => outcomes.get(m.transactionId) ?? { transactionId: m.transactionId, status: 'not_sent' }),
    stopped,
  }
}
