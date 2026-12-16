'use client'

import { useTranslations } from 'next-intl'
import { ChevronDownIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { useFormat } from '@/lib/hooks/use-format'
import type { EarlierMigrationReview } from '@/lib/providers/migration-contract'
import { migrationProviderName } from './ProviderMigrationIssues'

/**
 * The way back to what an earlier fetch noted, beside "Visa senaste
 * importen": quiet, and absent when no earlier fetch noted anything. Each
 * row opens that fetch's own result.
 */
export default function EarlierMigrationsMenu({ earlier, onOpen }: {
  earlier: readonly EarlierMigrationReview[]
  onOpen: (jobId: string) => void
}) {
  const t = useTranslations('extensions')
  const { formatDateLong } = useFormat()
  if (earlier.length === 0) return null
  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost">
          {t('ext_arcim_earlier_imports')}
          <ChevronDownIcon className="h-3.5 w-3.5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start">
        {earlier.map(job => (
          <DropdownMenuItem key={job.id} onSelect={() => onOpen(job.id)}>
            {t('ext_arcim_earlier_import', {
              date: formatDateLong(job.created_at), provider: migrationProviderName(job.provider), count: job.records,
            })}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
