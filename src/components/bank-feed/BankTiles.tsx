'use client'

import type { ReactNode } from 'react'
import Link from 'next/link'
import { SpinnerIcon } from '@/components/icons'
import { POPULAR_BANKS, type PopularBank } from '@/lib/cash-accounts/popular-banks'
import { cn } from '@/lib/utils'

/** A single object to choose: the raised control, with the hover wash and lift. */
const TILE_CLASS =
  'relative flex h-14 w-full cursor-pointer items-center justify-center rounded-lg px-3 shadow-raised transition-[background-color,box-shadow,opacity] duration-150 hover:bg-secondary/60 hover:shadow-raised-hover focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/70 focus-visible:ring-offset-1 focus-visible:ring-offset-background disabled:pointer-events-none'

interface BankTilesProps {
  /** The list's accessible name. */
  label: string
  /** A bank tile's accessible name. */
  bankLabel: (bank: PopularBank) => string
  /** The last tile, for every other bank. */
  otherLabel: string
  /** A bank was chosen, or Annan bank (null). Without it each tile is a link to `href`. */
  onPick?: (bank: PopularBank | null) => void
  href?: string
  /** The tile whose choice is on its way (a BIC, or 'other'): a spinner takes its logo's place, and the others dim and wait. */
  busy?: string | null
  className?: string
}

/**
 * The banks companies here connect most, one tile each with the bank's
 * wordmark (POPULAR_BANKS), and Annan bank for the rest: the way to connect
 * a bank wherever it is asked for (Hem, the client connect link). The tiles
 * enter one after the other.
 */
export function BankTiles({ label, bankLabel, otherLabel, onPick, href, busy = null, className }: BankTilesProps) {
  const tile = (key: string, name: string, content: ReactNode, pick: PopularBank | null, extra: string) => {
    const classes = cn(TILE_CLASS, extra)
    const turning = busy === key
    return (
      <li key={key}>
        {onPick ? (
          <button
            type="button"
            aria-label={name}
            aria-busy={turning || undefined}
            className={cn(classes, busy !== null && !turning && 'opacity-40')}
            onClick={() => onPick(pick)}
            disabled={busy !== null}
          >
            <span className={cn('flex items-center transition-opacity duration-150', turning && 'opacity-0')}>{content}</span>
            {turning && (
              <span className="absolute inset-0 grid place-items-center">
                {/* The bank tiles stay white in dark mode, so the spinner there is dark too. */}
                <SpinnerIcon className={cn('h-4 w-4 animate-spin text-muted-foreground', pick && 'dark:invert')} />
              </span>
            )}
          </button>
        ) : (
          <Link href={href ?? '#'} aria-label={name} className={classes}>
            {content}
          </Link>
        )}
      </li>
    )
  }

  return (
    <ul aria-label={label} className={cn('stagger-enter grid w-full gap-2', className)}>
      {POPULAR_BANKS.map((bank) =>
        tile(
          bank.bic,
          bankLabel(bank),
          // Logos are drawn for white: the tile stays white in dark mode too.
          // eslint-disable-next-line @next/next/no-img-element
          <img src={bank.logo} alt="" style={{ height: bank.height }} className="w-auto" />,
          bank,
          // The wash stays off in dark mode, where the tile keeps its white.
          'bg-white dark:hover:bg-white',
        ),
      )}
      {tile('other', otherLabel, <span className="text-[13px] text-foreground">{otherLabel}</span>, null, 'bg-control')}
    </ul>
  )
}
