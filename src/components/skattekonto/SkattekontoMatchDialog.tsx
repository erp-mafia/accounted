'use client'

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { HelpPopover } from '@/components/ui/help-popover'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFailure,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  useDialogFailure,
} from '@/components/ui/dialog'
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table'
import { useToast } from '@/components/ui/use-toast'
import { Skeleton, LateReveal } from '@/components/ui/skeleton'
import { LoadError } from '@/components/ui/empty-state'
import { cn, formatCurrency, formatDate, formatRowAmount } from '@/lib/utils'
import { roundOre } from '@/lib/money'
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import type { StoredSkattekontoTransaction } from '@/types/skatteverket'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { skattekontoManualMatchHref } from '@/lib/reconciliation/manual-match-href'
import type { SkattekontoLedgerAccount } from '@/lib/skatteverket/skattekonto-account'

interface MatchCandidate {
  journal_entry_id: string
  voucher_number: number | null
  voucher_series: string | null
  entry_date: string
  description: string
  status: 'draft' | 'posted' | 'reversed'
  matched_amount: number
  matched_side: 'debit' | 'credit'
  /** Other open rows that settle this verifikat together with this one (crm#128). */
  combined_with?: Array<{
    id: string
    transaktionsdatum: string
    transaktionstext: string
    belopp_skatteverket: number
  }>
  combined_total?: number
  /** Rows already linked to the verifikat that this row joins (crm#104). */
  joins_linked_count?: number
}

function candidateKey(c: MatchCandidate): string {
  return [c.journal_entry_id, ...(c.combined_with ?? []).map((o) => o.id)].join(':')
}

const TRANSACTIONS_API = '/api/extensions/ext/skatteverket/skattekonto/transaktioner'

/** A phone has room for the description and the button; the rest goes on a line under the description there. */
const FROM_SM = 'hidden whitespace-nowrap sm:table-cell'

/**
 * Shared dialog for linking a skattekonto_transactions row to an existing
 * journal entry. Used by both /skattekonto and /transactions so we don't
 * have two copies of the same dialog drifting apart.
 *
 * The dialog owns its own data fetch: pass the row + open flag and it
 * handles the rest. On successful match it calls onMatched(), letting the
 * caller refresh its data.
 *
 * Group mode (`rows`, two or more): the rows the user ticked together are
 * matched to ONE verifikat whose 1630 movement their sum settles
 * (findGroupMatchCandidates); linking sends them as one all-or-nothing group.
 */
export function SkattekontoMatchDialog({
  row,
  rows,
  open,
  onClose,
  onMatched,
  skattekontoAccount,
}: {
  row: StoredSkattekontoTransaction | null
  rows?: StoredSkattekontoTransaction[] | null
  open: boolean
  onClose: () => void
  onMatched: () => void
  /** The company's skattekonto account (1630, or 2012), as the server reported it. */
  skattekontoAccount: SkattekontoLedgerAccount
}) {
  const t = useTranslations('tx_skattekonto_match')
  const { toast } = useToast()
  const [candidates, setCandidates] = useState<MatchCandidate[] | null>(null)
  // No verifikat settles the rows exactly, but unlinked verifikat on 1630
  // already hold them (a summarised verifikat): the answer is to link them in
  // Matcha manuellt, never the default "use Bokför" (crm#1043).
  const [covered, setCovered] = useState(false)
  const [loading, setLoading] = useState(false)
  // The candidate search failed: said in the dialog with "Försök igen" (Stil v3 states).
  const [loadError, setLoadError] = useState<string | null>(null)
  const [loadAttempt, setLoadAttempt] = useState(0)
  const [submittingId, setSubmittingId] = useState<string | null>(null)
  // A refused link is said in the footer, the dialog's place for a failure.
  const [failure, setFailure] = useDialogFailure(open)
  const group = rows && rows.length > 1 ? rows : null
  const groupTotal = group
    ? roundOre(group.reduce((s, r) => s + Number(r.belopp_skatteverket), 0))
    : 0
  // Matcha manuellt opens on the year of the latest row picked.
  const latestDate = (group ?? (row ? [row] : [])).map((r) => r.transaktionsdatum).sort().at(-1)
  // How the search works, and what to do when it finds nothing, sits behind
  // the "?" (convention 7): the body states only what was found.
  const help =
    loading || !candidates
      ? null
      : covered && candidates.length === 0
        ? t('covered_help', { count: group ? group.length : 1 })
        : group
          ? t.rich('group_no_candidates_help', { strong: (chunks) => <strong>{chunks}</strong> })
          : t.rich('no_candidates_help', {
              strong: (chunks) => <strong>{chunks}</strong>,
              skattekonto: skattekontoAccount,
            })

  useEffect(() => {
    const request: [string, RequestInit?] | null = group
      ? [
          `${TRANSACTIONS_API}/group-match-candidates`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ transaction_ids: group.map((r) => r.id) }),
          },
        ]
      : row
        ? [`${TRANSACTIONS_API}/${row.id}/match-candidates`]
        : null
    if (!open || !request) {
      setCandidates(null)
      setCovered(false)
      return
    }
    let cancelled = false
    setLoading(true)
    setLoadError(null)
    ;(async () => {
      try {
        const res = await fetch(...request)
        const json = await res.json()
        if (cancelled) return
        if (!res.ok) {
          // Map the parsed body plus the status, never `new Error(json.error)`:
          // the Error constructor stringifies a non-string body field, and the
          // mapper would discard the route's own Swedish reason.
          setLoadError(getUserErrorMessage(json, { statusCode: res.status }))
          return
        }
        setCandidates(json.data.candidates as MatchCandidate[])
        setCovered(Boolean(json.data.ledger_cover))
      } catch (err) {
        if (cancelled) return
        setLoadError(err instanceof Error ? getUserErrorMessage(err) : t('fetch_candidates_failed_title'))
      } finally {
        if (!cancelled) setLoading(false)
      }
    })()
    return () => {
      cancelled = true
    }
  }, [open, row, group, loadAttempt, t])

  async function confirmMatch(candidate: MatchCandidate) {
    const primary = group ? group[0] : row
    if (!primary) return
    // A group links every ticked row; a combined candidate links the
    // companions it names. The server checks the whole group either way.
    const others = group
      ? group.slice(1).map((r) => r.id)
      : (candidate.combined_with ?? []).map((o) => o.id)
    setSubmittingId(candidateKey(candidate))
    setFailure(null)
    try {
      const res = await fetch(`${TRANSACTIONS_API}/${primary.id}/match`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          journal_entry_id: candidate.journal_entry_id,
          ...(others.length > 0 ? { also_transaction_ids: others } : {}),
        }),
      })
      const json = await res.json()
      if (!res.ok) {
        setFailure(`${t('match_failed_title')}: ${getUserErrorMessage(json, { statusCode: res.status })}`)
        return
      }
      toast({
        title: group
          ? t('group_match_success_title', { count: group.length })
          : t('match_success_title'),
      })
      onMatched()
      onClose()
    } catch (err) {
      setFailure(err instanceof Error ? `${t('match_failed_title')}: ${getUserErrorMessage(err)}` : t('match_failed_title'))
    } finally {
      setSubmittingId(null)
    }
  }

  /** Chips mark exceptions: posted is the normal case. */
  const statusChip = (status: MatchCandidate['status']) =>
    status === 'posted' ? null : status === 'draft' ? (
      <Badge variant="outline">{t('status_draft')}</Badge>
    ) : (
      <Badge variant="destructive">{t('status_reversed')}</Badge>
    )

  return (
    <Dialog open={open} onOpenChange={o => !o && onClose()}>
      <DialogContent size="wide">
        <DialogHeader>
          <div className="flex items-center gap-2">
            <DialogTitle>{t('title')}</DialogTitle>
            {help ? <HelpPopover className="shrink-0">{help}</HelpPopover> : null}
          </div>
          {/* data-ph-mask: transaction text and amount are user data */}
          <DialogDescription data-ph-mask="">
            {group
              ? t('group_description', { count: group.length, total: formatCurrency(groupTotal) })
              : row && (
                  <>
                    {formatDate(row.transaktionsdatum)} • {row.transaktionstext} •{' '}
                    <span className="tabular-nums">
                      {formatCurrency(Number(row.belopp_skatteverket))}
                    </span>
                  </>
                )}
          </DialogDescription>
          {group && (
            /* data-ph-mask: event texts and amounts are user data */
            <ul className="max-h-32 space-y-1 overflow-y-auto text-xs text-muted-foreground" data-ph-mask="">
              {group.map((r) => (
                <li key={r.id} className="flex gap-3 tabular-nums">
                  <span>{formatDate(r.transaktionsdatum)}</span>
                  <span className="min-w-0 flex-1 truncate">{r.transaktionstext}</span>
                  <span>{formatCurrency(Number(r.belopp_skatteverket))}</span>
                </li>
              ))}
            </ul>
          )}
        </DialogHeader>

        {loading && (
          <LateReveal aria-label={t('searching')}>
            {[1, 2, 3].map((i) => (
              <div key={i} className="flex h-11 items-center gap-6 border-b-hairline">
                <Skeleton className="h-3.5 w-20" />
                <Skeleton className="h-3.5 w-16" />
                <Skeleton className="h-3.5 w-48" />
              </div>
            ))}
          </LateReveal>
        )}

        {!loading && loadError && (
          <LoadError
            title={t('fetch_candidates_failed_title')}
            description={loadError}
            onRetry={() => setLoadAttempt((n) => n + 1)}
          />
        )}

        {!loading && candidates && candidates.length === 0 && covered && (
          <div className="space-y-2 py-4 text-sm">
            <p>{t('covered_title', { count: group ? group.length : 1, skattekonto: skattekontoAccount })}</p>
            <p>
              <Link href={skattekontoManualMatchHref(latestDate)} className="underline underline-offset-[3px]" onClick={onClose}>
                {t('covered_cta')}
              </Link>
            </p>
          </div>
        )}

        {!loading && candidates && candidates.length === 0 && !covered && (
          <p className="py-4 text-sm">
            {group
              ? t('group_no_candidates_title', { skattekonto: skattekontoAccount })
              : t('no_candidates_title', { skattekonto: skattekontoAccount })}
          </p>
        )}

        {!loading && candidates && candidates.length > 0 && (
          <div className="max-h-[420px] overflow-y-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead className={FROM_SM}>{t('th_date')}</TableHead>
                  <TableHead className={FROM_SM}>{t('th_voucher')}</TableHead>
                  <TableHead>{t('th_description')}</TableHead>
                  <TableHead className={FROM_SM}>{t('th_status')}</TableHead>
                  <TableHead></TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {candidates.map(c => (
                  <TableRow key={candidateKey(c)}>
                    <TableCell className={cn(FROM_SM, 'date-figures')}>{formatDate(c.entry_date)}</TableCell>
                    <TableCell className={cn(FROM_SM, 'tabular-nums')}>
                      {formatVoucher(c)}
                    </TableCell>
                    {/* Takes what the other columns leave, so Koppla never
                        leaves the dialog. "Arbetsgivaravgifter" is wider than
                        that on a small phone: break-words. */}
                    <TableCell className="w-full max-w-0 break-words">
                      <span className="block truncate">{c.description}</span>
                      <span className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground sm:hidden">
                        <span className="date-figures">{formatDate(c.entry_date)}</span>
                        {c.voucher_number !== null && <span className="tabular-nums">{formatVoucher(c)}</span>}
                        {statusChip(c.status)}
                      </span>
                      {c.combined_with && c.combined_with.length > 0 && (
                        /* data-ph-mask: event texts and amounts are user data */
                        <span className="mt-1 block text-xs text-muted-foreground" data-ph-mask="">
                          {t('combined_note', {
                            count: c.combined_with.length,
                            total: formatRowAmount(c.combined_total ?? 0),
                            skattekonto: skattekontoAccount,
                          })}
                          {c.combined_with.map((o) => (
                            <span key={o.id} className="block tabular-nums">
                              {formatDate(o.transaktionsdatum)} {o.transaktionstext}{' '}
                              {formatRowAmount(o.belopp_skatteverket)}
                            </span>
                          ))}
                        </span>
                      )}
                      {!!c.joins_linked_count && (
                        <span className="mt-1 block text-xs text-muted-foreground">
                          {t('joins_linked_note', { count: c.joins_linked_count, skattekonto: skattekontoAccount })}
                        </span>
                      )}
                    </TableCell>
                    <TableCell className={FROM_SM}>
                      {statusChip(c.status) ?? (
                        <span className="text-muted-foreground">{t('status_posted')}</span>
                      )}
                    </TableCell>
                    <TableCell className="text-right">
                      <Button
                        onClick={() => confirmMatch(c)}
                        disabled={submittingId === candidateKey(c)}
                      >
                        {submittingId === candidateKey(c)
                          ? t('linking')
                          : group
                            ? t('link_group', { count: group.length })
                            : c.combined_with?.length
                              ? t('link_group', { count: c.combined_with.length + 1 })
                              : t('link')}
                      </Button>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}

        <DialogFooter>
          {failure && <DialogFailure>{failure}</DialogFailure>}
          <Button variant="ghost" onClick={onClose}>
            {t('cancel')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
