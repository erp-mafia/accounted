'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import {
  Dialog,
  DialogConsequence,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { isSaneDateString } from '@/lib/invariants/iso-date'
import { isPaymentDateAhead } from '@/lib/salary/payout-date'
import { agiReportingPeriod, formatAgiPeriodDashed } from '@/lib/salary/agi/reporting-period'
import { formatDate } from '@/lib/utils'

/**
 * The question Godkänn asks when the run's payment date is today or has
 * passed (needsPassedPayoutConfirm): keep the date and approve, or move it
 * to another day, the next banking day proposed. The date is never moved
 * without the person's choice; when the new day falls in another month the
 * dialog says the AGI month moves with it.
 */
export function ApprovePaydayDialog({
  open,
  run,
  today,
  suggestedDate,
  moving,
  onKeep,
  onMove,
  onClose,
}: {
  open: boolean
  /** The run: its payment date is today or earlier. */
  run: { payment_date: string; period_year: number; period_month: number }
  today: string
  /** The proposed new date (suggestedPayoutDate). */
  suggestedDate: string
  /** The move is running: every control waits. */
  moving: boolean
  onKeep: () => void
  onMove: (date: string) => void
  onClose: () => void
}) {
  const t = useTranslations('salary_run')
  const paymentDate = run.payment_date
  // The page mounts the dialog per question, so the field starts at the proposal.
  const [date, setDate] = useState(suggestedDate)

  // Moving to today or another passed day would leave the same question.
  const canMove = isSaneDateString(date) && isPaymentDateAhead(date, today)
  const currentPeriod = formatAgiPeriodDashed(agiReportingPeriod(run))
  const newPeriod = canMove ? formatAgiPeriodDashed(agiReportingPeriod({ ...run, payment_date: date })) : currentPeriod

  return (
    <Dialog open={open} onOpenChange={(next) => { if (!next && !moving) onClose() }}>
      <DialogContent>
        <DialogHeader>
          <DialogTitle>
            {paymentDate === today ? t('approve_payday_title_today') : t('approve_payday_title_passed')}
          </DialogTitle>
          <DialogDescription>
            {paymentDate === today
              ? t('approve_payday_body_today', { date: formatDate(paymentDate) })
              : t('approve_payday_body_passed', { date: formatDate(paymentDate) })}
          </DialogDescription>
        </DialogHeader>
        <div className="space-y-1.5">
          <Label htmlFor="approve-payday-date">{t('approve_payday_new_date')}</Label>
          <Input
            id="approve-payday-date"
            type="date"
            value={date}
            onChange={(e) => setDate(e.target.value)}
            disabled={moving}
            className="w-fit tabular-nums"
          />
          {newPeriod !== currentPeriod ? (
            <p className="text-xs text-muted-foreground">
              {t('approve_payday_agi_month_moves', { from: currentPeriod, to: newPeriod })}
            </p>
          ) : (
            date === suggestedDate && <p className="text-xs text-muted-foreground">{t('approve_payday_suggested_hint')}</p>
          )}
        </div>
        <DialogFooter>
          <DialogConsequence>{t('approve_payday_consequence')}</DialogConsequence>
          <Button variant="ghost" onClick={onClose} disabled={moving}>
            {t('approve_override_cancel')}
          </Button>
          <Button variant="outline" onClick={onKeep} disabled={moving}>
            {t('approve_payday_keep', { date: formatDate(paymentDate) })}
          </Button>
          <Button onClick={() => onMove(date)} disabled={!canMove} loading={moving}>
            {t('approve_payday_move')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
