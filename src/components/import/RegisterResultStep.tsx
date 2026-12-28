'use client'

import { CheckCircleIcon, ExclamationTriangleIcon } from '@/components/icons'
import { EmptyState } from '@/components/ui/empty-state'
import { useTranslations } from 'next-intl'
import { ImportNotices } from '@/components/import/ImportNotices'
import { resolveNotices, type ImportNotice } from '@/lib/import/notices'

export type RegisterResult = {
  success: boolean
  created: number
  updated: number
  skipped: number
  failed: number
  errors: { row_index: number; name: string; reason: string }[]
  /** Non-fatal notes (e.g. dropped revenue-account overrides on article import). */
  warnings?: string[]
  /** Structured twins of `warnings` (lib/import/notices.ts). */
  notices?: ImportNotice[]
}

interface RegisterResultStepProps {
  entity: 'customers' | 'suppliers' | 'articles' | 'employees'
  result: RegisterResult
  onNewImport: () => void
}

// Where each register's list lives; its words are in import.register_flow.
const ENTITY_LIST_HREF = {
  customers: '/customers',
  suppliers: '/suppliers',
  articles: '/articles',
} as const

export default function RegisterResultStep({
  entity,
  result,
  onNewImport,
}: RegisterResultStepProps) {
  const t = useTranslations('import.register_flow')
  const tEmployees = useTranslations('import.register_employees')
  const copy =
    entity === 'employees'
      ? {
          successTitle: tEmployees('result_success_title'),
          failTitle: tEmployees('result_fail_title'),
          listLabel: tEmployees('result_list_label'),
          listHref: '/salary/employees',
        }
      : {
          successTitle: t(`${entity}.imported_title`),
          failTitle: t('result_fail_title'),
          listLabel: t(`result_list_${entity}`),
          listHref: ENTITY_LIST_HREF[entity],
        }
  const processed = result.created + result.updated + result.skipped + result.failed
  const cameIn = result.created + result.updated
  // Nothing came in and rows failed. Rows that came in beside failed ones are
  // a done import with a list of what is left, not a failed one.
  const failed = !result.success && cameIn === 0

  return (
    <div className="space-y-6">
      <EmptyState
        tone={failed ? 'error' : 'done'}
        icon={failed ? ExclamationTriangleIcon : CheckCircleIcon}
        title={
          result.success
            ? cameIn > 0 ? copy.successTitle : t('nothing_new_title')
            : failed ? copy.failTitle : t('imported_with_errors_title')
        }
        description={
          processed === 0
            ? t('no_rows_processed')
            : t('imported_description', {
                created: result.created,
                updated: result.updated,
                skipped: result.skipped,
                failed: result.failed,
              })
        }
        actionLabel={copy.listLabel}
        actionHref={copy.listHref}
        secondaryActionLabel={t('new_import')}
        onSecondaryAction={onNewImport}
      />

      {result.errors.length > 0 && (
        <section className="space-y-2">
          <h3 className="text-sm font-medium">{t('rows_failed_title')}</h3>
          <ul className="max-h-60 overflow-y-auto text-sm">
            {result.errors.map((e, i) => (
              <li key={i} className="border-b-hairline py-2 last:border-b-0">
                <span className="font-medium">{t('row_error', { row: e.row_index, name: e.name })}</span>
                <span className="text-muted-foreground">: {e.reason}</span>
              </li>
            ))}
          </ul>
          {/* A batched import keeps the first rows of a long list
              (MERGED_ERRORS_SHOWN): say so, never let it read as all. */}
          {result.failed > result.errors.length && (
            <p className="text-xs text-muted-foreground">
              {t('errors_shown', { shown: result.errors.length, failed: result.failed })}
            </p>
          )}
        </section>
      )}

      {/* Non-fatal notes (e.g. dropped revenue-account overrides): one
          sentence if something needs a hand, the rest folded. */}
      <ImportNotices notices={resolveNotices(result)} />
    </div>
  )
}
