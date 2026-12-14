'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { LoadError } from '@/components/ui/empty-state'
import { ChevronRightIcon, PhotoIcon } from '@/components/icons'
import { StandaloneMessage, StandalonePage, StandaloneSmall, STANDALONE_LINK_CLASS } from '@/components/standalone/StandalonePage'
import { SourceCodeFooter } from '@/components/branding/SourceCodeFooter'
import { useAbsenceTypeLabel } from '@/components/salary/absence-type-label'
import type { AbsenceType } from '@/lib/salary/absence-types'
import type { NamedPayInputReportRow, ReportablePayType } from '@/lib/salary/pay-input-reports'
import { signOutAndNavigate } from '@/lib/auth/session-client'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { INBOX_UPLOAD_ACCEPT } from '@/lib/documents/upload-types'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import { EmployeeAbsenceSection, type AbsenceReport } from './employee-absence-section'
import { EmployeePayInputSection, type PayInputReportsState } from './employee-pay-input-section'
import { EmployeeWorkedHoursSection } from './employee-worked-hours-section'
import { BackRow, BottomBar, PHONE_BAR_ROOM, PHONE_BUTTON, PHONE_LEAD, PHONE_PRESS, PhoneNotice, PhoneScreen, PhoneTitle, QuietRow } from './phone'
import { ReceiptScreen } from './receipt-screen'
import { loadExpenseReports, readingNow, sendReceipt, shownAmount, withdrawReceipt, type ExpenseReport, type ReceiptRefusal } from './receipts'

interface Employment {
  id: string
  company_name: string
  employee_name: string
  /** Whether this employer's page offers expenses (utlägg): composed by GET /api/account/employments. */
  expenses?: boolean
}

interface WorkedReport {
  id: string
  status: ExpenseReport['status']
  work_date: string
  hours: number
  created_at: string
}

/** A screen opened from the start page. */
type Screen =
  | { name: 'home' }
  | { name: 'receipt' }
  | { name: 'absence'; type: AbsenceType }
  | { name: 'worked' }
  | { name: 'pay' }

/** One line of "what you have sent in", whatever kind of report it is. */
interface SentRow {
  key: string
  title: string
  meta: string
  status: string
  /** Something for the person to do: a question to answer, a new picture to take. */
  attention: boolean
  sentAt: string
  open: () => void
}

/** The reported days of each week (Monday to Sunday), newest week first. */
function workedWeeks(days: WorkedReport[]): Array<{ monday: string; number: number; days: WorkedReport[]; hours: number; sentAt: string }> {
  const weeks = new Map<string, WorkedReport[]>()
  for (const day of days) {
    const date = new Date(`${day.work_date}T12:00:00Z`)
    date.setUTCDate(date.getUTCDate() - ((date.getUTCDay() + 6) % 7))
    const monday = date.toISOString().slice(0, 10)
    weeks.set(monday, [...(weeks.get(monday) ?? []), day])
  }
  return [...weeks.entries()]
    .map(([monday, inWeek]) => ({
      monday,
      number: isoWeekNumber(monday),
      days: inWeek,
      hours: Math.round(inWeek.reduce((sum, day) => sum + Number(day.hours), 0) * 100) / 100,
      sentAt: inWeek.reduce((latest, day) => (day.created_at > latest ? day.created_at : latest), ''),
    }))
    .sort((a, b) => (a.monday < b.monday ? 1 : -1))
}

/** The ISO week number of the week that starts on this Monday (the week of its Thursday). */
function isoWeekNumber(monday: string): number {
  const thursday = new Date(`${monday}T12:00:00Z`)
  thursday.setUTCDate(thursday.getUTCDate() + 3)
  const firstOfYear = Date.UTC(thursday.getUTCFullYear(), 0, 1)
  return Math.floor((thursday.getTime() - firstOfYear) / (7 * 86_400_000)) + 1
}

/** How often and how many times the receipts are read again while one is being read. */
const READING_POLL_MS = 3_000
const READING_POLLS_MAX = 40
/** How many lines the start page shows before "show older". */
const SENT_SHOWN = 8

/**
 * The employee's own page, made for a phone: a start page with what there is
 * to do and one list of what was sent in, and a screen for each thing. A
 * receipt is sent with its picture alone, from the button at the bottom of
 * the start page; absence, worked time and tillägg open their own screens.
 * Reads and writes only through /api/account/employments, which answers for
 * the signed-in person alone.
 */
export function EmployeeAbsenceClient() {
  const t = useTranslations('employee_page')
  const tAbsence = useTranslations('employee_absence')
  const tExpenses = useTranslations('employee_expenses')
  const typeLabel = useAbsenceTypeLabel()
  const locale = useLocale() as ErrorLocale
  const [employments, setEmployments] = useState<Employment[] | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [selectedId, setSelectedId] = useState<string | null>(null)

  // What the person has sent in, by kind. A kind that could not be read is
  // left out of the list: the rest of the page works without it.
  const [absence, setAbsence] = useState<AbsenceReport[]>([])
  /** Where the read of the absence list stands for this employer: the absence screen waits for it, and says when it failed. */
  const [absenceRead, setAbsenceRead] = useState<'waiting' | 'read' | 'failed'>('waiting')
  const [worked, setWorked] = useState<WorkedReport[]>([])
  const [payInputs, setPayInputs] = useState<PayInputReportsState | null>(null)
  const [receipts, setReceipts] = useState<ExpenseReport[]>([])
  const [showAll, setShowAll] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  // Only the latest load sets the lists: a slow one for an employer the
  // person has since switched away from must not bring its lists back.
  const loadSeq = useRef(0)
  /** Raised whenever the page itself changes the receipts: a read that started before then is dropped. */
  const receiptsEpoch = useRef(0)

  // ---- the screens, one step of history each: the phone's own back goes to the start page ----
  const [screen, setScreen] = useState<Screen>({ name: 'home' })
  const screenRef = useRef<Screen>({ name: 'home' })
  /** The person has moved between screens: from then on the focus follows the screen. */
  const [moved, setMoved] = useState(false)
  const show = (next: Screen) => {
    if (next.name !== screenRef.current.name) setMoved(true)
    screenRef.current = next
    setScreen(next)
  }
  const go = (next: Screen) => {
    if (next.name === 'home') {
      // Back through history, so the phone's back and this one stay the same step.
      if (screenRef.current.name !== 'home') window.history.back()
      else show(next)
      return
    }
    if (screenRef.current.name === 'home') window.history.pushState({ employeeScreen: next.name }, '')
    show(next)
    window.scrollTo(0, 0)
  }

  const loadEmployments = useCallback(async () => {
    setLoadFailed(false)
    try {
      const res = await fetch('/api/account/employments')
      if (!res.ok) throw new Error(String(res.status))
      const body = (await res.json()) as { data: Employment[] }
      setEmployments(body.data)
      setSelectedId((current) => current ?? body.data[0]?.id ?? null)
    } catch {
      setLoadFailed(true)
    }
  }, [])

  const loadSent = useCallback(async (employment: { id: string; expenses?: boolean }) => {
    const seq = ++loadSeq.current
    const epoch = receiptsEpoch.current
    const read = async <T,>(path: string): Promise<T | null> => {
      try {
        const res = await fetch(`/api/account/employments/${employment.id}/${path}`)
        return res.ok ? ((await res.json()) as T) : null
      } catch {
        // No answer: this kind is left out of the start page's list, and its own screen says so when opened.
        return null
      }
    }
    const [absenceBody, workedBody, payBody, receiptRows] = await Promise.all([
      read<{ data: AbsenceReport[] }>('absence-requests'),
      read<{ data: WorkedReport[] }>('worked-hours'),
      read<{ data: NamedPayInputReportRow[]; pay_types: ReportablePayType[] }>('pay-input-reports'),
      // No answer: the receipts already on the page stay as they are.
      employment.expenses ? loadExpenseReports(employment.id).catch(() => null) : Promise.resolve(null), // kept as they are
    ])
    if (seq !== loadSeq.current) return
    setAbsence(absenceBody?.data ?? [])
    setAbsenceRead(absenceBody ? 'read' : 'failed')
    setWorked(workedBody?.data ?? [])
    setPayInputs(payBody ? { reports: payBody.data, payTypes: payBody.pay_types, failed: false } : { reports: [], payTypes: [], failed: true })
    // The receipts as they were read, unless the page changed one meanwhile: the next read has those.
    if (receiptRows && epoch === receiptsEpoch.current) setReceipts(receiptRows)
  }, [])

  useEffect(() => {
    void loadEmployments()
  }, [loadEmployments])

  const selected = employments?.find((e) => e.id === selectedId) ?? employments?.[0] ?? null
  const selectedKey = selected ? `${selected.id}:${selected.expenses ? 1 : 0}` : null
  const reload = useCallback(() => {
    if (selected) void loadSent(selected)
    // The employment is the key: its object is new on every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectedKey, loadSent])

  useEffect(() => {
    setAbsence([])
    setAbsenceRead('waiting')
    setWorked([])
    setPayInputs(null)
    setReceipts([])
    reload()
  }, [reload])

  // The phone's back gesture (or this page's own back) lands on the start
  // page, which reads again what was sent in meanwhile.
  useEffect(() => {
    const onPop = () => {
      show({ name: 'home' })
      reload()
    }
    window.addEventListener('popstate', onPop)
    return () => window.removeEventListener('popstate', onPop)
  }, [reload])

  // ---- receipts: the picture is the whole report ----
  const camera = useRef<HTMLInputElement>(null)
  const files = useRef<HTMLInputElement>(null)
  const [current, setCurrent] = useState<{ reportId: string | null; file: File | null; sending: boolean; refusal: string | null }>({
    reportId: null,
    file: null,
    sending: false,
    refusal: null,
  })
  const readingPolls = useRef(0)
  const refusalText = (refusal: ReceiptRefusal): string =>
    'message' in refusal
      ? refusal.message
      : 'tooLarge' in refusal
        ? tExpenses('form_receipt_too_large', { megabytes: refusal.tooLarge })
        : getErrorMessage(refusal.body, { statusCode: refusal.status, locale })
  const keep = (report: ExpenseReport) => {
    receiptsEpoch.current += 1
    setReceipts((rows) => [report, ...rows.filter((row) => row.id !== report.id)])
  }
  /** Said on the receipt screen when the old picture of a retake could not be taken away. */
  const [retakeNote, setRetakeNote] = useState<string | null>(null)

  /** Send a receipt and show it. `replaces`: the report whose picture could not be used, withdrawn once the new one is in. */
  const send = async (file: File, replaces?: ExpenseReport) => {
    if (!selected) return
    setNotice(null)
    setRetakeNote(null)
    setCurrent({ reportId: null, file, sending: true, refusal: null })
    go({ name: 'receipt' })
    try {
      const sent = await sendReceipt(selected.id, file)
      if (!sent.ok) return setCurrent({ reportId: null, file, sending: false, refusal: refusalText(sent.refusal) })
      readingPolls.current = 0
      keep(sent.report)
      if (replaces && sent.report.id === replaces.id) {
        // The very same picture again: the server answered the report it already is. Nothing is withdrawn.
        setRetakeNote(t('retake_same'))
        return setCurrent({ reportId: replaces.id, file: null, sending: false, refusal: null })
      }
      setCurrent({ reportId: sent.report.id, file, sending: false, refusal: null })
      if (replaces?.status === 'pending') {
        // The picture that could not be read: its report goes, the new one stands.
        // The new receipt is in whatever becomes of this: a withdraw that fails,
        // or gets no answer, is said beside it and never as "not sent".
        const withdrawn = await withdrawReceipt(selected.id, replaces.id).catch(
          (error: unknown): { ok: false; refusal: ReceiptRefusal } => ({ ok: false, refusal: { message: getErrorMessage(error, { locale }) } }),
        )
        if (withdrawn.ok) {
          receiptsEpoch.current += 1
          setReceipts((rows) => rows.filter((row) => row.id !== replaces.id))
        } else {
          // Both stand (the employer may have begun to decide the old one): said, so the person can tell them.
          setRetakeNote(t('retake_old_kept', { reason: refusalText(withdrawn.refusal) }))
        }
      }
    } catch (error) {
      // No answer at all: said here, with the way to try again.
      setCurrent({ reportId: null, file, sending: false, refusal: getErrorMessage(error, { locale }) })
    }
  }
  const picked = (input: HTMLInputElement) => {
    const file = input.files?.[0]
    input.value = ''
    if (file) void send(file)
  }

  // While a receipt is being read, the receipts are read again until its
  // figures are there, or the wait is over: a fixed number of times at most.
  const stillReading = receipts.some(readingNow)
  useEffect(() => {
    if (!stillReading || !selected || readingPolls.current >= READING_POLLS_MAX) return
    const employmentId = selected.id
    const timer = window.setTimeout(() => {
      readingPolls.current += 1
      const seq = loadSeq.current
      const epoch = receiptsEpoch.current
      void loadExpenseReports(employmentId)
        .then((rows) => {
          // Dropped when the person switched employer, or the page changed a
          // receipt, while this read was on its way: the older list never
          // comes back over the newer one. The next read settles it.
          if (seq === loadSeq.current && epoch === receiptsEpoch.current) setReceipts(rows)
          else readingPolls.current -= 1
        })
        .catch(() => {
          // No answer this time: the next read, or the end of the wait, settles it.
        })
    }, READING_POLL_MS)
    return () => window.clearTimeout(timer)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stillReading, receipts, selectedKey])

  const currentReport = current.reportId ? (receipts.find((row) => row.id === current.reportId) ?? null) : null
  /** What this person answered before for a receipt of the same kind, newest first, each once. */
  const earlierAnswers = useMemo(() => {
    const kind = currentReport?.receipt_kind ?? null
    const same = receipts.filter((row) => row.id !== currentReport?.id && row.receipt_kind === kind && !!row.description)
    return [...new Set(same.map((row) => row.description as string))].slice(0, 3)
  }, [receipts, currentReport])
  const waitingQuestion = receipts.find(
    (row) => row.status === 'pending' && !readingNow(row) && (row.question === 'trip' || row.question === 'meal' || row.question === 'purpose'),
  )
  const openReceipt = (report: ExpenseReport) => {
    setNotice(null)
    setRetakeNote(null)
    setCurrent({ reportId: report.id, file: null, sending: false, refusal: null })
    go({ name: 'receipt' })
  }

  const signOutLink = (
    <button type="button" className={STANDALONE_LINK_CLASS} onClick={() => void signOutAndNavigate('/login')}>
      {tAbsence('sign_out')}
    </button>
  )

  if (loadFailed) {
    return (
      <StandalonePage width="form">
        <LoadError title={tAbsence('load_failed')} onRetry={() => void loadEmployments()} />
      </StandalonePage>
    )
  }

  if (!employments) {
    return (
      <StandalonePage width="form" busy>
        <LateReveal>
          <Skeleton className="h-7 w-40" />
          <Skeleton className="mt-5 h-11 w-full" />
          <Skeleton className="mt-2 h-11 w-full" />
        </LateReveal>
      </StandalonePage>
    )
  }

  if (!selected) {
    return (
      <StandaloneMessage title={tAbsence('none_title')} body={tAbsence('none_body')}>
        {signOutLink}
      </StandaloneMessage>
    )
  }

  const company = selected.company_name
  // Tillägg are offered while the employer has opened a pay type, or the
  // person has reports of their own to follow.
  const offersPayInputs = !!payInputs && (payInputs.payTypes.length > 0 || payInputs.reports.length > 0)
  const offersReceipts = !!selected.expenses

  const statusWords = (status: ExpenseReport['status']) =>
    status === 'approved'
      ? t('status_approved')
      : status === 'rejected'
        ? t('status_rejected')
        : status === 'withdrawn'
          ? t('status_withdrawn')
          : t('status_waiting', { company })
  const receiptStatus = (report: ExpenseReport) => {
    if (readingNow(report)) return t('status_reading')
    if (report.status === 'pending' && report.question === 'retake') return t('status_retake')
    if (report.status === 'pending' && report.question) return t('status_question')
    if (report.status === 'approved') {
      if (!report.claim) return t('status_removed')
      return report.claim.paid ? t('status_paid') : t('status_approved_unpaid')
    }
    return statusWords(report.status)
  }

  // One list of what was sent in, newest first. What was withdrawn is not shown here: each screen's own list has it.
  const kept = <T extends { status: ExpenseReport['status'] }>(rows: T[]) => rows.filter((row) => row.status !== 'withdrawn')
  const sent: SentRow[] = [
    ...kept(receipts).map((report): SentRow => {
      const amount = shownAmount(report)
      const date = report.claim?.expense_date ?? report.expense_date
      return {
        key: `receipt:${report.id}`,
        title: report.merchant ?? report.description ?? t('row_receipt'),
        meta: [amount !== null ? formatCurrency(amount) : null, date ? formatDate(date) : null].filter(Boolean).join(' · '),
        status: receiptStatus(report),
        attention: report.status === 'pending' && !readingNow(report) && report.question !== null,
        sentAt: report.created_at,
        open: () => openReceipt(report),
      }
    }),
    ...kept(absence).map(
      (report): SentRow => ({
        key: `absence:${report.id}`,
        title: typeLabel(report.absence_type),
        meta:
          report.date_from === report.date_to
            ? formatDate(report.date_from)
            : tAbsence('range', { from: formatDate(report.date_from), to: formatDate(report.date_to) }),
        status: statusWords(report.status),
        attention: false,
        sentAt: report.created_at,
        open: () => go({ name: 'absence', type: report.absence_type === 'vacation' ? 'vacation' : 'sick' }),
      }),
    ),
    // Worked time is reported a day at a time: a week of it is one line here.
    ...workedWeeks(kept(worked)).map(
      (week): SentRow => ({
        key: `worked:${week.monday}`,
        title: t('row_worked_week', { week: week.number }),
        meta: `${t('row_days', { count: week.days.length })} · ${t('row_hours', { hours: week.hours })}`,
        status: week.days.some((day) => day.status === 'pending' || day.status === 'approving')
          ? t('status_waiting', { company })
          : week.days.some((day) => day.status === 'rejected')
            ? t('status_rejected')
            : t('status_approved'),
        attention: false,
        sentAt: week.sentAt,
        open: () => go({ name: 'worked' }),
      }),
    ),
    ...kept(payInputs?.reports ?? []).map(
      (report): SentRow => ({
        key: `pay:${report.id}`,
        title: report.pay_type_name,
        meta: formatDate(report.input_date),
        status: statusWords(report.status),
        attention: false,
        sentAt: report.created_at,
        open: () => go({ name: 'pay' }),
      }),
    ),
  ].sort((a, b) => (a.sentAt < b.sentAt ? 1 : a.sentAt > b.sentAt ? -1 : 0))
  const sentShown = showAll ? sent : sent.slice(0, SENT_SHOWN)

  /** Back to the start page, which reads again what was sent in (on the history step it lands on). */
  const home = (message: string | null = null) => {
    setNotice(message)
    go({ name: 'home' })
  }
  const hasBar = (screen.name === 'home' && offersReceipts) || screen.name === 'receipt'

  return (
    <StandalonePage
      width="form"
      below={
        <div className={hasBar ? PHONE_BAR_ROOM : undefined}>
          <SourceCodeFooter />
        </div>
      }
    >
      {offersReceipts && (
        <>
          <input
            ref={camera}
            type="file"
            accept="image/*"
            capture="environment"
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(event) => picked(event.target)}
          />
          <input
            ref={files}
            type="file"
            accept={INBOX_UPLOAD_ACCEPT}
            className="sr-only"
            tabIndex={-1}
            aria-hidden="true"
            onChange={(event) => picked(event.target)}
          />
        </>
      )}

      {screen.name === 'home' && (
        <PhoneScreen key="home" focus={moved}>
          <PhoneTitle title={t('hello', { name: selected.employee_name.split(' ')[0] })} lead={<span data-ph-mask="">{company}</span>} />

          {employments.length > 1 && (
            <div className="mt-4 space-y-1.5">
              <Label htmlFor="employment">{tAbsence('employer_label')}</Label>
              <Select value={selected.id} onValueChange={setSelectedId}>
                <SelectTrigger id="employment">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {employments.map((employment) => (
                    <SelectItem key={employment.id} value={employment.id}>
                      {employment.company_name}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </div>
          )}

          {notice && <PhoneNotice>{notice}</PhoneNotice>}

          {/* One thing at a time at the top: a receipt that needs an answer. */}
          {waitingQuestion && (
            <div className="mt-4 animate-rise rounded-lg border-hairline p-4">
              <div className="text-base font-medium text-strong" data-ph-mask="">
                {t('q_card_title', { what: waitingQuestion.merchant ?? t('row_receipt_lower') })}
              </div>
              <div className={PHONE_LEAD}>{t('q_card_body')}</div>
              <Button size="lg" variant="outline" className={cn(PHONE_BUTTON, 'mt-3')} onClick={() => openReceipt(waitingQuestion)}>
                {t('q_card_answer')}
              </Button>
            </div>
          )}

          <div className="mt-5 flex flex-col gap-2">
            <Button size="lg" variant="outline" className={PHONE_BUTTON} onClick={() => go({ name: 'absence', type: 'sick' })}>
              {t('action_sick')}
            </Button>
            <Button size="lg" variant="outline" className={PHONE_BUTTON} onClick={() => go({ name: 'absence', type: 'vacation' })}>
              {t('action_leave')}
            </Button>
            <Button size="lg" variant="outline" className={PHONE_BUTTON} onClick={() => go({ name: 'worked' })}>
              {t('action_time')}
            </Button>
            {offersPayInputs && (
              <Button size="lg" variant="outline" className={PHONE_BUTTON} onClick={() => go({ name: 'pay' })}>
                {t('action_pay')}
              </Button>
            )}
          </div>

          <h2 className="mt-7 border-b-hairline pb-2 text-sm text-muted-foreground">{t('list_title')}</h2>
          {sent.length === 0 ? (
            <div className={cn('py-3', PHONE_LEAD)}>{t('list_empty')}</div>
          ) : (
            <ul className="stagger-enter">
              {sentShown.map((row) => (
                <li key={row.key} className="border-b-hairline">
                  <button
                    type="button"
                    onClick={row.open}
                    className={cn('flex min-h-16 w-full items-center gap-3 py-2.5 text-left', PHONE_PRESS)}
                  >
                    <span className="min-w-0 flex-1">
                      <span className="block truncate text-base text-strong" data-ph-mask="">
                        {row.title}
                      </span>
                      {row.meta && <span className="block text-sm text-muted-foreground">{row.meta}</span>}
                      <span className={cn('block text-sm', row.attention ? 'font-medium text-strong' : 'text-foreground')}>{row.status}</span>
                    </span>
                    <ChevronRightIcon className="h-5 w-5 shrink-0 text-muted-foreground" />
                  </button>
                </li>
              ))}
            </ul>
          )}
          {sent.length > sentShown.length && <QuietRow onClick={() => setShowAll(true)}>{t('list_more')}</QuietRow>}

          <StandaloneSmall>{tAbsence('only_own')}</StandaloneSmall>
          <QuietRow onClick={() => void signOutAndNavigate('/login')}>{tAbsence('sign_out')}</QuietRow>

          {offersReceipts && (
            <BottomBar>
              <Button size="lg" className={PHONE_BUTTON} onClick={() => camera.current?.click()}>
                <PhotoIcon className="h-5 w-5" /> {t('action_receipt')}
              </Button>
              <button
                type="button"
                className="min-h-11 text-sm text-muted-foreground underline decoration-foreground/25 underline-offset-4"
                onClick={() => files.current?.click()}
              >
                {t('action_receipt_file')}
              </button>
            </BottomBar>
          )}
        </PhoneScreen>
      )}

      {screen.name === 'receipt' && (
        <PhoneScreen key="receipt" focus={moved}>
          <BackRow label={t('back_start')} onClick={() => home()} />
          <ReceiptScreen
            key={current.reportId ?? 'new'}
            employmentId={selected.id}
            company={company}
            report={currentReport}
            file={current.file}
            sending={current.sending}
            refusal={current.refusal}
            note={retakeNote}
            earlierAnswers={earlierAnswers}
            onReport={keep}
            onRetake={(file) => void send(file, currentReport ?? undefined)}
            onWithdrawn={() => {
              receiptsEpoch.current += 1
              if (currentReport) setReceipts((rows) => rows.filter((row) => row.id !== currentReport.id))
              home(t('receipt_undone'))
            }}
            onNext={() => camera.current?.click()}
            onDone={() => home()}
            onLater={() => home(t('q_later_notice'))}
          />
        </PhoneScreen>
      )}

      {screen.name === 'absence' && (
        <PhoneScreen key="absence" focus={moved}>
          <BackRow label={t('back_start')} onClick={() => home()} />
          <PhoneTitle title={screen.type === 'vacation' ? t('action_leave') : t('action_sick')} />
          <EmployeeAbsenceSection
            key={`${selected.id}:${screen.type}`}
            employmentId={selected.id}
            initialType={screen.type}
            reports={absenceRead === 'waiting' ? null : absence}
            failed={absenceRead === 'failed'}
            reload={async () => reload()}
          />
        </PhoneScreen>
      )}

      {screen.name === 'worked' && (
        <PhoneScreen key="worked" focus={moved}>
          <BackRow label={t('back_start')} onClick={() => home()} />
          <PhoneTitle title={t('action_time')} />
          <EmployeeWorkedHoursSection key={selected.id} employmentId={selected.id} />
        </PhoneScreen>
      )}

      {screen.name === 'pay' && payInputs && (
        <PhoneScreen key="pay" focus={moved}>
          <BackRow label={t('back_start')} onClick={() => home()} />
          <PhoneTitle title={t('action_pay')} />
          <EmployeePayInputSection key={selected.id} employmentId={selected.id} state={payInputs} reload={async () => reload()} />
        </PhoneScreen>
      )}
    </StandalonePage>
  )
}
