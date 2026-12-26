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
import type { NamedPayInputReportRow, ReportablePayType } from '@/lib/salary/pay-input-reports'
import type { OwnPayslip } from '@/lib/salary/payslips/own-payslips'
import type { PremiumRule } from '@/lib/salary/shift-premium-engine'
import { signOutAndNavigate } from '@/lib/auth/session-client'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { INBOX_UPLOAD_ACCEPT } from '@/lib/documents/upload-types'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { roundOre } from '@/lib/money'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import { absenceCovering, absenceJustEnded, reportAbsence, sickSince, withdrawAbsence, type AbsenceReport } from './absence'
import { AwayScreen } from './away-screen'
import { addDays, dayInWords, daysBetween, isoWeekNumber, isWorkday, mondayOf } from './days'
import { EmployeePayInputSection, type PayInputReportsState } from './employee-pay-input-section'
import { LeaveScreen } from './leave-screen'
import { PayslipsScreen } from './payslips-screen'
import { BackRow, BottomBar, PHONE_BAR_ROOM, PHONE_BUTTON, PHONE_LEAD, PHONE_LIST_ROW, PHONE_TEXT, PhoneNotice, PhoneScreen, PhoneTitle, QuietRow } from './phone'
import { ReceiptScreen } from './receipt-screen'
import { claimMoneyWords, loadExpenseReports, paidByCompanyCard, readingNow, sendReceipt, shownAmount, withdrawReceipt, type ExpenseReport, type ReceiptRefusal } from './receipts'
import { WeekScreen } from './week-screen'
import { workedDaysOf, type WorkedReport } from './worked'

interface Employment {
  id: string
  company_name: string
  employee_name: string
  /** member: not employed there, so the page is about their expenses only. */
  kind?: 'employee' | 'member'
  /** Whether this employer's page offers expenses (utlägg): composed by GET /api/account/employments. */
  expenses?: boolean
}

/** A screen opened from the start page. */
type Screen =
  | { name: 'home' }
  | { name: 'receipt' }
  /** Sick or vab, today. */
  | { name: 'away' }
  /** A period away: planned leave, or (with a kind) sick days or vab for another day than today. */
  | { name: 'leave'; kind?: 'sick' | 'vab' }
  /** One absence report: what it says, the decision, and a way to withdraw it while it waits. */
  | { name: 'absence'; id: string }
  /** The week's worked time; `monday` opens another week than this one. */
  | { name: 'week'; monday?: string }
  | { name: 'pay' }
  /** The payslips the employer has sent. */
  | { name: 'payslips' }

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
    const monday = mondayOf(day.work_date)
    weeks.set(monday, [...(weeks.get(monday) ?? []), day])
  }
  return [...weeks.entries()]
    .map(([monday, inWeek]) => ({
      monday,
      number: isoWeekNumber(monday),
      days: inWeek,
      hours: roundOre(inWeek.reduce((sum, day) => sum + Number(day.hours), 0)),
      sentAt: inWeek.reduce((latest, day) => (day.created_at > latest ? day.created_at : latest), ''),
    }))
    .sort((a, b) => (a.monday < b.monday ? 1 : -1))
}

/**
 * The mark the page leaves on this phone for an ended sick or vab report the
 * person has said they are back from: one per report, and it says nothing
 * but that. Nothing read from the phone is ever written back to it.
 */
const backMark = (reportId: string) => `employee-back-from:${reportId}`

/** How often and how many times the receipts are read again while one is being read. */
const READING_POLL_MS = 3_000
const READING_POLLS_MAX = 40
/** How many lines the start page shows before "show older". */
const SENT_SHOWN = 8

/**
 * The employee's own page, made for a phone: a start page with what there is
 * to do and one list of what was sent in, and a screen for each thing. A
 * receipt is sent with its picture alone, from the button at the bottom of
 * the start page. Sick or vab is said with one press for today, and the page
 * asks the next day whether the person is back; planned leave is two presses
 * in a month; the week's worked time opens filled in as it was last reported.
 * The payslips the employer has sent are there to save, once there is one.
 * A member of an association who is not employed there sees the receipts and
 * nothing of the rest.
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
  /**
   * The absence reports could not be read. The page then does not know
   * whether the person is reported away: nothing is said with one press and
   * no day of the week opens filled in until they are read.
   */
  const [absenceFailed, setAbsenceFailed] = useState(false)
  const today = todayIsoStockholm()
  /** The ended sick or vab reports the person has said they are back from while the page was open. */
  const [backFrom, setBackFrom] = useState<string[]>([])
  const [busy, setBusy] = useState(false)
  const [worked, setWorked] = useState<WorkedReport[]>([])
  /** The OB and overtime rules that pay the person: the week of worked time asks when a break was on the days they depend on it. */
  const [premiumRules, setPremiumRules] = useState<PremiumRule[]>([])
  const [payInputs, setPayInputs] = useState<PayInputReportsState | null>(null)
  /** Null when they could not be read: the screen then says so. */
  const [payslips, setPayslips] = useState<OwnPayslip[] | null>([])
  const [receipts, setReceipts] = useState<ExpenseReport[]>([])
  const [showAll, setShowAll] = useState(false)
  const [notice, setNotice] = useState<string | null>(null)
  // Only the latest load sets the lists: a slow one for an employer the
  // person has since switched away from must not bring its lists back.
  const loadSeq = useRef(0)
  /** Raised whenever the page itself changes the receipts: a read that started before then is dropped. */
  const receiptsEpoch = useRef(0)
  /** The employer the page shows: a receipt whose sending finishes after the person switched leaves this page alone. */
  const shownEmployment = useRef<string | null>(null)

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

  const loadSent = useCallback(async (employment: Pick<Employment, 'id' | 'expenses' | 'kind'>) => {
    const seq = ++loadSeq.current
    const epoch = receiptsEpoch.current
    // Absence, worked time, pay additions and payslips are an employee's: nothing to ask for a member.
    const employed = employment.kind !== 'member'
    const read = async <T,>(path: string): Promise<T | null> => {
      if (!employed) return null
      try {
        const res = await fetch(`/api/account/employments/${employment.id}/${path}`)
        return res.ok ? ((await res.json()) as T) : null
      } catch {
        // No answer: this kind is left out of the start page's list, and its own screen says so when opened.
        return null
      }
    }
    const [absenceBody, workedBody, payBody, payslipBody, receiptRows] = await Promise.all([
      read<{ data: AbsenceReport[] }>('absence-requests'),
      read<{ data: WorkedReport[]; premium_rules: PremiumRule[] }>('worked-hours'),
      read<{ data: NamedPayInputReportRow[]; pay_types: ReportablePayType[] }>('pay-input-reports'),
      read<{ data: OwnPayslip[] }>('payslips'),
      // No answer: the receipts already on the page stay as they are.
      employment.expenses ? loadExpenseReports(employment.id).catch(() => null) : Promise.resolve(null), // kept as they are
    ])
    if (seq !== loadSeq.current) return
    setAbsence(absenceBody?.data ?? [])
    setAbsenceFailed(employed && absenceBody === null)
    setWorked(workedBody?.data ?? [])
    setPremiumRules(workedBody?.premium_rules ?? [])
    setPayInputs(payBody ? { reports: payBody.data, payTypes: payBody.pay_types, failed: false } : { reports: [], payTypes: [], failed: true })
    setPayslips(payslipBody?.data ?? null)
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
    setWorked([])
    setPayInputs(null)
    setPayslips([])
    setReceipts([])
    shownEmployment.current = selected?.id ?? null
    reload()
    // The employment is the key, as for reload.
    // eslint-disable-next-line react-hooks/exhaustive-deps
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
    // The person may switch employer while the picture is on its way: what
    // comes back then belongs to the other employer's page, never this one.
    const employmentId = selected.id
    const switched = () => shownEmployment.current !== employmentId
    try {
      const sent = await sendReceipt(employmentId, file)
      if (switched()) return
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
        const withdrawn = await withdrawReceipt(employmentId, replaces.id).catch(
          (error: unknown): { ok: false; refusal: ReceiptRefusal } => ({ ok: false, refusal: { message: getErrorMessage(error, { locale }) } }),
        )
        if (switched()) return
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
      if (!switched()) setCurrent({ reportId: null, file, sending: false, refusal: getErrorMessage(error, { locale }) })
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
        <LoadError title={tAbsence('page_load_failed')} onRetry={() => void loadEmployments()} />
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
  const employed = selected.kind !== 'member'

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
      if (!report.claim) return t('status_removed', { company })
      return claimMoneyWords(report.claim, t, (day) => dayInWords(day, locale), today)
    }
    if (paidByCompanyCard(report)) return t('status_company_card')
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
        open: () => go({ name: 'absence', id: report.id }),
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
        open: () => go({ name: 'week', monday: week.monday }),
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
  const hasBar = (screen.name === 'home' && offersReceipts) || screen.name === 'receipt' || screen.name === 'leave' || screen.name === 'week'

  // ---- sick or vab: for today, and a question the day after ----
  const awayToday = absenceCovering(absence, today)
  // Asked on a working day only: on a weekend or a public holiday "no" would
  // not mean still sick, and the days it reports are not days of work.
  const asksToday = !absenceFailed && isWorkday(today)
  const awayEnded = asksToday ? absenceJustEnded(absence, today, workedDaysOf(worked)) : null
  /** A report the page itself just made, held at once: the start page never offers the same press twice. */
  const holdAbsence = (report: AbsenceReport) => setAbsence((rows) => [report, ...rows.filter((row) => row.id !== report.id)])
  /** Said on this phone an earlier time: its mark is there. */
  const saidBackBefore = (reportId: string): boolean => {
    try {
      return window.localStorage.getItem(backMark(reportId)) !== null
    } catch {
      // Unreadable or switched off: the page asks again, which is harmless.
      return false
    }
  }
  const askBack = awayEnded && !backFrom.includes(awayEnded.id) && !saidBackBefore(awayEnded.id) ? awayEnded : null
  const sickFrom = awayToday?.absence_type === 'sick' ? sickSince(absence, today) : null
  // A läkarintyg is asked for from the eighth day of a sick period.
  const certificateDue = sickFrom !== null && today >= addDays(sickFrom, 7)
  const sayBack = (report: AbsenceReport) => {
    setBackFrom((ids) => [...ids, report.id])
    try {
      window.localStorage.setItem(backMark(report.id), '1')
    } catch {
      // Not kept on this phone: the page asks once more next time.
    }
  }
  /** Still away: the days since the report ended, up to today, are reported as the same kind. */
  const stillAway = async (report: AbsenceReport) => {
    setBusy(true)
    setNotice(null)
    try {
      const result = await reportAbsence(selected.id, {
        date_from: addDays(report.date_to, 1),
        date_to: today,
        absence_type: report.absence_type,
        hours_per_day: null,
      })
      if (result.ok) holdAbsence(result.report)
      setNotice(result.ok ? t('sent_to', { company }) : getErrorMessage(result.body, { statusCode: result.status, locale }))
      reload()
    } catch (error) {
      setNotice(getErrorMessage(error, { locale }))
    } finally {
      setBusy(false)
    }
  }
  /** The days an absence that stands covers, whole or part, with what it is called: the week of worked time fills none of them in. */
  const awayDays: Record<string, string> = {}
  for (const report of absence) {
    if (report.status === 'withdrawn' || report.status === 'rejected') continue
    for (const day of daysBetween(report.date_from, report.date_to)) awayDays[day] = typeLabel(report.absence_type)
  }
  const shownAbsence = screen.name === 'absence' ? (absence.find((report) => report.id === screen.id) ?? null) : null
  const absencePeriod = (report: AbsenceReport) =>
    report.date_from === report.date_to
      ? dayInWords(report.date_from, locale)
      : tAbsence('range', { from: dayInWords(report.date_from, locale), to: dayInWords(report.date_to, locale) })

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

          {/* Where being sick or home with a sick child stands: today, or whether the person is back. Shown beside a receipt's question, never instead of it. */}
          {absenceFailed && (
            <PhoneNotice alert>
              {tAbsence('load_failed')}
              <Button size="lg" variant="outline" className={cn(PHONE_BUTTON, 'mt-3')} onClick={reload}>
                {t('retry')}
              </Button>
            </PhoneNotice>
          )}
          {awayToday && (
            <div className="mt-4 animate-rise rounded-lg border-hairline p-4">
              <div className="text-base font-medium text-strong">{awayToday.absence_type === 'vab' ? t('away_today_vab') : t('away_today_sick')}</div>
              <div className={PHONE_LEAD}>{t('away_card_lead')}</div>
              {certificateDue && <div className={cn('mt-2', PHONE_LEAD)}>{t('away_certificate', { company })}</div>}
              {awayToday.status === 'pending' && (
                <Button size="lg" variant="outline" className={cn(PHONE_BUTTON, 'mt-3')} onClick={() => go({ name: 'away' })}>
                  {t('away_change')}
                </Button>
              )}
            </div>
          )}
          {askBack && (
            <div className="mt-4 animate-rise rounded-lg border-hairline p-4">
              <div className="text-base font-medium text-strong">{t('back_title')}</div>
              <div className={PHONE_LEAD}>
                {askBack.absence_type === 'vab'
                  ? t('back_lead_vab', { day: dayInWords(askBack.date_to, locale) })
                  : t('back_lead_sick', { day: dayInWords(askBack.date_to, locale) })}
              </div>
              <div className="mt-3 flex flex-col gap-2">
                <Button size="lg" variant="outline" className={PHONE_BUTTON} disabled={busy} onClick={() => sayBack(askBack)}>
                  {t('back_yes')}
                </Button>
                <Button size="lg" variant="outline" className={PHONE_BUTTON} loading={busy} onClick={() => void stillAway(askBack)}>
                  {askBack.absence_type === 'vab' ? t('back_no_vab') : t('back_no_sick')}
                </Button>
              </div>
            </div>
          )}

          {employed && (
            <div className="mt-5 flex flex-col gap-2">
              {!awayToday && !absenceFailed && (
                <Button size="lg" variant="outline" className={PHONE_BUTTON} onClick={() => go({ name: 'away' })}>
                  {t('action_sick')}
                </Button>
              )}
              <Button size="lg" variant="outline" className={PHONE_BUTTON} onClick={() => go({ name: 'leave' })}>
                {t('action_leave')}
              </Button>
              <Button size="lg" variant="outline" className={PHONE_BUTTON} onClick={() => go({ name: 'week' })}>
                {t('action_time')}
              </Button>
              {offersPayInputs && (
                <Button size="lg" variant="outline" className={PHONE_BUTTON} onClick={() => go({ name: 'pay' })}>
                  {t('action_pay')}
                </Button>
              )}
              {(payslips === null || payslips.length > 0) && (
                <Button size="lg" variant="outline" className={PHONE_BUTTON} onClick={() => go({ name: 'payslips' })}>
                  {t('action_payslips')}
                </Button>
              )}
            </div>
          )}
          {!employed && !offersReceipts && <PhoneNotice>{t('expenses_closed', { company })}</PhoneNotice>}

          <h2 className="mt-7 border-b-hairline pb-2 text-xs text-muted-foreground font-medium">{t('list_title')}</h2>
          {sent.length === 0 ? (
            <div className={cn('py-3', PHONE_LEAD)}>{t('list_empty')}</div>
          ) : (
            <ul className="stagger-enter">
              {sentShown.map((row) => (
                <li key={row.key} className="border-b-hairline">
                  <button
                    type="button"
                    onClick={row.open}
                    className={PHONE_LIST_ROW}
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
                className="min-h-11 text-sm text-muted-foreground underline decoration-foreground/25 underline-offset-[3px]"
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

      {screen.name === 'away' && (
        <PhoneScreen key="away" focus={moved}>
          <BackRow label={t('back_start')} onClick={() => home()} />
          <AwayScreen
            employmentId={selected.id}
            company={company}
            today={today}
            absence={absence}
            period={absencePeriod}
            onReported={holdAbsence}
            onWithdrawn={(report) => setAbsence((rows) => rows.filter((row) => row.id !== report.id))}
            onSent={(message) => home(message)}
            onChanged={reload}
            onOpenReport={(report) => go({ name: 'absence', id: report.id })}
            onOtherDay={(kind) => go({ name: 'leave', kind })}
          />
        </PhoneScreen>
      )}

      {screen.name === 'leave' && (
        <PhoneScreen key="leave" focus={moved}>
          <BackRow label={t('back_start')} onClick={() => home()} />
          <LeaveScreen
            key={`${selected.id}:${screen.kind ?? 'leave'}`}
            employmentId={selected.id}
            company={company}
            today={today}
            kind={screen.kind}
            onSent={(message) => home(message)}
          />
        </PhoneScreen>
      )}

      {screen.name === 'absence' && (
        <PhoneScreen key="absence" focus={moved}>
          <BackRow label={t('back_start')} onClick={() => home()} />
          {shownAbsence && (
            <>
              <PhoneTitle title={typeLabel(shownAbsence.absence_type)} lead={absencePeriod(shownAbsence)} />
              <div className={cn('mt-4', PHONE_TEXT)}>{statusWords(shownAbsence.status)}</div>
              {shownAbsence.hours_per_day !== null && (
                <div className={PHONE_LEAD}>{t('absence_hours', { hours: shownAbsence.hours_per_day })}</div>
              )}
              {shownAbsence.note && (
                <div className={cn('mt-2 whitespace-pre-wrap break-words', PHONE_LEAD)} data-ph-mask="">
                  {shownAbsence.note}
                </div>
              )}
              {shownAbsence.decision_note && (
                <div className={cn('mt-2 whitespace-pre-wrap break-words', PHONE_TEXT)}>{shownAbsence.decision_note}</div>
              )}
              {shownAbsence.status === 'pending' && (
                <div className="mt-4">
                  <QuietRow
                    disabled={busy}
                    onClick={() => {
                      setBusy(true)
                      void withdrawAbsence(selected.id, shownAbsence.id)
                        .then((result) =>
                          home(result.ok ? t('absence_withdrawn') : getErrorMessage(result.body, { statusCode: result.status, locale })),
                        )
                        .catch((error: unknown) => setNotice(getErrorMessage(error, { locale })))
                        .finally(() => setBusy(false))
                    }}
                  >
                    {t('absence_withdraw')}
                  </QuietRow>
                </div>
              )}
            </>
          )}
        </PhoneScreen>
      )}

      {screen.name === 'week' && (
        <PhoneScreen key="week" focus={moved}>
          <BackRow label={t('back_start')} onClick={() => home()} />
          <WeekScreen
            key={`${selected.id}:${screen.monday ?? 'now'}`}
            employmentId={selected.id}
            company={company}
            today={today}
            reports={worked}
            premiumRules={premiumRules}
            away={awayDays}
            prefill={!absenceFailed}
            monday={screen.monday}
            onSent={(message) => home(message)}
            onChanged={reload}
          />
        </PhoneScreen>
      )}

      {screen.name === 'pay' && payInputs && (
        <PhoneScreen key="pay" focus={moved}>
          <BackRow label={t('back_start')} onClick={() => home()} />
          <PhoneTitle title={t('action_pay')} />
          <EmployeePayInputSection key={selected.id} employmentId={selected.id} state={payInputs} reload={async () => reload()} />
        </PhoneScreen>
      )}

      {screen.name === 'payslips' && (
        <PhoneScreen key="payslips" focus={moved}>
          <BackRow label={t('back_start')} onClick={() => home()} />
          <PayslipsScreen employmentId={selected.id} company={company} payslips={payslips} onRetry={reload} />
        </PhoneScreen>
      )}
    </StandalonePage>
  )
}
