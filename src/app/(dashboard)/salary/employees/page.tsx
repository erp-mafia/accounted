'use client'

import { useState } from 'react'
import dynamic from 'next/dynamic'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { TableSkeleton } from '@/components/ui/table-skeleton'
import { Button } from '@/components/ui/button'
import { PageHeaderActions } from '@/components/ui/page-header-actions'
import { RegisterActionsMenu } from '@/components/import/RegisterActionsMenu'
import { Badge } from '@/components/ui/badge'
import { Switch } from '@/components/ui/switch'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { AttnLine } from '@/components/ui/attn-line'
import { HelpPopover } from '@/components/ui/help-popover'
import { TH_CLASS, TD_CLASS } from '@/components/ui/dry-table'
import { PlusIcon, UserCircleIcon } from '@/components/icons'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { cn, formatRowAmount } from '@/lib/utils'
import { useCompanySettings, useEmployees } from '@/lib/reference-data/hooks'
import { companyWorkplaceOf, employeesWithoutWorkplace } from '@/lib/salary/agi/workplace'
import { DialogLoadingSkeleton } from '@/components/ui/dialog-loading-skeleton'

const NewEmployeeDialog = dynamic(
  () => import('@/components/salary/NewEmployeeDialog'),
  { loading: DialogLoadingSkeleton },
)

const EMPLOYMENT_LABEL_KEYS: Record<string, string> = {
  employee: 'employment_employee',
  company_owner: 'employment_company_owner',
  board_member: 'employment_board_member',
}

/**
 * Anställda register (concept scene 28): header + dry-table. Tax table,
 * jämkning, förmåner and semester are configured on the employee detail
 * page; the register is the roster.
 */
export default function EmployeesPage() {
  const t = useTranslations('employees')
  const tCommon = useTranslations('common')
  const locale = useLocale()
  // The whole register, inactive rows included, filtered here: the page has
  // to know that inactive employees exist to offer the way back to them.
  // Before, "Inaktivera" made the person vanish with nothing on the page
  // saying where they went (crm#1133). The session cache (lib/reference-data)
  // refetches after a create, edit or deactivation anywhere.
  const { employees, isLoading: loading, error: employeesError, refresh: refreshEmployees } = useEmployees({ includeInactive: true })
  // A failed first load says so in place of the rows; a failed refresh keeps
  // the rows on screen and says so in one line above them.
  const loadFailed = Boolean(employeesError) && employees.length === 0
  const refreshFailed = Boolean(employeesError) && employees.length > 0
  const { canWrite } = useCanWrite()
  const router = useRouter()
  const searchParams = useSearchParams()

  // The "Ny anställd" modal is driven by the URL (?new=1) so every entry
  // point (the header button and the empty state) opens the same dialog, and
  // the browser back button closes it. Same pattern as /invoices.
  // A viewer creates nothing, so the link opens nothing for one (use-can-write.ts).
  const showNewEmployee = canWrite && searchParams.has('new')
  const closeNewEmployee = () => router.replace('/salary/employees', { scroll: false })
  const openNewEmployee = () => router.push('/salary/employees?new=1', { scroll: false })

  const inactiveCount = employees.filter((emp) => !emp.is_active).length
  // null = not chosen yet. Until the user flips the switch, inactive rows show
  // only when there would otherwise be nothing to show: a register whose
  // employees are all inactive must not read as "Inga anställda".
  const [showInactiveChoice, setShowInactiveChoice] = useState<boolean | null>(null)
  const showInactive = showInactiveChoice ?? (inactiveCount > 0 && inactiveCount === employees.length)
  const visibleEmployees = showInactive ? employees : employees.filter((emp) => emp.is_active)
  // Active employees whose individuppgift would leave arbetsplatsens adress
  // (fält 245, 246) out for want of an answer: none of their own and no
  // company tjänsteställe. A warning, never a block (lib/salary/agi/workplace.ts).
  // Judged once the settings are read, so it never flashes for everyone.
  const { settings: companySettings } = useCompanySettings()
  const withoutWorkplace = companySettings
    ? employeesWithoutWorkplace(employees.filter((emp) => emp.is_active), companyWorkplaceOf(companySettings))
    : []

  return (
    <div className="space-y-8">
      {/* Page header (concept scene 28) */}
      <div className="page-header flex flex-col gap-4 sm:flex-row sm:items-center sm:justify-between">
        <h1 className="page-header-title">{t('title')}</h1>
        <PageHeaderActions className="flex flex-wrap items-center justify-end gap-2">
          <RegisterActionsMenu entity="employees" withExport={false} />
          {canWrite && (
            <Button size="toolbar" onClick={openNewEmployee}>
              <PlusIcon className="h-4 w-4" />
              {t('new_employee')}
            </Button>
          )}
        </PageHeaderActions>
      </div>

      {/* Toolbar: only when there is something to reveal. Same switch as the
          kontoplan's "Visa inaktiva". */}
      {!loading && inactiveCount > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <label className="ml-auto flex items-center gap-2 text-sm">
            <Switch
              checked={showInactive}
              onCheckedChange={setShowInactiveChoice}
              className="scale-75"
            />
            <span className="text-muted-foreground">{t('show_inactive')}</span>
          </label>
        </div>
      )}

      {refreshFailed ? (
        <AttnLine action={{ label: tCommon('retry'), onClick: () => void refreshEmployees() }}>
          {tCommon('refresh_failed')}
        </AttnLine>
      ) : (
        !loading &&
        withoutWorkplace.length > 0 && (
          <AttnLine trailing={<HelpPopover className="ml-1.5 align-middle">{t('workplace_missing_help')}</HelpPopover>}>
            {t('workplace_missing', {
              names: new Intl.ListFormat(locale, { type: 'conjunction' }).format(withoutWorkplace),
            })}
          </AttnLine>
        )
      )}

      {loading ? (
        <TableSkeleton
          rows={3}
          columns={[
            { bar: 'w-48', cell: 'w-full' },
            { bar: 'w-28', cell: 'hidden md:table-cell' },
            { bar: 'w-20', right: true },
          ]}
        />
      ) : loadFailed ? (
        <LoadError title={t('load_failed_title')} onRetry={() => void refreshEmployees()} />
      ) : visibleEmployees.length === 0 ? (
        <EmptyState
          icon={UserCircleIcon}
          title={t('empty_title')}
          description={t('empty_description')}
          actionLabel={canWrite ? t('add_employee') : undefined}
          onAction={canWrite ? openNewEmployee : undefined}
        />
      ) : (
        <div>
          <div className="-mx-2 overflow-x-auto">
            <table className="w-full border-collapse text-[13px]">
              <thead>
                <tr>
                  <th className={cn(TH_CLASS, 'w-full')}>{t('th_name')}</th>
                  <th className={cn(TH_CLASS, 'hidden md:table-cell')}>{t('th_personnummer')}</th>
                  <th className={TH_CLASS}>{t('th_type')}</th>
                  <th className={cn(TH_CLASS, 'text-right')}>{t('th_salary')}</th>
                  <th className={cn(TH_CLASS, 'hidden text-right sm:table-cell')}>{t('th_employment_degree')}</th>
                  <th className={cn(TH_CLASS, 'hidden text-right md:table-cell')}>{t('th_tax_table')}</th>
                </tr>
              </thead>
              <tbody className="stagger-enter">
                {visibleEmployees.map(emp => (
                  <tr
                    key={emp.id}
                    className={cn(
                      'group cursor-pointer transition-colors duration-150 hover:bg-secondary/35',
                      // Dim the text, not the row: row opacity would take the
                      // "Inaktiv" chip below readable contrast with it.
                      !emp.is_active && 'text-muted-foreground',
                    )}
                    onClick={() => router.push(`/salary/employees/${emp.id}`)}
                  >
                    <td className={cn(TD_CLASS, 'max-w-0 w-full')}>
                      <Link
                        href={`/salary/employees/${emp.id}`}
                        className="hover:underline"
                        onClick={(e) => e.stopPropagation()}
                      >
                        {emp.first_name} {emp.last_name}
                      </Link>
                      {/* Exception chip: only on screen while "Visa inaktiva"
                          is on, so it never lands on every row by default. */}
                      {!emp.is_active && (
                        <Badge variant="secondary" className="ml-2">
                          {t('inactive_badge')}
                        </Badge>
                      )}
                    </td>
                    <td className={cn(TD_CLASS, 'hidden whitespace-nowrap tabular-nums text-muted-foreground md:table-cell')}>
                      {emp.personnummer_masked}
                    </td>
                    <td className={cn(TD_CLASS, 'whitespace-nowrap text-muted-foreground')}>
                      {EMPLOYMENT_LABEL_KEYS[emp.employment_type]
                        ? t(EMPLOYMENT_LABEL_KEYS[emp.employment_type])
                        : emp.employment_type}
                    </td>
                    <td className={cn(TD_CLASS, 'whitespace-nowrap text-right tabular-nums rr-mask')}>
                      {emp.salary_type === 'hourly'
                        ? emp.hourly_rate ? `${formatRowAmount(emp.hourly_rate)}${t('hourly_suffix')}` : '-'
                        : emp.monthly_salary ? formatRowAmount(emp.monthly_salary) : '-'}
                    </td>
                    <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-right tabular-nums sm:table-cell')}>
                      {emp.employment_degree} %
                    </td>
                    <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-right tabular-nums text-muted-foreground md:table-cell')}>
                      {emp.tax_table_number ? t('tax_table_format', { table: emp.tax_table_number, column: emp.tax_column ?? '' }) : '-'}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {/* Footer note (concept pgnote) */}
          <p className="px-1 pt-3 text-xs text-muted-foreground tabular-nums">
            {t('registered_count', { count: visibleEmployees.length })}
          </p>
        </div>
      )}

      {showNewEmployee && (
        <NewEmployeeDialog
          open
          onOpenChange={(open) => {
            if (!open) closeNewEmployee()
          }}
          onCreated={() => {
            closeNewEmployee()
            // The dialog's invalidateReferenceData('ref:employees') already re-reads this roster.
            router.refresh()
          }}
        />
      )}
    </div>
  )
}
