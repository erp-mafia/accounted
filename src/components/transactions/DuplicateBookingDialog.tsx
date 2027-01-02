'use client'

import { useState } from 'react'
import { useCashAccounts } from '@/lib/reference-data/hooks'
import { useTranslations, useLocale } from 'next-intl'
import { Dialog, DialogContent, DialogFailure, DialogHeader, DialogTitle, useDialogFailure } from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { HelpPopover } from '@/components/ui/help-popover'
import { useToast } from '@/components/ui/use-toast'
import { ExclamationTriangleIcon } from '@/components/icons'
import { formatCurrency, formatDate } from '@/lib/utils'
import { answerOf } from '@/lib/browser/answer'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { resolveAccount } from '@/lib/cash-accounts/resolve-account'
import type { BookedDuplicateCandidate } from '@/lib/transactions/booking-duplicate-detection'
import type { SkattekontoTaxDoubleCandidate } from '@/lib/transactions/skattekonto-tax-double'
import SkattekontoTaxDoubleDialog from './SkattekontoTaxDoubleDialog'

/** The bank transaction being booked, as much as the caller knows about it.
 *  Enables the "Matcha mot verifikatet" action for ledger-only candidates. */
export interface DuplicateMatchTransaction {
  id: string
  cash_account_id?: string | null
  currency?: string | null
}

/** The utlägg, or the ROT/RUT begäran, a payout would mark paid, when a payout is what looks booked. */
export interface DuplicatePayoutClaims {
  kind: 'expense' | 'rot_rut'
  ids: string[]
  /** The claims are paid by the candidate verifikat. Called before the bank row is settled. */
  onLinked: (voucherLabel: string) => void
}

/** How each kind is linked to the verifikat, and what the person reads about it. */
const CLAIMS = {
  expense: {
    link: (ids: string[], journalEntryId: string) => ({
      url: '/api/expense-claims/payouts/link',
      body: { claim_ids: ids, journal_entry_id: journalEntryId },
    }),
    help: 'dialog_duplicate_help_claims',
    ask: 'dialog_duplicate_claims',
    askMatch: 'dialog_duplicate_claims_match',
    askThenRow: 'dialog_duplicate_claims_then_row',
    linkedRow: 'dialog_duplicate_claims_linked_row',
    rowLeft: 'dialog_duplicate_claims_row_left',
    refused: 'dialog_duplicate_claims_refused',
    refusedRow: 'dialog_duplicate_claims_refused_row',
    failed: 'dialog_duplicate_claims_failed',
    noAnswer: 'dialog_duplicate_claims_no_answer',
  },
  // Always asked from a bank row, so the two texts without one are the row's.
  rot_rut: {
    link: (ids: string[], journalEntryId: string) => ({
      url: `/api/rot-rut/payout-requests/${ids[0]}/link-voucher`,
      body: { request_ids: ids, journal_entry_id: journalEntryId },
    }),
    help: 'dialog_duplicate_help_rot_rut',
    ask: 'dialog_duplicate_rot_rut_match',
    askMatch: 'dialog_duplicate_rot_rut_match',
    askThenRow: 'dialog_duplicate_rot_rut_then_row',
    linkedRow: 'dialog_duplicate_rot_rut_linked_row',
    rowLeft: 'dialog_duplicate_rot_rut_row_left',
    refused: 'dialog_duplicate_rot_rut_refused_row',
    refusedRow: 'dialog_duplicate_rot_rut_refused_row',
    failed: 'dialog_duplicate_rot_rut_failed',
    noAnswer: 'dialog_duplicate_rot_rut_no_answer',
  },
} as const

/**
 * Soft warning shown when the booking-time duplicate guard fires
 * (TRANSACTION_BOOK_POSSIBLE_DUPLICATE): another already-booked transaction
 * shares this one's date + amount + bank account. Never a hard block:
 * genuinely repeated same-day payments (e.g. several identical Swish transfers)
 * are legitimate, so the user can review the existing verifikat or book anyway.
 *
 * Shared by the /transactions list (runCategorize) and the manual booking
 * dialog (JournalEntryForm → /api/transactions/[id]/book). The caller owns the
 * retry: "Bokför ändå" must re-issue the request with force=true bound to
 * `candidate.journal_entry_id` via `expected_duplicate_journal_entry_id`: it
 * is present on both candidate kinds (a sibling-transaction candidate and a
 * ledger-only voucher candidate, which has no transaction_id), and the server
 * re-detects it so a stale id can't wave the guard away.
 *
 * Ledger-only candidates (candidate.transaction_id === null: the voucher exists
 * but no bank transaction is linked to it, e.g. a verifikat from an SIE import
 * or an invoice marked paid) get "Matcha mot verifikatet" as the PRIMARY action
 * when the caller supplies `matchTransaction` + `onMatched`: it links the bank
 * line to the existing voucher via /api/reconciliation/bank/link (the same path
 * MatchVoucherDialog uses) instead of double-booking the affärshändelse.
 * "Bokför ändå" stays available but demoted.
 *
 * Sibling-transaction candidates (candidate.transaction_id set: the verifikat
 * is already linked to ANOTHER bank transaction) get the match action too:
 * manualLink (lib/reconciliation/bank-reconciliation.ts) explicitly allows a
 * second transaction on one voucher (split settlements), so hiding the action
 * dead-ended the user in "Bokför ändå". Their body copy asks "vill du matcha i
 * stället?" and, because that shape is very often a duplicate IMPORT of one
 * real movement (where matching would double-count the bank side), they
 * additionally get "Ignorera transaktionen" via /api/transactions/[id]/ignore
 * when the caller supplies `onIgnored`.
 *
 * A payout of utlägg, or Skatteverket's of a ROT/RUT begäran (`claims`), is
 * asked about in two steps. "Koppla till verifikat" first marks the claims
 * paid by the candidate verifikat (CLAIMS says how). The bank row, if there is one, is then
 * matched to it. When the verifikat has a bank row of its own, the person
 * chooses between the two actions above: this row is a copy, or a second leg.
 * A verifikat the claims cannot be linked to still leaves the row's own
 * actions, so booking twice is never the only way on. An older verifikat that
 * has repaid the utlägg (candidate.repaid_debt) is asked about the same way,
 * with a body that does not speak of the same day.
 */
export default function DuplicateBookingDialog({
  candidate,
  processing = false,
  onBookAnyway,
  onCancel,
  matchTransaction,
  onMatched,
  onIgnored,
  claims,
  subject,
}: {
  /** The already-booked sibling, or null to keep the dialog closed. */
  candidate: BookedDuplicateCandidate | null
  processing?: boolean
  onBookAnyway: () => void
  onCancel: () => void
  /** The transaction being booked; required for the match action. */
  matchTransaction?: DuplicateMatchTransaction | null
  /** Called after /api/reconciliation/bank/link succeeds. Mirrors
   *  MatchVoucherDialog's onLinked signature: everything the refresh needs is
   *  passed in, so a mid-request dialog close can't strand the update. The
   *  caller owns the success toast and state refresh (and closes the dialog by
   *  clearing `candidate`). */
  onMatched?: (transactionId: string, journalEntryId: string, voucherLabel: string) => void
  /** Called after POST /api/transactions/[id]/ignore succeeds for a
   *  sibling-transaction candidate (the row is likely a duplicate import).
   *  The caller owns the refresh and closes the dialog by clearing
   *  `candidate`. Omit to hide the ignore action. */
  onIgnored?: (transactionId: string) => void
  /** Set when the booking is a payout of utlägg or of a ROT/RUT begäran. */
  claims?: DuplicatePayoutClaims
  /**
   * What is being booked, in the caller's words, for a caller whose dialog
   * does not open on the row itself (Granskning names the proposal: its
   * approvals run in a queue, so the dialog can arrive a few rows later).
   */
  subject?: string
}) {
  const t = useTranslations('transactions')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const [matching, setMatching] = useState(false)
  const [ignoring, setIgnoring] = useState(false)
  const [linkingClaims, setLinkingClaims] = useState(false)
  const [claimsStep, setClaimsStep] = useState<'ask' | 'linked' | 'refused'>('ask')
  const [claimsFailure, setClaimsFailure] = useDialogFailure(candidate !== null)

  // A sibling-transaction candidate: the twin bank row is already booked, so
  // the target is either a duplicate import (ignore), the second leg of an
  // N:1 settlement (match), or a genuinely separate identical event (book).
  const isSiblingCandidate = candidate !== null && candidate.transaction_id !== null
  // A samlingsverifikat that holds the row's day and still has an unlinked
  // part (issue #101): the row is most likely already in it, so it is linked
  // there (match) or left out (ignore), and booked only if it is not in it.
  const covering = candidate?.covering ?? null

  // Matching links THIS bank line to the existing voucher instead of minting a
  // second verifikat (one affärshändelse, one verifikat). Offered for both
  // candidate kinds: for ledger-only vouchers it is the right default, and for
  // sibling candidates manualLink explicitly permits N:1 links.
  const canMatch = candidate !== null && !!matchTransaction && !!onMatched
  const canIgnore = (isSiblingCandidate || covering !== null) && !!matchTransaction && !!onIgnored

  // Session-cached (lib/reference-data); an empty list resolves to 1930 and
  // the link route re-validates the account either way.
  const { cashAccounts } = useCashAccounts()

  async function handleMatch() {
    if (!candidate || !matchTransaction || !onMatched || matching) return
    setMatching(true)
    try {
      // Link on the exact 19xx account the candidate voucher was booked to
      // when the guard reported it: a legacy transaction without a
      // cash_account_id would otherwise resolve by currency and can pick a
      // different 19xx than the voucher's leg, dead-ending the link. Fall back
      // to resolving from the company's cash accounts, same as
      // MatchVoucherDialog: the link route validates the voucher has a leg on
      // this account and that the transaction belongs to it.
      let account = candidate.account_number ?? '1930'
      if (!candidate.account_number) {
        account = resolveAccount(
          cashAccounts,
          matchTransaction.cash_account_id ?? null,
          matchTransaction.currency ?? 'SEK',
        ).account
      }

      const res = await fetch('/api/reconciliation/bank/link', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          transaction_id: matchTransaction.id,
          journal_entry_id: candidate.journal_entry_id,
          account_number: account,
        }),
      })
      const result = await res.json()
      if (!res.ok || result.error) {
        toast({
          title: t('dialog_duplicate_match_failed'),
          description: getErrorMessage(result, { context: 'transaction', statusCode: res.status, locale }),
          variant: 'destructive',
        })
        return
      }
      onMatched(matchTransaction.id, candidate.journal_entry_id, candidate.voucher_label)
    } catch {
      toast({
        title: t('dialog_duplicate_match_failed'),
        description: getErrorMessage(null, { context: 'transaction', locale }),
        variant: 'destructive',
      })
    } finally {
      setMatching(false)
    }
  }

  async function handleIgnore() {
    if (!candidate || !matchTransaction || !onIgnored || ignoring) return
    setIgnoring(true)
    try {
      const res = await fetch(`/api/transactions/${matchTransaction.id}/ignore`, {
        method: 'POST',
      })
      const result = await res.json().catch(() => null)
      if (!res.ok || result?.error) {
        toast({
          title: t('dialog_duplicate_ignore_failed'),
          description: getErrorMessage(result, { context: 'transaction', statusCode: res.status, locale }),
          variant: 'destructive',
        })
        return
      }
      onIgnored(matchTransaction.id)
    } catch {
      toast({
        title: t('dialog_duplicate_ignore_failed'),
        description: getErrorMessage(null, { context: 'transaction', locale }),
        variant: 'destructive',
      })
    } finally {
      setIgnoring(false)
    }
  }

  // The verifikat has a bank row of its own: whether this one is a copy of it is the person's to say.
  const askAboutRow = isSiblingCandidate && covering === null
  const claimsText = claims && CLAIMS[claims.kind]
  const count = claims?.ids.length ?? 0
  // The claims are answered for, and the bank row is what is left.
  const rowStep = claims !== undefined && claimsStep !== 'ask' && canMatch

  async function handleLinkClaims() {
    if (!candidate || !claims || busy) return
    setClaimsFailure(null)
    setLinkingClaims(true)
    const text = CLAIMS[claims.kind]
    const { url, body } = text.link(claims.ids, candidate.journal_entry_id)
    try {
      const { ok, status, result, lost } = await answerOf(
        fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        }),
      )
      if (!ok) {
        setClaimsFailure(
          lost
            ? t(text.noAnswer, { count })
            : `${t(text.failed, { count })}: ${getErrorMessage(result, { context: 'transaction', statusCode: status, locale })}`,
        )
        // The verifikat cannot pay these claims. Any other failure (no answer, a
        // session, a server error) leaves the same link to try again.
        if (!lost && [400, 404, 409].includes(status)) setClaimsStep('refused')
        return
      }
      setClaimsStep('linked')
      claims.onLinked(candidate.voucher_label)
      if (matchTransaction && !askAboutRow) await handleMatch()
    } finally {
      setLinkingClaims(false)
    }
  }

  const busy = processing || matching || ignoring || linkingClaims

  // Issue #50: the skattekonto already booked this tax. Nothing to match or
  // ignore (the verifikat found has no bank leg): the payment belongs on the
  // skattekonto account, so the dialog says that and offers book anyway.
  const skattekonto = (candidate as Partial<SkattekontoTaxDoubleCandidate> | null)?.skattekonto
  if (candidate && skattekonto) {
    return (
      <SkattekontoTaxDoubleDialog
        candidate={{ ...candidate, skattekonto }}
        processing={busy}
        onBookAnyway={onBookAnyway}
        onCancel={onCancel}
      />
    )
  }

  return (
    <Dialog
      open={candidate !== null}
      onOpenChange={(open) => {
        // Linking claims answers the page behind: it waits for that.
        if (!open && !linkingClaims) onCancel()
      }}
    >
      <DialogContent>
        <DialogHeader>
          {/* The body states one fact; what to do about it sits behind the
              "?" (convention 7). Sibling candidates get the "matcha hellre"
              help: the generic "en annan transaktion eller en befintlig
              verifikation" hedge reads as noise once the twin is known. The
              ignore hint renders only when the action itself does (callers
              without onIgnored, e.g. the manual booking form and the bulk
              dialog, must not have copy pointing at a button that is not
              there). */}
          <div className="flex items-center gap-2">
            <DialogTitle>{t('dialog_duplicate_title')}</DialogTitle>
            {claimsText ? (
              <HelpPopover className="shrink-0">{t(claimsText.help, { count })}</HelpPopover>
            ) : (
              <HelpPopover className="shrink-0">
                {covering
                  ? t('dialog_duplicate_help_covering')
                  : isSiblingCandidate
                    ? t('dialog_duplicate_help_sibling')
                    : t('dialog_duplicate_help')}
                {canIgnore && (
                  <> {covering ? t('dialog_duplicate_ignore_hint_covering') : t('dialog_duplicate_ignore_hint')}</>
                )}
              </HelpPopover>
            )}
          </div>
        </DialogHeader>
        <div className="space-y-4">
          {/* data-ph-mask: a proposal's title carries counterparty and amount. */}
          {subject && (
            <p className="break-words text-sm" data-ph-mask="">
              {subject}
            </p>
          )}
          <p className="text-sm text-muted-foreground">
            {covering
              ? t('dialog_duplicate_body_covering', { unlinked: formatCurrency(covering.unlinked, 'SEK') })
              : candidate?.repaid_debt
                ? t('dialog_duplicate_body_repaid')
                : isSiblingCandidate
                  ? t('dialog_duplicate_body_sibling')
                  : t('dialog_duplicate_body')}
          </p>
          {claimsText && (
            <p className="text-sm">
              {rowStep
                ? claimsStep === 'refused'
                  ? t(claimsText.refusedRow, { count })
                  : askAboutRow
                    ? t(claimsText.linkedRow, { count })
                    : t(claimsText.rowLeft, { count })
                : claimsStep === 'refused'
                  ? t(claimsText.refused, { count })
                  : !matchTransaction
                    ? t(claimsText.ask, { count })
                    : askAboutRow
                      ? t(claimsText.askThenRow, { count })
                      : t(claimsText.askMatch, { count })}
            </p>
          )}
          {candidate && (
            <div className="space-y-1 rounded-lg p-3 bg-control shadow-raised">
              <div className="flex items-center justify-between gap-3 text-sm">
                <span className="font-medium">
                  {candidate.voucher_label
                    ? t('dialog_duplicate_voucher_label', { label: candidate.voucher_label })
                    : t('dialog_duplicate_voucher_generic')}
                </span>
                {/* candidate.amount is ALWAYS SEK or null, never a foreign
                    number (booking-duplicate-detection.ts): the explicit 'SEK'
                    states that contract at the call site. When the sibling is
                    foreign and carries no stored rate, amount is null and the
                    honest figure is the sibling's own amount in its own
                    currency, explicitly labelled. */}
                <span className="tabular-nums">
                  {candidate.amount != null
                    ? formatCurrency(candidate.amount, 'SEK')
                    : candidate.currency && candidate.amount_in_currency != null
                      ? formatCurrency(candidate.amount_in_currency, candidate.currency)
                      : t('dialog_duplicate_amount_unknown')}
                </span>
              </div>
              {/* Verified FX sibling: the kr figure above is the sibling's own
                  booked SEK value; show the foreign original beneath it so the
                  user can recognise their EUR/USD line at a glance. */}
              {candidate.amount != null &&
                candidate.currency &&
                candidate.amount_in_currency != null && (
                  <div className="text-right text-xs text-muted-foreground tabular-nums">
                    {formatCurrency(candidate.amount_in_currency, candidate.currency)}
                  </div>
                )}
              <div className="text-xs text-muted-foreground tabular-nums">
                {formatDate(candidate.entry_date)}
              </div>
              {candidate.description && (
                <div className="truncate text-xs text-muted-foreground">{candidate.description}</div>
              )}
              {/* Rateless foreign sibling: the amounts matched exactly in the
                  shared currency, but no SEK value exists for it, so say that
                  instead of printing an authoritative-looking kr figure.
                  Gated on candidate.currency: the sentence names the currency,
                  and interpolating an empty string renders broken Swedish
                  ("samma belopp i , men..."). A null-currency candidate with a
                  null amount already shows dialog_duplicate_amount_unknown. */}
              {candidate.amount == null && candidate.currency && (
                <div className="flex items-start gap-2 pt-1">
                  <ExclamationTriangleIcon className="h-3.5 w-3.5 text-attn flex-shrink-0 mt-0.5" />
                  <p className="text-xs text-attn leading-snug">
                    {t('dialog_duplicate_sek_unavailable', { currency: candidate.currency })}
                  </p>
                </div>
              )}
              {/* Ledger-only candidate found for a bank line that has no SEK
                  value: the kr figure above is the voucher leg's real amount,
                  but it could not be compared against the transaction, so the
                  match rests on date + account + direction alone. */}
              {candidate.amount != null && !candidate.amount_verified && (
                <div className="flex items-start gap-2 pt-1">
                  <ExclamationTriangleIcon className="h-3.5 w-3.5 text-attn flex-shrink-0 mt-0.5" />
                  <p className="text-xs text-attn leading-snug">
                    {t('dialog_duplicate_amount_unverified')}
                  </p>
                </div>
              )}
            </div>
          )}
          {claimsFailure && <DialogFailure>{claimsFailure}</DialogFailure>}
          <div className="flex flex-col-reverse gap-2 sm:flex-row sm:items-center sm:justify-between">
            {candidate && (
              <Button asChild variant="ghost" className="text-muted-foreground sm:mr-auto">
                <a
                  href={`/bookkeeping/${candidate.journal_entry_id}`}
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  {t('dialog_duplicate_view_voucher')}
                </a>
              </Button>
            )}
            <div className="flex flex-col-reverse gap-2 sm:flex-row sm:justify-end">
              <Button variant="ghost" onClick={onCancel} disabled={busy}>
                {t('dialog_duplicate_cancel')}
              </Button>
              {claims && !rowStep ? (
                <>
                  <Button variant="outline" onClick={onBookAnyway} disabled={busy}>
                    {t('dialog_duplicate_book_anyway')}
                  </Button>
                  {/* No bank row to settle after a refused link: the reason stands above. */}
                  <Button onClick={() => void handleLinkClaims()} disabled={busy || claimsStep !== 'ask'} loading={linkingClaims}>
                    {t('dialog_duplicate_claims_link')}
                  </Button>
                </>
              ) : canMatch ? (
                <>
                  {/* Linked claims are paid: there is no payout left to book. */}
                  {claimsStep !== 'linked' && (
                    <Button variant="outline" onClick={onBookAnyway} disabled={busy}>
                      {t('dialog_duplicate_book_anyway')}
                    </Button>
                  )}
                  {/* Sibling candidates only: when the row is a duplicate
                      import of the already-booked twin, ignoring it is the
                      correct resolution (matching would double-count the bank
                      side, booking would double-count the ledger side). */}
                  {canIgnore && (
                    <Button variant="outline" onClick={handleIgnore} disabled={busy} loading={ignoring}>
                      {t('dialog_duplicate_ignore')}
                    </Button>
                  )}
                  <Button onClick={handleMatch} disabled={busy} loading={matching}>
                    {t('dialog_duplicate_match')}
                  </Button>
                </>
              ) : (
                <Button onClick={onBookAnyway} disabled={busy}>
                  {t('dialog_duplicate_book_anyway')}
                </Button>
              )}
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  )
}
