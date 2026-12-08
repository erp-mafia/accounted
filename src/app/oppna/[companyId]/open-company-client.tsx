'use client'

import Link from 'next/link'
import { useCallback, useEffect, useRef, useState } from 'react'
import { SpinnerIcon } from '@/components/icons'
import {
  STANDALONE_LINK_CLASS,
  StandaloneHeading,
  StandaloneSmall,
  StandaloneStack,
} from '@/components/standalone/StandalonePage'
import { Button } from '@/components/ui/button'
import { reloadTo, signOut } from '@/lib/auth/session-client'
import { companySwitchErrorKey, performCompanySwitch } from '@/lib/company/switch-client'

/**
 * Opens the company through the app's one company switch
 * (performCompanySwitch): the POST that checks membership and the seat lock,
 * tells the other open tabs (their guard blocks a write into the wrong
 * company), then lands on the destination with a full page load that takes
 * this page's place in the tab's history.
 *
 * In the page's script on purpose, not in the GET: only a page a browser
 * actually shows runs it, so an image, a fetch or a prefetch of the address
 * switches nothing, a prerendered page waits until it is shown, and the
 * pages' CSP (frame-ancestors 'none') keeps another site from showing it in
 * a frame. It starts by itself only when a person's click loaded the page
 * (openedByPerson); otherwise the person presses the button first.
 */
export function OpenCompanySwitch({
  companyId,
  destination,
  loginHref,
  confirmFirst,
  copy,
}: {
  companyId: string
  /** Where to land, or null for the person's start page in the company. */
  destination: string | null
  /** This link behind /login, for a session that ended before the switch. */
  loginHref: string
  /** No person's click loaded the page: wait for one on it. */
  confirmFirst: boolean
  copy: {
    confirmTitle: string
    confirmBody: string
    confirmButton: string
    opening: string
    errorNoAccess: string
    errorLocked: string
    errorSwitchFailed: string
    retry: string
    goHome: string
  }
}) {
  const started = useRef(false)
  const [waiting, setWaiting] = useState(confirmFirst)
  const [failure, setFailure] = useState<ReturnType<typeof companySwitchErrorKey> | null>(null)
  const [retrying, setRetrying] = useState(false)

  const open = useCallback(async () => {
    // replace: this page only switches, so Back from where it lands goes to
    // the page the link was followed from, not back here to be sent on again.
    const outcome = await performCompanySwitch(companyId, { destination: destination ?? undefined, replace: true })
    // No refusal: the page is already on its way to the destination.
    if (!outcome) return
    if (outcome.error === 'Unauthorized') {
      window.location.replace(loginHref)
      return
    }
    setFailure(companySwitchErrorKey(outcome.error))
    setRetrying(false)
  }, [companyId, destination, loginHref])

  useEffect(() => {
    // Once per page load (React runs a development effect twice), and not
    // before the person has pressed the button when the page asks for it.
    if (waiting || started.current) return
    const start = () => {
      if (started.current) return
      started.current = true
      void open()
    }
    // A page the browser prerenders runs its script before anyone sees it:
    // the switch waits until the page is actually shown.
    if ((document as Document & { prerendering?: boolean }).prerendering) {
      document.addEventListener('prerenderingchange', start, { once: true })
      return () => document.removeEventListener('prerenderingchange', start)
    }
    start()
  }, [open, waiting])

  if (failure && !retrying) {
    const message =
      failure === 'error_no_access'
        ? copy.errorNoAccess
        : failure === 'error_locked'
          ? copy.errorLocked
          : copy.errorSwitchFailed
    return (
      <div role="alert">
        <StandaloneHeading title={message} />
        {failure === 'error_switch_failed' && (
          <StandaloneStack>
            <Button
              size="lg"
              className="w-full"
              onClick={() => {
                setRetrying(true)
                void open()
              }}
            >
              {copy.retry}
            </Button>
          </StandaloneStack>
        )}
        <StandaloneSmall>
          <Link href="/" className={STANDALONE_LINK_CLASS}>
            {copy.goHome}
          </Link>
        </StandaloneSmall>
      </div>
    )
  }

  if (waiting) {
    return (
      <>
        <StandaloneHeading title={copy.confirmTitle} sub={copy.confirmBody} />
        <StandaloneStack>
          <Button size="lg" className="w-full" onClick={() => setWaiting(false)}>
            {copy.confirmButton}
          </Button>
        </StandaloneStack>
        <StandaloneSmall>
          <Link href="/" className={STANDALONE_LINK_CLASS}>
            {copy.goHome}
          </Link>
        </StandaloneSmall>
      </>
    )
  }

  return (
    <div role="status" aria-live="polite">
      <StandaloneHeading
        title={
          <span className="inline-flex items-center gap-2.5">
            <SpinnerIcon className="h-4 w-4 shrink-0 animate-spin text-muted-foreground" aria-hidden="true" />
            {copy.opening}
          </span>
        }
      />
    </div>
  )
}

/**
 * Signs this browser out and goes to /login with the link as the
 * destination, so the person signs in with the account that has access and
 * lands where the link pointed. Only once the sign-out went through: with
 * the session still in place, /login would send the person straight back
 * here, so a failed sign-out stays on the page and says so.
 */
export function SignInWithAnotherAccount({
  loginHref,
  label,
  failedLabel,
}: {
  loginHref: string
  label: string
  failedLabel: string
}) {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  return (
    <>
      {failed && (
        <p role="alert" className="text-sm text-destructive">
          {failedLabel}
        </p>
      )}
      <Button
        size="lg"
        className="w-full"
        loading={busy}
        onClick={async () => {
          setBusy(true)
          setFailed(false)
          const { error } = await signOut()
          if (error) {
            setFailed(true)
            setBusy(false)
            return
          }
          // Full page load: nothing rendered for the other account stays in memory.
          reloadTo(loginHref)
        }}
      >
        {label}
      </Button>
    </>
  )
}
