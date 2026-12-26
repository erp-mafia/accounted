'use client'

import { Fragment, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import {
  agiPeriodDiffersFromRunPeriod,
  agiReportingPeriod,
  formatAgiPeriodDashed,
} from '@/lib/salary/agi/reporting-period'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { RecordHeader } from '@/components/ui/record-header'
import { Input } from '@/components/ui/input'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  DialogConsequence,
} from '@/components/ui/dialog'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  ArrowDownTrayIcon,
  ArrowLeftCircleIcon,
  ArrowUturnLeftIcon,
  CheckCircleIcon,
  DocumentArrowDownIcon,
  EllipsisHorizontalIcon,
  ExclamationTriangleIcon,
  EyeIcon,
  PaperAirplaneIcon,
  TrashIcon,
} from '@/components/icons'
import { formatDate } from '@/lib/utils'
import { hasCustomDeviationWindow, isEmptyDeviationWindow, runDeviationWindow } from '@/lib/salary/deviation-period'
import { useEmailSending } from '@/contexts/CompanyContext'
import { periodLabelOf, type RunDetail } from './types'
import { salaryRunStatusDisplay } from '@/lib/salary/run-status-display'
import { resolvePayslipChannel, type PayslipSendChannel } from '@/lib/salary/payslips/channel-options'

const STATUS_RANK: Record<string, number> = {
  draft: 0,
  review: 1,
  approved: 2,
  paid: 3,
  booked: 4,
  corrected: 4,
}

interface RunHeaderProps {
  run: RunDetail
  canWrite: boolean
  actionLoading: string | null
  employeeCount: number
  // The calculation is current (lib/salary/calculation-state.ts): a stale
  // one has nothing worth previewing.
  isCalculated: boolean
  // The single "forward" step for the current status (Beräkna, Till
  // granskning, Godkänn, Skicka lönebesked, Betala via banken or Markera som
  // betald, Bokför, Lämna in AGI): the one
  // default button in the header. Everything else lives behind the ⋯ menu,
  // the payslip send included.
  primaryAction?: { key: string; label: string; onClick: () => void } | null
  // Markera som betald in the ⋯ menu, when the header's button pays another
  // way (Betala via banken): the money may still leave by file or by hand.
  onMarkPaid?: (() => void) | null
  onPreview: () => void
  onRevert: () => void
  onUnapprove: () => void
  // Ångra betald: a paid run that nothing has booked, back to approved. Null
  // when the run is paid through the bank: the server refuses it then.
  onUnmarkPaid?: (() => void) | null
  // The ways the payslips can go out (lib/salary/payslips/channel-options.ts):
  // the email link, plus each digital mailbox the company sends through.
  // With a mailbox the send asks which first; email alone sends at once.
  payslipChannels: PayslipSendChannel[]
  onSendPayslips: (channel: PayslipSendChannel) => void
  // Skicka lönebesked, from the menu or the page's step bar: the page sends
  // by email at once, or opens the channel dialog below when a mailbox can
  // be chosen. The dialog's open state is the page's for that reason.
  onStartPayslipSend: () => void
  payslipDialogOpen: boolean
  onPayslipDialogOpenChange: (open: boolean) => void
  onDownloadPayslips: () => void
  onDownloadAgi: () => void
  // Fora's monthly file for the run's payment month (lib/salary/fora). Null
  // when nobody on the run has a Fora code: the company does not report to Fora.
  onOpenForaReport: (() => void) | null
  onDelete: () => void
  onCorrect: () => void
  // Draft-only: payment_date is frozen once the run leaves draft (it becomes
  // the booking entry date), so the header only offers the editor there.
  // Resolves false when the save failed, so the input can snap back.
  onUpdatePaymentDate: (date: string) => Promise<boolean>
}

export function RunHeader({
  run,
  canWrite,
  actionLoading,
  employeeCount,
  isCalculated,
  primaryAction,
  onMarkPaid,
  onPreview,
  onRevert,
  onUnapprove,
  onUnmarkPaid,
  payslipChannels,
  onSendPayslips,
  onStartPayslipSend,
  payslipDialogOpen,
  onPayslipDialogOpenChange,
  onDownloadPayslips,
  onDownloadAgi,
  onOpenForaReport,
  onDelete,
  onCorrect,
  onUpdatePaymentDate,
}: RunHeaderProps) {
  const t = useTranslations('salary_run')
  const tSalary = useTranslations('salary')
  const tNav = useTranslations('nav')
  const [correctOpen, setCorrectOpen] = useState(false)
  // The channel dialog's pick, back to the recommended way each time it opens.
  const [channelChoice, setChannelChoice] = useState<PayslipSendChannel | null>(null)
  const [dialogWasOpen, setDialogWasOpen] = useState(payslipDialogOpen)
  if (payslipDialogOpen !== dialogWasOpen) {
    setDialogWasOpen(payslipDialogOpen)
    if (payslipDialogOpen) setChannelChoice(null)
  }
  const pickedChannel = resolvePayslipChannel(channelChoice, payslipChannels)
  const periodLabel = periodLabelOf(run)
  const hasEmailSend = useEmailSending()

  // The same status as the Löner list and the payslip page (lib/salary/run-status-display.ts).
  const statusDisplay = salaryRunStatusDisplay(run.status)
  const statusLabel = statusDisplay ? tSalary(statusDisplay.labelKey) : run.status
  const rank = STATUS_RANK[run.status] ?? 0
  const busy = !!actionLoading
  const deliveries = run.payslip_deliveries_summary

  // Payslips are a parallel obligation from `approved` onwards. Email send is
  // a paid capability (server 403s without it); the PDF download alternative
  // in the menu stays free.
  const payslipsAvailable = rank >= 2
  const showPayslipSend = payslipsAvailable && canWrite

  const showMarkPaid = canWrite && run.status === 'approved' && !!onMarkPaid
  const showPreview = canWrite && (run.status === 'draft' || run.status === 'review')
  const showRevert = canWrite && run.status === 'review'
  const showUnapprove = canWrite && run.status === 'approved'
  const showUnmarkPaid = canWrite && run.status === 'paid' && !!onUnmarkPaid
  const showDownloadPayslips = payslipsAvailable && canWrite
  const showDownloadAgi = canWrite && run.status === 'booked'
  // A read, so not gated on canWrite; approved is the first status whose pay counts.
  const showForaReport = !!onOpenForaReport && payslipsAvailable
  const showDelete = canWrite && run.status === 'draft'
  // Its vouchers are reversed and no correction stands in their place: the
  // draft was deleted. It can be corrected again (lib/salary/correct-run.ts).
  const correctionGone = run.status === 'corrected' && run.corrected_by_run_id === null
  const showCorrect = canWrite && (run.status === 'booked' || correctionGone)
  const hasMenu =
    showMarkPaid ||
    showPayslipSend ||
    showPreview ||
    showRevert ||
    showUnapprove ||
    showUnmarkPaid ||
    showDownloadPayslips ||
    showDownloadAgi ||
    showForaReport ||
    showDelete ||
    showCorrect
  const menuBusy =
    actionLoading === 'payslips-send' ||
    actionLoading === 'delete' ||
    actionLoading === 'correct' ||
    actionLoading === 'preview' ||
    actionLoading === 'bulk_payslip' ||
    actionLoading === 'agi-download' ||
    (showMarkPaid && actionLoading === 'paid')

  // Editable while draft: prefilled with the effective value, committed on
  // blur/Enter so half-typed dates never fire a PATCH. The draft state resyncs
  // whenever the server value changes (save reconcile, status transitions),
  // via the adjust-state-during-render pattern rather than an effect.
  const paymentDateEditable = canWrite && run.status === 'draft'
  const [paymentDateDraft, setPaymentDateDraft] = useState(run.payment_date)
  const [lastServerPaymentDate, setLastServerPaymentDate] = useState(run.payment_date)
  if (run.payment_date !== lastServerPaymentDate) {
    setLastServerPaymentDate(run.payment_date)
    setPaymentDateDraft(run.payment_date)
  }

  async function commitPaymentDate() {
    if (!paymentDateDraft || paymentDateDraft === run.payment_date) {
      // Empty or unchanged: snap back to the server value instead of saving.
      setPaymentDateDraft(run.payment_date)
      return
    }
    const saved = await onUpdatePaymentDate(paymentDateDraft)
    if (!saved) setPaymentDateDraft(run.payment_date)
  }

  // The AGI is declared for the PAYOUT month (kontantprincipen), so a run
  // paid the month after its period (lön i efterskott) files under that
  // later month. Say so in the meta line whenever the two differ: nothing
  // else on the page explains why "augusti" is declared in September.
  const agiPeriod = agiReportingPeriod(run)
  const agiPeriodDiffers = agiPeriodDiffersFromRunPeriod(run)
  // Same idea for the avvikelseperiod: when absence and worked days come
  // from another month than the salary, say which one.
  const deviationWindow = hasCustomDeviationWindow(run) ? runDeviationWindow(run) : null

  const metaParts: React.ReactNode[] = [
    <span key="payment">
      {t('payment_date_label')}{' '}
      {paymentDateEditable ? (
        // inline-flex keeps the field on the meta line, whose parts the top bar sets inline.
        <span className="inline-flex align-middle">
          <Input
            type="date"
            value={paymentDateDraft}
            onChange={(e) => setPaymentDateDraft(e.target.value)}
            onBlur={commitPaymentDate}
            onKeyDown={(e) => {
              if (e.key === 'Enter') e.currentTarget.blur()
            }}
            disabled={busy}
            aria-label={t('payment_date_edit_aria')}
            className="h-8 w-fit px-2 py-0 text-sm tabular-nums"
          />
        </span>
      ) : (
        <span className="tabular-nums">{formatDate(run.payment_date)}</span>
      )}
    </span>,
    <span key="count">{t('header_employees', { count: employeeCount })}</span>,
  ]
  if (agiPeriodDiffers) {
    metaParts.push(
      <span key="agi-period">
        {t('agi_period_note', { period: formatAgiPeriodDashed(agiPeriod) })}
      </span>,
    )
  }
  if (deviationWindow) {
    metaParts.push(
      <span key="deviation-period" className="tabular-nums">
        {isEmptyDeviationWindow(deviationWindow)
          ? t('deviation_period_none_note')
          : t('deviation_period_note', {
              start: formatDate(deviationWindow.start),
              end: formatDate(deviationWindow.end),
            })}
      </span>,
    )
  }
  if (run.is_correction && run.corrects_run_id) {
    metaParts.push(
      <Link
        key="corrects"
        href={`/salary/runs/${run.corrects_run_id}`}
        className="underline underline-offset-[3px] hover:text-foreground"
      >
        {t('corrects_link', { period: periodLabel })}
      </Link>,
    )
  }
  if (run.status === 'corrected' && run.corrected_by_run_id) {
    metaParts.push(
      <Link
        key="corrected-by"
        href={`/salary/runs/${run.corrected_by_run_id}`}
        className="underline underline-offset-[3px] hover:text-foreground"
      >
        {t('corrected_by_link')}
      </Link>,
    )
  }

  const statusChips = (
    <>
      {statusDisplay && statusDisplay.chip === null ? (
        <span className="text-sm text-muted-foreground">{statusLabel}</span>
      ) : (
        <Badge variant={statusDisplay?.chip ?? 'secondary'}>{statusLabel}</Badge>
      )}
      {run.is_correction && run.corrects_run_id && (
        <Badge variant="outline">{t('correction_badge')}</Badge>
      )}
    </>
  )
  // Separated in the text, as the other detail pages do: the top bar sets
  // the parts inline, where a flex gap does not apply.
  const runFacts = metaParts.map((part, i) => (
    <Fragment key={i}>
      {i > 0 && ' · '}
      {part}
    </Fragment>
  ))

  return (
    <>
      {/* Header: serif title with one status element, a quiet meta line, and
          the next step on the right. Everything else lives in the ⋯ menu.
          The page-header hooks turn it into the top bar; the sidebar says
          where we are, so there is no back link. */}
      <RecordHeader
        parent={{ label: tNav('v2_salary_runs'), href: '/salary' }}
        title={
          (run.run_number ?? 1) > 1
            ? t('title_extra', { period: periodLabel, number: run.run_number ?? 1 })
            : t('title', { period: periodLabel })
        }
        status={statusChips}
        facts={runFacts}
        actions={<>
          {primaryAction && (
            <Button size="toolbar" onClick={primaryAction.onClick} disabled={busy} loading={actionLoading === primaryAction.key}>
              {primaryAction.label}
            </Button>
          )}

          {hasMenu && (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon-toolbar" aria-label={t('more_actions')} loading={menuBusy}>
                  {!menuBusy && <EllipsisHorizontalIcon className="h-4 w-4" />}
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="min-w-[240px]">
                {showMarkPaid && (
                  <DropdownMenuItem onSelect={() => onMarkPaid?.()} disabled={busy}>
                    <CheckCircleIcon className="h-4 w-4" />
                    {t('action_mark_paid')}
                  </DropdownMenuItem>
                )}
                {showPreview && (
                  <DropdownMenuItem
                    onSelect={onPreview}
                    disabled={busy || !isCalculated}
                  >
                    <EyeIcon className="h-4 w-4" />
                    {t('action_preview')}
                  </DropdownMenuItem>
                )}
                {showPayslipSend && (
                  // Email send is a paid capability: without it the item stays
                  // visible but disabled, and says why on the item itself (a
                  // disabled menu item takes no hover, so no tooltip).
                  <DropdownMenuItem onSelect={onStartPayslipSend} disabled={busy || !hasEmailSend}>
                    <PaperAirplaneIcon className="h-4 w-4" />
                    <span className="min-w-0 flex-1">
                      {deliveries && deliveries.sent > 0
                        ? t('action_send_payslips_again')
                        : t('action_send_payslips')}
                    </span>
                    {!hasEmailSend && (
                      <span className="text-xs text-muted-foreground">
                        {t('payslips_send_free_emails_sent')}
                      </span>
                    )}
                  </DropdownMenuItem>
                )}
                {showDownloadPayslips && (
                  <DropdownMenuItem onSelect={onDownloadPayslips} disabled={busy}>
                    <DocumentArrowDownIcon className="h-4 w-4" />
                    {t('action_download_payslips')}
                  </DropdownMenuItem>
                )}
                {showDownloadAgi && (
                  <DropdownMenuItem onSelect={onDownloadAgi} disabled={busy}>
                    <ArrowDownTrayIcon className="h-4 w-4" />
                    {t('action_download_agi')}
                  </DropdownMenuItem>
                )}
                {showForaReport && (
                  <DropdownMenuItem onSelect={() => onOpenForaReport?.()} disabled={busy}>
                    <ArrowDownTrayIcon className="h-4 w-4" />
                    {t('action_fora_report', { period: formatAgiPeriodDashed(agiPeriod) })}
                  </DropdownMenuItem>
                )}
                {(showRevert || showUnapprove || showUnmarkPaid) && (
                  <>
                    <DropdownMenuSeparator />
                    {showRevert && (
                      <DropdownMenuItem onSelect={onRevert} disabled={busy}>
                        <ArrowLeftCircleIcon className="h-4 w-4" />
                        {t('action_revert')}
                      </DropdownMenuItem>
                    )}
                    {/* Approval is an internal control point, not a legal
                        event: the run can be unlocked again as long as nothing
                        has been paid, booked, or filed. The API refuses once
                        the AGI has reached Skatteverket. */}
                    {showUnapprove && (
                      <DropdownMenuItem onSelect={onUnapprove} disabled={busy}>
                        <ArrowLeftCircleIcon className="h-4 w-4" />
                        {t('action_unapprove')}
                      </DropdownMenuItem>
                    )}
                    {/* Marking paid posts nothing: until the run is booked
                        it can go back to approved. The API refuses once a
                        verifikat or a bank payment of the run exists. */}
                    {showUnmarkPaid && (
                      <DropdownMenuItem onSelect={() => onUnmarkPaid?.()} disabled={busy}>
                        <ArrowLeftCircleIcon className="h-4 w-4" />
                        {t('action_unmark_paid')}
                      </DropdownMenuItem>
                    )}
                  </>
                )}
                {(showDelete || showCorrect) && (
                  <>
                    <DropdownMenuSeparator />
                    {showDelete && (
                      <DropdownMenuItem
                        onSelect={onDelete}
                        disabled={busy}
                        className="text-destructive focus:text-destructive"
                      >
                        <TrashIcon className="h-4 w-4" />
                        {t('action_delete_draft')}
                      </DropdownMenuItem>
                    )}
                    {showCorrect && (
                      <DropdownMenuItem onSelect={() => setCorrectOpen(true)} disabled={busy}>
                        <ArrowUturnLeftIcon className="h-4 w-4" />
                        {t('action_correct')}
                      </DropdownMenuItem>
                    )}
                  </>
                )}
              </DropdownMenuContent>
            </DropdownMenu>
          )}
        </>}
      />

      {/* How the payslips go out, when a digital mailbox can carry them: the
          email link (default), or Billo or Kivra first with the email link
          for whoever the mailbox does not reach. */}
      <Dialog open={payslipDialogOpen} onOpenChange={onPayslipDialogOpenChange}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('payslips_channel_title')}</DialogTitle>
            <DialogDescription>{t('payslips_channel_description', { period: periodLabel })}</DialogDescription>
          </DialogHeader>
          <div className="space-y-3 text-[13px]" role="radiogroup" aria-label={t('payslips_channel_title')}>
            {payslipChannels.map((channel) => (
              <label key={channel} className="flex items-start gap-3 rounded-lg p-4 bg-control shadow-raised">
                <input
                  type="radio"
                  name="payslip-channel"
                  className="mt-1 h-4 w-4 shrink-0 accent-foreground"
                  checked={pickedChannel === channel}
                  onChange={() => setChannelChoice(channel)}
                />
                <span>
                  <span className="block">{t(`payslips_channel_${channel}`)}</span>
                  <span className="block text-xs text-muted-foreground">
                    {t(`payslips_channel_${channel}_hint`)}
                  </span>
                </span>
              </label>
            ))}
          </div>
          <DialogFooter>
            <DialogConsequence>{t('payslips_channel_consequence')}</DialogConsequence>
            <Button variant="ghost" onClick={() => onPayslipDialogOpenChange(false)}>
              {t('payslips_channel_cancel')}
            </Button>
            <Button
              onClick={() => {
                onPayslipDialogOpenChange(false)
                onSendPayslips(pickedChannel)
              }}
              disabled={busy}
            >
              {t('payslips_channel_confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>

      {/* Correction confirm: storno per BFL 5 kap. 5 §, nothing is deleted. */}
      <Dialog open={correctOpen} onOpenChange={setCorrectOpen}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>{t('correct_dialog_title')}</DialogTitle>
            <DialogDescription className="space-y-3 pt-2 text-left">
              <span className="block">{t(correctionGone ? 'correct_dialog_body_again' : 'correct_dialog_body', { period: periodLabel })}</span>
              {run.agi_generated_at && (
                <span className="flex items-start gap-2 rounded-lg p-3 text-xs bg-control shadow-raised">
                  <ExclamationTriangleIcon className="h-3.5 w-3.5 mt-0.5 shrink-0" />
                  <span>{t('correct_dialog_agi_warning')}</span>
                </span>
              )}
            </DialogDescription>
          </DialogHeader>
          <DialogFooter>
            <Button variant="ghost" onClick={() => setCorrectOpen(false)}>
              {t('correct_dialog_cancel')}
            </Button>
            <Button
              onClick={() => {
                setCorrectOpen(false)
                onCorrect()
              }}
            >
              {t('correct_dialog_confirm')}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </>
  )
}
