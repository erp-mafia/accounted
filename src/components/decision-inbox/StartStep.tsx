'use client'

import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import useSWR from 'swr'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogConsequence,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { PageHeader } from '@/components/ui/page-header'
import { TableSkeleton } from '@/components/ui/table-skeleton'
import { ToastAction } from '@/components/ui/toast'
import { useToast } from '@/components/ui/use-toast'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { useFormat } from '@/lib/hooks/use-format'
import { booksStartDateIssue, defaultBooksStart, type StartStep } from '@/lib/transactions/books-start-date'
import { saveUiState } from '@/lib/ui-state/client'
import { trackInkorg } from './track'

/** The SIE import: the books from the previous system. Its rows from before the books' end are the previous-system rule's. */
const IMPORT_HREF = '/import?mode=sie'

const BOOKS_START_PATH = '/api/transactions/books-start'

/**
 * The step's read, by company: the inbox starts it beside its own reads
 * (DecisionInbox), so the step is known when the list is and the list does
 * not wait a second round trip behind it.
 */
export function booksStartStepKey(companyId: string | null, canWrite: boolean): readonly [string, string] | null {
  return canWrite && companyId ? ['inkorg:books-start-step', companyId] : null
}

export async function readBooksStartStep(): Promise<StartStep> {
  const response = await fetch(BOOKS_START_PATH)
  if (!response.ok) throw new Error(`start step read failed: ${response.status}`)
  return ((await response.json()) as { data: StartStep }).data
}

interface StartStepOrListProps {
  /** The page's help, beside the title the step's header carries. */
  help: ReactNode
  /** Rows were set aside: the page reads its rows again. */
  onRowsSetAside: () => void
  /** Opens Transaktioner, Ignorerade, where each row can be restored. */
  onShowIgnored: () => void
  /** The list, shown when the step is not. */
  children: ReactNode
}

/**
 * The Inkorg's start step (lib/transactions/books-start-rows.ts): a company
 * that has connected its bank and booked nothing here is asked where its
 * books here begin, in place of a list of months of bank history. Three
 * answers: the books from the previous system (the SIE import, the main
 * button), a day from which everything is booked here (a confirm dialog;
 * the rows before it are set aside under Ignorerade), or all of it here. Any
 * answer but the import is stored for this person and company, and the list
 * shows as before.
 *
 * Renders the step with its header in place of the list, a skeleton while
 * the answer is read, or the list: not asked, answered, a viewer, or a read
 * that failed (the list then shows as it would without the step).
 */
export function StartStepOrList({ children, ...options }: StartStepOrListProps) {
  return useBooksStartStep(options) ?? <>{children}</>
}

function useBooksStartStep({ help, onRowsSetAside, onShowIgnored }: Omit<StartStepOrListProps, 'children'>): ReactNode | null {
  const t = useTranslations('books_start_step')
  const tInbox = useTranslations('decision_inbox')
  const tCommon = useTranslations('common')
  const locale = useLocale() as ErrorLocale
  const { formatDateLong } = useFormat()
  const { toast } = useToast()
  const { canWrite } = useCanWrite()
  const companyId = useCompanyOptional()?.company?.id ?? null

  const { data: step, error, mutate } = useSWR(booksStartStepKey(companyId, canWrite), readBooksStartStep)
  // The companies answered here: the step leaves at once, whatever the save does.
  const [answered, setAnswered] = useState<ReadonlySet<string>>(() => new Set())
  const [confirming, setConfirming] = useState(false)
  const [startDate, setStartDate] = useState(() => defaultBooksStart(todayIsoStockholm()))
  // The date the dialog's sentences name: the field's, or while it holds no date, the last one it held.
  const [namedDate, setNamedDate] = useState(startDate)
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<string | null>(null)
  const inFlight = useRef(false)

  // A lost save only means the step is asked again on the next visit.
  const answer = useCallback(() => {
    if (!companyId) return
    setAnswered((previous) => new Set([...previous, companyId]))
    void saveUiState({ inkorg_start_answered: { [companyId]: new Date().toISOString() } })
      .then(() => mutate(), () => undefined)
  }, [companyId, mutate])

  const today = todayIsoStockholm()
  const issue = booksStartDateIssue(startDate, today)

  const start = useCallback(async () => {
    if (inFlight.current || booksStartDateIssue(startDate, todayIsoStockholm()) !== null) return
    inFlight.current = true
    setSaving(true)
    setFailure(null)
    try {
      const response = await fetch(BOOKS_START_PATH, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ start_date: startDate }),
      })
      const body = (await response.json().catch(() => null)) as { data?: { transaction_ids?: string[] } } | null
      if (!response.ok) {
        setFailure(getErrorMessage(body, { locale, statusCode: response.status, fallback: t('failed') }))
        // The company has books here by now: the step is read again, and leaves.
        if (response.status === 409) void mutate()
        return
      }
      const count = body?.data?.transaction_ids?.length ?? 0
      trackInkorg('inkorg_start_answered', { answer: 'date', rows_set_aside: count })
      setConfirming(false)
      answer()
      onRowsSetAside()
      toast({
        title: t('done_title', { count, date: formatDateLong(startDate) }),
        ...(count > 0
          ? {
              action: (
                <ToastAction altText={t('show_ignored_alt')} onClick={onShowIgnored}>
                  {t('show_ignored')}
                </ToastAction>
              ),
            }
          : {}),
      })
    } catch {
      setFailure(t('failed'))
    } finally {
      inFlight.current = false
      setSaving(false)
    }
  }, [startDate, locale, t, answer, mutate, onRowsSetAside, onShowIgnored, toast, formatDateLong])

  const visible = Boolean(canWrite && companyId && !error && !answered.has(companyId) && step?.show && step.first_date && step.last_date)
  // Once per page load, when the step takes the list's place.
  const shownTracked = useRef(false)
  useEffect(() => {
    if (!visible || shownTracked.current || !step) return
    shownTracked.current = true
    trackInkorg('inkorg_start_shown', { rows: step.count })
  }, [visible, step])

  if (!canWrite || !companyId || error || answered.has(companyId)) return null
  const header = <PageHeader title={tInbox('title')} help={help} />
  if (!step) {
    return (
      <>
        {header}
        <TableSkeleton rows={6} />
      </>
    )
  }
  if (!step.show || !step.first_date || !step.last_date) return null

  const dateLabel = formatDateLong(namedDate)
  return (
    <>
      {header}
      <EmptyState
        title={t('title')}
        description={t('line', { count: step.count, first: formatDateLong(step.first_date), last: formatDateLong(step.last_date) })}
        actionLabel={t('import')}
        actionHref={IMPORT_HREF}
        secondaryActionLabel={t('from_date')}
        onSecondaryAction={() => {
          setFailure(null)
          setConfirming(true)
        }}
      >
        <Button
          variant="link"
          onClick={() => {
            trackInkorg('inkorg_start_answered', { answer: 'all_here' })
            answer()
          }}
        >
          {t('all_here')}
        </Button>
      </EmptyState>
      <Dialog
        open={confirming}
        onOpenChange={(open) => {
          if (saving) return
          if (!open) setConfirming(false)
        }}
      >
        <DialogContent size="confirm">
          <DialogHeader>
            <DialogTitle>{t('confirm_title', { date: dateLabel })}</DialogTitle>
            <DialogDescription>{t('confirm_body', { date: dateLabel })}</DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="books-start-date">{t('date_label')}</Label>
            <Input
              id="books-start-date"
              type="date"
              value={startDate}
              max={today}
              onChange={(event) => {
                const next = event.target.value
                setStartDate(next)
                if (booksStartDateIssue(next, today) !== 'invalid') setNamedDate(next)
                setFailure(null)
              }}
              aria-invalid={issue === 'after_today' || undefined}
              className="tabular-nums"
            />
            {issue === 'after_today' && <p className="text-xs text-destructive">{t('date_after_today')}</p>}
          </div>
          <DialogFooter>
            <DialogConsequence role={failure ? 'alert' : undefined} className={failure ? 'text-destructive' : undefined}>
              {failure ?? t('consequence')}
            </DialogConsequence>
            <Button variant="ghost" onClick={() => setConfirming(false)} disabled={saving}>
              {tCommon('cancel')}
            </Button>
            <Button onClick={() => void start()} loading={saving} disabled={issue !== null}>
              {t('confirm_cta', { date: dateLabel })}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
