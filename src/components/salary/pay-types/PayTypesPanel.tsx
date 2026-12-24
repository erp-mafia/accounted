'use client'

import { useCallback, useEffect, useState, type ReactNode } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { EllipsisHorizontalIcon } from '@/components/icons'
import { SettingsGroup } from '@/components/settings/SettingsRows'
import { AttnLine } from '@/components/ui/attn-line'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { Button } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { EmptyState, LoadError } from '@/components/ui/empty-state'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { useCompany } from '@/contexts/CompanyContext'
import { answerOf } from '@/lib/browser/answer'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import type { PayTypeItemType } from '@/lib/salary/pay-type-item-types'
import { cn, formatCurrency } from '@/lib/utils'
import type { SalaryPayType } from '@/types'
import { EMPTY_PAY_TYPE_DRAFT, PayTypeDialog, payTypeRequestBody, type PayTypeDraft } from './PayTypeDialog'

/** Every pay type, switched-off ones included; null when the read failed. */
async function loadPayTypes(): Promise<SalaryPayType[] | null> {
  const res = await fetch('/api/salary/pay-types?include_inactive=true')
  return res.ok ? ((await res.json()).data ?? []) : null
}

function draftFrom(payType: SalaryPayType): PayTypeDraft {
  return {
    code: payType.code,
    name: payType.name,
    item_type: payType.item_type as PayTypeItemType,
    account_number: payType.account_number ?? '',
    default_unit_price: payType.default_unit_price === null ? '' : String(payType.default_unit_price),
    employee_reportable: payType.employee_reportable,
  }
}

/** Active pay types first, then by code. */
function displayOrder(payTypes: SalaryPayType[]): SalaryPayType[] {
  return [...payTypes].sort(
    (a, b) => Number(b.is_active) - Number(a.is_active) || a.code.localeCompare(b.code, 'sv'),
  )
}

/**
 * The company's own pay types (löneartsregister) as a group of the Löner
 * settings section (Fönster, convention 15): one line per pay type
 * (convention 4), its actions behind the row menu, "Ny löneart" the one
 * action of the group. Outside the settings form, so its own load and save
 * never touch the dirty-form save bar. A pay type is switched off, never
 * deleted. The server refuses writes from viewers; the panel shows them the
 * list without its actions.
 */
export function PayTypesPanel() {
  const t = useTranslations('pay_types')
  const tCommon = useTranslations('common')
  const tLine = useTranslations('salary_run_employee')
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  const { role } = useCompany()
  const canWrite = role !== null && role !== 'viewer'

  const [payTypes, setPayTypes] = useState<SalaryPayType[]>([])
  const [loading, setLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [editing, setEditing] = useState<{ id: string | null; draft: PayTypeDraft } | null>(null)
  const [saving, setSaving] = useState(false)
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  const [serverError, setServerError] = useState<string | null>(null)

  const applyLoaded = useCallback((loaded: SalaryPayType[] | null) => {
    if (loaded) setPayTypes(loaded)
    setLoadFailed(loaded === null)
    setLoading(false)
  }, [])

  // The state lands in the .then callback, never synchronously in the
  // effect, and a response after unmount is dropped.
  useEffect(() => {
    let cancelled = false
    loadPayTypes().then((loaded) => {
      if (!cancelled) applyLoaded(loaded)
    })
    return () => {
      cancelled = true
    }
  }, [applyLoaded])

  async function reload() {
    applyLoaded(await loadPayTypes())
  }

  async function failureText(res: Response): Promise<string> {
    const body = await res.json().catch(() => ({}))
    return getErrorMessage(body, { statusCode: res.status, locale })
  }

  async function handleSave() {
    if (!editing) return
    setSaving(true)
    setServerError(null)
    const { ok, status, result, lost } = await answerOf(
      fetch(editing.id ? `/api/salary/pay-types/${editing.id}` : '/api/salary/pay-types', {
        method: editing.id ? 'PATCH' : 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payTypeRequestBody(editing.draft, editing.id === null)),
      }),
    )
    if (ok) setEditing(null)
    else setServerError(lost ? tCommon('save_no_answer') : getErrorMessage(result, { statusCode: status, locale }))
    // Lost: it may be saved, which the list then says.
    if (ok || lost) await reload().catch(() => applyLoaded(null))
    setSaving(false)
  }

  async function handleToggleActive(payType: SalaryPayType) {
    clearRowFailure()
    const res = await fetch(`/api/salary/pay-types/${payType.id}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ is_active: !payType.is_active }),
    })
    // Said under the pay type it was pressed on (RowFailure), never in a toast.
    if (!res.ok) failRow(payType.id, await failureText(res))
    await reload()
  }

  function sentence(payType: SalaryPayType): string {
    const parts = [payType.code, payType.name, tLine(`li_${payType.item_type}`)]
    if (payType.account_number) parts.push(t('account_part', { account: payType.account_number }))
    if (payType.default_unit_price !== null) parts.push(formatCurrency(payType.default_unit_price))
    if (payType.employee_reportable) parts.push(t('state_employee_reportable'))
    if (!payType.is_active) parts.push(t('state_off'))
    return parts.join(' · ')
  }

  function openNew() {
    setServerError(null)
    setEditing({ id: null, draft: EMPTY_PAY_TYPE_DRAFT })
  }

  let body: ReactNode
  if (loading) {
    body = (
      <LateReveal className="space-y-3 py-3">
        <Skeleton className="h-4 w-full" />
        <Skeleton className="h-4 w-2/3" />
      </LateReveal>
    )
  } else if (loadFailed && payTypes.length === 0) {
    body = <LoadError title={t('load_failed')} onRetry={() => void reload()} />
  } else if (payTypes.length === 0) {
    body = (
      <EmptyState
        className="py-8"
        title={t('empty_title')}
        description={null}
        actionLabel={canWrite ? t('new') : undefined}
        onAction={canWrite ? openNew : undefined}
      />
    )
  } else {
    body = (
      <div>
        {loadFailed ? (
          <div className="py-3">
            <AttnLine action={{ label: t('retry'), onClick: () => void reload() }}>{t('load_failed')}</AttnLine>
          </div>
        ) : null}
        <ul className="stagger-enter text-[13px]">
          {displayOrder(payTypes).map((payType) => (
            <li key={payType.id} className="flex min-h-10 flex-wrap items-center gap-x-3 gap-y-1 border-b-hairline py-2">
              <span
                className={cn('min-w-0 flex-1 truncate tabular-nums', !payType.is_active && 'text-muted-foreground')}
                title={sentence(payType)}
              >
                {sentence(payType)}
              </span>
              {canWrite && !loadFailed ? (
                <DropdownMenu>
                  <DropdownMenuTrigger asChild>
                    <Button variant="ghost" size="icon" aria-label={t('row_menu', { code: payType.code })}>
                      <EllipsisHorizontalIcon className="h-[15px] w-[15px]" />
                    </Button>
                  </DropdownMenuTrigger>
                  <DropdownMenuContent align="end">
                    <DropdownMenuItem
                      onSelect={() => {
                        setServerError(null)
                        setEditing({ id: payType.id, draft: draftFrom(payType) })
                      }}
                    >
                      {t('edit')}
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => void handleToggleActive(payType)}>
                      {payType.is_active ? t('switch_off') : t('switch_on')}
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              ) : null}
              <RowFailure className="basis-full">{failureFor(payType.id)}</RowFailure>
            </li>
          ))}
        </ul>
        {canWrite && !loadFailed ? (
          <div className="flex justify-end pt-3">
            <Button type="button" onClick={openNew}>
              {t('new')}
            </Button>
          </div>
        ) : null}
      </div>
    )
  }

  return (
    <SettingsGroup label={t('heading')} help={t('help')}>
      {body}
      <PayTypeDialog
        open={editing !== null}
        editing={Boolean(editing?.id)}
        draft={editing?.draft ?? EMPTY_PAY_TYPE_DRAFT}
        onDraftChange={(draft) => setEditing((current) => (current ? { ...current, draft } : current))}
        saving={saving}
        serverError={serverError}
        onSave={() => void handleSave()}
        onClose={() => {
          setEditing(null)
          setServerError(null)
        }}
      />
    </SettingsGroup>
  )
}
