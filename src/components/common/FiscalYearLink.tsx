'use client'

import Link from 'next/link'
import type { ComponentProps } from 'react'
import { useFiscalScope } from '@/components/providers/FiscalScopeProvider'
import { yearEndLinkHref } from '@/lib/bokslut/year-end-link'

/**
 * A link from a page about one räkenskapsår (the bokslut's Kontroll step) to
 * a page that shows the app-wide year: the sidebar follows the year first,
 * for this visit and never persisted, so the rows the link names are on the
 * page it opens. A click that opens another tab leaves this tab's year alone.
 */
export function FiscalYearLink({
  periodId,
  href,
  onClick,
  ...rest
}: Omit<ComponentProps<typeof Link>, 'href'> & { periodId: string; href: string }) {
  const { followPeriodId } = useFiscalScope()
  return (
    <Link
      {...rest}
      href={yearEndLinkHref(href, periodId)}
      onClick={(e) => {
        onClick?.(e)
        if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
        followPeriodId(periodId)
      }}
    />
  )
}
