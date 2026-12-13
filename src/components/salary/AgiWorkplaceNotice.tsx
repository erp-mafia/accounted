'use client'

import { useLocale, useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { useCompanySettings, useEmployees } from '@/lib/reference-data/hooks'
import { companyWorkplaceOf, employeesWithoutWorkplace } from '@/lib/salary/agi/workplace'

/**
 * Names the run's employees whose individuppgift leaves arbetsplatsens adress
 * (fält 245, 246) out for want of an answer: none of their own and no company
 * tjänsteställe (lib/salary/agi/workplace.ts), with the law's sentence. A
 * warning, never a block: Skatteverket's controls take the file without the
 * fields, and Accounted never guesses an address. Judged once the register
 * and the settings are read, so it never flashes for everyone.
 */
export function AgiWorkplaceNotice({ employeeIds }: { employeeIds: readonly (string | null)[] }) {
  const t = useTranslations('salary_agi')
  const locale = useLocale()
  const { employees } = useEmployees({ includeInactive: true })
  const { settings } = useCompanySettings()
  if (!settings || employees.length === 0) return null
  const inRun = new Set(employeeIds.filter((id): id is string => Boolean(id)))
  const names = employeesWithoutWorkplace(
    employees.filter((employee) => inRun.has(employee.id)),
    companyWorkplaceOf(settings),
  )
  if (names.length === 0) return null
  return (
    <AttnLine action={{ label: t('workplace_missing_action'), href: '/salary/employees' }}>
      {t('workplace_missing', {
        names: new Intl.ListFormat(locale, { type: 'conjunction' }).format(names),
      })}
    </AttnLine>
  )
}
