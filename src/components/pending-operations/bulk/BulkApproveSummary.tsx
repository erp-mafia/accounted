'use client'

import { useTranslations } from 'next-intl'
import { AttnLine } from '@/components/ui/attn-line'
import { Kbd } from '@/components/ui/count-tile'
import { VTD_CLASS, VTH_CLASS } from '@/components/ui/dry-table'
import { sharedAcknowledgmentGroup, summarizeSharedAcknowledgment } from '@/lib/pending-operations/shared-acknowledgment'
import { cn, formatAmount, formatCurrency } from '@/lib/utils'
import type { PendingOperation } from '@/types'
import { complianceWarningOf } from '../vocabulary'
import { SHARED_ACK_LABEL_KEYS, SHARED_ACK_LABEL_KIND, bulkActionLabel, countByActionKey } from './bulk-model'

/**
 * What a bulk approval does, in the panel beside its armed button: each kind
 * of proposal with its count, and for the routine high-risk groups the one
 * acknowledgment the second press gives (crm#1489): how many verifikat, their
 * dates, the money in and out, and every account's summed debit and credit.
 * A warning on any of them is counted, so it cannot pass an approver who
 * never scrolled to its row (crm#1003). `duplicateSkips` is how many approving
 * everything leaves out because they skip the check for double booking.
 */
export function BulkApproveSummary({ ops, titleId, duplicateSkips = 0 }: { ops: PendingOperation[]; titleId: string; duplicateSkips?: number }) {
  const t = useTranslations('pending')
  const groupOps = ops.filter((op) => op.risk_level === 'high')
  const breakdown = countByActionKey(ops.filter((op) => op.risk_level !== 'high'))
  const group = summarizeSharedAcknowledgment(groupOps)
  // What the acknowledgment names: bank samlingsverifikat, webshop orders, webshop days, or a mix.
  const kinds = [...new Set(groupOps.map(sharedAcknowledgmentGroup))]
  const only = kinds.length === 1 ? kinds[0] : null
  const labels = SHARED_ACK_LABEL_KEYS[only ? SHARED_ACK_LABEL_KIND[only] : 'mixed']
  const warned = ops.filter((op) => complianceWarningOf(op) != null).length
  return (
    <div className="space-y-4 p-4 text-[13px]">
      <p id={titleId} className="text-[15px] font-medium text-strong">
        {t('approve_bulk_title', { count: ops.length })}
      </p>
      {breakdown.length > 0 && (
        <ul className="space-y-1">
          {breakdown.map(([type, count]) => (
            <li key={type} className="break-words">
              {bulkActionLabel(type, count, t)}
            </li>
          ))}
        </ul>
      )}
      {groupOps.length > 0 && (
        <div className="space-y-2">
          <p className="font-medium text-strong">{t(labels.title, { count: group.count })}</p>
          <p className="text-xs text-muted-foreground">{t('shared_ack_body')}</p>
          <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs tabular-nums">
            {group.date_from && (
              <>
                <dt className="text-muted-foreground">{t('shared_ack_dates_label')}</dt>
                <dd>
                  {group.date_from === group.date_to
                    ? group.date_from
                    : t('shared_ack_dates', { from: group.date_from, to: group.date_to ?? '' })}
                </dd>
              </>
            )}
            {group.incoming > 0 && (
              <>
                <dt className="text-muted-foreground">{t(labels.incoming)}</dt>
                <dd>{formatCurrency(group.incoming)}</dd>
              </>
            )}
            {group.outgoing > 0 && (
              <>
                <dt className="text-muted-foreground">{t(labels.outgoing)}</dt>
                <dd>{formatCurrency(group.outgoing)}</dd>
              </>
            )}
          </dl>
          {group.accounts.length > 0 && (
            <table className="w-full text-xs tabular-nums">
              <thead>
                <tr>
                  <th className={VTH_CLASS}>{t('shared_ack_account')}</th>
                  <th className={cn(VTH_CLASS, 'text-right')}>{t('shared_ack_debit')}</th>
                  <th className={cn(VTH_CLASS, 'pr-0 text-right')}>{t('shared_ack_credit')}</th>
                </tr>
              </thead>
              <tbody>
                {group.accounts.map((account) => (
                  <tr key={account.account_number} className="border-t-hairline">
                    <td className={VTD_CLASS}>
                      <span className="font-mono">{account.account_number}</span>
                      {account.account_name ? ` ${account.account_name}` : ''}
                    </td>
                    <td className={cn(VTD_CLASS, 'text-right font-mono')}>{account.debit > 0 ? formatAmount(account.debit) : ''}</td>
                    <td className={cn(VTD_CLASS, 'pr-0 text-right font-mono')}>{account.credit > 0 ? formatAmount(account.credit) : ''}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      )}
      {warned > 0 && <AttnLine>{t('bulk_warning_note', { count: warned })}</AttnLine>}
      {duplicateSkips > 0 && <p className="text-muted-foreground">{t('bulk_duplicate_skips_note', { count: duplicateSkips })}</p>}
      <div className="flex items-end gap-4 text-xs text-muted-foreground">
        <p className="min-w-0 flex-1">{t('bulk_confirm_footer')}</p>
        {/* The keys, for a pointer and a keyboard: the second press is Enter too. */}
        <p aria-hidden="true" className="hidden shrink-0 items-center gap-3 md:pointer-fine:flex">
          <span className="inline-flex items-center gap-1">
            <Kbd>⏎</Kbd>
            <span className="ml-0.5">{t('review_keys_approve')}</span>
          </span>
          <span className="inline-flex items-center gap-1">
            <Kbd>Esc</Kbd>
            <span className="ml-0.5">{t('bulk_keys_cancel')}</span>
          </span>
        </p>
      </div>
    </div>
  )
}
