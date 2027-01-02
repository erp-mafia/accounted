'use client'

import { useTranslations } from 'next-intl'
import { BOOKING_DEADLINE_DAYS_AFTER_MONTH } from '@/lib/core/bookkeeping/booking-deadline'
import type { OpeningDifferenceBooking } from '@/lib/import/sie-opening-difference'
import type { OpeningBalanceContinuity } from '@/lib/import/types'
import { formatDate } from '@/lib/utils'

/** Not for a year with an opening balance of its own: the text above the accounts says that. */
const REASONS: Partial<Record<OpeningDifferenceBooking, string>> = {
  no_earlier_books: 'ib_difference_no_earlier_books',
  result_transfer: 'ib_difference_result_transfer',
  missing_year: 'ib_difference_missing_year',
  finished_year: 'ib_difference_finished_year',
  last_year_differs: 'ib_difference_last_year_differs',
  unbalanced: 'ib_difference_unbalanced',
  not_a_split: 'ib_difference_not_a_split',
  declared_accounts: 'ib_difference_declared_accounts',
  already_moved: 'ib_difference_already_moved',
  locked: 'ib_difference_locked',
}

/**
 * For a difference from the file's #IB that is not asked about: why the import does not offer to book it and what to do instead
 * (lib/import/sie-opening-difference.ts), and what becomes of the verifikat that the replaced import had booked it with.
 */
export function OpeningDifferenceReason({ continuity, yearStart }: { continuity: OpeningBalanceContinuity; yearStart: string | null }) {
  const t = useTranslations('import')
  const reason = continuity.booking && REASONS[continuity.booking]
  // The day the reason names: the verifikat's that moved it already, else the year's first, where it would be booked.
  const day = continuity.movedBy?.date ?? yearStart
  return (
    <>
      {reason && (
        <p>
          {t(reason, {
            voucher: continuity.movedBy?.voucher ?? '',
            date: day ? formatDate(day) : t('sie_preview_unknown'),
            days: BOOKING_DEADLINE_DAYS_AFTER_MONTH,
          })}
        </p>
      )}
      {continuity.bookedByReplacedImport === 'difference' && <p>{t('ib_difference_goes_with_replaced')}</p>}
    </>
  )
}
