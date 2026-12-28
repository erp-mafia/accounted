'use client'

import { useState, useEffect, useMemo } from 'react'
import { useTranslations } from 'next-intl'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  useDialogFailure,
} from '@/components/ui/dialog'
import { Badge } from '@/components/ui/badge'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { LoadError } from '@/components/ui/empty-state'
import { Button } from '@/components/ui/button'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import { MagnifyingGlassIcon, SpinnerIcon } from '@/components/icons'
import { Input } from '@/components/ui/input'
import type { InvoiceExtractionResult } from '@/types'
import { useUnderlagBankCandidates } from './use-underlag-bank-candidates'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { POSSIBLE_MATCH_CONFIDENCE, STRONG_MATCH_CONFIDENCE } from '@/lib/documents/underlag-bank-candidates'

// TransactionMatchPicker
//
// Opens from the InvoiceInboxWorkspace FieldsRail when the user clicks
// "Matcha mot transaktion" on an inbox item whose matched_transaction_id is
// null. Lists *unbooked* transactions only: matching points an underlag at
// the bank payment you're about to book, so booked rows are out of scope
// (and surfacing them would invite a double-booking via "Bokför manuellt").
// That is the /api/transactions?unmatched=true set: no verifikat, not
// ignored, not booked through a samlingsverifikat or a split. Two modes:
//   • Suggested (no search): the newest unbooked rows the underlag gives
//     evidence for (an amount to compare, the supplier's name), ranked
//     best-first. A date alone is no evidence. No date window: a hard window
//     silently dropped late payments.
//   • Search (≥2 chars): the same unbooked set across ALL dates, narrowed in
//     the database by description/merchant, so a search finds rows outside
//     the suggested list.
// Rows, the underlag's FX rate and the ranking come from
// useUnderlagBankCandidates, the hook Bokför direkt uses too. Amounts compare
// currency-aware (lib/documents/underlag-bank-candidates). User picks one →
// POST /items/:id/match-transaction → onMatched callback.

interface CandidateTransaction {
  id: string
  date: string
  description: string | null
  merchant_name: string | null
  amount: number
  currency: string
  /** SEK-equivalent for non-SEK transactions, for the "≈ … kr" hint. */
  amountSek: number | null
  confidence: number
  reasons: string[]
}

interface Props {
  open: boolean
  onClose: () => void
  inboxItemId: string
  extractedData: InvoiceExtractionResult | null
  onMatched: (transactionId: string) => void
}

export default function TransactionMatchPicker({
  open,
  onClose,
  inboxItemId,
  extractedData,
  onMatched,
}: Props) {
  const tCommon = useTranslations('common')
  const tInbox = useTranslations('inbox_workspace')
  const [search, setSearch] = useState('')
  const [matchingId, setMatchingId] = useState<string | null>(null)
  // A pick that failed says so above the list it was made in (a failed
  // action says so where the action is, never a toast).
  const [pickError, setPickError] = useDialogFailure(open)

  // Rows, FX rate and ranking: the one hook both inbox surfaces use.
  const {
    facts,
    ranked,
    notSuggested,
    loading,
    error: loadError,
    retry: retryLoad,
    totalSek: receiptSek,
    amountMatchUnavailable,
  } = useUnderlagBankCandidates({ open, extractedData, search })
  const { total, currency: receiptCurrency, supplier, prominentAmounts } = facts
  const rawInvoiceDate = facts.invoiceDate
  const hasInvoiceDate = rawInvoiceDate != null

  // ── Reset the search each time the dialog opens ──────────────
  useEffect(() => {
    if (open) setSearch('')
  }, [open])

  const candidates = useMemo<CandidateTransaction[]>(
    () =>
      ranked.map((r) => ({
        id: r.row.id,
        date: r.row.date,
        description: r.row.description ?? null,
        merchant_name: r.row.merchant_name ?? null,
        amount: r.row.amount,
        currency: r.currency,
        amountSek: r.amountSek,
        confidence: r.confidence,
        reasons: r.reasons,
      })),
    [ranked],
  )

  // Instant client-side narrowing while the debounced server query catches up.
  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase()
    if (!q) return candidates
    return candidates.filter((c) => {
      const hay = `${c.description ?? ''} ${c.merchant_name ?? ''}`.toLowerCase()
      return hay.includes(q)
    })
  }, [candidates, search])

  // Any typed text counts as "searching" for labelling/empty-state purposes
  // (1 char narrows the suggested set client-side; ≥2 also hits the server).
  const hasSearchText = search.trim().length > 0

  async function handlePick(transactionId: string) {
    setMatchingId(transactionId)
    setPickError(null)
    try {
      const res = await fetch(
        `/api/extensions/ext/invoice-inbox/items/${inboxItemId}/match-transaction`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ transaction_id: transactionId }),
        },
      )
      const json = (await res.json().catch(() => ({}))) as { error?: string }
      if (!res.ok) {
        setPickError(getErrorMessage(json, { statusCode: res.status }))
        return
      }
      onMatched(transactionId)
      onClose()
    } catch (err) {
      setPickError(getErrorMessage(err))
    } finally {
      setMatchingId(null)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(o) => !o && onClose()}>
      <DialogContent size="wide">
        <DialogHeader>
          <DialogTitle>{tInbox('match_picker_title')}</DialogTitle>
          <DialogDescription>
            {tInbox('match_picker_description')}
          </DialogDescription>
        </DialogHeader>

        {/* Underlag reference: what we're matching against, so a currency or
            amount mismatch with a candidate is obvious at a glance. */}
        {(total != null || prominentAmounts.length > 0 || supplier) && (
          <div className="rounded-lg px-3 py-2 text-xs flex items-center gap-x-3 gap-y-1 flex-wrap bg-control shadow-raised">
            <span className="text-muted-foreground shrink-0">{tInbox('match_reference_label')}</span>
            {supplier && <span className="font-medium truncate">{supplier}</span>}
            {total != null && (
              <span className="tabular-nums font-medium shrink-0">
                {formatCurrency(total, receiptCurrency)}
                {receiptSek != null && receiptCurrency !== 'SEK' && (
                  <span className="text-muted-foreground font-normal">
                    {' '}
                    ≈ {formatCurrency(receiptSek, 'SEK')}
                  </span>
                )}
              </span>
            )}
            {total == null && prominentAmounts.length > 0 && (
              <span className="tabular-nums font-medium shrink-0">
                {prominentAmounts.map((a) => formatCurrency(a.amount, receiptCurrency)).join(' · ')}
              </span>
            )}
            {hasInvoiceDate && rawInvoiceDate && (
              <span className="text-muted-foreground tabular-nums shrink-0">
                {formatDate(rawInvoiceDate)}
              </span>
            )}
          </div>
        )}

        {amountMatchUnavailable && (
          <p className="text-xs text-muted-foreground -mt-1">
            {tInbox('match_picker_no_rate', { currency: receiptCurrency })}
          </p>
        )}

        <div className="relative">
          <MagnifyingGlassIcon className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={tInbox('match_picker_search')}
            className="pl-9"
          />
        </div>

        {pickError && (
          <p role="alert" className="px-1 text-[13px] text-destructive">
            {tInbox('match_picker_failed')}: {pickError}
          </p>
        )}

        <div className="flex items-center justify-between px-1 text-xs text-muted-foreground">
          <span>{hasSearchText ? tInbox('match_picker_results') : tInbox('match_picker_suggested')}</span>
          {!loading && <span className="tabular-nums">{tInbox('match_picker_count', { count: filtered.length })}</span>}
        </div>

        <div className="max-h-[55vh] overflow-y-auto -mx-6 px-6 divide-y-hairline">
          {loading ? (
            <LateReveal className="space-y-3 py-3">
              {Array.from({ length: 5 }).map((_, i) => (
                <Skeleton key={i} className="h-12 w-full" />
              ))}
            </LateReveal>
          ) : loadError ? (
            // The list could not load: said in place of the rows, never a toast.
            <LoadError title={tInbox('match_picker_load_failed')} description={loadError} onRetry={retryLoad} />
          ) : filtered.length === 0 ? (
            hasSearchText ? (
              <div className="flex flex-wrap items-center gap-x-3 py-3 text-[13px] text-muted-foreground">
                <span data-ph-mask="">{tInbox('match_picker_no_match', { query: search.trim() })}</span>
                <Button variant="link" onClick={() => setSearch('')}>
                  {tCommon('clear_search')}
                </Button>
              </div>
            ) : notSuggested > 0 ? (
              <p className="py-3 text-[13px] text-muted-foreground">{tInbox('bank_rows_none_alike')}</p>
            ) : (
              <p className="py-3 text-[13px] text-muted-foreground">{tInbox('match_picker_none')}</p>
            )
          ) : (
            filtered.map((c) => {
              // A strong match is the expected case, so it reads as muted
              // text; only the weaker tiers get a chip.
              const tier =
                c.confidence >= STRONG_MATCH_CONFIDENCE
                  ? null
                  : c.confidence >= POSSIBLE_MATCH_CONFIDENCE
                    ? 'warning'
                    : 'outline'
              const tierLabel =
                c.confidence >= STRONG_MATCH_CONFIDENCE
                  ? tInbox('match_picker_strong')
                  : c.confidence >= POSSIBLE_MATCH_CONFIDENCE
                    ? tInbox('match_picker_possible')
                    : tInbox('match_picker_weak')
              const isMatching = matchingId === c.id
              return (
                <button
                  key={c.id}
                  type="button"
                  onClick={() => void handlePick(c.id)}
                  disabled={!!matchingId}
                  className={cn(
                    'w-full text-left flex items-center gap-3 py-3 hover:bg-secondary/35 transition-colors px-2 -mx-2 rounded-sm',
                    matchingId && !isMatching && 'opacity-50',
                  )}
                >
                  <div className="flex-1 min-w-0">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="text-sm font-medium truncate">
                        {c.merchant_name ?? c.description ?? tInbox('match_picker_unknown')}
                      </span>
                      {tier ? (
                        <Badge variant={tier} className="shrink-0 text-xs">
                          {tierLabel}
                        </Badge>
                      ) : (
                        <span className="shrink-0 text-xs text-muted-foreground">{tierLabel}</span>
                      )}
                    </div>
                    <div className="flex items-center gap-2 text-xs text-muted-foreground tabular-nums">
                      <span>{formatDate(c.date)}</span>
                      {c.reasons.length > 0 && (
                        <>
                          <span>·</span>
                          <span className="truncate">{c.reasons.join(' · ')}</span>
                        </>
                      )}
                    </div>
                  </div>
                  <div className="text-right shrink-0">
                    <p className="text-sm font-medium tabular-nums">
                      {formatCurrency(c.amount, c.currency)}
                    </p>
                    {c.amountSek != null && (
                      <p className="text-xs text-muted-foreground tabular-nums">
                        ≈ {formatCurrency(c.amountSek, 'SEK')}
                      </p>
                    )}
                  </div>
                  {isMatching && <SpinnerIcon className="h-4 w-4 animate-spin text-muted-foreground" />}
                </button>
              )
            })
          )}
        </div>
      </DialogContent>
    </Dialog>
  )
}
