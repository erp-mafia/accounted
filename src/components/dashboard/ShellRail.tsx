'use client'

import { Fragment, type ReactNode } from 'react'
import { NavLink } from './NavLink'
import { NAV_LINK_BUSY_CLASS } from './nav-row-class'
import { ChevronDoubleLeftIcon, ChevronDoubleRightIcon, MagnifyingGlassIcon } from '@/components/icons'
import { Tooltip, TooltipContent, TooltipTrigger } from '@/components/ui/info-tooltip'
import { Kbd } from '@/components/ui/count-tile'
import { cn } from '@/lib/utils'

export interface RailEntry {
  id: string
  /** The area's name, written beside its icon: what a person reads and what assistive tech announces. */
  label: string
  icon: ReactNode
  /** Where the area lands; null while it cannot be opened (no company yet). */
  href: string | null
  active: boolean
  /** What the row does where its name does not say it (Byrå, inside a company, leads back to the clients): a tooltip. */
  tip?: string | null
  /** A second tooltip line (the host a cross-host cockpit link leads to). */
  hint?: string | null
}

interface ShellRailProps {
  ariaLabel: string
  searchLabel: string
  /** Opens the command palette. */
  onSearch: () => void
  /** The areas in rail order, a small gap between groups; in the byrå cockpit, its pages. */
  groups: RailEntry[][]
  /** Pinned at the bottom, in view without scrolling: Agenter, Inställningar, Byrå. */
  foot: RailEntry[]
  disabledTitle: string
  /**
   * Hides and shows the area sidebar (components/dashboard/
   * use-nav-side-hidden.ts), under the foot: the rail stays when the sidebar
   * goes, so this is where it comes back. Absent: no row.
   */
  sidebarToggle?: {
    /** The sidebar is hidden now. */
    hidden: boolean
    /** What a press does: "Dölj menyn" while it shows, "Visa menyn" while it is hidden. */
    label: string
    /** The sidebar's id. */
    controls: string
    onToggle: () => void
  }
  /** A byrå's own mark above the search, where no sidebar beside the rail carries it. */
  brand?: ReactNode
  /** The person's menu as the last row, where no sidebar beside the rail carries it. */
  user?: ReactNode
}

// A row of the rail: 28px, a 16px icon and the name beside it in 13px/500,
// as wide as the rail allows. The rail's own width (--rail-w, globals.css)
// is what the longest name needs. Taller where the pointer is a finger. A
// row dims while the page it leads to loads, as the sidebar's rows do.
const RAIL_ROW_CLASS = cn(
  'flex h-7 w-full flex-shrink-0 items-center gap-2 rounded-md px-2 text-left text-[13px] font-medium outline-none focus-visible:ring-2 focus-visible:ring-ring/70 pointer-coarse:min-h-10',
  NAV_LINK_BUSY_CLASS,
)
// A name wider than the row (another language, a white label) ends in an
// ellipsis instead of widening the rail.
const RAIL_LABEL_CLASS = 'min-w-0 flex-1 truncate'
const RAIL_ICON_CLASS = 'h-4 w-4 flex-shrink-0'
const RAIL_IDLE_CLASS = 'text-foreground/80 hover:bg-secondary/60 hover:text-foreground'

/**
 * The rail (V7 shell), the one part of the navigation that sits on the
 * frame: search on top, one row per area with the active area on the
 * selected wash, and Agenter and Inställningar pinned at the foot. The
 * areas scroll if the window is too short; the top and the foot never do.
 *
 * Every row is an icon with its name beside it, on one left edge, always
 * shown (founder call 2026-11-17: people had to hover each icon to learn
 * what it was). The name is the row's text, so it is also its accessible
 * name, and a tooltip appears only where it says more than the name does.
 * Creating is not on the rail: each area's sidebar has its create button,
 * and the command palette behind search lists the create actions.
 *
 * In the byrå cockpit, which is one area, the rows are that area's pages and
 * the rail also holds the byrå's mark and the person's menu, so the page
 * needs no sidebar beside it.
 */
export function ShellRail({ ariaLabel, searchLabel, onSearch, groups, foot, disabledTitle, sidebarToggle, brand, user }: ShellRailProps) {
  const tip = (key: string, control: ReactNode, lines: (string | null | undefined)[]) => {
    const said = lines.filter((line): line is string => !!line)
    if (said.length === 0) return <Fragment key={key}>{control}</Fragment>
    return (
      <Tooltip key={key}>
        <TooltipTrigger asChild>{control}</TooltipTrigger>
        <TooltipContent side="right" sideOffset={8}>
          {said.map((line, index) => (
            <span key={line} className={cn('block', index === 0 ? 'font-medium text-foreground' : 'text-muted-foreground')}>
              {line}
            </span>
          ))}
        </TooltipContent>
      </Tooltip>
    )
  }

  const row = (entry: RailEntry) => {
    const className = cn(
      RAIL_ROW_CLASS,
      entry.href === null ? 'cursor-not-allowed text-muted-foreground/60' : entry.active ? 'bg-secondary text-strong' : RAIL_IDLE_CLASS,
    )
    const content = (
      <>
        {entry.icon}
        <span className={RAIL_LABEL_CLASS}>{entry.label}</span>
      </>
    )
    const control =
      entry.href === null ? (
        <span role="link" aria-disabled="true" tabIndex={0} className={className}>
          {content}
        </span>
      ) : entry.href.startsWith('https://') ? (
        // A cockpit homed on another host: a plain link, no client-router prefetch across origins.
        <a href={entry.href} className={className}>
          {content}
        </a>
      ) : (
        <NavLink href={entry.href} aria-current={entry.active ? 'page' : undefined} className={className}>
          {content}
        </NavLink>
      )
    return tip(entry.id, control, entry.href === null ? [disabledTitle] : [entry.tip, entry.hint])
  }

  return (
    <nav
      data-shell-rail=""
      data-ph-unmask
      aria-label={ariaLabel}
      className="hidden w-[var(--rail-w)] flex-shrink-0 flex-col gap-1 py-3 md:flex"
    >
      {brand && <div className="flex flex-shrink-0 flex-col px-1.5 pb-1.5">{brand}</div>}
      {/* 6px to the rail's edges, as the rows below have. */}
      <div className="flex flex-shrink-0 flex-col px-1.5">
        <button type="button" onClick={onSearch} className={cn(RAIL_ROW_CLASS, RAIL_IDLE_CLASS)}>
          <MagnifyingGlassIcon className={RAIL_ICON_CLASS} />
          <span className={RAIL_LABEL_CLASS}>{searchLabel}</span>
          {/* The shortcut, for the eye only (Kbd is hidden from assistive tech); no keyboard to press where the pointer is a finger. */}
          <Kbd className="flex-shrink-0 pointer-coarse:hidden">⌘K</Kbd>
        </button>
      </div>
      {/* 2px above and below: room for the focus ring inside the scroller. */}
      <div className="mt-2.5 flex min-h-0 flex-1 flex-col overflow-y-auto overflow-x-hidden px-1.5 py-0.5 [scrollbar-width:none]">
        {groups
          .filter((group) => group.length > 0)
          .map((group, index) => (
            <div key={group[0].id} className={cn('flex flex-shrink-0 flex-col gap-0.5', index > 0 && 'mt-3')}>
              {group.map(row)}
            </div>
          ))}
      </div>
      {foot.length > 0 && <div className="flex flex-shrink-0 flex-col gap-0.5 px-1.5">{foot.map(row)}</div>}
      {sidebarToggle && (
        <div className="flex flex-shrink-0 flex-col px-1.5">
          {/* A disclosure: its text says what a press does, aria-expanded what the sidebar is now. */}
          <button
            type="button"
            aria-expanded={!sidebarToggle.hidden}
            aria-controls={sidebarToggle.controls}
            onClick={sidebarToggle.onToggle}
            className={cn(RAIL_ROW_CLASS, RAIL_IDLE_CLASS, 'font-normal')}
          >
            {sidebarToggle.hidden ? <ChevronDoubleRightIcon className={RAIL_ICON_CLASS} /> : <ChevronDoubleLeftIcon className={RAIL_ICON_CLASS} />}
            <span className={RAIL_LABEL_CLASS}>{sidebarToggle.label}</span>
          </button>
        </div>
      )}
      {user && <div className="flex flex-shrink-0 flex-col px-1.5 pt-1">{user}</div>}
    </nav>
  )
}
