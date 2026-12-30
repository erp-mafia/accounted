'use client'

import { useTranslations } from 'next-intl'
import { HelpPopover } from '@/components/ui/help-popover'
import { OpeningBalanceDifferencesTable } from '@/components/import/OpeningBalanceDifferencesTable'
import { BOOKING_DEADLINE_DAYS_AFTER_MONTH } from '@/lib/core/bookkeeping/booking-deadline'
import type { OpeningBalanceDifference } from '@/lib/import/types'

/** What happens to an opening balance the books carry forward on other amounts than the file's: nothing, or a verifikat. */
export type OpeningDifferenceChoice = 'keep' | 'book'

interface OpeningDifferenceQuestionProps {
  differences: OpeningBalanceDifference[]
  /** The day the verifikat gets: the year's first. */
  date: string
  /** Null until answered: neither is suggested. */
  choice: OpeningDifferenceChoice | null
  onChoose: (choice: OpeningDifferenceChoice) => void
}

/**
 * Asked when the import can book the difference between last year's closing
 * balance and the file's #IB (lib/import/sie-opening-difference.ts). Every
 * differing account is on screen, however many: the rows are what is booked.
 * Which answer is right depends on what happened in the old program, so each
 * says when it is.
 */
export function OpeningDifferenceQuestion({ differences, date, choice, onChoose }: OpeningDifferenceQuestionProps) {
  const t = useTranslations('import')
  return (
    <div className="space-y-4 text-[13px] leading-5">
      <OpeningBalanceDifferencesTable
        rows={differences.map((row) => ({ account: row.account, left: row.file, right: row.books, difference: row.difference }))}
        leftLabel={t('ib_continuity_col_file')}
        rightLabel={t('ib_continuity_col_books')}
        limit={differences.length}
      />
      <fieldset className="space-y-3">
        <legend className="mb-2 flex items-center gap-2 font-medium">
          {t('ib_difference_question')}
          <HelpPopover className="shrink-0">{t('ib_difference_help', { days: BOOKING_DEADLINE_DAYS_AFTER_MONTH })}</HelpPopover>
        </legend>
        {(['keep', 'book'] as const).map((option) => (
          <label key={option} className="flex cursor-pointer items-start gap-2">
            <input
              type="radio"
              name="sie-opening-difference"
              className="mt-0.5 h-4 w-4 shrink-0 accent-foreground"
              checked={choice === option}
              onChange={() => onChoose(option)}
            />
            <span>
              {option === 'keep' ? t('ib_difference_keep') : t('ib_difference_book', { date })}
              <span className="block text-muted-foreground">
                {t(option === 'keep' ? 'ib_difference_keep_when' : 'ib_difference_book_when')}
              </span>
            </span>
          </label>
        ))}
      </fieldset>
    </div>
  )
}
