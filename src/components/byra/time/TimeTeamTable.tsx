'use client'

import { Fragment, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { LIST_BLEED_CLASS, TD_CLASS, TH_CLASS } from '@/components/ui/dry-table'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { cn } from '@/lib/utils'
import { billableShare, formatHours } from '@/lib/byra/time/hours'
import type { TimePerson } from '@/lib/byra/time/load'

interface TimeTeamTableProps {
  people: TimePerson[]
  currentUserId: string
  /** Locks or opens a person's week. Null when done, else why not. */
  onLock: (userId: string, locked: boolean) => Promise<string | null>
}

/**
 * The team's week for who runs the firm: one sum per person. What a person
 * did hour by hour, and any note, is theirs; the sums are what planning and
 * invoicing need.
 */
export function TimeTeamTable({ people, currentUserId, onLock }: TimeTeamTableProps) {
  const t = useTranslations('byra_time')
  const locale = useLocale()
  const [busy, setBusy] = useState<string | null>(null)
  const { failureFor, fail, clear } = useRowFailure()
  const show = (hours: number) => (hours > 0 ? formatHours(hours, locale) : '')

  async function lock(person: TimePerson) {
    clear()
    setBusy(person.user_id)
    const reason = await onLock(person.user_id, person.locked_at === null)
    if (reason) fail(person.user_id, reason)
    setBusy(null)
  }

  const NUMBER = 'text-right tabular-nums'
  return (
    <div className={cn(LIST_BLEED_CLASS, 'overflow-x-auto')}>
      <table className="w-full min-w-[40rem] text-sm">
        <thead>
          <tr>
            <th className={TH_CLASS} scope="col">{t('col_person')}</th>
            <th className={cn(TH_CLASS, NUMBER)} scope="col">{t('col_worked')}</th>
            <th className={cn(TH_CLASS, NUMBER)} scope="col">{t('col_billable')}</th>
            <th className={cn(TH_CLASS, NUMBER)} scope="col">{t('col_share')}</th>
            <th className={cn(TH_CLASS, NUMBER)} scope="col">{t('col_internal')}</th>
            <th className={cn(TH_CLASS, NUMBER)} scope="col">{t('col_absence')}</th>
            <th className={cn(TH_CLASS, 'text-right')} scope="col">{t('col_week')}</th>
          </tr>
        </thead>
        <tbody className="stagger-enter">
          {people.map((person) => {
            const share = billableShare(person.billable_hours, person.worked_hours)
            const refused = failureFor(person.user_id)
            const cell = cn(TD_CLASS, 'h-11 py-1.5 align-middle', refused && 'border-b-0')
            return (
              <Fragment key={person.user_id}>
                <tr>
                  <td className={cn(cell, 'font-medium text-foreground')} data-ph-mask="">
                    {person.user_id === currentUserId ? t('person_you', { name: person.name }) : person.name || t('person_unknown')}
                  </td>
                  <td className={cn(cell, NUMBER)}>{show(person.worked_hours)}</td>
                  <td className={cn(cell, NUMBER)}>{show(person.billable_hours)}</td>
                  <td className={cn(cell, NUMBER)}>{share === null ? '' : t('percent', { share })}</td>
                  <td className={cn(cell, NUMBER)}>{show(person.internal_hours)}</td>
                  <td className={cn(cell, NUMBER)}>{show(person.absence_hours)}</td>
                  <td className={cn(cell, 'text-right')}>
                    <Button size="toolbar" variant="ghost" className="-mr-3" loading={busy === person.user_id} onClick={() => void lock(person)}>
                      {person.locked_at ? t('unlock_week') : t('lock_week')}
                    </Button>
                  </td>
                </tr>
                {refused && (
                  <tr>
                    <td colSpan={7} className="border-b-hairline px-2 pb-2">
                      <RowFailure>{refused}</RowFailure>
                    </td>
                  </tr>
                )}
              </Fragment>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}
