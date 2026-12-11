'use client'

import { useTranslations } from 'next-intl'
import { formatDate } from '@/lib/utils'

/** Bolagsverket's ärendestatus for the company, as the bolagsverket extension answers it (the fields shown). */
export interface BolagsverketCase {
  typ: string
  arendenummer?: string | null
  rakenskapsperiod?: { from: string; tom: string } | null
}

/**
 * Bolagsverket's latest årsredovisning case for the company, in words. It
 * names the year and the case but no document, so it stands by itself: the
 * filings' own statuses follow the händelser.
 */
export function BolagsverketCaseLine({ value }: { value: BolagsverketCase }) {
  const t = useTranslations('annualReportStudio.registry_case')
  const { typ, arendenummer, rakenskapsperiod } = value
  const status = t('status', {
    typ,
    period: rakenskapsperiod ? 'named' : 'none',
    from: rakenskapsperiod ? formatDate(rakenskapsperiod.from) : '',
    to: rakenskapsperiod ? formatDate(rakenskapsperiod.tom) : '',
  })
  return <p className="text-muted-foreground">{arendenummer ? `${status} ${t('number', { number: arendenummer })}` : status}</p>
}
