"use client"

import * as React from "react"
import * as DialogPrimitive from "@radix-ui/react-dialog"
import { useTranslations } from "next-intl"
import { XMarkIcon } from '@/components/icons'
import { Button } from "@/components/ui/button"
import { dropPressWhileClosing } from "@/components/ui/closing-press"
import { focusPastHelpTrigger } from "@/components/ui/dialog-keyboard"
import { useFailure } from "@/components/ui/lost-failure"
import { useKeyboardFit } from "@/components/ui/visual-viewport"
import { useMovablePanel, type Movable } from "@/components/ui/movable-panel"
import { cn } from "@/lib/utils"

const Dialog = DialogPrimitive.Root

const DialogTrigger = DialogPrimitive.Trigger

const DialogPortal = DialogPrimitive.Portal

const DialogClose = DialogPrimitive.Close

const DialogOverlay = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={cn(
      "fixed inset-0 z-50 bg-veil data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=open]:duration-300",
      className
    )}
    {...props}
  />
))
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName

/**
 * Stil v3 dialog widths (design.md, "Dialogs"): confirm 440px (a question and
 * one sentence), form 560px (the default), wide 720px (a table or a preview
 * beside the form). document is the one exception, for a dialog whose job is
 * to show a document page or a wide report next to its controls; it also
 * leaves out a docked agent sheet (--agent-sheet-w, unset otherwise), as the
 * centring below does, so its right edge never slides under the sheet.
 */
const DIALOG_WIDTH = {
  confirm: "sm:max-w-[440px]",
  form: "sm:max-w-[560px]",
  wide: "sm:max-w-[720px]",
  document: "sm:max-w-[min(1120px,calc(100vw-var(--agent-sheet-w,0px)-4rem))]",
} as const

export type DialogSize = keyof typeof DIALOG_WIDTH

type DialogContentProps = React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
  size?: DialogSize
  /**
   * Leave the opening focus to Radix (the first tabbable, a help "?"
   * included): for a dialog whose opening must not change, such as a step of
   * the onboarding journey.
   */
  radixOpeningFocus?: boolean
  /** Moved by its header from sm up (components/ui/movable-panel.ts). */
  movable?: Movable
}

const DialogContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  DialogContentProps
>((props, ref) => (
  <DialogPortal>
    <DialogOverlay />
    <DialogPanel ref={ref} {...props} />
  </DialogPortal>
))
DialogContent.displayName = DialogPrimitive.Content.displayName

/**
 * The dialog itself. A child of DialogPortal, which mounts it only while the
 * dialog is open (and leaving), so the keyboard fit below listens to the
 * visual viewport only then. While an on-screen keyboard is up on a touch
 * screen it hands the panel the visible box (useKeyboardFit): the top and the
 * max height below read it, the panel ends above the keyboard and the sticky
 * footer with the primary stays in sight. Otherwise nothing changes.
 */
const DialogPanel = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  DialogContentProps
>(({ className, children, onEscapeKeyDown, onInteractOutside, onOpenAutoFocus, onPointerDown, radixOpeningFocus = false, size = "form", style: givenStyle, movable, ...props }, ref) => {
  const { place, style: moved, onPointerDown: startMove } = useMovablePanel(movable)
  const style = moved ? { ...givenStyle, ...moved } : givenStyle
  const fit = useKeyboardFit(style)
  const close = React.useRef<HTMLButtonElement>(null)
  // The X, Escape and a click outside, held until the action has its answer.
  const holdWhileWaiting = (event: { preventDefault: () => void }) => {
    if (waitsForAnswer(close.current?.parentElement)) event.preventDefault()
  }
  return (
    <DialogPrimitive.Content
      ref={ref}
      style={fit.style}
      data-keyboard-fit={fit.fitted ? "" : undefined}
      // Radix focuses the first tabbable on open, which in a dialog with a
      // help "?" after its title (convention 7) is the "?": when a field
      // follows it, the focus starts in the field instead (never on an
      // action). A dialog that picks its own opening focus (prevents the
      // event) keeps it, and so does one that asks for Radix's
      // (radixOpeningFocus).
      onOpenAutoFocus={(event) => {
        onOpenAutoFocus?.(event)
        if (!event.defaultPrevented && !radixOpeningFocus) focusPastHelpTrigger(event)
      }}
      onEscapeKeyDown={(event) => {
        onEscapeKeyDown?.(event)
        holdWhileWaiting(event)
      }}
      // Companion overlays (AccountCombobox's dropdown, HelpPopover panels)
      // are portaled to document.body so this content's overflow-y-auto can
      // never clip them. DOM-wise that puts them OUTSIDE the dialog, so Radix
      // would otherwise dismiss the dialog on a pointerdown inside them:
      // anything marked data-dialog-companion counts as inside. The agent
      // sheet and its trigger (data-agent-ui) count as inside for the same
      // reason: writing to the assistant must never dismiss a dialog.
      onInteractOutside={(event) => {
        onInteractOutside?.(event)
        holdWhileWaiting(event)
        const target = event.target
        if (target instanceof Element && target.closest('[data-dialog-companion], [data-agent-ui]')) {
          event.preventDefault()
        }
      }}
      onPointerDown={(event) => {
        onPointerDown?.(event)
        if (!event.defaultPrevented) startMove(event)
      }}
      className={cn(
        // grid-cols-[minmax(0,1fr)]: the implicit auto track sizes to the widest
        // child's min-content, and nowrap text (truncate) counts at full width
        // there, so one long description widens every sibling past the dialog
        // edge. minmax(0,1fr) caps the track at the content box.
        // left: centered in the viewport MINUS the docked agent sheet.
        // --agent-sheet-w exists as an inline var on <html> ONLY while the
        // sheet is docked open (AgentSheetProvider); closed/floating falls to
        // the 0px fallback, making this exactly left-[50%]. Do NOT read
        // --agent-dock-w here: globals.css seeds that at 10px permanently.
        // Without the shift a wide dialog centers under the sheet and its
        // right edge becomes unreachable (sheet is z-60).
        // Stil v3: a floating layer top-anchored at 72px (a dialog whose
        // content grows, grows downward instead of jumping), no border, the
        // float shadow, 20px insets; it enters and leaves on the same path
        // (8px rise, .98 scale, fade). No boxes inside: content groups with
        // spacing, 12px labels and hairlines like the flat pages.
        // top and max-h read two optional custom properties,
        // --dialog-viewport-top and --dialog-viewport-height. Unset they fall
        // back to 0px and 100dvh, which is the plain anchor. While an
        // on-screen keyboard is up on a touch screen they hold the visual
        // viewport (useKeyboardFit; the support dialog sets them whenever it
        // is open, dialogViewportStyle in components/ui/visual-viewport.ts),
        // so this anchor stays inside what is visible, with no placement of
        // its own.
        "fixed left-[calc((100vw-var(--agent-sheet-w,0px))/2)] top-[calc(var(--dialog-viewport-top,0px)+1rem)] sm:top-[calc(var(--dialog-viewport-top,0px)+72px)] z-50 grid grid-cols-[minmax(0,1fr)] w-[calc(100vw-1rem)] translate-x-[-50%] gap-5 rounded-xl bg-popover px-5 pb-5 pt-5 text-popover-foreground shadow-float max-h-[calc(var(--dialog-viewport-height,100dvh)-2rem)] sm:max-h-[calc(var(--dialog-viewport-height,100dvh)-112px)] overflow-y-auto scrollbar-visible data-[state=open]:animate-in data-[state=closed]:animate-out data-[state=closed]:fade-out-0 data-[state=open]:fade-in-0 data-[state=closed]:zoom-out-98 data-[state=open]:zoom-in-98 data-[state=open]:slide-in-from-bottom-2 data-[state=closed]:slide-out-to-bottom-2 data-[state=open]:duration-300 data-[state=open]:ease-emphasized",
        DIALOG_WIDTH[size],
        // The header is the handle, from the width the move works at.
        movable && "sm:[&_[data-dialog-header]]:cursor-grab sm:[&_[data-dialog-header]]:select-none sm:[&_[data-dialog-header]]:touch-none",
        className
      )}
      {...props}
      onClickCapture={dropPressWhileClosing}
    >
      {movable && <span ref={place} hidden />}
      {children}
      <DialogCloseButton ref={close} onClick={holdWhileWaiting} />
    </DialogPrimitive.Content>
  )
})
DialogPanel.displayName = "DialogPanel"

/**
 * Whether a dialog waits for the answer to its action: a button in its footer
 * runs (Button `loading`) and every other one is disabled meanwhile, Avbryt
 * too. The X, Escape and a click outside then do what Avbryt does, nothing: a
 * dialog closed before the answer can show neither a refusal nor the question
 * the server answers with ("ser redan ut att vara bokförd, bokför ändå?"). A
 * dialog whose Avbryt stays enabled may be left while its action runs.
 */
export function waitsForAnswer(panel: Element | null | undefined): boolean {
  const buttons = Array.from(panel?.querySelectorAll<HTMLButtonElement>("[data-dialog-footer] button") ?? [])
  const running = buttons.filter((button) => button.getAttribute("aria-busy") === "true")
  return running.length > 0 && running.length < buttons.length && buttons.every((button) => button.disabled)
}

/**
 * The X in a dialog's corner. It was a bare 16px icon, and session replays
 * showed the first click on it doing nothing: a click a few px beside the
 * icon missed it, and with a select or popover open inside the dialog Radix
 * handed the click to that inner layer, which only closed itself. Now it is
 * the shared icon-sm button (32px, 40px on touch) centred where the icon
 * sat, and pointer-events-auto lets it take the click while an inner layer
 * holds pointer events, so one click closes the dialog. data-attr names it
 * for PostHog autocapture (the project's data attribute), so its rage
 * clicks can be counted across icon changes.
 */
function DialogCloseButton({ ref, onClick }: { ref: React.Ref<HTMLButtonElement>; onClick: React.MouseEventHandler }) {
  const t = useTranslations("common")
  return (
    <DialogPrimitive.Close asChild ref={ref} onClick={onClick}>
      <Button
        variant="ghost"
        size="icon"
        aria-label={t("close")}
        data-attr="dialog-close"
        className="pointer-events-auto absolute right-3 top-4 text-muted-foreground"
      >
        <XMarkIcon className="h-4 w-4" />
      </Button>
    </DialogPrimitive.Close>
  )
}

/**
 * Backdrop for non-modal dialogs. Radix renders no Overlay when the root has
 * `modal={false}`, so dialogs that opt out of modality (to keep the agent
 * sheet interactive above them) render this alongside DialogContent to keep
 * the standard veil. z-40 sits under DialogContent (z-50) and the agent
 * sheet (z-60).
 */
const DialogVeil = () => (
  <DialogPortal>
    <div
      aria-hidden="true"
      className="fixed inset-0 z-40 bg-veil animate-in fade-in-0 duration-300"
    />
  </DialogPortal>
)

// Ref-counted so overlapping non-modal dialogs (e.g. the template picker
// closing in the same commit as the booking dialog opens) cannot fight over
// the flag: the shell stays inert until the LAST open dialog releases it.
let dashShellInertCount = 0

/**
 * Hand-rolled page modality for `modal={false}` dialogs. Radix non-modal mode
 * drops the focus trap, aria-hiding, and body pointer-events lock, so the
 * page behind the DialogVeil would stay keyboard/AT/tap-reachable. `inert` on
 * the dash shell blocks all of that while the agent sheet and its trigger
 * (both outside the shell) stay live. Pair with DialogVeil.
 */
const useDashShellInert = (open: boolean) => {
  React.useEffect(() => {
    if (!open) return
    const shell = document.getElementById('dash-shell')
    if (!shell) return
    dashShellInertCount++
    shell.inert = true
    return () => {
      dashShellInertCount--
      if (dashShellInertCount <= 0) shell.inert = false
    }
  }, [open])
}

/**
 * onEscapeKeyDown for a dialog that holds a form. Escape closes it, as every
 * overlay does, while nothing would be lost. It is held while the form has
 * unsaved input (closing is then explicit: the header X), and while a
 * companion panel is open (a portaled combobox list or help popover, marked
 * data-dialog-companion): that Escape is meant for the panel, which closes
 * itself. Nested Radix layers (a select, a confirm dialog) never reach this
 * handler: Radix hands Escape to the topmost layer only. An Escape pressed in
 * the assistant beside a non-modal dialog (data-agent-ui) is the assistant's,
 * as a click there is (see onInteractOutside above).
 */
function holdEscapeWhileUnsaved(event: KeyboardEvent, hasUnsavedInput: boolean): void {
  const inAssistant = !!(event.target as Element | null)?.closest?.('[data-agent-ui]')
  if (hasUnsavedInput || inAssistant || document.querySelector('[data-dialog-companion]')) {
    event.preventDefault()
  }
}

// A press that edits without a change event: a button (add or remove a row,
// a checkbox, a combobox's option), a list option or a menu item.
const EDITING_CONTROL = 'button, [role="option"], [role^="menuitem"], [role="radio"], [role="checkbox"], [role="switch"]'

/**
 * "Has the person changed anything since the dialog opened", for a form
 * dialog where "has content" cannot tell: it opens filled (a bank row's
 * proposal, a saved employee), keeps input outside one form state, or reads
 * uncontrolled fields only on submit. Spread `editProps` on an element around
 * the form that mounts and unmounts with the dialog content (so each open
 * starts untouched; className "contents" adds no box) and pass `edited()` to
 * holdEscapeWhileUnsaved.
 *
 * It turns on at the first typed or picked value (a trusted change event;
 * the change events Radix dispatches to sync its hidden inputs are not the
 * person's), the first press of a control or list option, Enter or Space, a
 * double click (fill balance) or a drop, and stays on: erring towards holding
 * is the safe side, the header X always closes. React events bubble through
 * portals, so a pick in a portaled combobox list counts.
 */
function createEditTracker() {
  let edited = false
  const mark = () => {
    edited = true
  }
  return {
    edited: () => edited,
    editProps: {
      // Called with the element on mount and with null on unmount.
      ref: () => {
        edited = false
      },
      onChange: (event: { nativeEvent: Event }) => {
        if (event.nativeEvent.isTrusted) mark()
      },
      onPointerDown: (event: { target: EventTarget | null }) => {
        if ((event.target as Element | null)?.closest?.(EDITING_CONTROL)) mark()
      },
      onKeyDown: (event: { key: string }) => {
        if (event.key === 'Enter' || event.key === ' ') mark()
      },
      onDoubleClick: mark,
      onDrop: mark,
    },
  }
}

/** createEditTracker for one dialog host, stable across renders. */
function useEditedSinceOpen() {
  const [tracker] = React.useState(createEditTracker)
  return tracker
}

const DialogHeader = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    // The handle of a movable dialog (components/ui/movable-panel.ts).
    data-dialog-header=""
    // pr-8 keeps a long title clear of the corner X.
    className={cn("flex flex-col gap-0.5 pr-8 text-left", className)}
    {...props}
  />
)
DialogHeader.displayName = "DialogHeader"

const DialogFooter = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    // Read by waitsForAnswer.
    data-dialog-footer=""
    className={cn(
      // Stil v3: the footer bleeds to the dialog edges over a hairline and
      // stays at the bottom while a long body scrolls. It sticks at minus the
      // content's 20px bottom padding: sticky offsets count from the padded
      // edge, so bottom-0 lifted it 20px off the edge onto the body above; the quiet consequence
      // text (DialogConsequence) on the left, Avbryt and one primary on the
      // right. On a phone it stacks full-width 44px
      // buttons, so no call site patches its own touch target.
      "sticky -bottom-5 z-10 -mx-5 -mb-5 flex flex-col-reverse gap-2 border-t-hairline bg-popover px-5 py-3 sm:flex-row sm:items-center sm:justify-end max-sm:[&>button]:h-11 max-sm:[&>button]:w-full",
      className
    )}
    {...props}
  />
)
DialogFooter.displayName = "DialogFooter"

/**
 * The footer's left side (Stil v3): one quiet sentence that says what the
 * primary will do ("Skapar verifikat A-220", "Kan inte ångras"), so the
 * outcome is confirmed up front (design.md convention 10). It takes the free
 * space, pushing the buttons right.
 */
const DialogConsequence = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLDivElement>) => (
  <div
    data-ph-unmask=""
    className={cn("mr-auto min-w-0 text-[12px] leading-4 text-muted-foreground max-sm:order-last max-sm:text-center", className)}
    {...props}
  />
)
DialogConsequence.displayName = "DialogConsequence"

/**
 * The footer's left side when the primary failed (design.md convention 17: a
 * failed action says so where the action is, never a toast): the reason in
 * one sentence, in the consequence's place, so the dialog stays open on the
 * input and the person can fix it or try again. Set by the dialog's own error
 * state and cleared when the primary is pressed again.
 */
const DialogFailure = ({
  className,
  ...props
}: React.HTMLAttributes<HTMLParagraphElement>) => (
  <p
    role="alert"
    className={cn("mr-auto min-w-0 text-[12px] leading-4 text-destructive max-sm:order-last max-sm:text-center", className)}
    {...props}
  />
)
DialogFailure.displayName = "DialogFailure"

/**
 * The state DialogFailure shows: why the primary failed, or null. The
 * dialog sets it where the action fails and clears it when the primary is
 * pressed again. A dialog that stays mounted between openings passes its
 * `open`, so a reason from the last opening is gone when it opens again; a
 * dialog mounted per opening passes nothing. A refusal that comes when the
 * dialog is closed is said in a toast (lost-failure.ts).
 */
const useDialogFailure = useFailure

/**
 * The look of a dialog's title and of the context line under it, for a
 * surface that carries the same header without being a Radix dialog (the
 * docked support panel, components/ui/support-link.tsx).
 */
const DIALOG_TITLE_CLASS = "break-words text-[15px] font-medium leading-[22px] tracking-[-0.006em] text-strong"
const DIALOG_DESCRIPTION_CLASS = "break-words text-[12px] leading-4 text-muted-foreground"

const DialogTitle = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  // data-ph-unmask: dialog titles are static i18n chrome in session replays;
  // a title carrying user data adds data-ph-mask at the call site.
  <DialogPrimitive.Title
    ref={ref}
    data-ph-unmask=""
    className={cn(DIALOG_TITLE_CLASS, className)}
    {...props}
  />
))
DialogTitle.displayName = DialogPrimitive.Title.displayName

const DialogDescription = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description
    ref={ref}
    data-ph-unmask=""
    className={cn(DIALOG_DESCRIPTION_CLASS, className)}
    {...props}
  />
))
DialogDescription.displayName = DialogPrimitive.Description.displayName

export {
  Dialog,
  DialogPortal,
  DialogOverlay,
  DialogClose,
  DialogTrigger,
  DialogContent,
  DialogVeil,
  useDashShellInert,
  holdEscapeWhileUnsaved,
  createEditTracker,
  useEditedSinceOpen,
  DialogHeader,
  DialogFooter,
  DialogConsequence,
  DialogFailure,
  useDialogFailure,
  DialogTitle,
  DialogDescription,
  DIALOG_TITLE_CLASS,
  DIALOG_DESCRIPTION_CLASS,
}
