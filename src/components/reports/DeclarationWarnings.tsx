'use client'

import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { ExclamationTriangleIcon } from '@/components/icons'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import {
  SRU_SUBMITTER_ADDRESS_SETTINGS_HREF,
  sruSubmitterAddressProblem,
  type SruSubmitterAddress,
} from '@/lib/reports/sru/submitter-address'

/**
 * The warnings above an income-return declaration that has an SRU file
 * (INK2, NE-bilaga); the reasons the file is refused come first. When the
 * company's postnummer or postort cannot go in INFO.SRU, the way to the
 * company settings follows the warnings. A page that lists what stops the
 * file apart from the rest names each list itself (`title`).
 */
export function DeclarationWarnings({
  warnings,
  companyInfo,
  title,
}: {
  warnings: readonly string[]
  /** The company's address, for the way to fix it; left out where the list holds no reason the file is refused. */
  companyInfo?: SruSubmitterAddress
  title?: string
}) {
  const t = useTranslations('reports')
  if (warnings.length === 0) return null

  return (
    <div className="flex items-start gap-2 px-1">
      <ExclamationTriangleIcon className="mt-0.5 h-4 w-4 shrink-0 text-attn" aria-hidden="true" />
      <div className="space-y-1">
        <p className="text-xs font-medium leading-5 text-attn">
          {title ?? `${warnings.length} ${warnings.length === 1 ? 'varning' : 'varningar'}`}
        </p>
        {warnings.map((warning, i) => (
          <p key={i} className="text-xs leading-5 text-muted-foreground">{warning}</p>
        ))}
        {companyInfo && sruSubmitterAddressProblem(companyInfo) && (
          <p className="text-xs leading-5">
            <Link href={SRU_SUBMITTER_ADDRESS_SETTINGS_HREF} className={QUIET_LINK_CLASS}>
              {t('sru_address_link')}
            </Link>
          </p>
        )}
      </div>
    </div>
  )
}
