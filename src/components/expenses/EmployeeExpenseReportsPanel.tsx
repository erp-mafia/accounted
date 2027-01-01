'use client'

/**
 * Utlägg att godkänna: expenses employees, or an association's members who
 * are not employed, reported through their own login
 * (lib/expenses/employee-expense-reports.ts), each with its
 * receipt, waiting for the employer. Approve opens the expense form
 * (RegisterExpenseDialog) with what the employee stated, locked to that
 * employee and that receipt; confirming it registers the expense claim and
 * posts its verifikat as for a claim typed here. A report the system can
 * propose the whole booking for (lib/expenses/employee-report-proposal.ts)
 * shows the proposal on its row, and Approve registers exactly that with one
 * press; "Ändra" opens the form with it. Reject keeps the report with the
 * decision and an optional note the employee sees; asked there too is
 * whether the company's own card paid, which is no expense either: the
 * receipt then goes to Underlag, to meet the card purchase. A report the
 * reader made through an employee login of their own shows no buttons:
 * someone else decides it. After a refused approve or reject the list is
 * read again, since a refusal most often means the report was decided or
 * withdrawn meanwhile.
 *
 * Renders nothing until something waits, or a line with a retry when the
 * list could not be read.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { outcomeToast, type AnswerWarning } from '@/components/common/outcome-toast'
import { DetailSection } from '@/components/ui/detail-section'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { HelpPopover } from '@/components/ui/help-popover'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { QUIET_LINK_CLASS, TD_CLASS, TH_CLASS } from '@/components/ui/dry-table'
import RegisterExpenseDialog from '@/components/extensions/general/RegisterExpenseDialog'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { Badge } from '@/components/ui/badge'
import { cn, formatDate, formatRowAmount } from '@/lib/utils'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { useToast } from '@/components/ui/use-toast'
import type { ReceiptReadingKept } from '@/lib/expenses/employee-expense-reports'

interface PendingReport {
  id: string
  /** Null for an association's member who is not employed. */
  employee_id: string | null
  employee_name: string
  /** As read off the receipt; null when it was not read, or gave none. */
  expense_date: string | null
  amount_sek: number | null
  /** The amount the employee said the receipt is for, when the reading got it wrong. */
  stated_amount_sek: number | null
  /** What the expense was for, when the employee has said it. */
  description: string | null
  document_id: string | null
  /** What the system read off the receipt: the approval form opens with it. */
  reading: ReceiptReadingKept | null
  /** Made by the reader through an employee login of their own: someone else decides it. */
  own: boolean
  /** The whole booking, when the system can propose it: one press registers exactly this. */
  proposal?: {
    description: string
    expense_date: string
    amount: number
    vat_amount: number
    expense_account: string
    expense_account_name: string | null
    liability_account: string
    /** The person is owed on an account of their own: said on the row. */
    liability_is_own: boolean
  } | null
}

export function EmployeeExpenseReportsPanel({
  canWrite,
  onDecided,
  claimsChanged = 0,
  className,
}: {
  canWrite: boolean
  /** After a decision, so the host can reload the claims an approval registered. */
  onDecided?: () => void
  /** Counted up by the host when it registers or removes a claim: a proposal names the account of the person's latest one. */
  claimsChanged?: number
  className?: string
}) {
  const t = useTranslations('employee_expenses')
  const locale = useLocale() as ErrorLocale
  const [reports, setReports] = useState<PendingReport[]>([])
  const [loadFailed, setLoadFailed] = useState(false)
  const [loading, setLoading] = useState(false)
  const [approving, setApproving] = useState<PendingReport | null>(null)
  const [rejecting, setRejecting] = useState<PendingReport | null>(null)
  const [rejectNote, setRejectNote] = useState('')
  const [rejectBusy, setRejectBusy] = useState<'reject' | 'company_card' | null>(null)
  const [rejectError, setRejectError] = useState<string | null>(null)
  // One press on a proposed booking: which row is on its way, and what the server said of the last one refused.
  const [approvingNow, setApprovingNow] = useState<string | null>(null)
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  const { toast } = useToast()
  // Only the newest load's answer is shown: an older one arriving late never
  // overwrites it.
  const loadSeq = useRef(0)

  const load = useCallback(async () => {
    const seq = ++loadSeq.current
    setLoading(true)
    try {
      const res = await fetch('/api/expense-claims/employee-reports')
      if (!res.ok) throw new Error(String(res.status))
      const body = (await res.json()) as { data: PendingReport[] }
      if (seq !== loadSeq.current) return
      setReports(body.data ?? [])
      setLoadFailed(false)
    } catch {
      if (seq !== loadSeq.current) return
      // Said, with a retry: a hidden panel would read as nothing waiting.
      setLoadFailed(true)
      // The rows stay, but a proposal that could not be read anew is never booked with one press: the form opens.
      setReports((rows) => rows.map((r) => ({ ...r, proposal: null })))
    } finally {
      if (seq === loadSeq.current) setLoading(false)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load, claimsChanged])

  const approvingItem = useMemo(
    () => (approving ? { id: approving.id, document_id: approving.document_id, extracted_data: approving.reading ?? null } : null),
    [approving],
  )

  /** Approve with one press: the proposal the row shows, sent as the decision. A report without one opens the form. */
  const approveNow = async (report: PendingReport) => {
    const proposal = report.proposal
    if (!proposal) return setApproving(report)
    setApprovingNow(report.id)
    clearRowFailure()
    const lastRead = loadSeq.current
    try {
      const res = await fetch(`/api/expense-claims/employee-reports/${report.id}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          decision: 'approve',
          description: proposal.description,
          expense_date: proposal.expense_date,
          amount: proposal.amount,
          vat_amount: proposal.vat_amount,
          expense_account: proposal.expense_account,
          liability_account: proposal.liability_account,
          // Not seen in the form: a booking review rule stops it, and the form is then where it is approved.
          review_shown: false,
        }),
      })
      const body = (await res.json().catch(() => null)) as { data?: { verifikat_missing?: boolean; others_figures?: boolean }; warnings?: AnswerWarning[] } | null
      if (!res.ok) {
        failRow(report.id, `${t('approve_failed_title')}: ${getErrorMessage(body, { context: 'journal_entry', statusCode: res.status, locale })}`)
        // Refused: the report may have been decided or withdrawn meanwhile, which the list then shows.
        void load()
        return
      }
      if (body?.data?.verifikat_missing) {
        // Approved with a claim that was used before it was booked: said, never as an ordinary success.
        toast({ title: t('approve_done_unbooked_title'), description: t('approve_done_unbooked_body'), variant: 'destructive' })
      } else if (body?.data?.others_figures) {
        // A colleague had registered the expense already: approved now, with their figures.
        toast({ title: t('approve_done_others_title'), description: t('approve_done_others_body') })
      } else {
        toast(outcomeToast({
          title: t('approve_done_title'),
          description: t('requests_approved_now', {
            name: report.employee_name,
            amount: formatRowAmount(proposal.amount),
            account: proposal.expense_account,
          }),
        }, body?.warnings, locale))
      }
      setReports((rows) => rows.filter((r) => r.id !== report.id))
      // Read while this was on its way: the list may be from before the approval, so it is read once more.
      if (loadSeq.current !== lastRead) void load()
      onDecided?.()
    } catch (error) {
      // No answer at all: said on the row, where the press was.
      failRow(report.id, `${t('approve_failed_title')}: ${getErrorMessage(error, { locale })}`)
    } finally {
      setApprovingNow(null)
    }
  }

  const startReject = (report: PendingReport) => {
    setRejectNote('')
    setRejectError(null)
    setRejecting(report)
  }

  /** Closed after something was said in the dialog: the report may be decided by now, which the list then shows. */
  const closeReject = () => {
    setRejecting(null)
    if (rejectError) void load()
  }

  /** Both ways a report becomes no expense: rejected, or paid with the company's own card. */
  const decline = async (decision: 'reject' | 'company_card') => {
    if (!rejecting) return
    setRejectBusy(decision)
    setRejectError(null)
    try {
      const res = await fetch(`/api/expense-claims/employee-reports/${rejecting.id}/decision`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ decision, note: rejectNote.trim() === '' ? null : rejectNote }),
      })
      const body = (await res.json().catch(() => null)) as { data?: { underlag?: 'filed' | 'already_there' | 'not_filed' } } | null
      if (!res.ok) {
        setRejectError(getErrorMessage(body, { statusCode: res.status, locale }))
        // Refused: the report may have been decided or withdrawn meanwhile, which the list then shows.
        void load()
        return
      }
      if (decision === 'company_card') {
        const filed = body?.data?.underlag
        if (filed !== 'filed' && filed !== 'already_there') {
          // Decided, but the receipt is not in Underlag: the dialog stays, and the same press files it again.
          // The list is read again when it closes (a last report gone from the list would take the dialog with it).
          setRejectError(t('company_card_not_filed'))
          return
        }
        // Where the receipt is now: the purchase still has to be booked from there.
        toast({
          title: t('company_card_done_title'),
          description: t(filed === 'filed' ? 'company_card_done_filed' : 'company_card_done_there'),
        })
      }
      setReports((rows) => rows.filter((r) => r.id !== rejecting.id))
      setRejecting(null)
      onDecided?.()
    } catch (error) {
      // No answer at all: said where the action is.
      setRejectError(getErrorMessage(error, { locale }))
    } finally {
      setRejectBusy(null)
    }
  }

  if (reports.length === 0) {
    if (!loadFailed) return null
    return (
      <div className={cn('flex flex-wrap items-center gap-2 text-sm', className)} role="alert">
        <span>{t('requests_load_failed')}</span>
        <Button type="button" variant="row" loading={loading} disabled={loading} onClick={() => void load()}>
          {t('requests_retry')}
        </Button>
      </div>
    )
  }

  return (
    <DetailSection
      className={className}
      kicker={t('requests_title', { count: reports.length })}
      help={<HelpPopover>{t('requests_help')}</HelpPopover>}
    >
      <div className="-mx-2 overflow-x-auto">
        <table className="w-full border-collapse text-sm">
          <thead>
            <tr>
              <th className={TH_CLASS}>{t('requests_th_employee')}</th>
              <th className={TH_CLASS}>{t('requests_th_date')}</th>
              <th className={cn(TH_CLASS, 'w-full')}>{t('requests_th_description')}</th>
              <th className={TH_CLASS} aria-label={t('requests_open_receipt')} />
              <th className={cn(TH_CLASS, 'text-right')}>{t('requests_th_amount')}</th>
              {canWrite && <th className={TH_CLASS} aria-label={t('requests_th_actions')} />}
            </tr>
          </thead>
          <tbody className="stagger-enter">
            {reports.map((report) => (
              <tr key={report.id} className="group transition-colors duration-150 hover:bg-secondary/35">
                <td className={cn(TD_CLASS, 'whitespace-nowrap')} data-ph-mask="">
                  {report.employee_name}
                </td>
                <td className={cn(TD_CLASS, 'whitespace-nowrap date-figures')}>
                  {report.expense_date ? formatDate(report.expense_date) : null}
                </td>
                <td className={cn(TD_CLASS, 'max-w-0 w-full')} data-ph-mask="">
                  <div className="truncate">
                    {/* What the employee said it was for; else the seller on the receipt; else nothing is known yet. */}
                    {report.description ?? report.reading?.supplier?.name ?? (
                      <span className="text-muted-foreground">{t('requests_no_description')}</span>
                    )}
                  </div>
                  {/* The whole booking one press registers: shown before the press, never booked unseen. */}
                  {report.proposal && !report.own && (
                    // Never cut short: it is what the press books.
                    <div className="text-xs text-muted-foreground">
                      {t(report.proposal.liability_is_own ? 'requests_proposal_own_liability' : 'requests_proposal', {
                        liability: report.proposal.liability_account,
                        account: report.proposal.expense_account,
                        name: report.proposal.expense_account_name ?? '',
                        vat: formatRowAmount(report.proposal.vat_amount),
                      })}
                    </div>
                  )}
                  <RowFailure>{failureFor(report.id)}</RowFailure>
                </td>
                <td className={cn(TD_CLASS, 'whitespace-nowrap')}>
                  {report.document_id && (
                    <a
                      href={`/api/documents/${report.document_id}/inline?original=1`}
                      target="_blank"
                      rel="noreferrer"
                      className={QUIET_LINK_CLASS}
                    >
                      {t('requests_open_receipt')}
                    </a>
                  )}
                </td>
                <td className={cn(TD_CLASS, 'whitespace-nowrap text-right tabular-nums')}>
                  {/* The employee's own figure beside the one that was read: an exception the approver checks against the receipt. */}
                  {report.stated_amount_sek !== null && (
                    <Badge variant="warning" className="mr-2">
                      {t('requests_amount_stated', { amount: formatRowAmount(report.stated_amount_sek) })}
                    </Badge>
                  )}
                  {report.amount_sek !== null ? (
                    formatRowAmount(report.amount_sek)
                  ) : (
                    // Not read off the receipt: the approver states it.
                    <span className="text-xs text-muted-foreground">{t('requests_amount_unread')}</span>
                  )}
                </td>
                {canWrite && report.own && (
                  <td className={cn(TD_CLASS, 'whitespace-nowrap text-right text-xs text-muted-foreground')}>
                    {t('requests_own')}
                  </td>
                )}
                {canWrite && !report.own && (
                  <td className={cn(TD_CLASS, 'whitespace-nowrap text-right')}>
                    <span className="inline-flex gap-1">
                      <Button type="button" variant="row" disabled={approvingNow !== null} onClick={() => startReject(report)}>
                        {t('requests_reject')}
                      </Button>
                      {report.proposal && (
                        <Button type="button" variant="row" disabled={approvingNow !== null} onClick={() => setApproving(report)}>
                          {t('requests_change')}
                        </Button>
                      )}
                      <Button
                        type="button"
                        variant="row-primary"
                        loading={approvingNow === report.id}
                        // While the list is read anew, what the row shows may no longer be what is right to book.
                        disabled={approvingNow !== null || loading}
                        onClick={() => void approveNow(report)}
                      >
                        {t('requests_approve')}
                      </Button>
                    </span>
                  </td>
                )}
              </tr>
            ))}
          </tbody>
        </table>
      </div>

      {approving && approvingItem && (
        <RegisterExpenseDialog
          open
          onOpenChange={(open) => {
            if (!open) setApproving(null)
          }}
          item={approvingItem}
          payer={approving.employee_id === null ? 'owner' : 'employee'}
          employeeReport={approving}
          onRefused={() => void load()}
          onSuccess={() => {
            setReports((rows) => rows.filter((r) => r.id !== approving.id))
            // Another account may have been picked in the form: the person's other reports follow it.
            void load()
            onDecided?.()
          }}
        />
      )}

      <Dialog open={rejecting !== null} onOpenChange={(open) => !open && rejectBusy === null && closeReject()}>
        <DialogContent size="confirm">
          <DialogHeader>
            <DialogTitle>{t('requests_reject_title')}</DialogTitle>
            <DialogDescription>{t('requests_reject_body')}</DialogDescription>
          </DialogHeader>
          <div className="space-y-1.5">
            <Label htmlFor="expense-reject-note">{t('requests_reject_note')}</Label>
            <Textarea
              id="expense-reject-note"
              value={rejectNote}
              maxLength={500}
              rows={2}
              onChange={(e) => setRejectNote(e.target.value)}
              disabled={rejectBusy !== null}
            />
            {rejectError && (
              <p role="alert" className="text-sm text-foreground">
                {rejectError}
              </p>
            )}
          </div>
          {/* The common reason it is no expense: said with its own button, so it is never a debt and the receipt is kept in use. */}
          {rejecting?.document_id && (
            <div className="space-y-2 border-t-hairline pt-3">
              <p className="text-sm text-muted-foreground">{t('company_card_question')}</p>
              <Button
                type="button"
                variant="outline"
                loading={rejectBusy === 'company_card'}
                disabled={rejectBusy !== null}
                onClick={() => void decline('company_card')}
              >
                {t('company_card_action')}
              </Button>
            </div>
          )}
          <DialogFooter>
            <Button type="button" variant="ghost" onClick={closeReject} disabled={rejectBusy !== null}>
              {t('requests_cancel')}
            </Button>
            <Button
              type="button"
              variant="destructive"
              loading={rejectBusy === 'reject'}
              disabled={rejectBusy !== null}
              onClick={() => void decline('reject')}
            >
              {t('requests_reject')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </DetailSection>
  )
}
