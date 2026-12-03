'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import {
  Dialog,
  DialogConsequence,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { StatusGlyph } from '@/components/ui/status-glyph'
import { TD_CLASS, TH_CLASS } from '@/components/ui/dry-table-classes'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { toBookAmountLabel, toBookIsMoneyIn } from '@/lib/bookkeeping/to-book'
import {
  confirmReadyMatches,
  type ReadyMatch,
  type ReadyMatchOutcome,
  type ReadyMatchRun,
} from '@/lib/transactions/ready-matches'
import { cn, formatDate } from '@/lib/utils'

/** The confirm route's skip reasons that have a sentence of their own. */
const SKIP_REASONS_WITH_TEXT = new Set([
  'not_found',
  'no_suggestion',
  'suggestion_changed',
  'already_linked',
  'voucher_consumed',
  'amount_mismatch',
])

/**
 * Att bokföra's ready-made matches, reviewed and confirmed in one go
 * (lib/transactions/ready-matches.ts): every row with the match it is
 * confirmed to, all ticked; the person unticks what is wrong and one press
 * confirms the rest through the single-row doors. The footer says up front
 * what the press does (design convention 10). Afterwards the dialog says how
 * many were matched and, row by row, why the others were not; the matched
 * rows leave the list underneath.
 *
 * Mounted per opening with the rows as they were when the line was pressed,
 * so a list read again underneath never changes what is being confirmed.
 */
export function ReadyMatchesDialog({
  matches,
  onOpenChange,
  onMatched,
}: {
  matches: readonly ReadyMatch[]
  onOpenChange: (open: boolean) => void
  /** Called after a run that matched at least one row, so the list reads its rows again. */
  onMatched: () => void
}) {
  const t = useTranslations('to_book_list')
  const tCommon = useTranslations('common')
  const locale = useLocale() as ErrorLocale
  const [selected, setSelected] = useState<ReadonlySet<string>>(() => new Set(matches.map((m) => m.transactionId)))
  const [running, setRunning] = useState(false)
  const [run, setRun] = useState<ReadyMatchRun | null>(null)

  const ticked = matches.filter((m) => selected.has(m.transactionId))
  const created = ticked.filter((m) => m.kind !== 'voucher').length
  const linked = ticked.length - created
  const allTicked = ticked.length === matches.length
  const toggle = (id: string, on: boolean) =>
    setSelected((prev) => {
      const next = new Set(prev)
      if (on) next.add(id)
      else next.delete(id)
      return next
    })

  const proposalLabel = (m: ReadyMatch): string => {
    switch (m.kind) {
      case 'invoice': {
        const label = m.reference ? t('suggestion_invoice', { number: m.reference }) : t('suggestion_invoice_unnumbered')
        return m.counterparty ? `${label}, ${m.counterparty}` : label
      }
      case 'supplier_invoice': {
        const label = m.reference
          ? t('suggestion_supplier_invoice', { number: m.reference })
          : t('suggestion_supplier_invoice_unnumbered')
        return m.counterparty ? `${label}, ${m.counterparty}` : label
      }
      case 'voucher': {
        const label = t('suggestion_voucher', { voucher: m.reference ?? '' })
        return m.counterpartDate ? `${label}, ${formatDate(m.counterpartDate)}` : label
      }
    }
  }

  const skipText = (outcome: ReadyMatchOutcome): string => {
    if (outcome.status === 'not_sent') return t('ready_skip_company_changed')
    if (outcome.status !== 'skipped') return ''
    if (outcome.reason && SKIP_REASONS_WITH_TEXT.has(outcome.reason)) return t(`ready_skip_${outcome.reason}`)
    return outcome.message ?? t('ready_skip_failed')
  }

  async function confirm() {
    if (ticked.length === 0 || running) return
    setRunning(true)
    try {
      const result = await confirmReadyMatches(
        ticked,
        async (url, body) => {
          const response = await fetch(url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
          })
          return { ok: response.ok, status: response.status, body: await response.json().catch(() => null) }
        },
        (answer) => getErrorMessage(answer.body, { locale, statusCode: answer.status, context: 'transaction' }),
      )
      setRun(result)
      if (result.outcomes.some((o) => o.status === 'matched')) onMatched()
    } finally {
      setRunning(false)
    }
  }

  const matchedCount = run?.outcomes.filter((o) => o.status === 'matched').length ?? 0
  const notMatched = run
    ? run.outcomes.flatMap((o) => {
        if (o.status === 'matched') return []
        const match = ticked.find((m) => m.transactionId === o.transactionId)
        return match ? [{ match, outcome: o }] : []
      })
    : []

  return (
    <Dialog open onOpenChange={(next) => !running && onOpenChange(next)}>
      <DialogContent size="wide">
        <DialogHeader>
          <DialogTitle>
            {run ? t('ready_done_title', { count: matchedCount }) : t('ready_title', { count: matches.length })}
          </DialogTitle>
          {!run && <DialogDescription>{t('ready_context')}</DialogDescription>}
        </DialogHeader>

        {run ? (
          notMatched.length === 0 ? (
            <div className="flex items-center gap-2 text-[13px] text-foreground">
              <StatusGlyph tone="ok" />
              <span>{t('ready_done_all')}</span>
            </div>
          ) : (
            <div className="space-y-2">
              <p className="text-[13px] text-foreground">{t('ready_done_rest', { count: notMatched.length })}</p>
              <div className="overflow-x-auto">
                <table className="w-full border-collapse text-sm">
                  <tbody>
                    {notMatched.map(({ match, outcome }) => (
                      <tr key={match.transactionId}>
                        <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-muted-foreground date-figures sm:table-cell')}>
                          {formatDate(match.date)}
                        </td>
                        <td className={cn(TD_CLASS, 'w-1/3 max-w-0')}>
                          <span className="block truncate text-strong" data-ph-mask="">
                            {match.description}
                          </span>
                        </td>
                        <td className={cn(TD_CLASS, 'text-foreground/80')} data-ph-mask="">
                          {skipText(outcome)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )
        ) : (
          // Its own horizontal scroll, so a long amount never widens the dialog.
          <div className="overflow-x-auto">
            <table className="w-full border-collapse text-sm">
              <thead>
                <tr>
                  <th className={cn(TH_CLASS, 'w-8')}>
                    <Checkbox
                      checked={allTicked ? true : ticked.length > 0 ? 'indeterminate' : false}
                      onCheckedChange={(on) =>
                        setSelected(on === true ? new Set(matches.map((m) => m.transactionId)) : new Set<string>())
                      }
                      disabled={running}
                      aria-label={t('ready_select_all')}
                    />
                  </th>
                  <th className={cn(TH_CLASS, 'hidden sm:table-cell')}>{t('col_date')}</th>
                  <th className={TH_CLASS}>{t('ready_col_bank_row')}</th>
                  <th className={TH_CLASS}>{t('ready_col_proposal')}</th>
                  <th className={cn(TH_CLASS, 'text-right')}>{t('col_amount')}</th>
                </tr>
              </thead>
              <tbody>
                {matches.map((m) => (
                  <tr key={m.transactionId}>
                    <td className={TD_CLASS}>
                      <Checkbox
                        checked={selected.has(m.transactionId)}
                        onCheckedChange={(on) => toggle(m.transactionId, on === true)}
                        disabled={running}
                        aria-label={t('ready_select_row', { name: m.description || t('unnamed') })}
                      />
                    </td>
                    <td className={cn(TD_CLASS, 'hidden whitespace-nowrap text-muted-foreground date-figures sm:table-cell')}>
                      {formatDate(m.date)}
                    </td>
                    <td className={cn(TD_CLASS, 'w-1/2 max-w-0')}>
                      <span className="block truncate text-strong" data-ph-mask="">
                        {m.description || t('unnamed')}
                      </span>
                    </td>
                    <td className={cn(TD_CLASS, 'w-1/2 max-w-0')}>
                      <span className="block truncate text-foreground/80" data-ph-mask="">
                        {proposalLabel(m)}
                      </span>
                    </td>
                    {/* The amount as Att bokföra writes it: money in green with a "+". */}
                    <td
                      className={cn(
                        TD_CLASS,
                        'whitespace-nowrap text-right tabular-nums',
                        toBookIsMoneyIn({ kind: 'bank', amount: m.amount }) ? 'text-success' : 'text-strong',
                      )}
                      data-ph-mask=""
                    >
                      {toBookAmountLabel({ kind: 'bank', amount: m.amount, currency: m.currency })}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        <DialogFooter>
          {run ? (
            <Button onClick={() => onOpenChange(false)}>{tCommon('close')}</Button>
          ) : (
            <>
              <DialogConsequence>
                {ticked.length === 0
                  ? t('ready_consequence_none')
                  : created > 0 && linked > 0
                    ? t('ready_consequence_both', { created, linked })
                    : created > 0
                      ? t('ready_consequence_created', { count: created })
                      : t('ready_consequence_linked', { count: linked })}
              </DialogConsequence>
              <Button variant="ghost" onClick={() => onOpenChange(false)} disabled={running}>
                {tCommon('cancel')}
              </Button>
              <Button onClick={() => void confirm()} loading={running} disabled={ticked.length === 0}>
                {t('ready_confirm', { count: ticked.length })}
              </Button>
            </>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
