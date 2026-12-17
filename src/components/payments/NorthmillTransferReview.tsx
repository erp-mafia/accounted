'use client'

import { useTranslations } from 'next-intl'
import { formatCurrency } from '@/lib/utils'
import type { NorthmillTransferPlan } from '@/lib/payments/northmill/transfer-plan'

/** The same reviewed mappings are shown when preparing and approving an order. */
export function NorthmillTransferReview({ plan }: { plan: NorthmillTransferPlan }) {
  const t = useTranslations('northmill_transfers')
  return <dl className="space-y-2 text-sm">
    <div><dt className="text-muted-foreground">{t('kind')}</dt><dd>{t(plan.kind)}</dd></div>
    <div><dt className="text-muted-foreground">{t('from')}</dt><dd>{plan.from.name} ({plan.from.ledger_account})</dd></div>
    <div><dt className="text-muted-foreground">{t('to')}</dt><dd>{plan.to ? `${plan.to.name} (${plan.to.ledger_account})` : `${plan.recipient?.name}, ${plan.recipient?.clearing}-${plan.recipient?.account}`}</dd></div>
    {plan.payout_type && <div><dt className="text-muted-foreground">{t('payout_type')}</dt><dd>{t(`payout_${plan.payout_type}`)}</dd></div>}
    <div><dt className="text-muted-foreground">{t('amount')}</dt><dd>{formatCurrency(plan.amount_ore / 100)}</dd></div>
    {/* A savings withdrawal is made at once: it has no day to choose. */}
    {!plan.from.native_ocr && <div><dt className="text-muted-foreground">{t('date')}</dt><dd>{plan.execution_date}</dd></div>}
    <div><dt className="text-muted-foreground">{t('message')}</dt><dd>{plan.message}</dd></div>
    {plan.own_note && <div><dt className="text-muted-foreground">{t('own_note')}</dt><dd>{plan.own_note}</dd></div>}
  </dl>
}
