import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import {
  fetchGLLinesForMatching,
  ledgerLineAmountIn,
  tryReconcileTransaction,
} from '@/lib/reconciliation/bank-reconciliation'
import { DEFAULT_SETTLEMENT_ACCOUNT } from '@/lib/reconciliation/cash-account-scope'
import { isBankMovementEntry } from '@/lib/transactions/bank-link'
import { describeCashAccountSiblings, normalizeIban, shouldRepointToSibling } from '@/lib/cash-accounts/service'
import { fetchLinesByEntryIds } from '@/lib/bookkeeping/entry-lines'
import { isKronorCurrency, resolveSekAmountOrNull } from '@/lib/bookkeeping/currency-utils'
import { fxDeviationTooLarge } from '@/lib/bookkeeping/fx-settlement'
import { createLogger } from '@/lib/logger'
import { dbError } from '@/lib/errors/db-error'
import { daysBetweenIso } from '@/lib/dates/iso'
import type { GLLineForMatching } from '@/lib/reconciliation/bank-reconciliation'
import type { Transaction } from '@/types'

const log = createLogger('reconciliation.unmatched-entries')

/**
 * The candidates with their lines' own currency and amount in it, read on the
 * ledgers the candidates sit on. The candidate RPC projects neither, so on a
 * foreign account no line could be expressed in the account's currency. A
 * failed read leaves the lines as they are: they are then listed unscored, as
 * lines in kronor.
 */
async function withLineCurrency(
  supabase: Parameters<typeof fetchLinesByEntryIds>[0],
  lines: GLLineForMatching[],
  ledgers: string[],
): Promise<GLLineForMatching[]> {
  let stated: Array<{ id: string; currency: string | null; amount_in_currency: number | string | null }>
  try {
    stated = await fetchLinesByEntryIds(
      supabase,
      [...new Set(lines.map((line) => line.journal_entry_id))],
      'id, currency, amount_in_currency',
      (query) => query.in('account_number', ledgers),
    )
  } catch (err) {
    log.warn('candidate lines listed in kronor: their currency could not be read', {
      error: err instanceof Error ? err.message : String(err),
    })
    return lines
  }
  const byId = new Map(stated.map((line) => [line.id, line]))
  return lines.map((line) => {
    const own = byId.get(line.line_id)
    return own ? { ...line, currency: own.currency, amount_in_currency: own.amount_in_currency } : line
  })
}

export const GET = withRouteContext(
  'reconciliation.bank.unmatched_entries',
  async (request, { supabase, companyId }) => {
    const { searchParams } = new URL(request.url)
    const dateFrom = searchParams.get('date_from') || undefined
    const dateTo = searchParams.get('date_to') || undefined
    const accountNumber = searchParams.get('account_number') || DEFAULT_SETTLEMENT_ACCOUNT
    // Optional: when set, rank the returned candidates for this specific bank
    // transaction (used by the Transactions-page "Matcha mot befintlig
    // verifikation" dialog). Ranking happens server-side on purpose:
    // lib/reconciliation/bank-reconciliation pulls in server-only deps (event
    // bus, match-log) and must never reach the client bundle.
    const transactionId = searchParams.get('transaction_id') || undefined
    // When true, also return vouchers already matched to a bank transaction (each
    // carries linked_transaction_count) so the user can attach a second/third
    // transaction to the same verifikat, the N:1 "lägga på flera" case. Default
    // false keeps the list to unmatched candidates only.
    const includeMatched = searchParams.get('include_matched') === 'true'

    // Defense-in-depth: only allow account numbers that the company has actually
    // registered as a cash account. Without this, a curious caller could probe
    // arbitrary GL accounts for posted-but-unmatched amounts. Applies uniformly
    // including '1930': the cash_accounts backfill seeds 1930 for every company
    // that had a SEK PSD2 account, and the AccountPickerDialog seeds it for new
    // companies on first connection.
    // `currency` comes along because it, not the transaction's own currency, is
    // the unit this account is reconciled in: see the ranking block below.
    // `iban` identifies the physical bank account so the ranked (dialog) path
    // can widen the candidate set to sibling ledgers of the same account.
    const { data: cashAccount, error: cashAccountError } = await supabase
      .from('cash_accounts')
      .select('id, currency, iban')
      .eq('company_id', companyId)
      .eq('ledger_account', accountNumber)
      .maybeSingle()
    if (cashAccountError) throw dbError(cashAccountError, 'cash account read')

    if (!cashAccount) {
      return NextResponse.json(
        { error: 'Okänt kassakonto för det här företaget' },
        { status: 400 },
      )
    }

    // cash_accounts.currency is NOT NULL in the schema; the fallback only guards
    // against a legacy/hand-built row so a missing value can never silently turn
    // into "no currency" and disable ranking for a SEK company.
    const accountCurrency = (cashAccount.currency as string | null) ?? 'SEK'

    // Both pickers link what they offer: a verifikat no link may name (a
    // label of opening_balance off a year start) is no candidate.
    let lines = (await fetchGLLinesForMatching(supabase, companyId, accountNumber, dateFrom, dateTo, includeMatched)).filter(
      isBankMovementEntry,
    )

    if (transactionId) {
      // The ledgers the candidates sit on: the account's, and its siblings' below.
      const ledgers = [accountNumber]
      // The "Matcha mot befintlig verifikation" dialog resolves the account
      // from the TRANSACTION's own cash_accounts row. When that row is an
      // orphan of a broken reconnect (issue #1643 problem 1), the verifikat
      // the row settles is booked on the LIVE ledger of the same physical
      // account (e.g. row stamped 1931, voucher on 1940) and could never be
      // offered. Sibling rows share the account's IBAN, so the candidate set
      // widens to every ledger carrying it in the SAME currency (the other
      // currency pockets of a multi-currency account share the IBAN but are
      // different accounts). Accounts without an IBAN (manual, CSV) have no
      // siblings and keep the exact single-ledger behavior.
      // A sibling that is NOT live (demoted or held by a revoked/expired
      // connection) is only offered when manualLink would re-point the row
      // onto it (shouldRepointToSibling: the own row's holder is gone and no
      // sibling is live): a live row, or one on a merely expired connection
      // that re-auth renews, must never be parked on a row no connection can
      // sync again.
      const ownIban = normalizeIban((cashAccount as { iban?: string | null }).iban ?? null)
      const siblingInfo = ownIban
        ? await describeCashAccountSiblings(supabase, companyId, cashAccount.id as string)
        : null
      if (siblingInfo && siblingInfo.siblings.length > 0) {
        const siblingLedgers = [
          ...new Set(
            siblingInfo.siblings
              .filter((row) => shouldRepointToSibling(siblingInfo, row))
              .map((row) => row.ledger_account),
          ),
        ]
        if (siblingLedgers.length > 0) {
          const merged = [...lines]
          const seen = new Set(lines.map((l) => l.line_id))
          for (const ledger of siblingLedgers) {
            const siblingLines = await fetchGLLinesForMatching(
              supabase, companyId, ledger, dateFrom, dateTo, includeMatched,
            )
            for (const line of siblingLines) {
              if (seen.has(line.line_id) || !isBankMovementEntry(line)) continue
              seen.add(line.line_id)
              merged.push(line)
            }
          }
          lines = merged
          ledgers.push(...siblingLedgers)
        }
      }
      // company-scoped fetch (defense-in-depth). A malformed/foreign id yields no
      // row → we fall through to the unranked list rather than erroring.
      const { data: tx, error: txError } = await supabase
        .from('transactions')
        .select('id, amount, date, currency, reference, amount_sek, exchange_rate')
        .eq('id', transactionId)
        .eq('company_id', companyId)
        .maybeSingle()
      // An unread row is not a foreign one: "no candidates" would tell the
      // person nothing matches.
      if (txError) throw dbError(txError, 'bank row read')

      if (!tx) {
        // transaction_id was supplied but doesn't resolve to a row in the
        // caller's company: the ranking context is invalid. Return no candidates
        // rather than silently falling back to the full unranked list, so a
        // fabricated or foreign id can never yield a broader result set.
        return NextResponse.json({ data: [] })
      }

      // The reconciliation currency is the CASH ACCOUNT's, never the
      // transaction's. Reading it off `tx` made tryReconcileTransaction's
      // `transaction.currency !== expectedCurrency` guard compare the
      // transaction against itself: a tautology that passed for every row, so
      // the guard never rejected anything and a foreign bank line was ranked
      // against this account's (SEK) vouchers.
      const txCurrency = (tx.currency as string | null) ?? 'SEK'
      if (txCurrency !== accountCurrency) {
        // A bank line in another currency cannot be settled on this account, so
        // there is no honest ranking to produce. Same posture as the unresolved
        // transaction above: no candidates beats plausible-looking wrong ones.
        return NextResponse.json({
          data: [],
          not_rankable_reason: 'transaction_currency_mismatch',
        })
      }

      // Rank only a candidate that can be expressed in the account's
      // currency. journal_entry_lines.debit_amount / credit_amount are ALWAYS
      // SEK; `currency` on the line labels the underlying DOCUMENT and
      // amount_in_currency carries the foreign figure (see ledgerLineAmountIn).
      // On a SEK account every line can: ledgerLineAmountIn never returns null
      // there, so SEK-only companies see exactly the list they always did.
      // get_account_gl_lines_for_matching projects neither currency nor
      // amount_in_currency, so on a foreign account the lines' own are read
      // first. Ranking a line in kronor only would offer a 1 150 SEK ledger
      // leg as the settlement for a 1 150 EUR bank line, so such a line is
      // not ranked (see below).
      if (!isKronorCurrency(accountCurrency)) {
        lines = await withLineCurrency(supabase, lines, ledgers)
      }
      const rankable: GLLineForMatching[] = []
      const kronorOnly: GLLineForMatching[] = []
      for (const line of lines) {
        ;(ledgerLineAmountIn(line, accountCurrency) === null ? kronorOnly : rankable).push(line)
      }

      const txDate = tx.date as string
      const daysFrom = (date: string) => Math.abs(daysBetweenIso(txDate, date))
      const ranked = rankable
        .map((line) => {
          // Score each line in isolation; confidence 0 means "no auto-match
          // rule fired": the line still appears so the user can pick it
          // manually (e.g. a salary or Fortnox voucher with a tweaked date).
          const match = tryReconcileTransaction(tx as unknown as Transaction, [line], accountCurrency)
          return { ...line, confidence: match?.confidence ?? 0 }
        })
        .sort((a, b) => b.confidence - a.confidence || daysFrom(a.entry_date) - daysFrom(b.entry_date))

      // A verifikat booked in kronor only on the account (an own transfer
      // booked from the SEK row) cannot be scored against the row, but it can
      // be the verifikat the row belongs to, and linking it is how its line
      // gets the row's amount in the currency. Listed after the scored ones,
      // with no score, so the dialog never picks it by itself: the ones whose
      // kronor are the row's at another rate and in its direction first
      // (fxDeviationTooLarge), then the nearest date. The reason says why
      // they carry no score.
      if (kronorOnly.length > 0) {
        const rowKronor = resolveSekAmountOrNull(
          Number(tx.amount),
          tx.amount_sek as number | null,
          txCurrency,
          tx.exchange_rate as number | null,
        )
        // Signed: a line the other way is too far by the limit's own measure.
        const near = (line: GLLineForMatching) =>
          rowKronor !== null && !fxDeviationTooLarge(rowKronor, ledgerLineAmountIn(line, 'SEK') ?? 0)
        const listed = kronorOnly
          .map((line) => ({ line, near: near(line), days: daysFrom(line.entry_date) }))
          .sort((a, b) => Number(b.near) - Number(a.near) || a.days - b.days)
          .map(({ line }) => line)
        return NextResponse.json({
          data: [...ranked, ...listed],
          not_rankable_reason: 'gl_lines_missing_currency_amount',
        })
      }
      return NextResponse.json({ data: ranked })
    }

    return NextResponse.json({ data: lines })
  },
)
