'use client'

import { useTranslations } from 'next-intl'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { AUTOPILOT_AMOUNT_LIMITS, type AutopilotAmountLimit } from '@/lib/rules/autopilot-gate'

/**
 * How far an amount may lie from a rule's earlier ones before the rule waits
 * for a person instead of booking on its own. The phone bill is the same
 * every month and any difference is worth a look; the electricity is not.
 */
export function AmountLimitSelect({
  value,
  onChange,
  labelledBy,
  disabled,
  widest,
}: {
  value: AutopilotAmountLimit
  onChange: (limit: AutopilotAmountLimit) => void
  labelledBy: string
  disabled?: boolean
  /** The widest limit the reader may choose; absent: every one. */
  widest?: AutopilotAmountLimit
}) {
  const t = useTranslations('rules')
  return (
    <Select value={String(value)} onValueChange={(next) => onChange(Number(next) as AutopilotAmountLimit)} disabled={disabled}>
      <SelectTrigger className="w-full sm:w-80" aria-labelledby={labelledBy}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {AUTOPILOT_AMOUNT_LIMITS.map((limit) => (
          <SelectItem key={limit} value={String(limit)} disabled={widest !== undefined && limit > widest}>
            {t(`limit_${limit}`)}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}
