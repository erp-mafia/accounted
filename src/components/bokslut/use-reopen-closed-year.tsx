'use client'

import { useState, type ReactNode } from 'react'
import { useRouter } from 'next/navigation'
import { FiscalYearReopenDialog } from '@/components/settings/FiscalYearReopenDialog'
import { useMayReopenClosedYear } from '@/components/settings/use-may-reopen-closed-year'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { hasBokslutToReopen } from '@/lib/company/closed-year-reopen'
import { useFiscalPeriods } from '@/lib/reference-data/hooks'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'

/**
 * "Öppna året igen" on the årsredovisning pages: whether to offer it for the
 * year, how to ask, and the dialog to render beside the page. The dialog says
 * when the årsredovisning no longer allows it. Afterwards the page moves on to
 * the bokslut, which is run again once the change is booked.
 */
export function useReopenClosedYear(periodId: string | null): {
  offered: boolean
  ask: () => void
  dialog: ReactNode
} {
  const router = useRouter()
  const { canWrite } = useViewerLock()
  const mayReopen = useMayReopenClosedYear()
  const { periods } = useFiscalPeriods()
  const [open, setOpen] = useState(false)
  const period = periods.find((candidate) => candidate.id === periodId)

  return {
    offered: canWrite && mayReopen && period !== undefined && hasBokslutToReopen(period),
    ask: () => setOpen(true),
    dialog: period ? (
      <FiscalYearReopenDialog
        periodId={period.id}
        periodName={period.name}
        open={open}
        onOpenChange={setOpen}
        onReopened={() => void invalidateReferenceData('ref:fiscal-periods')}
        onDone={() => router.push(`/bookkeeping/year-end?period=${encodeURIComponent(period.id)}`)}
      />
    ) : null,
  }
}
