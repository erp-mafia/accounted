'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { LIST_BLEED_CLASS, ShowMoreFooter, TD_CLASS, TH_CLASS } from '@/components/ui/dry-table'
import type { ClientDeadline } from '@/lib/clients/aggregate'
import { shortDate } from '@/lib/byra/tasks/format'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { cn, formatDate } from '@/lib/utils'
import { useEnterClient } from './use-enter-client'

/** How many rows show at first, and how many more each press adds. */
const STEP = 10

/**
 * The byrå's Hem: each client's nearest deadline, the most pressing first. A
 * row opens the client on its own deadlines. Fixed columns, so a long name or
 * title is cut in its own column and the page never scrolls sideways; on a
 * phone the deadline sits under the name, where its title has the width.
 */
export function ByraDeadlines({ rows }: { rows: Array<{ companyId: string; name: string; deadline: ClientDeadline }> }) {
  const t = useTranslations('clients')
  const locale = useLocale()
  const today = todayIsoStockholm()
  const { pendingId, enter } = useEnterClient()
  const [shown, setShown] = useState(STEP)
  const visible = rows.slice(0, shown)
  return (
    <div>
      <div className={LIST_BLEED_CLASS}>
        <table className="w-full table-fixed border-collapse text-[13px]">
          <thead>
            <tr>
              <th className={cn(TH_CLASS, 'sm:w-[38%] md:w-[30%]')}>{t('col_company')}</th>
              <th className={cn(TH_CLASS, 'hidden sm:table-cell')}>{t('col_next_deadline')}</th>
            </tr>
          </thead>
          <tbody className="stagger-enter">
            {visible.map(({ companyId, name, deadline }) => {
              const what = (
                <>
                  {deadline.urgency === 'overdue' && <Badge variant="destructive">{t('deadline_overdue')}</Badge>}
                  {deadline.urgency === 'action_needed' && <Badge variant="warning">{t('deadline_action_needed')}</Badge>}
                  <span className={cn('min-w-0 truncate', deadline.urgency === 'upcoming' && 'text-muted-foreground')}>{deadline.title}</span>
                  <span className="date-figures ml-auto shrink-0 text-muted-foreground sm:ml-0" title={formatDate(deadline.dueDate)}>
                    {shortDate(deadline.dueDate, locale, today)}
                  </span>
                </>
              )
              return (
                <tr
                  key={companyId}
                  onClick={() => void enter(companyId, '/deadlines')}
                  className={cn('cursor-pointer transition-colors duration-150 hover:bg-secondary/35', pendingId && pendingId !== companyId && 'opacity-50')}
                >
                  <td className={TD_CLASS}>
                    <button
                      type="button"
                      disabled={pendingId !== null}
                      onClick={(event) => {
                        event.stopPropagation()
                        void enter(companyId, '/deadlines')
                      }}
                      className="block w-full truncate rounded-md text-left font-medium text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70"
                    >
                      {name}
                    </button>
                    <span className="mt-1 flex min-w-0 items-center gap-2 sm:hidden">{what}</span>
                  </td>
                  <td className={cn(TD_CLASS, 'hidden sm:table-cell')}>
                    <span className="flex min-w-0 items-center gap-2">{what}</span>
                  </td>
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
      <ShowMoreFooter shown={visible.length} total={rows.length} onMore={() => setShown((n) => n + STEP)} />
    </div>
  )
}
