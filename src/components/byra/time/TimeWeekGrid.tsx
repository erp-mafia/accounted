'use client'

import { Fragment, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { LIST_BLEED_CLASS, TD_CLASS, TH_CLASS, TOTAL_TD_CLASS } from '@/components/ui/dry-table'
import { RowFailure } from '@/components/ui/row-failure'
import { PlusIcon } from '@/components/icons'
import { cn } from '@/lib/utils'
import { dayHeading, shortWeekday } from '@/lib/byra/tasks/format'
import { formatHours, parseHoursInput, sumHours } from '@/lib/byra/time/hours'
import { buildTimeGrid, lineKey, weekDays, type TimeGridRow, type TimeLine, type TimeWeekSums } from '@/lib/byra/time/week'
import type { ByraTimePageData } from '@/lib/byra/time/load'
import type { TimeEntryRow } from '@/lib/byra/time/write'
import { TimeLineFields, useLineName, type DraftLine } from './TimeLineFields'
import type { TimeRegister } from './use-time-register'

/** Text that empties a cell: nothing, or zero hours. */
const EMPTIES = /^0*(?:[.,:]0*)?$/

interface TimeWeekGridProps {
  data: ByraTimePageData
  entries: TimeEntryRow[]
  sums: TimeWeekSums
  register: Pick<TimeRegister, 'create' | 'update'>
  /** Removes the entry, asking first when it has a note. Null when that is settled (gone, or kept by the person), else why not. */
  onRemove: (entry: TimeEntryRow) => Promise<string | null>
  /** Shows the day's entries one by one: a cell with several is changed there. */
  onOpenList: () => void
  /** Opens with the fields of a new row showing. */
  startAdding?: boolean
}

/**
 * The person's week: a row per client and activity, a cell per day. A cell
 * saves when it is left or on Enter; what could not be saved stays as typed,
 * with the reason under its row.
 */
export function TimeWeekGrid({ data, entries, sums, register, onRemove, onOpenList, startAdding = false }: TimeWeekGridProps) {
  const t = useTranslations('byra_time')
  const locale = useLocale()
  const nameOf = useLineName()
  const [added, setAdded] = useState<TimeLine[]>([])
  const [adding, setAdding] = useState(startAdding)
  const [refusals, setRefusals] = useState<ReadonlyMap<string, string>>(new Map())
  const locked = data.lockedAt !== null
  const days = weekDays(data.weekStart)
  const rows = buildTimeGrid(entries, data.weekStart, locked ? [] : [...data.carried, ...added])
  const newest = added.length > 0 ? lineKey(added[added.length - 1]!) : null
  const focusDay = data.isCurrentWeek ? data.today : days[0]!

  const setRefusal = (key: string, reason: string | null) =>
    setRefusals((prev) => {
      const next = new Map(prev)
      if (reason) next.set(key, reason)
      else next.delete(key)
      return next
    })

  /** Saves what a cell says. True when the cell can show the saved hours again. */
  async function commit(row: TimeGridRow, date: string, cell: TimeEntryRow[], text: string): Promise<boolean> {
    const [entry] = cell
    let refused: string | null = null
    if (EMPTIES.test(text)) refused = entry ? await onRemove(entry) : null
    else {
      const hours = parseHoursInput(text)
      if (hours === null) refused = t('bad_hours')
      else refused = await (entry ? register.update(entry.id, { hours }) : register.create({ ...row.line, date, hours }))
    }
    setRefusal(row.key, refused)
    return !refused
  }

  return (
    <div className="space-y-3">
      <div className={LIST_BLEED_CLASS}>
        <table className="w-full table-fixed text-sm">
          <colgroup>
            <col />
            {days.map((day) => (
              <col key={day} className="w-16" />
            ))}
            <col className="w-20" />
          </colgroup>
          <thead>
            <tr>
              <th className={TH_CLASS} scope="col">
                {t('col_line')}
              </th>
              {days.map((day) => (
                <th key={day} className={cn(TH_CLASS, 'text-right tabular-nums', day === data.today && 'text-foreground')} scope="col" title={dayHeading(day, locale)}>
                  {shortWeekday(day, locale)} {Number(day.slice(8))}
                </th>
              ))}
              <th className={cn(TH_CLASS, 'text-right')} scope="col">
                {t('col_sum')}
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((row) => {
              const refusal = refusals.get(row.key)
              const name = [nameOf(row.line), row.line.activity].filter(Boolean).join(' · ')
              return (
                <Fragment key={row.key}>
                  <tr className="transition-colors duration-150 hover:bg-secondary/35">
                    <th scope="row" className={cn(TD_CLASS, 'py-0.5 text-left align-middle font-normal', refusal && 'border-b-0')} data-ph-mask="">
                      <span className="block truncate" title={name}>
                        <span className="font-medium text-foreground">{nameOf(row.line)}</span>
                        {row.line.activity && <span className="text-muted-foreground"> · {row.line.activity}</span>}
                      </span>
                    </th>
                    {row.cells.map((cell, i) => (
                      <td key={days[i]} className={cn(TD_CLASS, 'h-9 px-1 py-0.5 text-right align-middle tabular-nums', refusal && 'border-b-0')}>
                        <HoursCell
                          entries={cell}
                          label={t('cell_label', { line: name, day: dayHeading(days[i]!, locale) })}
                          locked={locked}
                          autoFocus={row.key === newest && days[i] === focusDay}
                          onCommit={(text) => commit(row, days[i]!, cell, text)}
                          onOpenList={onOpenList}
                        />
                      </td>
                    ))}
                    <td className={cn(TD_CLASS, 'py-0.5 text-right align-middle tabular-nums', refusal && 'border-b-0')}>{row.hours > 0 ? formatHours(row.hours, locale) : ''}</td>
                  </tr>
                  {refusal && (
                    <tr>
                      <td colSpan={9} className="border-b-hairline px-2 pb-2">
                        <RowFailure>{refusal}</RowFailure>
                      </td>
                    </tr>
                  )}
                </Fragment>
              )
            })}
          </tbody>
          <tfoot>
            <tr>
              <th scope="row" className={cn(TOTAL_TD_CLASS, 'px-2 text-left')}>
                {t('col_sum')}
              </th>
              {sums.days.map((hours, i) => (
                <td key={days[i]} className={cn(TOTAL_TD_CLASS, 'px-3 text-right')}>
                  {hours > 0 ? formatHours(hours, locale) : ''}
                </td>
              ))}
              <td className={cn(TOTAL_TD_CLASS, 'px-2 text-right')}>{formatHours(sums.total, locale)}</td>
            </tr>
          </tfoot>
        </table>
      </div>

      {!locked &&
        (adding ? (
          <AddLine
            clients={data.clients}
            usedActivities={data.usedActivities}
            onAdd={(line) => {
              setAdded((prev) => [...prev, line])
              setAdding(false)
            }}
            onCancel={() => setAdding(false)}
          />
        ) : (
          <Button size="toolbar" variant="ghost" className="-ml-3" onClick={() => setAdding(true)}>
            <PlusIcon className="h-4 w-4" aria-hidden="true" />
            {t('add_line')}
          </Button>
        ))}
    </div>
  )
}

interface HoursCellProps {
  entries: TimeEntryRow[]
  label: string
  locked: boolean
  autoFocus: boolean
  onCommit: (text: string) => Promise<boolean>
  onOpenList: () => void
}

/** One day of one line: a field for its hours. Several entries on the day show their sum and open the list. */
function HoursCell({ entries, label, locked, autoFocus, onCommit, onOpenList }: HoursCellProps) {
  const t = useTranslations('byra_time')
  const locale = useLocale()
  // What is typed until it is saved; null shows the saved hours.
  const [draft, setDraft] = useState<string | null>(null)
  const [refused, setRefused] = useState(false)
  const committing = useRef(false)
  const shown = entries.length > 0 ? formatHours(sumHours(entries.map((entry) => entry.hours)), locale) : ''

  if (locked) return <span className="px-2">{shown}</span>
  // On an invoice, or a draft of one: the hours stand until that is gone.
  if (entries.length === 1 && entries[0]!.invoice_id) {
    return (
      <span className="px-2 text-muted-foreground" title={t('invoiced')}>
        {shown}
      </span>
    )
  }
  if (entries.length > 1) {
    return (
      <Button size="toolbar" variant="ghost" className="w-full justify-end bg-secondary/30 px-2 font-normal tabular-nums" aria-label={t('cell_several', { line: label, count: entries.length })} onClick={onOpenList}>
        {shown}
      </Button>
    )
  }

  const commit = async () => {
    if (draft === null || committing.current) return
    if (draft.trim() === shown) {
      setDraft(null)
      setRefused(false)
      return
    }
    committing.current = true
    const saved = await onCommit(draft.trim())
    committing.current = false
    setRefused(!saved)
    if (saved) setDraft(null)
  }

  return (
    <Input
      value={draft ?? shown}
      inputMode="decimal"
      autoComplete="off"
      autoFocus={autoFocus}
      aria-label={label}
      aria-invalid={refused}
      title={entries[0]?.note ?? undefined}
      className={cn('h-8 w-full border-transparent bg-secondary/30 px-2 text-right tabular-nums shadow-none hover:bg-secondary/60 focus-visible:bg-background', refused && 'text-destructive')}
      onChange={(e) => setDraft(e.target.value)}
      onFocus={(e) => e.currentTarget.select()}
      onBlur={() => void commit()}
      onKeyDown={(e) => {
        if (e.key === 'Enter') void commit()
        if (e.key === 'Escape') {
          setDraft(null)
          setRefused(false)
        }
      }}
    />
  )
}

/** The fields of a new row: it stands in the week once chosen, and is kept when it gets its first hours. */
function AddLine({
  clients,
  usedActivities,
  onAdd,
  onCancel,
}: Pick<ByraTimePageData, 'clients' | 'usedActivities'> & { onAdd: (line: TimeLine) => void; onCancel: () => void }) {
  const t = useTranslations('byra_time')
  const [line, setLine] = useState<DraftLine>(null)
  const [tried, setTried] = useState(false)
  return (
    <form
      className="grid max-w-2xl items-start gap-3 sm:grid-cols-[1fr_1fr_auto]"
      onSubmit={(e) => {
        e.preventDefault()
        if (line) onAdd(line)
        else setTried(true)
      }}
    >
      <TimeLineFields line={line} onChange={setLine} clients={clients} usedActivities={usedActivities} clientMissing={tried && !line} autoFocus />
      <div className="flex gap-2 sm:col-start-3 sm:pt-6">
        <Button type="submit" variant="outline">
          {t('add_line')}
        </Button>
        <Button type="button" variant="ghost" onClick={onCancel}>
          {t('cancel')}
        </Button>
      </div>
    </form>
  )
}
