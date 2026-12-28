'use client'

import * as React from 'react'
import { useTranslations } from 'next-intl'
import { PlusIcon } from '@/components/icons'
import { AttnLine } from '@/components/ui/attn-line'
import { Button } from '@/components/ui/button'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { Input } from '@/components/ui/input'
import { parseComparisonFigureInput } from '@/lib/bokslut/arsredovisning/comparison-figure-amount'
import type { MissingOverviewYear, OverviewYearsState } from '@/lib/bokslut/arsredovisning/flerarsoversikt-years'
import {
  overviewYearDraft,
  readOverviewYearDraft,
  type OverviewAmountField,
  type OverviewYearField,
  type StatedOverviewYear,
  type StatedOverviewYearsPatch,
} from '@/lib/bokslut/arsredovisning/stated-overview-year'
import { fiscalYearName, fiscalYearShortName } from '@/lib/bookkeeping/suggest-fiscal-period'
import { formatDate } from '@/lib/utils'
import { FlowUnitInput } from './fields'
import { SIE_IMPORT_HREF } from './links'

/** One opening of a year's form: opened again, or in another report, it is another one. */
export interface OpenOverviewYear {
  /** The last day of the year. */
  period_end: string
}

/** Which year's form is open. */
export interface OverviewYearFormState {
  /** Null when no form is open. */
  editing: OpenOverviewYear | null
  setEditing: React.Dispatch<React.SetStateAction<OpenOverviewYear | null>>
}

/**
 * The form is held by the page the panel stands in, so an open form holds the
 * page's approval: what is typed is not saved yet. A form whose year the
 * report no longer offers is not open.
 */
export function useOverviewYearForm(state: OverviewYearsState | null): OverviewYearFormState {
  const [editing, setEditing] = React.useState<OpenOverviewYear | null>(null)
  return { editing: state?.missing.some((slot) => slot.period_end === editing?.period_end) ? editing : null, setEditing }
}

/** The first field takes the cursor as the form opens: the button that opened it is gone. */
const focusOnMount = (node: HTMLInputElement | null) => node?.focus()

/** One line of the form: its label, what is wrong with it, and the field. */
function FormLine({ id, label, issue, children }: { id: string; label: string; issue: string | undefined; children: React.ReactNode }) {
  return (
    <div className="flex items-start justify-between gap-3 py-1.5">
      <div className="min-w-0 pt-1.5 text-sm">
        <label htmlFor={id} className="text-strong">
          {label}
        </label>
        {issue ? (
          <div id={`${id}-issue`} className="text-xs font-medium text-attn">
            {issue}
          </div>
        ) : null}
      </div>
      {children}
    </div>
  )
}

function OverviewYearForm({
  slot,
  startFixed,
  k3,
  thousands,
  saving,
  onSave,
  onCancel,
}: {
  slot: MissingOverviewYear
  /** The year's first day is given: its own in Accounted, or where the stated year before it ends. */
  startFixed: boolean
  k3: boolean
  thousands: boolean
  saving: boolean
  onSave: (year: StatedOverviewYear) => void
  onCancel: () => void
}) {
  const t = useTranslations('annualReportFlow.overview_years')
  const tTable = useTranslations('annualReportFlow.directors_report.overview')
  const tCommon = useTranslations('common')
  const id = React.useId()
  // The unit the form opened in: what is typed does not change meaning with the table's switch.
  const [inThousands] = React.useState(thousands)
  const [draft, setDraft] = React.useState(() => overviewYearDraft(slot.period_start, slot.stated, inThousands))
  const [tried, setTried] = React.useState(false)
  const reading = readOverviewYearDraft(draft, {
    periodEnd: slot.period_end,
    stated: slot.stated,
    thousands: inThousands,
    withBalanceSheetTotal: k3,
  })

  const issueOf = (field: OverviewYearField): string | undefined => {
    if (!tried || reading.year) return undefined
    if (reading.empty.includes(field)) return t('missing')
    if (!reading.invalid.includes(field)) return undefined
    if (field === 'period_start') return t('invalid_date', { date: formatDate(slot.period_end) })
    if (field === 'soliditet_pct') return t('invalid_percent')
    if (field === 'balance_sheet_total' && (parseComparisonFigureInput(draft[field]) ?? 0) < 0) return t('invalid_negative_total')
    return inThousands ? t('invalid_thousands') : t('invalid_kronor')
  }
  const fieldProps = (field: OverviewYearField) => {
    const invalid = issueOf(field) !== undefined
    return {
      id: `${id}-${field}`,
      value: draft[field],
      onChange: (event: React.ChangeEvent<HTMLInputElement>) => {
        const { value } = event.target
        setDraft((now) => ({ ...now, [field]: value }))
      },
      disabled: saving,
      'aria-required': true,
      'aria-invalid': invalid || undefined,
      'aria-describedby': invalid ? `${id}-${field}-issue` : undefined,
    }
  }
  // The table's own order and names. A loss and a negative soliditet need the
  // minus sign, which a phone's decimal keypad does not have.
  const amounts: Array<[OverviewAmountField, string]> = [
    ['net_revenue', tTable('revenue')],
    ['result_after_financial', tTable('result')],
    ...(k3 ? [['balance_sheet_total', tTable('balance_sheet_total')] satisfies [OverviewAmountField, string]] : []),
  ]

  return (
    <form
      className="space-y-1"
      onSubmit={(event) => {
        event.preventDefault()
        setTried(true)
        if (reading.year) onSave(reading.year)
      }}
    >
      <div className="text-[13px] font-medium text-strong">{t('form_title', { date: formatDate(slot.period_end) })}</div>
      {startFixed ? (
        <div className="flex items-baseline justify-between gap-3 py-1.5 text-sm">
          <span className="text-strong">{t('start')}</span>
          <span className="date-figures">{formatDate(slot.period_start)}</span>
        </div>
      ) : (
        <FormLine id={`${id}-period_start`} label={t('start')} issue={issueOf('period_start')}>
          <div className="w-[150px] shrink-0">
            <Input type="date" ref={focusOnMount} {...fieldProps('period_start')} />
          </div>
        </FormLine>
      )}
      {amounts.map(([field, label], index) => (
        <FormLine key={field} id={`${id}-${field}`} label={label} issue={issueOf(field)}>
          <FlowUnitInput
            ref={startFixed && index === 0 ? focusOnMount : undefined}
            {...fieldProps(field)}
            unit={inThousands ? 'tkr' : 'kr'}
            className={inThousands ? 'pr-10' : undefined}
            inputMode={field === 'result_after_financial' ? 'text' : 'decimal'}
            wrapperClassName="shrink-0"
          />
        </FormLine>
      ))}
      <FormLine id={`${id}-soliditet_pct`} label={tTable('solidity')} issue={issueOf('soliditet_pct')}>
        <FlowUnitInput {...fieldProps('soliditet_pct')} unit="%" inputMode="text" wrapperClassName="shrink-0" />
      </FormLine>
      <div className="flex items-center gap-2 pt-1.5">
        <Button type="submit" variant="outline" size="toolbar" loading={saving}>
          {tCommon('save')}
        </Button>
        <Button type="button" variant="ghost" size="toolbar" onClick={onCancel} disabled={saving}>
          {tCommon('cancel')}
        </Button>
      </div>
    </form>
  )
}

interface OverviewYearsPanelProps {
  state: OverviewYearsState
  /** The year whose form is open (useOverviewYearForm). */
  form: OverviewYearFormState
  /** A K3 report shows balansomslutning too. */
  k3: boolean
  /** The table shows thousands of kronor: a year's amounts are typed as it shows them. */
  thousands: boolean
  /** The person may write (viewer lock). */
  canWrite: boolean
  /** Why the buttons are locked, for their title. */
  lockedTitle?: string
  /** A version registered at Bolagsverket: nothing changes any more. */
  registered: boolean
  /** The last read of the report failed: `state` can be older than what is stored, so no form opens on it. */
  stale: boolean
  /** Saves the one year that changed and reads the report again. False, a refused save, leaves the form open. */
  onSave: (patch: NonNullable<StatedOverviewYearsPatch>) => Promise<boolean>
}

/**
 * Under the flerårsöversikt: the years it has room for that are not in the
 * books, entered by hand (flerarsoversikt-years.ts). The next missing year is
 * offered, one at a time from the newest; a year entered is changed or, the
 * oldest, taken away. One the report no longer has a place for can only be
 * taken away. A year is saved whole with its Spara button: half a year never
 * prints. Nothing shows when no year is missing.
 */
export function OverviewYearsPanel({
  state,
  form,
  k3,
  thousands,
  canWrite,
  lockedTitle,
  registered,
  stale,
  onSave,
}: OverviewYearsPanelProps) {
  const t = useTranslations('annualReportFlow.overview_years')
  const { dialogProps, confirm } = useDestructiveConfirm()
  const [saving, setSaving] = React.useState(false)
  if (registered) return null

  const stated = state.missing.filter((slot) => slot.stated)
  const oldest = stated.at(-1)
  const next = state.missing.find((slot) => !slot.stated)
  const open = state.missing.find((slot) => slot.period_end === form.editing?.period_end)
  const rows = [
    ...stated.map((slot) => ({ periodEnd: slot.period_end, year: fiscalYearShortName(slot.name), shown: true, removable: slot === oldest })),
    ...state.unplaced.map(({ period_start, period_end }) => ({
      periodEnd: period_end,
      year: fiscalYearShortName(fiscalYearName(period_start, period_end)),
      shown: false,
      removable: true,
    })),
  ]
  const importPrevious = state.previous_year_missing && canWrite
  if (rows.length === 0 && !next && !importPrevious) return null

  const locked = !canWrite || saving || stale || open !== undefined
  const lockTitle = canWrite ? undefined : lockedTitle
  const save = async (patch: NonNullable<StatedOverviewYearsPatch>) => {
    setSaving(true)
    try {
      return await onSave(patch)
    } finally {
      setSaving(false)
    }
  }
  const saveYear = async ({ period_end, ...figures }: StatedOverviewYear) => {
    const opened = form.editing
    // Its own form only: another one can have been opened while the save was on its way.
    if (await save({ [period_end]: figures })) form.setEditing((now) => (now === opened ? null : now))
  }
  const remove = (periodEnd: string, year: string) => {
    void confirm(
      { title: t('remove_title', { year }), description: t('remove_body', { year }), confirmLabel: t('remove') },
      async () => {
        await save({ [periodEnd]: null })
      },
    )
  }

  return (
    <div className="space-y-3">
      {importPrevious ? (
        <AttnLine tone="info" action={{ label: t('import'), href: SIE_IMPORT_HREF }}>
          {t('previous_missing')}
        </AttnLine>
      ) : null}
      {rows.length > 0 ? (
        <div>
          {rows.map(({ periodEnd, year, shown, removable }) => (
            <div key={periodEnd} className="flex items-center justify-between gap-3 border-b-hairline py-1.5 text-[13px]">
              <div className="min-w-0">
                <span className="text-strong">{year}</span>{' '}
                <span className="text-muted-foreground">{t(shown ? 'stated' : 'stated_unplaced')}</span>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                {shown ? (
                  <Button
                    variant="ghost"
                    size="toolbar"
                    onClick={() => form.setEditing({ period_end: periodEnd })}
                    disabled={locked}
                    title={lockTitle}
                    aria-label={t('edit_label', { year })}
                  >
                    {t('edit')}
                  </Button>
                ) : null}
                {removable ? (
                  <Button
                    variant="ghost"
                    size="toolbar"
                    onClick={() => remove(periodEnd, year)}
                    disabled={locked}
                    title={lockTitle}
                    aria-label={t('remove_label', { year })}
                  >
                    {t('remove')}
                  </Button>
                ) : null}
              </div>
            </div>
          ))}
        </div>
      ) : null}
      {next ? <p className="text-xs leading-[18px] text-pretty text-muted-foreground">{t('lead')}</p> : null}
      {open ? (
        <OverviewYearForm
          key={open.period_end}
          slot={open}
          // Moved, the first day would leave the year stated before this one without its place.
          startFixed={open.recorded || (open.stated !== null && open !== oldest)}
          k3={k3}
          thousands={thousands}
          saving={saving}
          onSave={(year) => void saveYear(year)}
          onCancel={() => form.setEditing(null)}
        />
      ) : next ? (
        <Button
          variant="outline"
          size="toolbar"
          onClick={() => form.setEditing({ period_end: next.period_end })}
          disabled={locked}
          title={lockTitle}
        >
          <PlusIcon className="h-4 w-4" aria-hidden="true" />
          {t('add', { year: fiscalYearShortName(next.name) })}
        </Button>
      ) : null}
      <DestructiveConfirmDialog {...dialogProps} />
    </div>
  )
}
