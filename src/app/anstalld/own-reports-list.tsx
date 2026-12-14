'use client'

import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'

/** What every report on the employee's page has: absence, worked hours or an expense. */
export interface OwnReport {
  id: string
  /** approving: the employer is approving it right now; shown as waiting. */
  status: 'pending' | 'approving' | 'approved' | 'rejected' | 'withdrawn'
  decision_note: string | null
}

/**
 * The employee's own reports, newest first, each with what it says, the
 * employer's decision and, while it waits, a way to withdraw it. Shared by
 * the absence, worked-hours and expense parts of /anstalld; the caller
 * renders what a report says.
 */
export function OwnReportsList<T extends OwnReport>({
  title,
  empty,
  reports,
  failedText,
  summary,
  statusLabel,
  withdrawingId,
  onWithdraw,
}: {
  title: string
  empty: string
  /** null while loading. */
  reports: T[] | null
  /** Shown in place of the list when it could not be read. */
  failedText?: string | null
  summary: (report: T) => React.ReactNode
  /** The words for a report's status where the list's own do not fit: an expense is also paid out. */
  statusLabel?: (report: T) => string
  withdrawingId: string | null
  onWithdraw: (report: T) => void
}) {
  const t = useTranslations('employee_absence')

  const statusText = (status: OwnReport['status']) => {
    switch (status) {
      case 'approved':
        return t('status_approved')
      case 'rejected':
        return t('status_rejected')
      case 'withdrawn':
        return t('status_withdrawn')
      default:
        return t('status_pending')
    }
  }

  return (
    <section className="mt-8">
      <h2 className="border-b-hairline pb-2 text-xs font-medium text-muted-foreground">{title}</h2>
      {failedText ? (
        <p className="py-3 text-sm text-foreground">{failedText}</p>
      ) : reports === null ? (
        <LateReveal>
          <Skeleton className="mt-3 h-9 w-full" />
        </LateReveal>
      ) : reports.length === 0 ? (
        <p className="py-3 text-sm text-muted-foreground">{empty}</p>
      ) : (
        <ul className="stagger-enter">
          {reports.map((report) => (
            <li key={report.id} className="flex min-h-11 items-center gap-3 border-b-hairline py-2 text-sm">
              <div className="min-w-0 flex-1">
                <p className="truncate">{summary(report)}</p>
                {/* The employer's own words, up to 500 characters: shown whole, on as many lines as they take. */}
                {report.decision_note && (
                  <p className="whitespace-pre-wrap break-words text-xs text-muted-foreground">{report.decision_note}</p>
                )}
              </div>
              <span
                className={cn(
                  'whitespace-nowrap text-muted-foreground',
                  (report.status === 'pending' || report.status === 'approving') && 'text-foreground',
                )}
              >
                {statusLabel ? statusLabel(report) : statusText(report.status)}
              </span>
              {report.status === 'pending' && (
                <Button
                  type="button"
                  variant="ghost"
                  loading={withdrawingId === report.id}
                  onClick={() => onWithdraw(report)}
                >
                  {t('withdraw')}
                </Button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  )
}
