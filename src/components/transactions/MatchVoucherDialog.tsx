'use client'

import { useCallback, useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { useCashAccounts } from '@/lib/reference-data/hooks'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogFooter,
  DialogFailure,
  useDialogFailure,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { HelpPopover } from '@/components/ui/help-popover'
import {
  MatchVerifikationPicker,
  type UnlinkedGLLine,
} from '@/components/reconciliation/MatchVerifikationPicker'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { buildSplitSelection, proposeSplitSelection } from '@/lib/reconciliation/split-selection'
import { isStrongMatch } from '@/lib/reconciliation/match-strength'
import { isKronorCurrency } from '@/lib/bookkeeping/currency-utils'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { ArrowDownRightIcon, ArrowUpRightIcon } from '@/components/icons'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { LoadError } from '@/components/ui/empty-state'
import { resolveAccount } from '@/lib/cash-accounts/resolve-account'
import { addDaysIso } from '@/lib/dates/iso'

/** What the dialog reads of a bank row, so any list of open rows can open it. */
export interface MatchVoucherRow {
  id: string
  date: string
  amount: number
  currency?: string | null
  description: string
  cash_account_id?: string | null
}

interface MatchVoucherDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  transaction: MatchVoucherRow | null
  /** Called after a successful link. journalEntryId is the (first) picked
   *  verifikat; voucherLabel names every picked one, e.g. "A-42" or, for a
   *  split, "A-42, A-43". */
  onLinked: (transactionId: string, journalEntryId: string, voucherLabel: string) => void
  /**
   * A verifikat the caller already knows pays this row (a booked salary run's
   * net pay, lib/transactions/salary-run-payouts.ts): picked when the list
   * holds it unmatched, before any ranking. The person still confirms.
   */
  preferredJournalEntryId?: string | null
  /** Said under the list while the preferred verifikat is the one picked. */
  preferredNote?: string | null
}

// ±30 days around the transaction date: wide enough to catch a salary or
// supplier voucher booked a few days off the bank value date, narrow enough to
// keep the candidate list short. "Visa alla" drops the window entirely.
const WINDOW_DAYS = 30

export function MatchVoucherDialog({
  open,
  onOpenChange,
  transaction,
  onLinked,
  preferredJournalEntryId = null,
  preferredNote = null,
}: MatchVoucherDialogProps) {
  const tCommon = useTranslations('common')
  const [glLines, setGlLines] = useState<UnlinkedGLLine[]>([])
  // Picked verifikat, in pick order. One = the plain link (1:1, or N:1 behind
  // "visa matchade"); several = the split (1:N, #1553): one bank row that
  // Bankgirot or a card acquirer aggregated over several händelser, each
  // booked as its own verifikat. The row stays whole and is linked to all of
  // them; nothing is "split" in the bookkeeping.
  const [selected, setSelected] = useState<string[]>([])
  // The split the candidate load proposed (exact öre sum, no single match),
  // kept so the dialog can say so while the selection is still that set.
  const [proposal, setProposal] = useState<string[] | null>(null)
  const [accountNumber, setAccountNumber] = useState('1930')
  const [accountFallback, setAccountFallback] = useState(false)
  const [loading, setLoading] = useState(false)
  // The candidates could not be read: said in place of them (never "no
  // vouchers in the period"), with "Försök igen".
  const [loadFailed, setLoadFailed] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [submitting, setSubmitting] = useState(false)
  // A refused match says so in the footer (DialogFailure), never in a toast.
  const [dialogFailure, setDialogFailure] = useDialogFailure(open)
  const [wideRange, setWideRange] = useState(false)
  // Opt-in: also surface vouchers already matched to another bank transaction,
  // so several transactions can settle one verifikat (N:1: a salary run paid in
  // multiple transfers, an invoice paid in instalments).
  const [includeMatched, setIncludeMatched] = useState(false)
  // Session-cached (lib/reference-data): resolving the settlement account no
  // longer costs a /api/cash-accounts round trip per candidate load.
  const { cashAccounts } = useCashAccounts()

  const loadCandidates = useCallback(
    async (tx: MatchVoucherRow, wide: boolean, matched: boolean, signal: { cancelled: boolean }) => {
      setLoading(true)
      try {
        // Resolve the settlement account from the company's cash accounts
        // (an empty list resolves to 1930 with the fallback note shown).
        const resolved = resolveAccount(cashAccounts, tx.cash_account_id ?? null, tx.currency ?? 'SEK')
        const account = resolved.account
        const fallback = resolved.fallback
        if (!signal.cancelled) {
          setAccountNumber(account)
          setAccountFallback(fallback)
        }

        const params = new URLSearchParams()
        params.set('account_number', account)
        params.set('transaction_id', tx.id)
        if (matched) params.set('include_matched', 'true')
        if (!wide) {
          params.set('date_from', addDaysIso(tx.date, -WINDOW_DAYS))
          params.set('date_to', addDaysIso(tx.date, WINDOW_DAYS))
        }

        const res = await fetch(`/api/reconciliation/bank/unmatched-entries?${params}`)
        const json = await res.json().catch(() => null)
        if (signal.cancelled) return
        if (!res.ok || !json) {
          setGlLines([])
          setLoadFailed(true)
          return
        }
        setLoadFailed(false)
        const lines = (json.data ?? []) as UnlinkedGLLine[]
        setGlLines(lines)
        // Pre-select a strong auto-match (exact/reference/date-range) so the
        // common case is one click. Fuzzy (<0.85) is left for the user to confirm.
        // Auto-select a strong match only when nothing is chosen yet. Toggling
        // "Visa alla datum" reloads with a wider set: it must NOT discard a
        // voucher the user already picked. (selected resets to '' on close.)
        // Never auto-select an already-matched voucher: N:1 must be a
        // deliberate choice, not the default when "visa matchade" is on.
        // With no strong single match, propose the split instead: the
        // smallest set of unmatched verifikat that sums to the row to the
        // öre (a Bankgirot day-sum against the day's inbetalningar). The
        // user still confirms; the button names how many.
        // A verifikat the caller knows pays the row comes before the ranking.
        const preferred = preferredJournalEntryId
          ? lines.find((l) => l.journal_entry_id === preferredJournalEntryId && !(l.linked_transaction_count ?? 0))
          : undefined
        const top = lines[0]
        const strong = preferred
          ? preferred.journal_entry_id
          : top && isStrongMatch(top.confidence) && !(top.linked_transaction_count ?? 0)
            ? top.journal_entry_id
            : null
        // The lines are kronor: a row in another currency is matched to one
        // verifikat picked by hand, never to a proposed split.
        const proposed = strong || !isKronorCurrency(tx.currency) ? null : proposeSplitSelection(lines, tx.amount, tx.date)
        setProposal(proposed)
        setSelected((prev) => (prev.length > 0 ? prev : strong ? [strong] : (proposed ?? [])))
      } catch {
        if (!signal.cancelled) {
          setGlLines([])
          setLoadFailed(true)
        }
      } finally {
        if (!signal.cancelled) setLoading(false)
      }
    },
    [cashAccounts, preferredJournalEntryId],
  )

  // (Re)load whenever the dialog opens for a transaction, the range widens, or
  // the user toggles already-matched vouchers in/out.
  useEffect(() => {
    if (!open || !transaction) return
    const signal = { cancelled: false }
    void loadCandidates(transaction, wideRange, includeMatched, signal)
    return () => { signal.cancelled = true }
  }, [open, transaction, wideRange, includeMatched, loadCandidates, attempt])

  // Reset transient state when the dialog closes so the next open starts clean.
  useEffect(() => {
    if (open) return
    setGlLines([])
    setSelected([])
    setProposal(null)
    setWideRange(false)
    setIncludeMatched(false)
    setAccountFallback(false)
  }, [open])

  const isMatched = (id: string) =>
    (glLines.find((l) => l.journal_entry_id === id)?.linked_transaction_count ?? 0) > 0

  // The lines are kronor, so only a row in kronor is set against them: a row
  // in another currency takes one verifikat, and no sum or difference against
  // its amount is shown.
  const amountMeetsLines = isKronorCurrency(transaction?.currency)

  function toggleVoucher(id: string) {
    setSelected((prev) => {
      if (prev.includes(id)) return prev.filter((x) => x !== id)
      if (!amountMeetsLines) return [id]
      // An already-matched verifikat joins no split (N:M has no engine shape,
      // the same rule as the reconciliation worksheet): picking one replaces
      // the selection, and picking anything else drops it.
      if (isMatched(id) || prev.some(isMatched)) return [id]
      return [...prev, id]
    })
  }

  if (!transaction) return null

  const isIncome = transaction.amount > 0
  const selectedLines = selected.flatMap((id) => {
    const line = glLines.find((l) => l.journal_entry_id === id)
    return line ? [line] : []
  })
  const selectedLine = selected.length === 1 ? (selectedLines[0] ?? null) : null
  const isSplit = selected.length > 1
  const split = buildSplitSelection(glLines, selected, transaction.amount)
  // A split explains the whole row, so every picked verifikat must be in the
  // candidate list (not hidden by "dölj matchade") and the slices must sum to
  // the row; the engine refuses anything else.
  const splitReady = split.balanced && split.allocations.length === selected.length
  const canSubmit = selected.length > 0 && !submitting && (!isSplit || splitReady)
  // The nudge toward the split: one unmatched verifikat picked whose amount is
  // not the row's. A bankgiro day-sum against one of its inbetalningar lands
  // exactly here. Not shown for a matched pick (N:1), where a difference is
  // the expected shape.
  const singleDiffers =
    amountMeetsLines && selectedLine !== null && !isMatched(selectedLine.journal_entry_id) && !split.balanced
  const showingProposal =
    proposal !== null &&
    proposal.length === selected.length &&
    proposal.every((id) => selected.includes(id))

  async function handleConfirm() {
    if (!transaction || selected.length === 0) return
    if (isSplit && !splitReady) return
    setDialogFailure(null)
    setSubmitting(true)
    try {
      const res = await fetch('/api/reconciliation/bank/link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          transaction_id: transaction.id,
          account_number: accountNumber,
          ...(isSplit ? { allocations: split.allocations } : { journal_entry_id: selected[0] }),
        }),
      })
      const result = await res.json()
      if (!res.ok || result.error) {
        setDialogFailure(`Kunde inte matcha: ${getErrorMessage(result, { context: 'transaction', statusCode: res.status })}`)
        return
      }
      const label = selectedLines.map((l) => formatVoucher(l)).join(', ')
      onLinked(transaction.id, selected[0], label)
    } catch {
      // A request that never answered: said in the footer beside Matcha.
      setDialogFailure('Kunde inte koppla: Ett fel uppstod. Försök igen.')
    } finally {
      setSubmitting(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent size="wide">
        <DialogHeader>
          {/* Convention 7: the how-it-works copy lives behind the "?", not in
              the dialog flow. */}
          <div className="flex items-center gap-2">
            <DialogTitle>Matcha mot befintligt verifikat</DialogTitle>
            <HelpPopover>
              <p>
                Kopplar bankhändelsen till ett verifikat som redan är bokfört,
                t.ex. en lön eller en post importerad från Fortnox. Ingen ny
                bokföring skapas.
              </p>
              <p className="mt-2">
                Täcker bankhändelsen flera verifikat, t.ex. en bankgirorad
                som klumpar ihop dagens inbetalningar? Välj alla som ingår.
                Beloppen måste tillsammans bli bankhändelsens belopp; raden
                delas inte, den kopplas till flera.
              </p>
              <p className="mt-2">
                Med &quot;Visa även matchade&quot; kan flera bankhändelser kopplas
                till samma verifikat, t.ex. en lön utbetald i flera
                överföringar.
              </p>
            </HelpPopover>
          </div>
        </DialogHeader>

        {/* Transaction summary */}
        <div className="flex items-center gap-3 rounded-lg bg-secondary/30 px-3 py-2.5 text-sm bg-control shadow-raised">
          <span
            className={isIncome ? 'text-success' : 'text-foreground/60'}
            aria-hidden
          >
            {isIncome ? <ArrowUpRightIcon className="h-4 w-4" /> : <ArrowDownRightIcon className="h-4 w-4" />}
          </span>
          <div className="min-w-0 flex-1">
            <p className="truncate font-medium">{transaction.description}</p>
            <p className="text-xs text-muted-foreground tabular-nums">{formatDate(transaction.date)}</p>
          </div>
          <span className={`font-medium tabular-nums ${isIncome ? 'text-success' : ''}`}>
            {isIncome ? '+' : ''}
            {formatCurrency(transaction.amount, transaction.currency)}
          </span>
        </div>

        {accountFallback && (
          <p className="text-xs text-muted-foreground">
            Avstämning mot 1930. Hör transaktionen till ett annat bankkonto? Stäm av
            det under Konton.
          </p>
        )}

        {/* Candidate picker */}
        <div className="space-y-2">
          {loading ? (
            <LateReveal aria-label={tCommon('loading')}>
              {[1, 2, 3].map((i) => (
                <div key={i} className="flex h-9 items-center gap-4 border-b-hairline">
                  <Skeleton className="h-3.5 w-16" />
                  <Skeleton className="h-3.5 w-48" />
                  <Skeleton className="ml-auto h-3.5 w-20" />
                </div>
              ))}
            </LateReveal>
          ) : loadFailed ? (
            <LoadError title="Kunde inte hämta verifikaten" onRetry={() => setAttempt((n) => n + 1)} />
          ) : glLines.length === 0 ? (
            <p className="py-3 text-[13px] text-muted-foreground">
              {includeMatched
                ? `Inga verifikat på ${accountNumber} i perioden.`
                : `Inga omatchade verifikat på ${accountNumber} i perioden.`}
            </p>
          ) : (
            <>
              <MatchVerifikationPicker
                glLines={glLines}
                selectedIds={selected}
                onToggle={toggleVoucher}
              />
              {preferredNote && selectedLine && selectedLine.journal_entry_id === preferredJournalEntryId && (
                <p className="text-xs text-muted-foreground">{preferredNote}</p>
              )}
              {(selectedLine?.linked_transaction_count ?? 0) > 0 && (
                <p className="text-xs text-muted-foreground">
                  Redan matchad mot {selectedLine?.linked_transaction_count}{' '}
                  transaktion{(selectedLine?.linked_transaction_count ?? 0) === 1 ? '' : 'er'};
                  den här läggs till.
                </p>
              )}
              {singleDiffers && (
                <p className="text-xs text-muted-foreground">
                  Verifikatet skiljer sig{' '}
                  {formatCurrency(Math.abs(split.difference), transaction.currency)} från
                  bankhändelsen. Täcker raden flera verifikat, t.ex. dagens
                  bankgiroinbetalningar? Välj dem också i listan.
                </p>
              )}
              {/* The arithmetic of a split, the same footer the worksheet
                  shows: what the picks sum to and what is left unexplained. */}
              {showingProposal && (
                <p className="text-xs text-muted-foreground">
                  Förslag: de här {selected.length} verifikaten summerar exakt till
                  bankhändelsen. Kontrollera och klicka Matcha.
                </p>
              )}
              {isSplit && (
                <div
                  className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 text-xs tabular-nums"
                  data-ph-mask
                >
                  <span>
                    {selected.length} verifikat valda:{' '}
                    {formatCurrency(split.sum, transaction.currency)}
                  </span>
                  <span className={cn(split.balanced ? 'text-muted-foreground' : 'text-warning')}>
                    Differens {formatCurrency(split.difference, transaction.currency)}
                  </span>
                </div>
              )}
              {isSplit && !split.balanced && (
                <p className="text-xs text-muted-foreground">
                  Verifikaten måste tillsammans motsvara bankhändelsens belopp.
                  Lägg till eller ta bort tills differensen är 0.
                </p>
              )}
            </>
          )}

          {/* Discovery affordances: widen the date window, and surface vouchers
              already matched so another transaction can be attached (N:1).
              Quiet links, not switches: these are list filters, and the switch
              idiom belongs to settings (convention 15). */}
          <div className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 pt-1">
            <button
              type="button"
              className="text-xs text-muted-foreground underline underline-offset-[3px] hover:text-foreground"
              onClick={() => setIncludeMatched((v) => !v)}
            >
              {includeMatched ? 'Dölj matchade' : 'Visa även matchade'}
            </button>
            {!wideRange && (
              <button
                type="button"
                className="text-xs text-muted-foreground underline underline-offset-[3px] hover:text-foreground"
                onClick={() => setWideRange(true)}
              >
                Visa alla datum
              </button>
            )}
          </div>
        </div>

        <DialogFooter>
          {dialogFailure && <DialogFailure>{dialogFailure}</DialogFailure>}
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={submitting}>
            Avbryt
          </Button>
          <Button onClick={handleConfirm} disabled={!canSubmit} loading={submitting}>
            {submitting ? (
              'Matchar…'
            ) : isSplit ? (
              `Matcha ${selected.length} verifikat`
            ) : (
              'Matcha'
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
