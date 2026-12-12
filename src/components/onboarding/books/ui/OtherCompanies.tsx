'use client'

import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { ADD_COMPANY_HREF } from '@/components/settings/company-deletion'
import {
  engagementPositionLabel,
  OFFERED_COMPANIES_SHOWN,
  pickEngagementHref,
  type OfferedCompany,
} from '@/lib/company-lookup/engagements'

/**
 * Klart's second card: the person's other companies from their BankID
 * (CompanyRoles) that are not in Accounted yet, each a pick into its own
 * journey, prefilled the same way as from the BankID picker. The first
 * company done is where the rest of the organisation shows up. The list is
 * the free CompanyRoles data the layout already read: nothing here calls TIC.
 */
export function OtherCompanies({ companies, disabled, onPick }: {
  /** The offered companies (CompanyContext.offeredCompanies), in CompanyRoles order. */
  companies: OfferedCompany[]
  disabled: boolean
  /** Leaves the journey for `href`. */
  onPick: (href: string) => void
}) {
  const t = useTranslations('books')
  const shown = companies.slice(0, OFFERED_COMPANIES_SHOWN)
  return (
    <div className="jny-card">
      <div className="jny-card-eyebrow">{t('others_eyebrow')}</div>
      <div className="jny-card-name">{t('others_title', { count: companies.length })}</div>
      <dl>
        {shown.map((role) => {
          const position = engagementPositionLabel(role)
          return (
            <div key={String(role.companyId)} className="jny-card-row is-on items-center">
              <dt className="min-w-0">
                <span className="block truncate text-foreground">{role.legalName}</span>
                {position && <span className="block truncate text-[11px]">{position}</span>}
              </dt>
              <dd>
                <Button
                  variant="outline"
                  disabled={disabled}
                  aria-label={t('others_add_named', { name: role.legalName })}
                  onClick={() => onPick(pickEngagementHref(role.companyId))}
                >
                  {t('others_add')}
                </Button>
              </dd>
            </div>
          )
        })}
      </dl>
      {companies.length > shown.length && (
        <Button variant="link" className="mt-2 text-muted-foreground" disabled={disabled} onClick={() => onPick(ADD_COMPANY_HREF)}>
          {t('others_all', { count: companies.length })}
        </Button>
      )}
    </div>
  )
}
