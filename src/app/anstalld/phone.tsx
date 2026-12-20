'use client'

import { useEffect, useRef, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { ArrowLeftIcon } from '@/components/icons'
import { cn } from '@/lib/utils'

/**
 * The parts of the employee's own page (/anstalld) that make it a page for
 * a phone, which is where it is used: by someone who opens it seldom, with
 * one hand, often outdoors.
 *
 * - Whatever is pressed is the large button (44px) or a whole row of at
 *   least 48px (PHONE_ROW); a field is 44px (PHONE_FIELD), and its text is
 *   16px on a touch screen (globals.css), so a phone does not zoom in on it.
 * - What is read is the title size, 15px (PHONE_TEXT, PHONE_LEAD).
 * - A screen's one main button sits at the bottom of the window, where the
 *   thumb is (BottomBar).
 * - What appears settles in (PhoneScreen, and animate-rise on what a press
 *   reveals), a list arrives row by row (stagger-enter), and a row that is
 *   pressed answers with a tint (PHONE_PRESS): the product's own motions,
 *   which a phone set to reduced motion does without.
 */
export const PHONE_BUTTON = 'w-full text-base'
export const PHONE_ROW = 'min-h-12 w-full text-base'
export const PHONE_FIELD = 'h-11 pointer-coarse:h-11'
export const PHONE_TEXT = 'text-base text-foreground'
export const PHONE_LEAD = 'text-base text-muted-foreground'
/** A row that is pressed says so: a finger gets no hover. */
export const PHONE_PRESS = 'transition-colors duration-150 hover:bg-secondary/35 active:bg-secondary/60'
/** A row of a list, pressed as a whole: its lines to the left, its icon to the right. */
export const PHONE_LIST_ROW = `flex min-h-16 w-full items-center gap-3 py-2.5 text-left ${PHONE_PRESS}`

/**
 * One screen of the page: it settles in when it is opened. Keyed by the
 * screen, so each one enters. `focus`: the person came here from another
 * screen, so the keyboard and a screen reader start at this one, not at a
 * button that is gone.
 */
export function PhoneScreen({ children, focus }: { children: ReactNode; focus?: boolean }) {
  const screen = useRef<HTMLDivElement>(null)
  useEffect(() => {
    if (focus) screen.current?.focus({ preventScroll: true })
  }, [focus])
  return (
    <div ref={screen} tabIndex={-1} className="animate-rise outline-none">
      {children}
    </div>
  )
}

/** A screen's heading and the one line under it. */
export function PhoneTitle({ title, lead, className }: { title: ReactNode; lead?: ReactNode; className?: string }) {
  return (
    <header className={className}>
      <h1 className="text-xl text-strong">{title}</h1>
      {lead && <div className={cn('mt-1', PHONE_LEAD)}>{lead}</div>}
    </header>
  )
}

/**
 * The screen's one main button, pinned to the bottom of the window and clear
 * of the phone's own bar (the safe-area inset). Rendered in the body, so no
 * moving ancestor carries it along. The page under it leaves room
 * (PHONE_BAR_ROOM) so its last line is never behind the bar.
 */
export function BottomBar({ children }: { children: ReactNode }) {
  // The body exists in the browser only: nothing is rendered on the server.
  const inBrowser = useSyncExternalStore(noSubscription, () => true, () => false)
  if (!inBrowser) return null
  return createPortal(
    <div className="fixed inset-x-0 bottom-0 z-20 animate-fade-in border-t-hairline bg-background px-4 pb-[calc(0.75rem+env(safe-area-inset-bottom,0px))] pt-3">
      <div className="mx-auto flex w-full max-w-[528px] flex-col gap-1">{children}</div>
    </div>,
    document.body,
  )
}

const noSubscription = () => () => {}

/** The room a page leaves at its end for the BottomBar. */
export const PHONE_BAR_ROOM = 'pb-28'

/** Back to the start page. The phone's own back gesture does the same (the page keeps one step of history per screen). */
export function BackRow({ label, onClick }: { label: string; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="-ml-2 mb-1 inline-flex min-h-12 items-center gap-2 rounded-md px-2 text-base text-muted-foreground transition-colors duration-150 hover:text-foreground active:bg-secondary/60"
    >
      <ArrowLeftIcon className="h-5 w-5" /> {label}
    </button>
  )
}

/** A quiet choice that is still a whole row to press. */
export function QuietRow({ children, onClick, disabled }: { children: ReactNode; onClick: () => void; disabled?: boolean }) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      className="flex min-h-12 w-full items-center rounded-md text-left text-base text-foreground underline decoration-foreground/25 underline-offset-[3px] transition-colors duration-150 hover:decoration-foreground/60 active:bg-secondary/60 disabled:opacity-50"
    >
      {children}
    </button>
  )
}

/** What the page says back: that something was sent, or why it was not. */
export function PhoneNotice({ children, alert }: { children: ReactNode; alert?: boolean }) {
  return (
    <div role={alert ? 'alert' : 'status'} className="mt-4 animate-rise rounded-lg bg-secondary px-4 py-3 text-base text-foreground">
      {children}
    </div>
  )
}
