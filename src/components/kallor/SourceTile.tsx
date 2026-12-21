'use client'

import { createContext, useContext, useRef, useState, type ComponentType, type MouseEvent, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { BrandMark, GlyphMark } from '@/components/parties/BrandMark'
import { DoorMark, useDoorName } from '@/components/inkorg/door-icon'
import type { DigitalMailboxRowFrameProps, DoorRowFrameProps } from '@/components/inkorg/AddMailboxDialog'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { StatusGlyph } from '@/components/ui/status-glyph'
import type { Icon } from '@/components/icons'
import type { IntakeSourceId } from '@/lib/intake/sources'
import type { VendorKey } from '@/lib/vendor-marks'
import { cn } from '@/lib/utils'

/** A source's logo, one per tile: a door's mark, a brand's mark, a bank's wordmark, or the app's glyph where no brand is the source. */
export type SourceLogoSpec =
  | { door: IntakeSourceId }
  /**
   * A brand, by its vendor mark or a logo file. A logo file fills the round chip, as a full square mark
   * (Zettle, WooCommerce) should; `contain` draws one whose glyph runs to its edges (Svea's, Qliro's bank
   * logos) inside the chip with room around it, where filling it the circle cropped it.
   */
  | { brand: string; vendor?: VendorKey; src?: string; fit?: 'contain' }
  /** A mark that is not square (a crest with its name): the whole of it on the white chip, never cropped. */
  | { mark: string }
  | { wordmark: string; height: number }
  | { glyph: Icon }

/** The logo slot is 40px high: marks fill it, a wordmark keeps its own height (POPULAR_BANKS) in it. */
export function SourceLogo({ logo, size = 40 }: { logo: SourceLogoSpec; size?: 28 | 40 }) {
  if ('door' in logo) return <DoorMark door={logo.door} size={size} />
  // A crest, and a logo file whose glyph runs to its edges, sit inside the white chip with room around them.
  if ('mark' in logo || ('brand' in logo && logo.src && logo.fit === 'contain')) {
    return (
      <span className="inline-flex shrink-0 items-center justify-center overflow-hidden rounded-full border border-border bg-white" style={{ width: size, height: size }}>
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={'mark' in logo ? logo.mark : logo.src} alt="" className="h-3/4 w-3/4 object-contain" />
      </span>
    )
  }
  if ('brand' in logo) return <BrandMark name={logo.brand} vendor={logo.vendor ?? null} variant="mark" size={size} logoUrl={logo.src ?? null} />
  if ('wordmark' in logo) {
    return (
      // Wordmarks are drawn for white: in dark mode they sit on a white plate of their own.
      <span className="inline-flex h-10 items-center rounded-md dark:bg-white dark:px-2">
        {/* eslint-disable-next-line @next/next/no-img-element */}
        <img src={logo.wordmark} alt="" style={{ height: logo.height }} className="w-auto" />
      </span>
    )
  }
  const Glyph = logo.glyph
  return (
    <GlyphMark size={size}>
      <Glyph aria-hidden="true" className={size === 40 ? 'h-5 w-5' : 'h-4 w-4'} strokeWidth={1.25} />
    </GlyphMark>
  )
}

export interface SourceTileProps {
  logo: SourceLogoSpec
  name: ReactNode
  /** One line: what the source brings, or where it stands. */
  line?: ReactNode
  /** In use: the quiet "Kopplad" mark at the top right. */
  connected?: boolean
  /** The line is a state the person has to act on (the ochre text). */
  attention?: boolean
  /** Lines under the line that belong to the tile (a failed read, Billo's scanning address). */
  notes?: ReactNode
  /** The source's own controls; the first is what a press anywhere on the tile does. */
  actions?: ReactNode
  /** Lines that need the whole row (a refusal and its BankID step, an earlier address): the tile then takes the row. */
  below?: ReactNode
  /** The intake address is long: the tile takes two columns from a small screen up. */
  wide?: boolean
  /** The first visit's small tiles: the logo, the name, one line and the action, centred. */
  compact?: boolean
  /** The name carries user data (a mailbox address, a bank) and is masked in session replays. */
  maskName?: boolean
}

/**
 * The grid the tiles sit in: two columns on a phone, as many as fit from a
 * small screen up, and never fewer than two: beside the menu on a tablet the
 * page is a phone's width, where 13rem tiles fell to one column.
 */
export const SOURCE_GRID_CLASS = 'grid grid-cols-2 gap-3 sm:grid-cols-[repeat(auto-fill,minmax(min(13rem,calc(50%_-_0.375rem)),1fr))]'
export const SOURCE_GRID_COMPACT_CLASS = 'grid grid-cols-2 gap-2 sm:grid-cols-[repeat(auto-fill,minmax(min(8.5rem,calc(50%_-_0.25rem)),1fr))]'

/**
 * One source as a single object to choose (design: the raised control
 * surface): its logo, its name, one line, and its controls at the foot. The
 * controls are the row's own buttons from Vägar in or Kopplingar, quiet at
 * rest (`variant="row"`) and raised while the tile is hovered; a press
 * anywhere else on the tile presses the first of them, so the whole tile is
 * the button it looks like while keyboard and screen reader users meet the
 * real ones. A press inside a dialog the tile opened is not the tile's: it
 * bubbles through React but not through the page.
 */
export function SourceTile({ logo, name, line, connected = false, attention = false, notes, actions, below, wide = false, compact = false, maskName = false }: SourceTileProps) {
  const t = useTranslations('kallor')
  const actionsRef = useRef<HTMLDivElement>(null)

  function pressFirst(event: MouseEvent<HTMLDivElement>) {
    const target = event.target as HTMLElement
    if (!event.currentTarget.contains(target)) return
    if (target.closest('button, a, input, label, [role="switch"], [role="menuitem"], [data-tile-own]')) return
    // Selecting the address to copy it by hand is not a press.
    if (window.getSelection()?.toString()) return
    actionsRef.current?.querySelector<HTMLElement>('button:not(:disabled), a[href]')?.click()
  }

  return (
    <div
      onClick={pressFirst}
      className={cn(
        // A named group: the whole tile is the press, so its row buttons never raise a box of their own on
        // hover (Button's row variant answers the unnamed group of a list row); the action's words darken instead.
        'group/tile relative flex min-w-0 cursor-pointer flex-col rounded-lg bg-control shadow-raised transition-[box-shadow] duration-150 hover:shadow-raised-hover',
        compact ? 'items-center gap-1.5 p-3 text-center' : 'min-h-36 gap-2 p-4',
        wide && 'sm:col-span-2',
        below ? 'col-span-full' : null,
      )}
    >
      <div className={cn('flex w-full items-start gap-2', compact ? 'justify-center' : 'justify-between')}>
        <SourceLogo logo={logo} />
        {connected && !compact ? (
          <span className="inline-flex items-center gap-1.5 text-xs text-foreground/80">
            <StatusGlyph tone="ok" />
            {t('connected')}
          </span>
        ) : null}
      </div>
      <div className={cn('min-w-0', compact ? 'mt-1 w-full' : 'mt-1')}>
        <p className={cn('truncate text-[13px] font-medium text-strong', compact && 'text-center')} {...(maskName ? { 'data-ph-mask': '' } : {})}>
          {/* The small tiles have no room for the mark at the top: the glyph goes before the name, with its word for screen readers. */}
          {connected && compact ? (
            <span className="mr-1 inline-flex align-[-2px]">
              <StatusGlyph tone="ok" />
              <span className="sr-only">{t('connected')}</span>
            </span>
          ) : null}
          {name}
        </p>
        {line ? (
          <div className={cn('mt-0.5 line-clamp-2 break-words text-xs', attention ? 'text-attn' : 'text-muted-foreground')}>{line}</div>
        ) : null}
        {notes ? <div className="mt-1 space-y-1 text-xs text-muted-foreground" data-tile-own="">{notes}</div> : null}
      </div>
      {actions ? (
        <div ref={actionsRef} className={cn('mt-auto flex flex-wrap items-center gap-1.5 pt-1 group-hover/tile:*:text-strong *:decoration-foreground/40 *:underline-offset-[3px] *:hover:underline', compact ? 'justify-center' : '-ml-2.5')}>
          {actions}
        </div>
      ) : null}
      {below ? <div className="w-full space-y-2 text-xs text-muted-foreground" data-tile-own="">{below}</div> : null}
    </div>
  )
}

/** A tile whose read is not in yet: shaped like the tile, shown only after 300ms. */
export function SourceTileSkeleton({ compact = false }: { compact?: boolean }) {
  return (
    <LateReveal className={cn('flex flex-col rounded-lg bg-control shadow-raised', compact ? 'items-center gap-2 p-3' : 'min-h-36 gap-3 p-4')}>
      <Skeleton className="h-10 w-10 rounded-full" />
      <Skeleton className="h-4 w-24 rounded-sm" />
      <Skeleton className="h-3 w-32 rounded-sm" />
    </LateReveal>
  )
}

/** How the row frames below lay a door out: the first visit's small tiles, the line when the row says nothing. */
interface TileFrameOptions {
  compact: boolean
  /** What the source brings, while the row has no state of its own to say. */
  line?: ReactNode
  wide?: boolean
}

const TileFrameContext = createContext<TileFrameOptions>({ compact: false })

/** Hands the frames their options: a frame is passed to a row as a component, so it cannot take props of its own. */
export function TileFrameOptionsProvider({ value, children }: { value: TileFrameOptions; children: ReactNode }) {
  return <TileFrameContext.Provider value={value}>{children}</TileFrameContext.Provider>
}

/**
 * A door's row from Vägar in (the intake address, WhatsApp) laid out as a
 * tile: the row owns its state, its buttons and its dialogs, the tile only
 * places them (DoorRowFrameProps).
 */
export const DoorTileFrame: ComponentType<DoorRowFrameProps> = function DoorTileFrame({ door, status, statusConnected, connected, notes, extra, children }) {
  const { compact, line, wide } = useContext(TileFrameContext)
  const doorName = useDoorName()
  return (
    <SourceTile
      logo={{ door }}
      name={doorName(door)}
      // The first visit's small tiles say what a door brings until it is connected; the gallery says where it
      // stands, without the word Kopplad the tile's own mark says.
      line={compact && connected !== true ? line : ((connected === true ? statusConnected : null) ?? status ?? line)}
      connected={connected === true}
      actions={children}
      notes={compact ? null : notes}
      below={compact ? null : extra}
      wide={wide}
      compact={compact}
    />
  )
}

/**
 * Kivra's and Billo's row laid out as a tile. Not connected, the row's
 * connect button is the tile's press, a refusal (and the BankID step it may
 * ask for) takes the row under it, and the sending switch, which works
 * without receiving, sits behind Utskick. Connected, the tile says where it
 * stands and Hantera opens everything the row had: the state, a failed read,
 * the sending switch, Hämta nu and Koppla från behind the menu.
 */
export const DigitalTileFrame: ComponentType<DigitalMailboxRowFrameProps> = function DigitalTileFrame({ door, status, statusConnected, connected, notes, extra, sending, children }) {
  const { compact, line } = useContext(TileFrameContext)
  const t = useTranslations('kallor')
  const doorName = useDoorName()
  const [open, setOpen] = useState(false)
  const name = doorName(door)
  const dialog = (body: ReactNode, footer?: ReactNode) => (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent size="confirm">
        <DialogHeader>
          <DialogTitle>{name}</DialogTitle>
          {status ? <DialogDescription>{status}</DialogDescription> : null}
        </DialogHeader>
        {body ? <div className="space-y-3 text-xs text-muted-foreground">{body}</div> : null}
        {footer ? <DialogFooter>{footer}</DialogFooter> : null}
      </DialogContent>
    </Dialog>
  )
  if (connected) {
    return (
      <>
        <SourceTile
          logo={{ door }}
          name={name}
          line={statusConnected ?? status}
          connected
          compact={compact}
          actions={
            <Button type="button" variant="row" onClick={() => setOpen(true)}>
              {t('manage')}
            </Button>
          }
        />
        {dialog(
          notes || extra || sending ? (
            <>
              {notes}
              {extra}
              {sending}
            </>
          ) : null,
          children,
        )}
      </>
    )
  }
  const offersSending = Boolean(sending) && !compact
  return (
    <>
      <SourceTile
        logo={{ door }}
        name={name}
        line={compact ? line : (status ?? line)}
        notes={notes}
        actions={
          <>
            {children}
            {offersSending ? (
              <Button type="button" variant="row" onClick={() => setOpen(true)}>
                {t('sending_action')}
              </Button>
            ) : null}
          </>
        }
        below={extra}
        compact={compact}
      />
      {offersSending ? dialog(sending) : null}
    </>
  )
}
