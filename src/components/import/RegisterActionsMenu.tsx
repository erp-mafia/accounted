'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import {
  ArrowUpTrayIcon,
  EllipsisHorizontalIcon,
  LockClosedIcon,
  ArrowDownTrayIcon,
} from '@/components/icons'
import { Button } from '@/components/ui/button'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { useExportDownload } from '@/lib/hooks/use-export-download'
import { registerImportHref, type RegisterImportEntity } from '@/lib/import/register-import-link'

/**
 * The ⋯ beside "Ny ..." in a register list page's top bar (Kunder,
 * Leverantörer, Artiklar, Anställda): Importera opens the CSV/Excel wizard on the
 * import page with this register already selected, and the register exports
 * as Excel or CSV. Import and export are occasional, so they sit behind one
 * icon instead of two outline buttons beside the primary. Viewers see
 * Importera locked, like every other write action; export stays open.
 */
export function RegisterActionsMenu({
  entity,
  withExport = true,
}: {
  entity: RegisterImportEntity
  /** False where the register has no export (Anställda: an export would carry personnummer). */
  withExport?: boolean
}) {
  const t = useTranslations('import')
  const tCommon = useTranslations('common')
  const { canWrite } = useCanWrite()
  const { pending, download } = useExportDownload()
  const exportHref = `/api/export/${entity}`

  return (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant="ghost" size="icon" aria-label={tCommon('more_options')} title={tCommon('more_options')} loading={pending}>
          {!pending && <EllipsisHorizontalIcon className="h-4 w-4" />}
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {canWrite ? (
          <DropdownMenuItem asChild>
            <Link href={registerImportHref(entity)}>
              <ArrowUpTrayIcon className="mr-2 h-4 w-4" />
              {t('register_import_button')}
            </Link>
          </DropdownMenuItem>
        ) : (
          <DropdownMenuItem disabled title={t('register_import_viewer_tooltip')}>
            <LockClosedIcon className="mr-2 h-4 w-4" />
            {t('register_import_button')}
          </DropdownMenuItem>
        )}
        {withExport && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuItem onSelect={() => void download(exportHref, `${entity}.xlsx`)}>
              <ArrowDownTrayIcon className="mr-2 h-4 w-4" />
              {t('register_export_xlsx')}
            </DropdownMenuItem>
            <DropdownMenuItem onSelect={() => void download(`${exportHref}?format=csv`, `${entity}.csv`)}>
              <ArrowDownTrayIcon className="mr-2 h-4 w-4" />
              {t('register_export_csv')}
            </DropdownMenuItem>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  )
}
