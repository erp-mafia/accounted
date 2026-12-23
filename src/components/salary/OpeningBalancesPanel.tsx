'use client'

/**
 * Ingående saldon (payroll cutover) section on the employee detail page.
 *
 * Mid-year switchers from another payroll system enter per-employee state
 * here: YTD accumulators, vacation balances (incl. sparade dagar per
 * origin year), opening semesterlöneskuld SEK, and the karens adjustment.
 * Locked once the employee has a booked salary run; the lock self-releases
 * if that run is corrected. Only the förskott pool and the förskottsskuld
 * stay editable then: no booked run was calculated from them. An employee
 * locked before any balances exist gets just those two fields, saved as an
 * advance_only row that holds nothing else (lib/salary/opening-balances.ts).
 */

import { useEffect, useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { formatDate } from '@/lib/utils'
import { DetailSection } from '@/components/ui/detail-section'
import { HelpPopover } from '@/components/ui/help-popover'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { LoadError } from '@/components/ui/empty-state'
import { SettingsGroup, SettingsInput, SettingsRow } from '@/components/settings/SettingsRows'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { useBranding } from '@/lib/branding/brand-context'
import { stockholmYearMonth } from '@/lib/dates/iso'

/** First day of the current Stockholm month: the cutover_date of a new
 *  advance_only row, which puts the förskott in the current vacation year. */
function firstOfCurrentMonth(): string {
  const { year, month } = stockholmYearMonth()
  return `${year}-${String(month).padStart(2, '0')}-01`
}

interface OpeningBalancesData {
  cutover_date: string
  ytd_gross: number
  ytd_tax: number
  /** null = unknown historical net (set over the API; the payslip prints "Underlag saknas"). */
  ytd_net: number | null
  vacation_paid_days_remaining: number
  vacation_days_taken_this_year: number
  vacation_saved_days_by_year: Record<string, number>
  opening_semester_liability: number
  opening_semester_liability_avgifter: number
  karens_periods_adjustment: number
  vacation_as_of_date?: string | null
  vacation_unpaid_days_remaining?: number
  vacation_advance_days_remaining?: number
  vacation_extra_paid_days_remaining?: number
  opening_advance_vacation_debt?: number
  /** Added after the first booked run: only the förskott is set. */
  advance_only?: boolean
  locked: boolean
  locked_by_run_id: string | null
}

const currentYear = stockholmYearMonth().year
/** Sparade dagar origin years: Semesterlagen allows saving max 5 years. */
const SAVED_YEARS = Array.from({ length: 5 }, (_, i) => String(currentYear - 1 - i))

// Numeric and date fields are sized by their content, not by the row.
const FIELD_CLASS = 'max-w-44 flex-none tabular-nums'

interface PanelValues {
  cutoverDate: string
  ytdGross: string
  ytdTax: string
  ytdNet: string
  daysRemaining: string
  daysTaken: string
  savedByYear: Record<string, string>
  liability: string
  liabilityAvgifter: string
  karens: string
  /** Empty = the day before the cutover date (stored as null). */
  vacationAsOf: string
  daysExtraPaid: string
  daysUnpaid: string
  daysAdvance: string
  advanceDebt: string
}

const EMPTY_VALUES: PanelValues = {
  cutoverDate: `${currentYear}-01-01`,
  ytdGross: '',
  ytdTax: '',
  ytdNet: '',
  daysRemaining: '',
  daysTaken: '',
  savedByYear: {},
  liability: '',
  liabilityAvgifter: '',
  karens: '',
  vacationAsOf: '',
  daysExtraPaid: '',
  daysUnpaid: '',
  daysAdvance: '',
  advanceDebt: '',
}

/** Empty string for 0 and absent pools so the panel stays clean for legacy rows. */
function poolValue(days: number | undefined): string {
  return days ? String(days) : ''
}

/**
 * Stable serialization of the panel's field values, used to gate the save
 * button on actual edits. Empty saved-days entries equal absent entries, so
 * typing into a year and clearing it again returns the panel to clean.
 */
function fingerprint(v: PanelValues): string {
  const saved = Object.entries(v.savedByYear)
    .filter(([, days]) => days.trim() !== '')
    .sort(([a], [b]) => a.localeCompare(b))
  return JSON.stringify({ ...v, savedByYear: saved })
}

export function OpeningBalancesPanel({ employeeId, canWrite }: { employeeId: string; canWrite: boolean }) {
  const t = useTranslations('salary_employee')
  const { appName } = useBranding()
  const { toast } = useToast()
  const [loading, setLoading] = useState(true)
  // The read failed: never show the empty form then, since a save from it
  // would write over balances that exist but did not load.
  const [loadFailed, setLoadFailed] = useState(false)
  const [reloadKey, setReloadKey] = useState(0)
  const [saving, setSaving] = useState(false)
  // A save that failed says so beside its button (RowFailure), never in a toast.
  const [failure, setFailure] = useState<string | null>(null)
  const [locked, setLocked] = useState(false)
  const [lockedByRunId, setLockedByRunId] = useState<string | null>(null)
  const [hasRow, setHasRow] = useState(false)
  const [advanceOnly, setAdvanceOnly] = useState(false)
  // Collapsed by default: this is a one-time form for switching payroll
  // system, and 14 empty input rows on every employee is clutter. Opens by
  // itself once balances exist, so stored values are never hidden.
  const [expanded, setExpanded] = useState<boolean | null>(null)

  const [cutoverDate, setCutoverDate] = useState(`${currentYear}-01-01`)
  const [ytdGross, setYtdGross] = useState('')
  const [ytdTax, setYtdTax] = useState('')
  const [ytdNet, setYtdNet] = useState('')
  const [daysRemaining, setDaysRemaining] = useState('')
  const [daysTaken, setDaysTaken] = useState('')
  const [savedByYear, setSavedByYear] = useState<Record<string, string>>({})
  const [liability, setLiability] = useState('')
  const [liabilityAvgifter, setLiabilityAvgifter] = useState('')
  const [karens, setKarens] = useState('')
  const [vacationAsOf, setVacationAsOf] = useState('')
  const [daysExtraPaid, setDaysExtraPaid] = useState('')
  const [daysUnpaid, setDaysUnpaid] = useState('')
  const [daysAdvance, setDaysAdvance] = useState('')
  const [advanceDebt, setAdvanceDebt] = useState('')
  // A stored null ytd_net (unknown historical net, set over the API) must
  // survive a save the user did not touch it in: an empty field then keeps
  // sending null instead of silently turning "unknown" into 0.
  const [ytdNetUnknown, setYtdNetUnknown] = useState(false)
  // Fingerprint of the last loaded/saved values: the save button stays
  // disabled until the fields actually differ from it.
  const [baseline, setBaseline] = useState(() => fingerprint(EMPTY_VALUES))

  useEffect(() => {
    async function load() {
      setLoading(true)
      setLoadFailed(false)
      try {
        const res = await fetch(`/api/salary/employees/${employeeId}/opening-balances`)
        if (!res.ok) {
          setLoadFailed(true)
          return
        }
        const body = (await res.json()) as {
          data: OpeningBalancesData | null
          locked?: boolean
          locked_by_run_id?: string | null
        }
        const { data } = body
        // Top-level lock state is reported with or without a stored row: an
        // employee with a booked run cannot get balances set either way.
        setLocked(Boolean(body.locked ?? data?.locked))
        setLockedByRunId(body.locked_by_run_id ?? data?.locked_by_run_id ?? null)
        if (data) {
          const values: PanelValues = {
            cutoverDate: data.cutover_date,
            ytdGross: String(data.ytd_gross),
            ytdTax: String(data.ytd_tax),
            ytdNet: data.ytd_net === null ? '' : String(data.ytd_net),
            daysRemaining: String(data.vacation_paid_days_remaining),
            daysTaken: String(data.vacation_days_taken_this_year ?? 0),
            savedByYear: Object.fromEntries(
              Object.entries(data.vacation_saved_days_by_year ?? {}).map(([y, d]) => [y, String(d)]),
            ),
            liability: String(data.opening_semester_liability),
            liabilityAvgifter: String(data.opening_semester_liability_avgifter),
            karens: String(data.karens_periods_adjustment),
            vacationAsOf: data.vacation_as_of_date ?? '',
            daysExtraPaid: poolValue(data.vacation_extra_paid_days_remaining),
            daysUnpaid: poolValue(data.vacation_unpaid_days_remaining),
            daysAdvance: poolValue(data.vacation_advance_days_remaining),
            advanceDebt: poolValue(data.opening_advance_vacation_debt),
          }
          setHasRow(true)
          setAdvanceOnly(data.advance_only === true)
          setYtdNetUnknown(data.ytd_net === null)
          setCutoverDate(values.cutoverDate)
          setYtdGross(values.ytdGross)
          setYtdTax(values.ytdTax)
          setYtdNet(values.ytdNet)
          setDaysRemaining(values.daysRemaining)
          setDaysTaken(values.daysTaken)
          setSavedByYear(values.savedByYear)
          setLiability(values.liability)
          setLiabilityAvgifter(values.liabilityAvgifter)
          setKarens(values.karens)
          setVacationAsOf(values.vacationAsOf)
          setDaysExtraPaid(values.daysExtraPaid)
          setDaysUnpaid(values.daysUnpaid)
          setDaysAdvance(values.daysAdvance)
          setAdvanceDebt(values.advanceDebt)
          setBaseline(fingerprint(values))
        }
      } catch {
        setLoadFailed(true)
      } finally {
        setLoading(false)
      }
    }
    load()
  }, [employeeId, reloadKey])

  const currentValues: PanelValues = {
    cutoverDate,
    ytdGross,
    ytdTax,
    ytdNet,
    daysRemaining,
    daysTaken,
    savedByYear,
    liability,
    liabilityAvgifter,
    karens,
    vacationAsOf,
    daysExtraPaid,
    daysUnpaid,
    daysAdvance,
    advanceDebt,
  }
  const dirty = fingerprint(currentValues) !== baseline
  // Locked with no cutover row (none yet, or one holding only the förskott):
  // the panel offers the förskott pool and the förskottsskuld alone.
  const advanceView = locked && (!hasRow || advanceOnly)

  async function handleSave() {
    setFailure(null)
    setSaving(true)
    const saved: Record<string, number> = {}
    for (const [year, value] of Object.entries(savedByYear)) {
      const days = parseFloat(value)
      if (Number.isFinite(days) && days > 0) saved[year] = days
    }

    // A network failure rejects the fetch: the finally lets the user retry.
    try {
      const res = await fetch(`/api/salary/employees/${employeeId}/opening-balances`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          cutover_date: advanceView && !hasRow ? firstOfCurrentMonth() : cutoverDate,
          ytd_gross: parseFloat(ytdGross) || 0,
          ytd_tax: parseFloat(ytdTax) || 0,
          ytd_net: ytdNetUnknown && ytdNet.trim() === '' ? null : parseFloat(ytdNet) || 0,
          vacation_paid_days_remaining: parseFloat(daysRemaining) || 0,
          vacation_days_taken_this_year: parseFloat(daysTaken) || 0,
          vacation_saved_days_by_year: saved,
          opening_semester_liability: parseFloat(liability) || 0,
          opening_semester_liability_avgifter: parseFloat(liabilityAvgifter) || 0,
          karens_periods_adjustment: parseInt(karens, 10) || 0,
          vacation_as_of_date: vacationAsOf.trim() === '' ? null : vacationAsOf,
          vacation_extra_paid_days_remaining: parseFloat(daysExtraPaid) || 0,
          vacation_unpaid_days_remaining: parseFloat(daysUnpaid) || 0,
          vacation_advance_days_remaining: parseFloat(daysAdvance) || 0,
          opening_advance_vacation_debt: parseFloat(advanceDebt) || 0,
        }),
      })

      if (res.ok) {
        const saved = ((await res.json().catch(() => null)) as { data?: OpeningBalancesData } | null)?.data
        setHasRow(true)
        if (saved) {
          setAdvanceOnly(saved.advance_only === true)
          setCutoverDate(saved.cutover_date)
        }
        setBaseline(fingerprint(saved ? { ...currentValues, cutoverDate: saved.cutover_date } : currentValues))
        toast({ title: t('opening_balances_saved') })
      } else {
        const result = await res.json().catch(() => null)
        setFailure(`${t('opening_balances_save_failed')}: ${getErrorMessage(result, { statusCode: res.status })}`)
      }
    } catch (error) {
      setFailure(`${t('opening_balances_save_failed')}: ${getErrorMessage(error)}`)
    } finally {
      setSaving(false)
    }
  }

  if (loading) {
    return (
      <DetailSection kicker={t('opening_balances_title')}>
        <LateReveal className="space-y-3">
          <Skeleton className="h-4 w-full" />
          <Skeleton className="h-4 w-2/3" />
        </LateReveal>
      </DetailSection>
    )
  }

  if (loadFailed) {
    return (
      <DetailSection kicker={t('opening_balances_title')}>
        <LoadError onRetry={() => setReloadKey((key) => key + 1)} />
      </DetailSection>
    )
  }

  const readOnly = locked || !canWrite
  // The förskott stays editable after the lock.
  const advanceReadOnly = !canWrite
  const open = expanded ?? hasRow

  const lockedRunLink = lockedByRunId ? (
    <>
      {' '}
      <Link
        href={`/salary/runs/${lockedByRunId}`}
        className="underline underline-offset-[3px] hover:text-foreground"
      >
        {t('opening_balances_locked_open_run')}
      </Link>
    </>
  ) : null

  const advanceDebtRow = (
    <SettingsRow
      label={t('opening_balances_advance_debt')}
      htmlFor="ob-advance-debt"
      help={t('opening_balances_advance_debt_hint')}
      align="baseline"
      borderless={advanceView}
    >
      <SettingsInput id="ob-advance-debt" type="number" min={0} step={0.01} value={advanceDebt}
        onChange={(e) => setAdvanceDebt(e.target.value)} disabled={advanceReadOnly} className={FIELD_CLASS} />
    </SettingsRow>
  )

  const saveButton = canWrite && (
    <div className="mt-4 flex flex-wrap items-center justify-end gap-x-3 gap-y-1">
      <RowFailure className="min-w-0 flex-1">{failure}</RowFailure>
      <Button loading={saving} type="submit" disabled={saving || !dirty}>
        {saving
          ? t('opening_balances_saving')
          : hasRow
            ? t('opening_balances_update')
            : t('opening_balances_save')}
      </Button>
    </div>
  )

  if (advanceView) {
    return (
      <form
        onSubmit={(e) => {
          e.preventDefault()
          handleSave()
        }}
      >
        <DetailSection
          kicker={t('opening_balances_title')}
          help={<HelpPopover>{t('opening_balances_description', { appName })}</HelpPopover>}
        >
          <p className="mb-3 text-sm text-muted-foreground">
            {t('opening_balances_locked_none')}
            {lockedRunLink}
          </p>
          <SettingsRow
            label={t('opening_balances_days_advance_granted')}
            htmlFor="ob-days-advance"
            help={t('opening_balances_days_advance_granted_hint', { appName })}
            align="baseline"
          >
            <SettingsInput id="ob-days-advance" type="number" min={0} max={40} step={0.5} value={daysAdvance}
              onChange={(e) => setDaysAdvance(e.target.value)} disabled={advanceReadOnly} className={FIELD_CLASS} />
          </SettingsRow>
          {advanceDebtRow}
          {saveButton}
        </DetailSection>
      </form>
    )
  }

  return (
    /* Own form: this section is its own save scope. It must never be nested
       inside another form (invalid HTML, and its submit would leak). The
       save button closes the expanded form and is a submit, so Enter in any
       field saves too. */
    <form
      onSubmit={(e) => {
        e.preventDefault()
        handleSave()
      }}
    >
      <DetailSection
        kicker={t('opening_balances_title')}
        help={<HelpPopover>{t('opening_balances_description', { appName })}</HelpPopover>}
        aside={
          <Button
            type="button"
            variant="outline"
            className="-my-1"
            aria-expanded={open}
            onClick={() => setExpanded(!open)}
          >
            {open ? t('opening_balances_hide') : t('opening_balances_show')}
          </Button>
        }
      >
        {!open ? (
          <p className="text-sm text-muted-foreground">
            {hasRow
              ? t('opening_balances_collapsed_set', { date: formatDate(cutoverDate) })
              : t('opening_balances_collapsed_none')}
          </p>
        ) : (
        <>
        {locked && (
          <p className="mb-3 text-sm text-muted-foreground">
            {t('opening_balances_locked_notice')}
            {lockedRunLink}
          </p>
        )}

        <SettingsRow
          label={t('opening_balances_cutover_date')}
          htmlFor="ob-cutover"
          help={t('opening_balances_cutover_hint', { appName })}
          align="baseline"
        >
          <SettingsInput
            id="ob-cutover"
            type="date"
            value={cutoverDate}
            onChange={(e) => setCutoverDate(e.target.value)}
            disabled={readOnly}
            className={FIELD_CLASS}
          />
        </SettingsRow>
        <SettingsRow
          label={t('opening_balances_karens')}
          htmlFor="ob-karens"
          help={t('opening_balances_karens_hint')}
          align="baseline"
        >
          <SettingsInput
            id="ob-karens"
            type="number"
            min={0}
            max={10}
            step={1}
            value={karens}
            onChange={(e) => setKarens(e.target.value)}
            disabled={readOnly}
            className={FIELD_CLASS}
          />
        </SettingsRow>

        <SettingsGroup label={t('opening_balances_ytd_heading')} className="pt-6">
          <SettingsRow label={t('opening_balances_ytd_gross')} htmlFor="ob-ytd-gross" align="baseline">
            <SettingsInput id="ob-ytd-gross" type="number" min={0} value={ytdGross}
              onChange={(e) => setYtdGross(e.target.value)} disabled={readOnly} className={FIELD_CLASS} />
          </SettingsRow>
          <SettingsRow label={t('opening_balances_ytd_tax')} htmlFor="ob-ytd-tax" align="baseline">
            <SettingsInput id="ob-ytd-tax" type="number" min={0} value={ytdTax}
              onChange={(e) => setYtdTax(e.target.value)} disabled={readOnly} className={FIELD_CLASS} />
          </SettingsRow>
          <SettingsRow label={t('opening_balances_ytd_net')} htmlFor="ob-ytd-net" align="baseline">
            <SettingsInput id="ob-ytd-net" type="number" min={0} value={ytdNet}
              onChange={(e) => setYtdNet(e.target.value)} disabled={readOnly} className={FIELD_CLASS} />
          </SettingsRow>
        </SettingsGroup>

        <SettingsGroup label={t('opening_balances_vacation_heading')} className="pt-6">
          <SettingsRow
            label={t('opening_balances_vacation_as_of')}
            htmlFor="ob-vacation-as-of"
            help={t('opening_balances_vacation_as_of_hint')}
            align="baseline"
          >
            <SettingsInput
              id="ob-vacation-as-of"
              type="date"
              value={vacationAsOf}
              onChange={(e) => setVacationAsOf(e.target.value)}
              disabled={readOnly}
              className={FIELD_CLASS}
            />
          </SettingsRow>
          <SettingsRow label={t('opening_balances_days_remaining')} htmlFor="ob-days-remaining" align="baseline">
            <SettingsInput id="ob-days-remaining" type="number" min={0} max={40} step={0.5} value={daysRemaining}
              onChange={(e) => setDaysRemaining(e.target.value)} disabled={readOnly} className={FIELD_CLASS} />
          </SettingsRow>
          <SettingsRow
            label={t('opening_balances_days_taken')}
            htmlFor="ob-days-taken"
            help={t('opening_balances_days_taken_hint')}
            align="baseline"
          >
            <SettingsInput id="ob-days-taken" type="number" min={0} max={40} step={0.5} value={daysTaken}
              onChange={(e) => setDaysTaken(e.target.value)} disabled={readOnly} className={FIELD_CLASS} />
          </SettingsRow>
          <SettingsRow
            label={t('opening_balances_days_extra_paid')}
            htmlFor="ob-days-extra-paid"
            help={t('opening_balances_days_extra_paid_hint')}
            align="baseline"
          >
            <SettingsInput id="ob-days-extra-paid" type="number" min={0} max={40} step={0.5} value={daysExtraPaid}
              onChange={(e) => setDaysExtraPaid(e.target.value)} disabled={readOnly} className={FIELD_CLASS} />
          </SettingsRow>
          <SettingsRow
            label={t('opening_balances_days_unpaid')}
            htmlFor="ob-days-unpaid"
            help={t('opening_balances_days_unpaid_hint')}
            align="baseline"
          >
            <SettingsInput id="ob-days-unpaid" type="number" min={0} max={40} step={0.5} value={daysUnpaid}
              onChange={(e) => setDaysUnpaid(e.target.value)} disabled={readOnly} className={FIELD_CLASS} />
          </SettingsRow>
          {/* An advance_only row holds a granted pool with no as-of date: every
              advance day booked in its vacation year counts against it. */}
          <SettingsRow
            label={advanceOnly ? t('opening_balances_days_advance_granted') : t('opening_balances_days_advance')}
            htmlFor="ob-days-advance"
            help={
              advanceOnly
                ? t('opening_balances_days_advance_granted_hint', { appName })
                : t('opening_balances_days_advance_hint')
            }
            align="baseline"
          >
            <SettingsInput id="ob-days-advance" type="number" min={0} max={40} step={0.5} value={daysAdvance}
              onChange={(e) => setDaysAdvance(e.target.value)} disabled={advanceReadOnly} className={FIELD_CLASS} />
          </SettingsRow>
          <SettingsRow label={t('opening_balances_liability')} htmlFor="ob-liability" align="baseline">
            <SettingsInput id="ob-liability" type="number" min={0} value={liability}
              onChange={(e) => setLiability(e.target.value)} disabled={readOnly} className={FIELD_CLASS} />
          </SettingsRow>
          <SettingsRow label={t('opening_balances_liability_avgifter')} htmlFor="ob-liability-avgifter" align="baseline">
            <SettingsInput id="ob-liability-avgifter" type="number" min={0} value={liabilityAvgifter}
              onChange={(e) => setLiabilityAvgifter(e.target.value)} disabled={readOnly} className={FIELD_CLASS} />
          </SettingsRow>
          {advanceDebtRow}
        </SettingsGroup>

        <SettingsGroup
          label={t('opening_balances_saved_heading')}
          help={t('opening_balances_saved_hint')}
          className="pt-6"
        >
          {SAVED_YEARS.map((year, index) => (
            <SettingsRow
              key={year}
              label={<span className="tabular-nums">{year}</span>}
              htmlFor={`ob-saved-${year}`}
              align="baseline"
              borderless={index === SAVED_YEARS.length - 1}
            >
              <SettingsInput
                id={`ob-saved-${year}`}
                type="number"
                min={0}
                max={40}
                step={0.5}
                value={savedByYear[year] ?? ''}
                onChange={(e) => setSavedByYear((prev) => ({ ...prev, [year]: e.target.value }))}
                disabled={readOnly}
                className={FIELD_CLASS}
              />
            </SettingsRow>
          ))}
        </SettingsGroup>

        {saveButton}
        </>
        )}
      </DetailSection>
    </form>
  )
}
