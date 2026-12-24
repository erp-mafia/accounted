'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import useSWR from 'swr'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogConsequence,
  DialogContent,
  DialogDescription,
  DialogFailure,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  useDialogFailure,
} from '@/components/ui/dialog'
import { LoadError } from '@/components/ui/empty-state'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { useToast } from '@/components/ui/use-toast'
import { answerOf } from '@/lib/browser/answer'
import { getErrorMessage, getResponseErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import type { BookedVoucherOffer } from '@/lib/bookkeeping/booked-voucher-candidates'
import { cn, formatCurrency, formatDate } from '@/lib/utils'

/**
 * "Koppla till verifikat": the invoice is in the books already (an SIE file
 * brought its verifikat, or it was booked by hand), so it is linked to that
 * verifikat in place of Bokför, which would book it a second time. The
 * verifikat offered carry the invoice's whole amount on the ledger's own
 * account; what speaks against the chosen one is said before the click.
 * Mounted per opening.
 */
export function LinkBookedVoucherDialog({
  ledger,
  invoiceId,
  amount,
  currency,
  onOpenChange,
  onLinked,
}: {
  ledger: 'supplier' | 'customer'
  invoiceId: string
  /** The invoice's total, as its own page shows it. */
  amount: number
  currency: string
  onOpenChange: (open: boolean) => void
  /** Reads the invoice on the page again. */
  onLinked: () => Promise<void>
}) {
  const t = useTranslations('link_booked_voucher')
  const tCommon = useTranslations('common')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const url = `/api/${ledger === 'supplier' ? 'supplier-invoices' : 'invoices'}/${invoiceId}/registration-voucher`
  const context = ledger === 'supplier' ? 'supplier_invoice' : 'invoice'
  // Asked anew for every opening: an SIE file imported since the last one may
  // have brought the verifikat, or one that corrects it.
  const [openedAt] = useState(() => Date.now())
  const [chosenId, setChosenId] = useState<string | null>(null)
  const [linking, setLinking] = useState(false)
  const [failure, setFailure] = useDialogFailure()

  const { data: offer, error: loadError, mutate, isValidating } = useSWR<BookedVoucherOffer, Error>(
    [url, openedAt],
    async () => {
      const response = await fetch(url)
      if (!response.ok) throw new Error(await getResponseErrorMessage(response, context, locale))
      return ((await response.json()) as { data: BookedVoucherOffer }).data
    },
    { revalidateOnFocus: false },
  )
  const candidates = offer?.candidates

  // The only one there is, with nothing against it, is chosen from the start.
  // Never in place of one the user chose and a reload no longer offers, and
  // nothing is chosen while the list gives way to an error.
  const failed = loadError && !isValidating ? loadError : undefined
  const only = candidates?.length === 1 && candidates[0].warnings.length === 0 ? candidates[0] : undefined
  const picked = chosenId ? candidates?.find((candidate) => candidate.journal_entry_id === chosenId) : only
  const chosen = failed ? undefined : picked

  async function link() {
    if (!chosen) return
    setFailure(null)
    setLinking(true)
    const { ok, status, result, lost } = await answerOf(
      fetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ journal_entry_id: chosen.journal_entry_id }),
      }),
    )
    if (ok) toast({ title: t('done', { voucher: chosen.label }) })
    else setFailure(lost ? t('no_answer') : `${t('failed')}: ${getErrorMessage(result, { context, statusCode: status, locale })}`)
    // Lost: it may be linked, which the page behind then says.
    if (ok || lost) await onLinked().catch(() => undefined) // the page keeps what it showed; the link has its own answer above
    setLinking(false)
    if (ok) onOpenChange(false)
  }

  return (
    <Dialog open onOpenChange={(open) => (linking ? undefined : onOpenChange(open))}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description')}</DialogDescription>
        </DialogHeader>

        {failed ? (
          <LoadError title={t('load_failed')} description={failed.message} onRetry={() => void mutate()} />
        ) : !candidates ? (
          <LateReveal className="space-y-2" role="status" aria-label={t('loading')}>
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </LateReveal>
        ) : candidates.length === 0 ? (
          <div className="space-y-2 text-sm text-muted-foreground">
            <p>{t(ledger === 'supplier' ? 'empty_supplier' : 'empty_customer', { amount: formatCurrency(amount, currency) })}</p>
            <p>{t('empty_opening_balance')}</p>
          </div>
        ) : (
          <div className="max-h-64 space-y-2 overflow-y-auto p-0.5" role="radiogroup" aria-label={t('title')}>
            {candidates.map((candidate) => {
              const isChosen = candidate === chosen
              return (
                <button
                  key={candidate.journal_entry_id}
                  type="button"
                  role="radio"
                  aria-checked={isChosen}
                  disabled={linking}
                  onClick={() => setChosenId(candidate.journal_entry_id)}
                  className={cn(
                    'block w-full rounded-lg bg-control px-3 py-2 text-left text-sm shadow-raised transition-colors duration-150 hover:bg-secondary/60',
                    isChosen && 'ring-[1.5px] ring-strong',
                  )}
                >
                  <span className="block font-medium">
                    {candidate.label} · {formatDate(candidate.entry_date)}
                  </span>
                  <span className="block truncate text-xs text-muted-foreground">{candidate.description ?? '-'}</span>
                </button>
              )
            })}
          </div>
        )}

        {!failed && offer && offer.more > 0 && (
          <p className="text-xs text-muted-foreground">{t('more', { shown: offer.candidates.length, more: offer.more })}</p>
        )}

        {chosen && (chosen.warnings.length > 0 || ledger === 'supplier') && (
          <div className="space-y-2 break-words text-sm">
            {chosen.warnings.map((warning) => (
              <p key={warning.code} className="text-attn">
                {locale === 'sv' ? warning.message_sv : warning.message_en}
              </p>
            ))}
            {ledger === 'supplier' && <p className="text-muted-foreground">{t('rows_replaced')}</p>}
          </div>
        )}

        <DialogFooter>
          {failure ? <DialogFailure>{failure}</DialogFailure> : chosen && <DialogConsequence>{t('consequence')}</DialogConsequence>}
          <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={linking}>
            {tCommon('cancel')}
          </Button>
          <Button onClick={() => void link()} disabled={!chosen} loading={linking}>
            {t('confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
