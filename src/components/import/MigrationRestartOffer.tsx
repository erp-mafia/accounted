'use client'

import { useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import { AttnLine } from '@/components/ui/attn-line'
import { CompanyMigrationResetDialog, migrationResetBlockerMessage } from '@/components/settings/CompanyMigrationResetDialog'
import { useFormat } from '@/lib/hooks/use-format'
import { migrationRestartFrom, type MigrationRestart } from '@/lib/import/migration-restart'
import type { CompanyMigrationResetBlocker, CompanyMigrationResetEligibility } from '@/types'

/**
 * The clean restart beside a replace or an undo of an import. Both of those
 * storno every verifikat of the import and book the new file under the next
 * numbers; Gör om migrering archives the company as it is and opens an
 * empty copy instead (lib/import/migration-restart.ts). The line says which
 * applies now: open (with the button), open once the owner has taken a step
 * (disconnecting the bank, say), or closed and why. Only the owner can read
 * the eligibility or reset; anyone else is told the owner can.
 */
export function MigrationRestartOffer({ className }: { className?: string }) {
  const t = useTranslations('import.migration_restart')
  const tReset = useTranslations('settings_company')
  const { formatDateLong } = useFormat()
  // Optional: the import flows also render where no company provider is.
  const companyContext = useCompanyOptional()
  const company = companyContext?.company ?? null
  const role = companyContext?.role ?? null
  const isOwner = role === 'owner'
  const companyId = company?.id ?? null
  const [restart, setRestart] = useState<MigrationRestart | null>(null)
  const [resetOpen, setResetOpen] = useState(false)

  useEffect(() => {
    if (!isOwner || !companyId) return
    const controller = new AbortController()
    fetch(`/api/company/${companyId}/migration-reset`, { cache: 'no-store', signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) return
        const body = await response.json().catch(() => null)
        const eligibility = body?.data as CompanyMigrationResetEligibility | undefined
        if (eligibility && !controller.signal.aborted) setRestart(migrationRestartFrom(eligibility))
      })
      .catch(() => { /* A pointer, not the action: a failed read (or an abort) shows no line. */ })
    return () => controller.abort()
  }, [isOwner, companyId])

  if (!company) return null
  if (!isOwner) {
    return <AttnLine tone="info" className={className}>{t('not_owner')}</AttnLine>
  }
  if (!restart || restart.state === 'none') return null

  const blockerSentence = (blocker: CompanyMigrationResetBlocker, windowEndsAt: string) =>
    migrationResetBlockerMessage(tReset, blocker, formatDateLong(windowEndsAt))

  return (
    <>
      {restart.state === 'open' && (
        <AttnLine tone="info" className={className}
          action={{ label: tReset('reset_row_label'), onClick: () => setResetOpen(true) }}>
          {t('open', { date: formatDateLong(restart.windowEndsAt) })}
        </AttnLine>
      )}
      {restart.state === 'after_steps' && (
        <AttnLine tone="info" className={className}>
          {t('after_steps')}{' '}
          {restart.steps.map((step) => blockerSentence(step, restart.windowEndsAt)).join(' ')}
        </AttnLine>
      )}
      {restart.state === 'closed' && (
        <AttnLine tone="info" className={className}>
          {t('closed')} {blockerSentence(restart.reason, restart.windowEndsAt)}
        </AttnLine>
      )}
      {restart.state === 'open' && (
        <CompanyMigrationResetDialog companyId={company.id} companyName={company.name}
          open={resetOpen} onOpenChange={setResetOpen} />
      )}
    </>
  )
}
