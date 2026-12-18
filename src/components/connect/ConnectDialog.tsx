'use client'

import { useId, useRef, type ReactNode } from 'react'
import Link from 'next/link'
import { useTranslations } from 'next-intl'
import type { Icon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogConsequence,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { ConnectPicture, type ConnectPictureProps } from './ConnectPicture'

/** One short line of what connecting means, with the icon that says it at a glance. */
export type ConnectLine = readonly [Icon, string]

/** Why the last press did not connect, said in the footer where the press was. */
export interface ConnectRefusal {
  text: string
  /**
   * A state rather than a failure (the connection is closed for the
   * company, not set up here): said in the body ink, and the main button
   * stays off since trying again cannot help.
   */
  blocked?: boolean
}

export interface ConnectDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  picture: ConnectPictureProps
  title: string
  /** Two or three short lines: what is read or sent, which way, and how it is turned off. */
  lines: ReadonlyArray<ConnectLine>
  /** The privacy policy's link under the lines; null leaves it out. */
  privacyLabel?: string | null
  /** The main button: "Fortsätt till Kivra" where the press leaves the app, "Koppla" where it does not. */
  continueLabel: string
  /** A mark inside the main button, before its label (Google's on "Fortsätt till Google"). */
  continueMark?: ReactNode
  /** The press is running; the dialog stays until it answers or the browser leaves. */
  busy: boolean
  refusal?: ConnectRefusal | null
  onContinue: () => void
  /** Fields the connect needs (a store's address, its keys), under the lines. */
  children?: ReactNode
  /** The fields are not filled in yet. */
  continueDisabled?: boolean
}

/**
 * The step before a connection to an outside service starts: a picture of
 * what the connection moves and where it lands (ConnectPicture), a title,
 * two or three short lines that say what is read or sent and how it is
 * turned off, a quiet link to the privacy policy, and one button that goes
 * on. What the connection needs typed in (a store's address, its keys) sits
 * under the lines, so the press that connects is the dialog's own.
 *
 * Every line says what the integration's code does (connect-services.tsx
 * holds them per service); nothing here may claim more.
 */
export function ConnectDialog({
  open,
  onOpenChange,
  picture,
  title,
  lines,
  privacyLabel,
  continueLabel,
  continueMark,
  busy,
  refusal,
  onContinue,
  children,
  continueDisabled = false,
}: ConnectDialogProps) {
  const tCommon = useTranslations('common')
  const linesId = useId()
  const continueRef = useRef<HTMLButtonElement>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  const blocked = refusal?.blocked === true

  return (
    // Held open while the press runs: closing then would still connect, or still leave for the service.
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!busy) onOpenChange(next)
      }}
    >
      <DialogContent
        size="confirm"
        aria-describedby={linesId}
        onOpenAutoFocus={(event) => {
          // The step forward is the default, or the first field when there is one to fill;
          // the privacy link comes first in reading order only.
          event.preventDefault()
          const field = bodyRef.current?.querySelector<HTMLElement>('input, textarea, select')
          ;(field ?? continueRef.current)?.focus()
        }}
      >
        <ConnectPicture {...picture} />
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        {/* A form without a box of its own (its parts stay the dialog's rows), so Enter in a field presses the main button. */}
        <form
          className="contents"
          noValidate
          onSubmit={(event) => {
            event.preventDefault()
            if (!busy && !blocked && !continueDisabled) onContinue()
          }}
        >
          <div ref={bodyRef} className="space-y-4">
            <ConnectLines id={linesId} lines={lines} />
            {privacyLabel ? (
              // Under the lines' text, past the icon column.
              <div className="flex gap-3">
                <span aria-hidden="true" className="w-4 shrink-0" />
                <Link href="/privacy" target="_blank" rel="noopener noreferrer" className={QUIET_LINK_CLASS}>
                  {privacyLabel}
                </Link>
              </div>
            ) : null}
            {children}
          </div>
          <DialogFooter>
            {refusal ? (
              // A failed start in red with what to do; a connection closed for the company is a state, said calmly.
              <DialogConsequence role="alert" className={blocked ? 'text-foreground' : 'text-destructive'}>
                {refusal.text}
              </DialogConsequence>
            ) : null}
            <Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>
              {tCommon('cancel')}
            </Button>
            <Button ref={continueRef} type="submit" loading={busy} disabled={blocked || continueDisabled}>
              {!busy && continueMark}
              {continueLabel}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  )
}

/** The short lines, each after its icon. Also the lines of a connect step that lives in a page (WhatsApp's code). */
export function ConnectLines({ id, lines }: { id?: string; lines: ReadonlyArray<ConnectLine> }) {
  return (
    <ul id={id} className="space-y-3">
      {lines.map(([LineIcon, text]) => (
        <li key={text} className="flex gap-3 text-sm">
          <LineIcon aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
          <span>{text}</span>
        </li>
      ))}
    </ul>
  )
}
