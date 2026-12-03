'use client'

import { useTranslations } from 'next-intl'
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card'
import { Skeleton } from '@/components/ui/skeleton'

/**
 * A report's chart before its bundle and figures are here: the same card,
 * title and 300px body, so the tables under it stand where they will stay.
 */
export function ChartCardSkeleton({ titleKey }: { titleKey: 'chart_top_accounts' | 'chart_income_expenses' }) {
  const t = useTranslations('reports')
  return (
    <Card className="mb-4" aria-busy="true">
      <CardHeader>
        <CardTitle className="text-base">{t(titleKey)}</CardTitle>
      </CardHeader>
      <CardContent>
        <Skeleton className="animate-late h-75 w-full" />
      </CardContent>
    </Card>
  )
}
