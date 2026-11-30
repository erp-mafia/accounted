'use client'

import { useState } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { VTD_CLASS, VTH_CLASS } from '@/components/ui/dry-table'
import { cn, formatDate, formatRowAmount } from '@/lib/utils'
import type { RuleDryRun } from '@/lib/rules/dry-run'
import { accountLabel } from './rule-text'

export type RuleTestRunState = { kind: 'idle' | 'running' } | { kind: 'done'; result: RuleDryRun } | { kind: 'failed' }

/**
 * "Testa på 12 månader": the rule run over the company's bank rows of the
 * last 12 months (GET /api/rules/[id]/dry-run), read only, when asked for.
 * The answer is one fact beside the rule's track record (RuleTestRunValue);
 * the booked rows that differ, if any, are their own short list under the
 * rule's hits (RuleTestRunDifferences).
 */
export function useRuleTestRun(ruleId: string): { state: RuleTestRunState; run: () => Promise<void> } {
  const [state, setState] = useState<RuleTestRunState>({ kind: 'idle' })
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
  return { state, run }
}

/** The fact's value: the link to run it, then the short answer (the full sentence in its title). */
export function RuleTestRunValue({ state, run }: { state: RuleTestRunState; run: () => Promise<void> }) {
  const t = useTranslations('rules')
  const tCommon = useTranslations('common')

  if (state.kind === 'idle' || state.kind === 'running') {
    return (
      <Button variant="link" loading={state.kind === 'running'} onClick={() => void run()}>
        {t('dry_run_action')}
      </Button>
    )
  }
  if (state.kind === 'failed') {
    return (
      <span className="text-muted-foreground">
        {t('dry_run_failed')}{' '}
        <Button variant="link" onClick={() => void run()}>
          {tCommon('retry')}
        </Button>
      </span>
    )
  }

  const { result } = state
  const booked = result.same + result.different
  const sentence =
    result.hits === 0
      ? t('dry_run_none')
      : t('dry_run_summary', { hits: result.hits, booked, same: result.same, different: result.different })
  const short =
    result.hits === 0
      ? t('dry_run_short_none')
      : booked === 0
        ? t('dry_run_short_waiting', { count: result.waiting })
        : t('dry_run_short', { same: result.same, booked })
  return (
    <span title={sentence}>
      <span className="tabular-nums">{short}</span>
      {booked > 0 && result.waiting > 0 && (
        <span className="block tabular-nums text-muted-foreground">{t('dry_run_short_waiting', { count: result.waiting })}</span>
      )}
    </span>
  )
}

/** The booked rows that the rule would have booked another way, newest first; nothing when there are none. */
export function RuleTestRunDifferences({ state }: { state: RuleTestRunState }) {
  const t = useTranslations('rules')
  if (state.kind !== 'done' || state.result.differences.length === 0) return null
  const { result } = state
  return (
    <section className="mt-6 text-[13px]">
      <h2 className="mb-2 text-xs font-semibold text-muted-foreground">{t('dry_run_differences_title')}</h2>
      <table className="w-full border-collapse">
        <thead>
          <tr>
            <th className={cn(VTH_CLASS, '!pl-0')}>{t('th_date')}</th>
            <th className={cn(VTH_CLASS, 'w-full')}>{t('th_text')}</th>
            <th className={cn(VTH_CLASS, 'text-right')}>{t('th_amount')}</th>
            <th className={VTH_CLASS}>{t('dry_run_th_booked')}</th>
            <th className={cn(VTH_CLASS, '!pr-0')}>{t('th_entry')}</th>
          </tr>
        </thead>
        <tbody>
          {result.differences.map((d) => (
            <tr key={d.transaction_id}>
              <td className={cn(VTD_CLASS, '!pl-0 whitespace-nowrap date-figures text-muted-foreground')}>{formatDate(d.date)}</td>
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
      {result.more_differences > 0 && (
        <div className="mt-2 text-xs text-muted-foreground">{t('dry_run_more', { count: result.more_differences })}</div>
      )}
    </section>
  )
}
