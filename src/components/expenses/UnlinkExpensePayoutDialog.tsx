'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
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
import { useToast } from '@/components/ui/use-toast'
import { answerOf } from '@/lib/browser/answer'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { formatCurrency } from '@/lib/utils'

/**
 * "Koppla bort" on a linked payout (LinkExpensePayoutDialog): its claims are
 * unpaid again and the verifikat stands. Mounted per opening.
 */
export default function UnlinkExpensePayoutDialog({
  payout,
  onClose,
  onUnlinked,
}: {
  payout: { id: string; claimant_name: string; total_sek: number }
  onClose: () => void
  /** Reads the claims and the payouts on the page again. */
  onUnlinked: () => Promise<void>
}) {
  const t = useTranslations('expense_claims')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const [unlinking, setUnlinking] = useState(false)
  const [failure, setFailure] = useDialogFailure()

  async function unlink() {
    setFailure(null)
    setUnlinking(true)
    const { ok, status, result, lost } = await answerOf(
      fetch(`/api/expense-claims/payouts/${payout.id}/unlink`, { method: 'POST' }),
    )
    if (ok) toast({ title: t('unlinked') })
    else setFailure(lost ? t('unlink_no_answer') : `${t('unlink_failed')}: ${getErrorMessage(result, { statusCode: status, locale })}`)
    // Whatever the answer: lost or refused, it may be gone. The page behind
    // then says so.
    await onUnlinked()
    setUnlinking(false)
    if (ok) onClose()
  }

  return (
    <Dialog open onOpenChange={(open) => !open && !unlinking && onClose()}>
      <DialogContent size="confirm">
        <DialogHeader>
          <DialogTitle>{t('unlink_title')}</DialogTitle>
          {/* data-ph-mask: the person's name is user data. */}
          <DialogDescription data-ph-mask="">
            {t('unlink_help', { name: payout.claimant_name, total: formatCurrency(payout.total_sek) })}
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          {failure && <DialogFailure>{failure}</DialogFailure>}
          <Button type="button" variant="ghost" onClick={onClose} disabled={unlinking}>
            {t('form_cancel')}
          </Button>
          <Button type="button" variant="destructive" onClick={() => void unlink()} loading={unlinking}>
            {t('unlink_action')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
