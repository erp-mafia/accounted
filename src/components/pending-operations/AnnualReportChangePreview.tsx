'use client'

import { Fragment, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { stagedChangeRows, type AnnualReportChangeRow, type ChangeValue } from '@/lib/bokslut/arsredovisning/change-rows'
import { cn, formatCurrency } from '@/lib/utils'
import { Fact, FactGroupLabel, FactList, STACKED_TEXT, ValueChange } from './preview-parts'

const NUMBER = new Intl.NumberFormat('sv-SE')

/** What the report fills in itself, from the books or with a standard text, while nothing is stated. */
const AUTOMATIC_WHEN_UNSET: ReadonlySet<string> = new Set([
  'description',
  'important_events',
  'resultatdisposition',
  'medelantal_anstallda_override',
  'note_overrides',
  'comparison_figures',
])

/** A label and its value longer than this together do not fit beside each other on a phone. */
const ONE_LINE = 44

const isLongText = (value: ChangeValue | undefined): boolean =>
  typeof value === 'string' && (value.length > STACKED_TEXT || value.includes('\n'))

/**
 * update_arsredovisning_narrative and update_arsredovisning_compliance: the
 * räkenskapsår by name and dates, then every value the approval changes, what
 * it holds struck before what it becomes. A field without a name of its own
 * still stands, under its key: nothing the approval changes is left out.
 */
export function AnnualReportChangePreview({ data, detail = false }: { data: Record<string, unknown>; detail?: boolean }) {
  const t = useTranslations('annualReportChanges')
  const tOpinion = useTranslations('annualReportStudio')
  const rows = stagedChangeRows(data)
  const year = data.fiscal_year as { name: string; period_start: string; period_end: string } | undefined
  const fields = [...new Set(rows.map((row) => row.field))]

  const say = ({ field, unit }: AnnualReportChangeRow, value: ChangeValue | undefined): string => {
    if (value === null || value === undefined) return t(AUTOMATIC_WHEN_UNSET.has(field) ? 'automatic' : 'not_set')
    if (value === '') return t('blank')
    if (typeof value === 'boolean') return value ? t('yes') : t('no')
    if (typeof value === 'number') {
      if (unit === 'kr') return formatCurrency(value)
      return unit === 'percent' ? `${NUMBER.format(value)} %` : NUMBER.format(value)
    }
    if (field === 'auditor_opinion' && tOpinion.has(`auditor_opinion_options.${value}`)) {
      return tOpinion(`auditor_opinion_options.${value}`)
    }
    return t.has(`value.${field}.${value}`) ? t(`value.${field}.${value}`) : value
  }

  const content = (row: AnnualReportChangeRow): ReactNode => {
    const after = say(row, row.after)
    if (row.renewed) return t('confirmed_again')
    if (row.unchanged) return row.after === null ? t('unchanged') : t('unchanged_value', { value: after })
    if (!('before' in row)) return isLongText(row.after) ? <LongText detail={detail}>{after}</LongText> : after
    const before = say(row, row.before)
    if (!isLongText(row.before) && !isLongText(row.after)) return <ValueChange before={before} after={after} />
    return (
      <span className="block space-y-1 text-left">
        <LongText detail={detail} removed>{before}</LongText>
        <LongText detail={detail}>{after}</LongText>
      </span>
    )
  }

  const name = (field: string) => (t.has(`field.${field}`) ? t(`field.${field}`) : field)
  const fact = (row: AnnualReportChangeRow, label: string, key: string, nested = false) => {
    const values = 'before' in row && !row.unchanged ? `${say(row, row.before)} → ${say(row, row.after)}` : say(row, row.after)
    return (
      <Fact
        key={key}
        label={label}
        nested={nested}
        numeric={typeof (row.after ?? row.before) === 'number'}
        textLength={label.length + values.length > ONE_LINE ? STACKED_TEXT + 1 : undefined}
      >
        {content(row)}
      </Fact>
    )
  }

  return (
    <div className="space-y-2 text-sm">
      <FactList compactClassName="grid-cols-[minmax(0,2fr)_minmax(0,3fr)]">
        {year && (
          <Fact label={t('fiscal_year')}>{t('fiscal_year_value', { name: year.name, start: year.period_start, end: year.period_end })}</Fact>
        )}
        {fields.map((field) => {
          const own = rows.filter((row) => row.field === field)
          if (own.every((row) => row.part === undefined)) return own.map((row) => fact(row, name(field), field))
          return (
            <Fragment key={field}>
              <FactGroupLabel>{name(field)}</FactGroupLabel>
              {own.map((row, index) => fact(row, row.part ?? name(field), `${field}-${index}`, true))}
            </Fragment>
          )
        })}
      </FactList>
      {data.clears_narrative_confirmation === true && <p className="text-xs text-muted-foreground">{t('clears_confirmation')}</p>}
    </div>
  )
}

/** A text as it is written, line breaks included. Outside the review panel a long one scrolls in its place: it is never cut. */
function LongText({ children, detail, removed = false }: { children: string; detail: boolean; removed?: boolean }) {
  const className = cn('block whitespace-pre-wrap', removed ? 'text-muted-foreground' : 'no-underline', !detail && 'max-h-48 overflow-y-auto')
  const focus = detail ? {} : { tabIndex: 0 }
  return removed ? (
    <del className={className} {...focus}>{children}</del>
  ) : (
    <ins className={className} {...focus}>{children}</ins>
  )
}
