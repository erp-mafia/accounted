'use client'

import { useTranslations } from 'next-intl'
import { useState, useCallback, useRef } from 'react'
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
  DialogDescription,
  DialogFailure,
  DialogFooter,
  useDialogFailure,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'

interface DestructiveConfirmDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  title: string
  description: string
  confirmLabel?: string
  cancelLabel?: string
  variant?: 'destructive' | 'warning'
  /** Answers false to keep the dialog open (its action failed and `failure` says why). */
  onConfirm: () => void | boolean | Promise<void | boolean>
  /** Why the action failed, said in the footer while the dialog stays open. */
  failure?: string | null
  /** Shown under the description: a way on other than the action, such as a line with a link. */
  children?: React.ReactNode
}

/**
 * What a confirm's action answers: nothing when it is done, or why it failed
 * as one sentence. A reason keeps the dialog open and says it in the footer
 * (DialogFailure; design.md convention 17: a failed action says so where the
 * action is, never a toast), so the person can try again or cancel.
 */
export type ConfirmActionResult = void | string | null

export function DestructiveConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel,
  cancelLabel,
  variant = 'destructive',
  onConfirm,
  failure,
  children,
}: DestructiveConfirmDialogProps) {
  const tCommon = useTranslations('common')
  const [isLoading, setIsLoading] = useState(false)

  const handleConfirm = async () => {
    setIsLoading(true)
    let stayOpen = false
    try {
      stayOpen = (await onConfirm()) === false
    } finally {
      setIsLoading(false)
      if (!stayOpen) onOpenChange(false)
    }
  }

  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (isLoading) return
        onOpenChange(v)
      }}
    >
      {/* Stil v3 confirm: 440px, the title is the question, one sentence
          below it, Avbryt and the one action. No icon tile: the red action
          and the question carry it. */}
      <DialogContent size="confirm">
        {/* The header as ConfirmDialog's and every other dialog's: title and
            description at DialogHeader's own spacing. */}
        <DialogHeader>
          {/* data-ph-mask: confirm dialogs describe the object being
              acted on (convention 10), so title and description are user
              data in session replays, not chrome. */}
          <DialogTitle data-ph-mask="">{title}</DialogTitle>
          {/* pre-line so callers can pass newline-separated paragraphs
              (e.g. the salary unapprove confirm assembles its copy
              dynamically); single-line descriptions render unchanged. */}
          <DialogDescription data-ph-mask="" className="whitespace-pre-line text-[13px] leading-5">
            {description}
          </DialogDescription>
        </DialogHeader>
        {children}
        <DialogFooter>
          {failure && <DialogFailure>{failure}</DialogFailure>}
          <Button
            variant="ghost"
            onClick={() => onOpenChange(false)}
            disabled={isLoading}
          >
            {cancelLabel ?? tCommon('cancel')}
          </Button>
          {/* Warning-variant confirms use the default primary button: in
              chrome only --destructive survives as a colored action. */}
          <Button
            variant={variant === 'destructive' ? 'destructive' : 'default'}
            onClick={handleConfirm}
            loading={isLoading}
          >
            {confirmLabel ?? tCommon('confirm')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}

interface ConfirmOptions {
  title: string
  description: string
  confirmLabel?: string
  cancelLabel?: string
  variant?: 'destructive' | 'warning'
  children?: React.ReactNode
}

interface UseDestructiveConfirmReturn {
  dialogProps: DestructiveConfirmDialogProps
  confirm: (options: ConfirmOptions, action?: () => ConfirmActionResult | Promise<ConfirmActionResult>) => Promise<boolean>
}

/**
 * Hook that returns a `confirm()` function as a drop-in replacement for `window.confirm()`.
 * Returns `Promise<boolean>`: true if user confirms, false if they cancel.
 *
 * Pass the destructive operation itself as the second argument to run it
 * INSIDE the confirm: the dialog stays open with its pending spinner (and
 * blocks dismissal) until the action settles, instead of closing on click and
 * leaving the fetch to run with no visible state anywhere. When the action
 * fails it answers why, as one sentence: the dialog stays open, says it in
 * its footer and runs the same action again on the next press, and `confirm`
 * resolves only when it succeeds (true) or the person cancels (false). If the
 * action throws, `confirm` resolves `false` so a caller's success tail is
 * skipped.
 *
 * Usage:
 * ```
 * const { dialogProps, confirm } = useDestructiveConfirm()
 *
 * async function handleDelete() {
 *   const ok = await confirm({ title: '...', description: '...' }, async () => {
 *     // the DELETE runs while the dialog shows its spinner
 *     const res = await fetch(...)
 *     if (!res.ok) return getErrorMessage(await res.json(), { locale })
 *   })
 *   if (!ok) return
 *   // confirmed and the action completed
 * }
 *
 * return <><DestructiveConfirmDialog {...dialogProps} /></>
 * ```
 */
export function useDestructiveConfirm(): UseDestructiveConfirmReturn {
  const [open, setOpen] = useState(false)
  const [options, setOptions] = useState<ConfirmOptions>({
    title: '',
    description: '',
  })
  const resolveRef = useRef<((value: boolean) => void) | null>(null)
  const actionRef = useRef<(() => ConfirmActionResult | Promise<ConfirmActionResult>) | null>(null)
  const runningRef = useRef(false)
  const [failure, setFailure] = useDialogFailure()

  const confirm = useCallback(
    (opts: ConfirmOptions, action?: () => ConfirmActionResult | Promise<ConfirmActionResult>): Promise<boolean> => {
      setOptions(opts)
      setFailure(null)
      actionRef.current = action ?? null
      setOpen(true)
      return new Promise<boolean>((resolve) => {
        resolveRef.current = resolve
      })
    },
    [setFailure],
  )

  const handleOpenChange = useCallback((v: boolean) => {
    setOpen(v)
    if (!v) {
      setFailure(null)
      actionRef.current = null
      if (resolveRef.current) {
        resolveRef.current(false)
        resolveRef.current = null
      }
    }
  }, [setFailure])

  const handleConfirm = useCallback(async () => {
    // Re-entry guard: a second confirm firing while the action is still in
    // flight must not resolve the promise early (the dialog disables its
    // button on isLoading, this covers the same-tick edge).
    if (runningRef.current) return
    runningRef.current = true
    const action = actionRef.current
    actionRef.current = null
    setFailure(null)
    let completed = true
    if (action) {
      try {
        // Awaited by the dialog's own handleConfirm, so its isLoading spinner
        // shows for the duration and the dialog closes only when this settles.
        const reason = await action()
        if (typeof reason === 'string' && reason) {
          // Failed: stay open with the reason in the footer; the next press
          // runs the same action again, and the promise waits for it.
          actionRef.current = action
          setFailure(reason)
          runningRef.current = false
          return false
        }
      } catch {
        // The action surfaces its own error (toast); resolving false here
        // keeps the caller's post-confirm tail from running on a failure.
        completed = false
      }
    }
    if (resolveRef.current) {
      resolveRef.current(completed)
      resolveRef.current = null
    }
    runningRef.current = false
  }, [setFailure])

  return {
    dialogProps: {
      open,
      onOpenChange: handleOpenChange,
      title: options.title,
      description: options.description,
      confirmLabel: options.confirmLabel,
      cancelLabel: options.cancelLabel,
      variant: options.variant,
      onConfirm: handleConfirm,
      failure,
      children: options.children,
    },
    confirm,
  }
}
