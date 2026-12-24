'use client'

import * as React from 'react'
import * as DialogPrimitive from '@radix-ui/react-dialog'
import { useTranslations } from 'next-intl'
import { XMarkIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/utils'
import { dropPressWhileClosing } from './closing-press'
import { useDashShellInert } from './dialog'
import { useKeyboardFit } from './visual-viewport'

/**
 * Right slide-over for reviewing an object (UI-migration convention 13):
 * a 480px panel inset 18px from the frame edge, rounded, with veil, Esc
 * and click-outside. Create/confirm flows use the centered dialog instead;
 * this is the review surface (e.g. the Granskning detail).
 *
 * Non-modal, so the agent sheet (fixed z-[60], portaled outside) stays
 * usable beside a review. A modal Radix root sets pointer-events: none on
 * <body>, which killed the sheet, while this right-anchored panel sat under
 * the docked sheet with its own buttons hidden: neither could be used
 * (crm#1106). Page modality is restored by hand in SlideOverContent (veil,
 * inert dash shell), the panel sits left of a docked sheet, and the sheet
 * counts as inside. Same convention as the non-modal booking dialogs.
 */
function SlideOver(props: React.ComponentPropsWithoutRef<typeof DialogPrimitive.Root>) {
  return <DialogPrimitive.Root modal={false} {...props} />
}
const SlideOverClose = DialogPrimitive.Close

/** Holds #dash-shell inert while the panel is mounted (see useDashShellInert). */
function DashShellInert() {
  useDashShellInert(true)
  return null
}

const SlideOverContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content>
>((props, ref) => (
  <DialogPrimitive.Portal>
    {/* A non-modal root renders no Radix Overlay, so the veil is ours. z-40
        sits under the panel (z-50), the assistant trigger (z-[45]) and the
        sheet (z-[60]); a click on it is outside the panel and closes it. */}
    <div aria-hidden="true" className="fixed inset-0 z-40 bg-veil animate-in fade-in-0 duration-300" />
    <SlideOverPanel ref={ref} {...props} />
  </DialogPrimitive.Portal>
))
SlideOverContent.displayName = 'SlideOverContent'

/**
 * The drawer itself, mounted by the portal only while it is open, like
 * DialogContent's panel: while an on-screen keyboard is up on a touch screen
 * it is told the visible box (useKeyboardFit), so it ends above the keyboard,
 * its body scrolls in what is left and the footer stays in sight.
 */
const SlideOverPanel = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content>
>(({ className, children, onInteractOutside, onFocusOutside, style, ...props }, ref) => {
  const fit = useKeyboardFit(style)
  return (
    <DialogPrimitive.Content
      ref={ref}
      style={fit.style}
      data-keyboard-fit={fit.fitted ? '' : undefined}
      // Companion overlays portaled to <body> (data-dialog-companion) and the
      // agent sheet and its trigger (data-agent-ui) count as inside, as in
      // DialogContent: writing to the assistant must never close a review.
      onInteractOutside={(event) => {
        onInteractOutside?.(event)
        const target = event.target
        if (target instanceof Element && target.closest('[data-dialog-companion], [data-agent-ui]')) {
          event.preventDefault()
        }
      }}
      // Focus moving elsewhere (the assistant, a confirm dialog opened from
      // the panel, a toast) never closes it, as when the panel was modal:
      // closing takes the X, Esc or a click on the veil.
      onFocusOutside={(event) => {
        onFocusOutside?.(event)
        event.preventDefault()
      }}
      className={cn(
        // md: right edge and width stop at a docked agent sheet, the way
        // DialogContent centers beside it. --agent-sheet-w exists only while
        // the sheet is docked open, so closed or floating this is the plain
        // 10px frame inset, flush with the page panel's edge (Stil v3: the
        // drawer is a floating layer on the panel's right side). Below md
        // the sheet covers the screen and is closable.
        // top and max-h read the visible box useKeyboardFit hands over while
        // an on-screen keyboard is up (--dialog-viewport-*, as in
        // DialogContent): the drawer then starts 10px below the top of what
        // is visible and ends 10px above the keyboard (with a max height,
        // bottom is ignored). Unset, top is the plain 0.625rem (top-2.5) and
        // the max height, with no fallback, is invalid and so none: the
        // drawer spans top to bottom as before.
        'fixed top-[calc(var(--dialog-viewport-top,0px)+0.625rem)] right-2.5 bottom-2.5 max-h-[calc(var(--dialog-viewport-height)-1.25rem)] z-50 flex w-[480px] max-w-[calc(100vw-20px)] flex-col',
        'md:right-[calc(10px+var(--agent-sheet-w,0px))] md:max-w-[calc(100vw-20px-var(--agent-sheet-w,0px))]',
        'rounded-xl bg-popover text-popover-foreground shadow-drawer',
        'data-[state=open]:animate-in data-[state=open]:slide-in-from-right-full data-[state=open]:fade-in-0 data-[state=open]:duration-300 data-[state=open]:ease-drawer',
        'data-[state=closed]:animate-out data-[state=closed]:slide-out-to-right-full data-[state=closed]:fade-out-0 data-[state=closed]:duration-150 data-[state=closed]:ease-drawer',
        className,
      )}
      {...props}
      onClickCapture={dropPressWhileClosing}
    >
      <DashShellInert />
      {children}
    </DialogPrimitive.Content>
  )
})
SlideOverPanel.displayName = 'SlideOverPanel'

/**
 * Header block (Stil v3): a 48px bar over a hairline with the optional
 * kicker line (actor · risk · time), the 15px title and the close button.
 * Body scrolls; header and footer stay put.
 */
function SlideOverHeader({
  kicker,
  title,
  actions,
  className,
  closeLabel,
}: {
  kicker?: React.ReactNode
  title: React.ReactNode
  /** Controls beside the close button, e.g. the pager of a drawer that steps through its list. */
  actions?: React.ReactNode
  className?: string
  closeLabel?: string
}) {
  const t = useTranslations('common')
  return (
    <div className={cn('flex min-h-12 flex-shrink-0 items-center border-b-hairline py-2 pl-5 pr-3', className)}>
      <div className="flex w-full items-center justify-between gap-3">
        <div className="min-w-0">
          {kicker && (
            <div className="text-[12px] leading-4 text-muted-foreground">
              {kicker}
            </div>
          )}
          {/* break-words: a title naming a file has no space to wrap at and
              ran past the panel's edge (crm#1003). */}
          <DialogPrimitive.Title className="break-words text-[15px] font-medium leading-[22px] text-strong">
            {title}
          </DialogPrimitive.Title>
        </div>
        {/* The shared icon-sm button (40px on touch) with a label even when
            the caller passes none; pointer-events-auto so one click closes
            the panel while a select inside it is open (see DialogCloseButton
            in ./dialog). */}
        <div className="flex flex-shrink-0 items-center gap-1">
          {actions}
          <DialogPrimitive.Close asChild>
            <Button
              variant="ghost"
              size="icon"
              aria-label={closeLabel ?? t('close')}
              data-attr="dialog-close"
              className="pointer-events-auto flex-shrink-0 text-muted-foreground"
            >
              <XMarkIcon className="h-4 w-4" />
            </Button>
          </DialogPrimitive.Close>
        </div>
      </div>
    </div>
  )
}

function SlideOverBody({
  children,
  className,
}: {
  children: React.ReactNode
  className?: string
}) {
  return (
    <div className={cn('min-h-0 flex-1 overflow-y-auto scrollbar-visible p-5', className)}>
      {children}
    </div>
  )
}

function SlideOverFooter({
  children,
  className,
}: {
  children: React.ReactNode
  className?: string
}) {
  return (
    <div
      className={cn(
        'flex flex-shrink-0 items-center justify-end gap-2 border-t-hairline px-5 py-3',
        className,
      )}
    >
      {children}
    </div>
  )
}

export {
  SlideOver,
  SlideOverClose,
  SlideOverContent,
  SlideOverHeader,
  SlideOverBody,
  SlideOverFooter,
}
