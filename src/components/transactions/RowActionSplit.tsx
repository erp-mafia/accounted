'use client'

import type { MouseEvent, ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { Button, type ButtonProps } from '@/components/ui/button'
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu'
import { ChevronDownIcon } from '@/components/icons'
import { cn } from '@/lib/utils'

/**
 * The width every row's action takes in the Att bokföra list, the bank row's Granska and the
 * skattekonto row's Bokför alike, so the buttons line up as one column. From @2xl the bank row
 * says "Granska och bokför" (list-widths BUTTON_LABEL_CLASS), so the column widens with it there.
 * A longer label (Matcha faktura 1043) still grows its own button.
 */
export const ROW_ACTION_MIN_WIDTH_CLASS = 'min-w-[6rem] @2xl:min-w-[10.5rem]'

/**
 * A row's action and its other actions behind a caret beside it, as the top bar's split button
 * (Ny transaktion ⌄) does: the caret reads as part of the button, where a bare ⋯ was easy to miss.
 * primary renders the action button with the class it must carry; menu is the
 * DropdownMenuContent, or null for an action with nothing more to offer. caretFromSm hides the
 * caret below sm, where a tap on the row opens a drawer with the same actions (the bank row):
 * the action then takes the whole width.
 */
export function RowActionSplit({
  primary,
  menu,
  variant,
  caretDisabled,
  caretTitle,
  onCaretClick,
  caretFromSm = false,
  className,
}: {
  primary: (className: string) => ReactNode
  menu: ReactNode | null
  variant: ButtonProps['variant']
  caretDisabled?: boolean
  caretTitle?: string
  onCaretClick?: (e: MouseEvent<HTMLButtonElement>) => void
  caretFromSm?: boolean
  className?: string
}) {
  const t = useTranslations('common')
  return (
    <span className={cn('inline-flex items-stretch', ROW_ACTION_MIN_WIDTH_CLASS, className)}>
      {primary(menu ? (caretFromSm ? 'flex-1 sm:rounded-r-none' : 'flex-1 rounded-r-none') : 'flex-1')}
      {menu && (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant={variant}
              className={cn('ml-px w-7 shrink-0 rounded-l-none px-0 pointer-coarse:w-9', caretFromSm && 'hidden sm:inline-flex')}
              aria-label={t('more_options')}
              title={caretTitle ?? t('more_options')}
              disabled={caretDisabled}
              onClick={onCaretClick}
            >
              <ChevronDownIcon className="h-3 w-3" />
            </Button>
          </DropdownMenuTrigger>
          {menu}
        </DropdownMenu>
      )}
    </span>
  )
}
