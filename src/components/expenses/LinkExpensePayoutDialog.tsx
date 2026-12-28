'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import useSWR from 'swr'
import { VoucherChoiceList } from '@/components/bookkeeping/VoucherChoiceList'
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
import { formatVoucher } from '@/lib/bookkeeping/voucher-series-resolver'
import { answerOf } from '@/lib/browser/answer'
import { getErrorMessage, getResponseErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import type { ExpensePayoutDebit } from '@/lib/expenses/expense-payout-candidates'
import type { ExpensePayoutLinkOffer } from '@/lib/expenses/expense-payout-link'
import { formatCurrency } from '@/lib/utils'

const URL = '/api/expense-claims/payouts/link'

/**
 * "Koppla till verifikat" on the Utlägg page: the person has been paid back
 * and the repayment is in the books already, so the picked claims are linked
 * to that verifikat in place of Bokför utbetalning, which would book it a
 * second time. The verifikat offered cover the claims
 * (expense_payout_link_candidates). Mounted per opening.
 */
export default function LinkExpensePayoutDialog({
  claimIds,
  claimantName,
  total,
  debits,
  onClose,
  onLinked,
}: {
  claimIds: string[]
  claimantName: string
  total: number
  /** What the verifikat must debit, per account. */
  debits: ExpensePayoutDebit[]
  onClose: () => void
  /** Reads the claims and the payouts on the page again. */
  onLinked: () => Promise<void>
}) {
  const t = useTranslations('expense_claims')
  const tCommon = useTranslations('common')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  // Asked anew for every opening: the verifikat may have been booked since the last one.
  const [openedAt] = useState(() => Date.now())
  const [chosenId, setChosenId] = useState<string | null>(null)
  const [linking, setLinking] = useState(false)
  const [failure, setFailure] = useDialogFailure()

  const { data: offer, error: loadError, mutate, isValidating } = useSWR<ExpensePayoutLinkOffer, Error>(
    [URL, openedAt],
    async () => {
      const response = await fetch(`${URL}?claim_ids=${claimIds.join(',')}`)
      if (!response.ok) throw new Error(await getResponseErrorMessage(response, undefined, locale))
      return ((await response.json()) as { data: ExpensePayoutLinkOffer }).data
    },
    { revalidateOnFocus: false },
  )
  const failed = loadError && !isValidating ? loadError : undefined
  const chosen = failed ? undefined : offer?.candidates.find((candidate) => candidate.journal_entry_id === chosenId)

  async function link() {
    if (!chosen) return
    setFailure(null)
    setLinking(true)
    const { ok, status, result, lost } = await answerOf(
      fetch(URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ claim_ids: claimIds, journal_entry_id: chosen.journal_entry_id }),
      }),
    )
    if (ok) toast({ title: t('link_voucher_done', { count: claimIds.length, voucher: formatVoucher(chosen) }) })
    else setFailure(lost ? t('link_voucher_no_answer') : `${t('link_voucher_failed')}: ${getErrorMessage(result, { statusCode: status, locale })}`)
    // Whatever the answer: lost, they may be linked, and refused, they may be
    // paid already. The page behind then says so.
    await onLinked()
    setLinking(false)
    if (ok) onClose()
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !linking && onClose()}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{t('link_voucher')}</DialogTitle>
          {/* data-ph-mask: the person's name is user data. */}
          <DialogDescription data-ph-mask="">
            {t('link_voucher_help', { name: claimantName, total: formatCurrency(total) })}
          </DialogDescription>
        </DialogHeader>

        {failed ? (
          <LoadError title={t('link_voucher_load_failed')} description={failed.message} onRetry={() => void mutate()} />
        ) : !offer ? (
          <LateReveal className="space-y-2" role="status" aria-label={t('link_voucher_loading')}>
            <Skeleton className="h-12 w-full" />
            <Skeleton className="h-12 w-full" />
          </LateReveal>
        ) : offer.candidates.length === 0 ? (
          <p className="text-sm text-muted-foreground">
            {t('link_voucher_empty', {
              debits: new Intl.ListFormat(locale, { type: 'conjunction' }).format(
                debits.map((debit) => t('link_voucher_debit', { account: debit.account_number, amount: formatCurrency(debit.amount_sek) })),
              ),
            })}
          </p>
        ) : (
          <VoucherChoiceList
            label={t('link_voucher')}
            choices={offer.candidates.map((candidate) => ({ ...candidate, label: formatVoucher(candidate), amount: candidate.debited_sek }))}
            chosenId={chosen?.journal_entry_id}
            disabled={linking}
            onChoose={setChosenId}
          />
        )}

        {!failed && offer && offer.more > 0 && (
          <p className="text-xs text-muted-foreground">{t('link_voucher_more', { shown: offer.candidates.length, more: offer.more, total: formatCurrency(total) })}</p>
        )}

        <DialogFooter>
          {failure ? <DialogFailure>{failure}</DialogFailure> : chosen && <DialogConsequence>{t('link_voucher_consequence')}</DialogConsequence>}
          <Button variant="ghost" onClick={onClose} disabled={linking}>
            {tCommon('cancel')}
          </Button>
          <Button onClick={() => void link()} disabled={!chosen} loading={linking}>
            {t('link_voucher_confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
