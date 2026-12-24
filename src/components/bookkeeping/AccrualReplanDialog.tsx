'use client'

import { useEffect, useMemo, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useToast } from '@/components/ui/use-toast'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { isAccruedBalanceAccount } from '@/lib/bookkeeping/accruals/account-suggestions'
import { accrualRemaining } from '@/lib/bookkeeping/accruals/remaining'
import { VTD_CLASS, VTH_CLASS } from '@/components/ui/dry-table'
import { AccrualReleaseDaySelect, releaseDayOf, releaseDayValue } from './AccrualReleaseDaySelect'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import type {
  AccrualReplanMonth,
  AccrualReplanResult,
  AccrualSchedule,
  AccrualScheduleInstallment,
} from '@/types'

export type ReplannableSchedule = Pick<
  AccrualSchedule,
  | 'id'
  | 'status'
  | 'direction'
  | 'balance_account'
  | 'description'
  | 'period_start'
  | 'period_end'
  | 'release_day'
  | 'total_amount'
> & { installments: Pick<AccrualScheduleInstallment, 'status' | 'amount'>[] }

/**
 * True when "Ändra periodisering" can act on the schedule: active, a
 * deferral (an upplupen kostnad or intäkt books each month end before its
 * invoice) and with a month left that is not yet booked. The server holds the same
 * rules (replanRemainingInstallments); this only decides whether to offer it.
 */
export function canReplanSchedule(schedule: ReplannableSchedule | null | undefined): boolean {
  if (!schedule || schedule.status !== 'active') return false
  if (isAccruedBalanceAccount(schedule.direction, schedule.balance_account)) return false
  return schedule.installments.some((i) => i.status === 'pending')
}

/** The server's answer to one change of the months: the months it would give, or why it was refused. */
interface PreviewAnswer {
  /** The change it answers. */
  request: string
  plan: AccrualReplanResult | null
  error: string | null
}

interface AccrualReplanDialogProps {
  schedule: ReplannableSchedule | null
  onOpenChange: (open: boolean) => void
  /** After a committed re-plan, to reload what the page shows. */
  onReplanned: () => void
}

/**
 * "Ändra periodisering": a new period end and/or the day each month books
 * on, for the months not yet booked, and a new name. Every change of the
 * months is previewed by the server's dry run (PATCH
 * /api/bookkeeping/accruals/{id}, the same rules the commit runs), shown as
 * the months now and after the change, and committed only on confirm. The
 * answer is kept with the change it answers, so only months that were
 * previewed can be confirmed. A new name alone moves no month, so there is
 * nothing to preview. One dialog for the periodiseringar page and the invoice
 * pages.
 */
export function AccrualReplanDialog({ schedule, onOpenChange, onReplanned }: AccrualReplanDialogProps) {
  const t = useTranslations('accruals')
  const locale: ErrorLocale = useLocale().startsWith('sv') ? 'sv' : 'en'
  const { toast } = useToast()
  const [periodEnd, setPeriodEnd] = useState('')
  const [day, setDay] = useState('')
  const [name, setName] = useState('')
  const [answer, setAnswer] = useState<PreviewAnswer | null>(null)

  useEffect(() => {
    if (!schedule) return
    setPeriodEnd(schedule.period_end)
    setDay(releaseDayValue(schedule.release_day))
    setName(schedule.description ?? '')
    setAnswer(null)
  }, [schedule])

  const changed =
    !!schedule && (periodEnd !== schedule.period_end || day !== releaseDayValue(schedule.release_day))
  const newName = name.trim()
  const renamed = !!schedule && newName !== (schedule.description ?? '')
  // The change of the months as the server takes it: none while they are not changed or the date is empty.
  const request =
    schedule && changed && periodEnd
      ? JSON.stringify({
          ...(periodEnd !== schedule.period_end ? { period_end: periodEnd } : {}),
          ...(day !== releaseDayValue(schedule.release_day) ? { release_day: releaseDayOf(day) } : {}),
        })
      : null

  // The dry run answers what the commit would do; debounced so typing a
  // date asks once.
  useEffect(() => {
    if (!schedule || !request) return
    let cancelled = false
    const timer = setTimeout(async () => {
      let plan: AccrualReplanResult | null = null
      let error: string | null = null
      try {
        const res = await fetch(`/api/bookkeeping/accruals/${schedule.id}`, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...JSON.parse(request), dry_run: true }),
        })
        const json = await res.json()
        if (res.ok) plan = json.data as AccrualReplanResult
        else error = getErrorMessage(json, { locale, context: 'journal_entry' })
      } catch (failure) {
        error = getErrorMessage(failure, { locale, context: 'journal_entry' })
      }
      if (!cancelled) setAnswer({ request, plan, error })
    }, 250)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [schedule, request, locale])

  // The last plan stays, dimmed, while the answer to the next change is on its way.
  const current = answer && answer.request === request ? answer : null
  const loading = request !== null && !current
  const preview = request ? (answer?.plan ?? null) : null

  async function handleConfirm() {
    if (!schedule) return
    try {
      const res = await fetch(`/api/bookkeeping/accruals/${schedule.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...JSON.parse(request ?? '{}'), ...(renamed ? { description: newName } : {}) }),
      })
      const json = await res.json()
      if (!res.ok) throw new Error(getErrorMessage(json, { locale, context: 'journal_entry' }))
      const result = json.data as AccrualReplanResult
      const postedNow = result.posted_now ?? 0
      toast({
        title: t('replan_success_title'),
        description: changed
          ? [
              t('replan_success_description', { months: result.after.length }),
              postedNow > 0 ? t('replan_success_posted', { posted: postedNow }) : null,
            ]
              .filter(Boolean)
              .join(' ')
          : undefined,
      })
      onReplanned()
    } catch (error) {
      // Not swallowed: the confirm stays open and says it in its footer.
      return `${t('replan_failed_title')}: ${getErrorMessage(error, { locale, context: 'journal_entry' })}`
    }
  }

  const rows = useMemo(() => {
    if (!preview) return []
    const now = new Map(preview.before.map((m) => [m.period_month, m]))
    const after = new Map(preview.after.map((m) => [m.period_month, m]))
    return [...new Set([...now.keys(), ...after.keys()])]
      .sort()
      .map((month) => ({ month, now: now.get(month), after: after.get(month) }))
  }, [preview])

  const cell = (m: AccrualReplanMonth | undefined) =>
    m ? (
      <span className="tabular-nums">
        {formatCurrency(m.amount)}
        <span className="ml-2 text-xs text-muted-foreground">{formatDate(m.booking_date)}</span>
      </span>
    ) : (
      <span className="text-muted-foreground">-</span>
    )

  // What is left is known before any change: the schedule's own months say it
  // until the server's dry run answers. Without a schedule there is no amount
  // to say, so the closing dialog never falls back to one.
  const whatIsLeft = schedule
    ? t('replan_description', {
        remaining: formatCurrency(preview?.remaining_amount ?? accrualRemaining(schedule)),
      })
    : undefined

  return (
    <ConfirmDialog
      open={schedule !== null}
      onOpenChange={onOpenChange}
      title={t('replan_title')}
      description={schedule?.description ? `${schedule.description}. ${whatIsLeft}` : whatIsLeft}
      confirmLabel={t('replan_confirm')}
      confirmDisabled={(changed ? !current?.plan : !renamed) || (renamed && !newName)}
      onConfirm={handleConfirm}
    >
      {schedule && (
        <div className="space-y-4">
          <div className="space-y-1.5">
            <Label htmlFor="accrual-replan-name" className="text-xs">
              {t('manual_description_label')}
            </Label>
            <Input
              id="accrual-replan-name"
              className="h-9"
              maxLength={500}
              value={name}
              onChange={(e) => setName(e.target.value)}
            />
            {renamed && !newName && <p className="text-xs text-muted-foreground">{t('replan_name_missing')}</p>}
          </div>
          <div className="grid grid-cols-2 gap-3">
            <div className="space-y-1.5">
              <Label htmlFor="accrual-replan-end" className="text-xs">
                {t('end_label')}
              </Label>
              <Input
                id="accrual-replan-end"
                type="date"
                className="h-9"
                value={periodEnd}
                min={schedule.period_start}
                onChange={(e) => setPeriodEnd(e.target.value)}
              />
            </div>
            <div className="space-y-1.5">
              <Label className="text-xs">{t('replan_day_label')}</Label>
              <AccrualReleaseDaySelect className="h-9" value={day} onChange={setDay} />
            </div>
          </div>

          {!request ? (
            <p className="text-xs text-muted-foreground">{t(!changed && renamed && newName ? 'replan_renamed' : 'replan_unchanged')}</p>
          ) : current?.error ? (
            <p className="text-xs text-destructive">{current.error}</p>
          ) : loading && !preview ? (
            <LateReveal className="space-y-2" role="status" aria-label={t('replan_loading')}>
              <Skeleton className="h-9 w-full" />
              <Skeleton className="h-9 w-full" />
              <Skeleton className="h-9 w-full" />
            </LateReveal>
          ) : preview ? (
            <div className={cn('max-h-64 overflow-y-auto', loading && 'opacity-60')}>
              <table className="w-full text-sm">
                <thead>
                  <tr>
                    <th className={VTH_CLASS}>{t('replan_col_month')}</th>
                    <th className={cn(VTH_CLASS, 'text-right')}>{t('replan_col_now')}</th>
                    <th className={cn(VTH_CLASS, 'pr-0 text-right')}>{t('replan_col_after')}</th>
                  </tr>
                </thead>
                <tbody>
                  {rows.map((row) => (
                    <tr key={row.month}>
                      <td className={cn(VTD_CLASS, 'tabular-nums')}>{row.month.slice(0, 7)}</td>
                      <td className={cn(VTD_CLASS, 'text-right')}>{cell(row.now)}</td>
                      <td className={cn(VTD_CLASS, 'pr-0 text-right')}>{cell(row.after)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ) : null}
        </div>
      )}
    </ConfirmDialog>
  )
}
