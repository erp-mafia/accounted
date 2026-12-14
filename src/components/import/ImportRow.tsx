'use client'

import { ArrowDownTrayIcon, ArrowUpTrayIcon, ChevronRightIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { LIST_BLEED_CLASS } from '@/components/ui/dry-table-classes'
import { cn } from '@/lib/utils'

// Quiet action row (concept scene 32): borderless list row with title, muted
// sub-line and a chevron; chips only for the recommended/gated exceptions.
export function ImportRow({
  title,
  sub,
  chip,
  chips,
  disabled = false,
  lockTitle,
  expanded,
  onClick,
  id,
  action,
  icon,
}: {
  title: string
  sub: string
  chip?: React.ReactNode
  /** Provider marks at the end of the line. */
  chips?: React.ReactNode
  disabled?: boolean
  /** Hover text on a locked row (why it is locked). */
  lockTitle?: string
  /** For rows that fold a panel open below the list (history, cloud backup). */
  expanded?: boolean
  onClick: () => void
  id?: string
  /** The row's button: what it does ("Importera", "Exportera", "Öppna"). */
  action: string
  /** The symbol on the button: the upload arrow on a file import, the download arrow on an export. */
  icon?: 'upload' | 'download'
}) {
  // One line per way in (canvas "Import och flytt"): the name, what it is in
  // the muted ink, the provider marks, and the row's own button at the right
  // end. A click anywhere on the row opens it. The handler sits on the row and
  // the button has none: its click (pointer, Enter, Space) bubbles up, so the
  // button stays the one keyboard stop and the action runs once. A disabled
  // button lets clicks through (pointer-events-none), hence the row's guard.
  return (
    <div
      id={id}
      className={cn(
        'group flex min-h-11 items-center gap-3 border-b-hairline py-1.5',
        LIST_BLEED_CLASS,
        'px-2 transition-colors duration-150',
        !disabled && 'cursor-pointer hover:bg-secondary/35',
      )}
      onClick={disabled ? undefined : onClick}
      title={disabled ? lockTitle : undefined}
    >
      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
        <span className="flex items-center gap-2 text-sm font-medium text-strong">
          {title}
          {chip}
        </span>
        <span className="min-w-0 text-sm text-muted-foreground">{sub}</span>
        {/* The marks stand at the line's right end, against the button, so
            one mark or six sit in the same place on every row. */}
        {chips && <span className="ml-auto flex flex-wrap items-center justify-end gap-2">{chips}</span>}
      </div>
      <Button
        type="button"
        variant={expanded === undefined ? 'outline' : 'ghost'}
        className={cn(
          'shrink-0',
          expanded === undefined
            ? 'group-hover:shadow-raised-hover'
            : 'group-hover:bg-secondary/60 group-hover:text-foreground',
        )}
        disabled={disabled}
        aria-expanded={expanded}
        aria-label={`${action}: ${title}`}
      >
        {icon === 'upload' && <ArrowUpTrayIcon className="h-4 w-4" />}
        {icon === 'download' && <ArrowDownTrayIcon className="h-4 w-4" />}
        {action}
        {expanded !== undefined && (
          <ChevronRightIcon
            className={cn('h-3.5 w-3.5 transition-transform duration-150', expanded && 'rotate-90')}
            aria-hidden="true"
          />
        )}
      </Button>
    </div>
  )
}

// Provider mark chip (same recipe as the pre-migration live page): tiny logo
// on a quiet bordered chip, so integrations read as first-class brands.
// `mono` is for light-on-transparent marks (Enable Banking): the marketing
// site's grayscale+brightness treatment makes them read on a light ground,
// with the inverse lift in dark mode.
export function LogoChip({ src, name, mono = false }: { src?: string; name: string; mono?: boolean }) {
  // A provider's own mark at 16px with its name as the tooltip; a provider
  // without a mark file is named in text.
  if (!src) return <span className="text-xs font-medium text-muted-foreground">{name}</span>
  return (
    <img
      src={src}
      alt={name}
      title={name}
      className={cn(
        'h-4 w-4 shrink-0 rounded-sm object-contain',
        mono && 'opacity-90 [filter:grayscale(100%)_brightness(0.18)] dark:[filter:grayscale(100%)_brightness(1.5)]',
      )}
    />
  )
}
