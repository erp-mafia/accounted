'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { VTD_CLASS, VTH_CLASS } from '@/components/ui/dry-table'
import { cn, formatDate, formatRowAmount } from '@/lib/utils'
import type { RuleDryRun } from '@/lib/rules/dry-run'
import { accountLabel } from './rule-text'

type State = { kind: 'idle' | 'running' } | { kind: 'done'; result: RuleDryRun } | { kind: 'failed' }

/**
 * "Testa på 12 månader": the rule run over the company's bank rows of the
 * last 12 months (GET /api/rules/[id]/dry-run), read only. A quiet link until
 * it is asked for; then one muted line with what it would have hit, and the
 * booked rows that differ as compact rows, each leading to its verifikat.
 */
export function RuleTestRun({ ruleId }: { ruleId: string }) {
  const t = useTranslations('rules')
  const tCommon = useTranslations('common')
  const [state, setState] = useState<State>({ kind: 'idle' })

  async function run() {
    setState({ kind: 'running' })
    try {
      const res = await fetch(`/api/rules/${ruleId}/dry-run`)
      if (!res.ok) {
        setState({ kind: 'failed' })
        return
      }
      const body = (await res.json()) as { data: RuleDryRun }
      setState({ kind: 'done', result: body.data })
    } catch {
      setState({ kind: 'failed' })
    }
  }

  if (state.kind === 'idle' || state.kind === 'running') {
    return (
      <div className="text-[13px]">
        <Button variant="link" loading={state.kind === 'running'} onClick={() => void run()}>
          {t('dry_run_action')}
        </Button>
      </div>
    )
  }

  if (state.kind === 'failed') {
    return (
      <div className="flex flex-wrap items-baseline gap-x-2 text-[13px] text-muted-foreground">
        <span>{t('dry_run_failed')}</span>
        <Button variant="link" onClick={() => void run()}>
          {tCommon('retry')}
        </Button>
      </div>
    )
  }

  const { result } = state
  const booked = result.same + result.different
  const summary =
    result.hits === 0
      ? t('dry_run_none')
      : t('dry_run_summary', { hits: result.hits, booked, same: result.same, different: result.different })

  return (
    <div className="space-y-2 text-[13px]">
      <div className="text-muted-foreground">
        {summary}
        {result.waiting > 0 && ` ${t('dry_run_waiting', { count: result.waiting })}`}
      </div>
      {result.differences.length > 0 && (
        <table className="w-full border-collapse">
          <thead>
            <tr>
              <th className={VTH_CLASS}>{t('th_date')}</th>
              <th className={cn(VTH_CLASS, 'w-full')}>{t('th_text')}</th>
              <th className={cn(VTH_CLASS, 'text-right')}>{t('th_amount')}</th>
              <th className={VTH_CLASS}>{t('dry_run_th_booked')}</th>
              <th className={cn(VTH_CLASS, '!pr-0')}>{t('th_entry')}</th>
            </tr>
          </thead>
          <tbody>
            {result.differences.map((d) => (
              <tr key={d.transaction_id}>
                <td className={cn(VTD_CLASS, 'whitespace-nowrap date-figures text-muted-foreground')}>{formatDate(d.date)}</td>
                <td className={cn(VTD_CLASS, 'max-w-0 truncate')} data-ph-mask>
                  {d.description}
                </td>
                <td className={cn(VTD_CLASS, 'whitespace-nowrap text-right tabular-nums', d.amount > 0 && 'text-success')}>
                  {formatRowAmount(d.amount, d.currency)}
                </td>
                <td
                  className={cn(VTD_CLASS, 'whitespace-nowrap tabular-nums')}
                  title={d.booked_accounts.map(accountLabel).join(', ')}
                >
                  {d.booked_accounts.join(', ')}
                  <span className="hidden text-muted-foreground sm:inline">
                    {' '}
                    {t('dry_run_instead_of', { account: result.rule_account })}
                  </span>
                </td>
                <td className={cn(VTD_CLASS, '!pr-0 whitespace-nowrap')}>
                  <Link href={`/bookkeeping/${d.journal_entry_id}`} className="underline underline-offset-2">
                    {d.voucher ?? t('open_entry')}
                  </Link>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {result.more_differences > 0 && (
        <div className="text-xs text-muted-foreground">{t('dry_run_more', { count: result.more_differences })}</div>
      )}
    </div>
  )
}
