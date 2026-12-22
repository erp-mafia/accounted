'use client'

import { useTranslations } from 'next-intl'
import { CheckCircleIcon } from '@/components/icons'
import { cn } from '@/lib/utils'

/** The account's own balance against the books: a green check when they agree, else the booked amount. */
export interface BookedComparison {
  matches: boolean
  /** The booked balance, formatted. */
  booked: string
  /** The account's balance, formatted. */
  balance: string
}

/** Two balances agree to the öre. */
export function compareBooked(balance: number | null | undefined, booked: number | null | undefined, format: (n: number) => string): BookedComparison | undefined {
  if (balance == null || booked == null) return undefined
  return { matches: Math.abs(balance - booked) < 0.005, booked: format(booked), balance: format(balance) }
}

/**
 * Beside an account's balance: ✓ (with alt text and a hover tooltip) when the books agree, or
 * "Bokfört <belopp>" when they do not.
 */
export function BookedBalanceMark({ comparison, className }: { comparison: BookedComparison; className?: string }) {
  const t = useTranslations('common')
  if (comparison.matches) {
    const text = t('booked_matches', { balance: comparison.balance })
    return (
      <span role="img" aria-label={text} title={text} className={cn('inline-flex shrink-0 text-success', className)}>
        <CheckCircleIcon className="h-3.5 w-3.5" aria-hidden />
      </span>
    )
  }
  const text = t('booked_differs', { balance: comparison.balance, booked: comparison.booked })
  return (
    <span title={text} className={cn('shrink-0 whitespace-nowrap text-[12px] text-warning', className)}>
      {t('booked_short', { booked: comparison.booked })}
    </span>
  )
}

/**
 * Under an account's balance on Konton: "Inkl. ej bokförda <belopp>", the booked balance plus
 * what is open on the account (balance_with_unbooked), when that differs from the booked
 * balance. Green when it reaches the account's own balance: the gap is only rows not yet booked.
 */
export function UnbookedBalanceLine({
  balance,
  booked,
  withUnbooked,
  format,
  className,
}: {
  balance: number | null | undefined
  booked: number | null | undefined
  withUnbooked: number | null | undefined
  format: (n: number) => string
  className?: string
}) {
  const t = useTranslations('common')
  if (withUnbooked == null || booked == null || Math.abs(withUnbooked - booked) < 0.005) return null
  const amount = format(withUnbooked)
  const reaches = balance != null && Math.abs(balance - withUnbooked) < 0.005
  return (
    <span
      title={t('with_unbooked', { amount })}
      className={cn('block whitespace-nowrap text-[12px]', reaches ? 'text-success' : 'text-muted-foreground', className)}
    >
      {t('with_unbooked_short', { amount })}
    </span>
  )
}
