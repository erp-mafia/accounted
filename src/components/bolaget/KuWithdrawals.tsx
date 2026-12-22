'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { RowFailure } from '@/components/ui/row-failure'
import { Button } from '@/components/ui/button'
import { LIST_BLEED_CLASS, TD_CLASS, TH_CLASS } from '@/components/ui/dry-table'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import type { KuWithdrawal } from '@/lib/bolaget/capital/ku-file-identifiers'
import { cn, formatDate } from '@/lib/utils'
import { PREVIEW_LABEL_CLASS, ROW_ACTIONS_TD } from './register-table'

/**
 * The kontrolluppgifter an earlier downloaded KU31 or KU20 file carried that
 * the next file withdraws (borttag, ruta 205). An owner or administrator can
 * say the file that carried one was never filed, so no borttag goes out for
 * it, and take that back.
 */
export function KuWithdrawals({ withdrawals, canAdmin, onChanged }: { withdrawals: KuWithdrawal[]; canAdmin: boolean; onChanged: () => void }) {
  const t = useTranslations('bolaget_ku_withdrawals')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const [busy, setBusy] = useState<string | null>(null)
  // A save that failed says so under the control (RowFailure), never in a toast.
  const [failure, setFailure] = useState<string | null>(null)
  if (withdrawals.length === 0) return null

  async function setNeverFiled(w: KuWithdrawal, neverFiled: boolean) {
    setFailure(null)
    setBusy(w.id)
    try {
      const res = await fetch(`/api/bolaget/capital/ku-withdrawals/${w.id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ never_filed: neverFiled }),
      })
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        setFailure(`${t('failed')}: ${getErrorMessage(body, { locale, fallback: t('failed') })}`)
        return
      }
      toast({ title: neverFiled ? t('saved_never_filed') : t('saved_withdraw') })
      onChanged()
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="space-y-2">
      <h3 className={PREVIEW_LABEL_CLASS}>{t('heading')}</h3>
      <p className="max-w-[760px] text-xs text-muted-foreground">{t('intro')}</p>
      <div className={cn(LIST_BLEED_CLASS, 'overflow-x-auto')}>
        <table className="w-full border-collapse text-[13px]">
          <thead>
            <tr>
              <th className={TH_CLASS}>{t('col_recipient')}</th>
              <th className={cn(TH_CLASS, 'text-right')}>{t('col_specification_number')}</th>
              <th className={TH_CLASS}>{t('col_in_file')}</th>
              <th className={TH_CLASS} />
            </tr>
          </thead>
          <tbody>
            {withdrawals.map((w) => (
              <tr key={w.id} className="hover:bg-secondary/35">
                <td className={TD_CLASS} data-ph-mask="">
                  {w.name}
                  <span className="ml-2 text-muted-foreground tabular-nums">{w.identity}</span>
                </td>
                <td className={cn(TD_CLASS, 'text-right tabular-nums')}>{w.specification_number}</td>
                <td className={cn(TD_CLASS, 'date-figures')}>{formatDate(w.last_in_file_at)}</td>
                <td className={ROW_ACTIONS_TD}>
                  {w.never_filed && <Badge variant="outline">{t('never_filed_badge')}</Badge>}
                  {canAdmin && (
                    <Button variant="row" onClick={() => void setNeverFiled(w, !w.never_filed)} loading={busy === w.id}>
                      {w.never_filed ? t('action_withdraw') : t('action_never_filed')}
                    </Button>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      {canAdmin && <p className="max-w-[760px] text-xs text-muted-foreground">{t('never_filed_hint')}</p>}
      <RowFailure>{failure}</RowFailure>
    </div>
  )
}
