'use client'

import { useTranslations } from 'next-intl'
import { formatCurrency } from '@/lib/utils'
import type { VatVmbForenkladGroup } from '@/types'

/**
 * The VAT page's sentences on förenklad vinstmarginalbeskattning
 * (VatDeclaration.vmbForenklad, lib/reports/vat-vmb-forenklad.ts), for a
 * company that has said it applies it: per momssats, the earlier periods'
 * purchases above their sales that this period's purchases take, and this
 * period's purchases above its sales that the next period's take, with the
 * sentence of ML 20 kap. 15 § that allows it. Nothing when no excess was
 * carried either way.
 */
export function VatVmbForenkladLine({ groups }: { groups: VatVmbForenkladGroup[] }) {
  const t = useTranslations('reports')
  const label = (group: VatVmbForenkladGroup) =>
    group.rate !== null
      ? t('vat_vmb_forenklad_rate', { rate: Math.round(group.rate * 100) })
      : t('vat_vmb_forenklad_account', { accounts: group.accounts.join(', ') })
  const lines: Array<{ key: string; text: string }> = []
  for (const group of groups) {
    if (group.carriedIn > 0) {
      lines.push({
        key: `${group.key}:in`,
        text: t('vat_vmb_forenklad_carried_in', { amount: formatCurrency(group.carriedIn), group: label(group) }),
      })
    }
    if (group.carriedOut > 0) {
      lines.push({
        key: `${group.key}:out`,
        text: t('vat_vmb_forenklad_carried_out', { amount: formatCurrency(group.carriedOut), group: label(group) }),
      })
    }
  }
  if (lines.length === 0) return null
  return (
    <div className="mt-3 space-y-1 px-1 text-xs text-muted-foreground">
      {lines.map((line) => (
        <p key={line.key}>{line.text}</p>
      ))}
      <p>{t('vat_vmb_forenklad_law')}</p>
    </div>
  )
}
