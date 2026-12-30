'use client'

import * as React from 'react'
import * as TooltipPrimitive from '@radix-ui/react-tooltip'
import { useTranslations } from 'next-intl'
import { InformationCircleIcon, QuestionMarkCircleIcon } from '@/components/icons'
import { cn } from '@/lib/utils'
import { POPOVER_SURFACE_CLASS, RADIX_POPOVER_MOTION_CLASS } from '@/components/ui/popover-surface'

const TooltipProvider = TooltipPrimitive.Provider

const Tooltip = TooltipPrimitive.Root

const TooltipTrigger = TooltipPrimitive.Trigger

const TooltipContent = React.forwardRef<
  React.ElementRef<typeof TooltipPrimitive.Content>,
  React.ComponentPropsWithoutRef<typeof TooltipPrimitive.Content>
>(({ className, sideOffset = 4, ...props }, ref) => (
  // Portal the content to document.body so the tooltip is never clipped by an
  // ancestor with overflow (e.g. a scrollable DialogContent: the send-invoice
  // and journal-review dialogs use overflow-y-auto, which otherwise crops it).
  <TooltipPrimitive.Portal>
    {/* data-ph-unmask: tooltip help text is static i18n chrome in session
        replays; content carrying user data adds data-ph-mask at the call site. */}
    <TooltipPrimitive.Content
      ref={ref}
      sideOffset={sideOffset}
      data-ph-unmask=""
      className={cn(
        'z-50 overflow-hidden px-2.5 py-1.5 text-[12px] leading-4',
        POPOVER_SURFACE_CLASS,
        RADIX_POPOVER_MOTION_CLASS,
        className
      )}
      {...props}
    />
  </TooltipPrimitive.Portal>
))
TooltipContent.displayName = TooltipPrimitive.Content.displayName

interface InfoTooltipProps {
  content: React.ReactNode
  children?: React.ReactNode
  className?: string
  iconClassName?: string
  side?: 'top' | 'right' | 'bottom' | 'left'
  align?: 'start' | 'center' | 'end'
  variant?: 'info' | 'help'
  maxWidth?: string
}

/**
 * InfoTooltip - En återanvändbar tooltip-komponent för kontextuell hjälp
 *
 * Användning:
 * <InfoTooltip content="Förklaring här">
 *   <span>Text att förklara</span>
 * </InfoTooltip>
 *
 * Eller som fristående info-ikon:
 * <InfoTooltip content="Förklaring här" />
 */
function InfoTooltip({
  content,
  children,
  className,
  iconClassName,
  side = 'top',
  align = 'center',
  variant = 'info',
  maxWidth = '280px',
}: InfoTooltipProps) {
  const t = useTranslations('common')
  const Icon = variant === 'help' ? QuestionMarkCircleIcon : InformationCircleIcon
  // A touch screen has no hover, and Radix opens a tooltip only on hover and
  // focus (its own click handler closes it), so a tap showed nothing. A tap,
  // any press that is not a mouse, toggles it instead: it opens when it was
  // closed at the press and closes when it was open. The state is read at
  // the press because Radix closes an open tooltip on pointer down, and a
  // tapped span takes focus (which opens it) between the press and the click.
  // The click's default is prevented, which keeps Radix's close and a
  // surrounding <label>'s jump into its field out of it: on a phone the tap
  // is for the explanation, and the field is one tap away. A mouse never
  // takes this path, so hover, focus and click behave as before.
  const [open, setOpen] = React.useState(false)
  const tap = React.useRef<{ wasOpen: boolean } | null>(null)

  return (
      <Tooltip open={open} onOpenChange={setOpen}>
        <TooltipTrigger
          asChild
          onPointerDown={(event) => {
            tap.current = event.pointerType === 'mouse' ? null : { wasOpen: open }
          }}
          onPointerCancel={() => {
            tap.current = null
          }}
          onClick={(event) => {
            const press = tap.current
            tap.current = null
            if (!press) return
            event.preventDefault()
            setOpen(!press.wasOpen)
          }}
        >
          {children ? (
            // tabIndex is what makes this branch reachable at all. Radix opens a
            // tooltip on focus as well as hover, but TooltipTrigger with asChild
            // only forwards props: it never adds tabIndex, and a bare <span>
            // cannot take focus, so the focus handler never fired and everything
            // behind a labelled tooltip was mouse-only. WCAG 2.1 asks for
            // keyboard access to content shown on hover, and the design system
            // asks for it too.
            //
            // Not a <button>: six of the nine call sites sit inside a
            // <label htmlFor>, where a button would swallow the click that
            // focuses the field. And no role="button" either, since there is
            // nothing to activate. Focus IS the interaction, and Radix already
            // wires aria-describedby to the content while it is open.
            <span
              tabIndex={0}
              className={cn(
                'inline-flex items-center gap-1.5 cursor-help rounded-sm',
                'focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2',
                className,
              )}
            >
              {children}
              <Icon
                className={cn(
                  'h-3.5 w-3.5 text-muted-foreground hover:text-muted-foreground transition-colors flex-shrink-0',
                  iconClassName
                )}
              />
            </span>
          ) : (
            <button
              type="button"
              className={cn(
                'inline-flex items-center justify-center rounded-full p-0.5 text-muted-foreground hover:text-muted-foreground hover:bg-secondary/60 transition-colors cursor-help',
                className
              )}
            >
              <Icon className={cn('h-4 w-4', iconClassName)} />
              <span className="sr-only">{t('more_information')}</span>
            </button>
          )}
        </TooltipTrigger>
        <TooltipContent
          side={side}
          align={align}
          className="max-w-[var(--tooltip-max-width)]"
          style={{ '--tooltip-max-width': maxWidth } as React.CSSProperties}
        >
          <div className="text-[12px] leading-[18px]">{content}</div>
        </TooltipContent>
      </Tooltip>
  )
}

interface HelpLinkProps {
  href: string
  children: React.ReactNode
  className?: string
  external?: boolean
}

/**
 * HelpLink - Länk till mer information (t.ex. Skatteverket)
 */
function HelpLink({ href, children, className, external = true }: HelpLinkProps) {
  return (
    <a
      href={href}
      className={cn(
        'inline-flex items-center gap-1 text-primary hover:text-primary/80 underline-offset-[3px] hover:underline transition-colors text-sm',
        className
      )}
      {...(external && { target: '_blank', rel: 'noopener noreferrer' })}
    >
      {children}
    </a>
  )
}

export {
  InfoTooltip,
  HelpLink,
  Tooltip,
  TooltipTrigger,
  TooltipContent,
  TooltipProvider,
}
