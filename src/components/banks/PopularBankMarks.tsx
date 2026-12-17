import { bankLogoUrl } from '@/lib/cash-accounts/bank-logos'
import { POPULAR_BANKS } from '@/lib/cash-accounts/popular-banks'
import { cn } from '@/lib/utils'

/**
 * The banks companies here connect most (POPULAR_BANKS), as small icons side
 * by side: the mark of a place that asks to connect a bank, where no one bank
 * is chosen yet. Square and not overlapping, so a wordmark such as SEB's is
 * never cut. `size` in px, so two still fit a 28px logo tile. Decorative; the
 * label beside it says what happens.
 */
export function PopularBankMarks({ count = 3, size = 16, className }: { count?: number; size?: number; className?: string }) {
  return (
    <span className={cn('flex shrink-0 items-center gap-0.5', className)} aria-hidden="true">
      {POPULAR_BANKS.slice(0, count).map((bank) => (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          key={bank.bic}
          src={bankLogoUrl(bank.name) ?? undefined}
          alt=""
          width={size}
          height={size}
          style={{ width: size, height: size }}
          className="rounded-sm bg-white object-contain"
        />
      ))}
    </span>
  )
}
