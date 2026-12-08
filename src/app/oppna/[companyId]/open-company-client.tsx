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
import { signOutAndNavigate } from '@/lib/auth/session-client'
import { companySwitchErrorKey, performCompanySwitch } from '@/lib/company/switch-client'

/**
 * Opens the company the moment the page has loaded, through the app's one
 * company switch (performCompanySwitch): the POST that checks membership and
 * the seat lock, tells the other open tabs (their guard blocks a write into
 * the wrong company), then lands on the destination with a full page load.
 *
 * In the page's script on purpose, not in the GET: only a page a browser
 * actually shows runs it, so an image, a fetch or a prefetch of the address
 * switches nothing, a prerendered page waits until it is shown, and the
 * pages' CSP (frame-ancestors 'none') keeps another site from showing it in
 * a frame.
 */
export function OpenCompanySwitch({
  companyId,
  destination,
  loginHref,
  copy,
}: {
  companyId: string
  /** Where to land, or null for the person's start page in the company. */
  destination: string | null
  /** This link behind /login, for a session that ended before the switch. */
  loginHref: string
  copy: {
    opening: string
    errorNoAccess: string
    errorLocked: string
    errorSwitchFailed: string
    retry: string
    goHome: string
  }
}) {
  const started = useRef(false)
  const [failure, setFailure] = useState<ReturnType<typeof companySwitchErrorKey> | null>(null)
  const [retrying, setRetrying] = useState(false)

  const open = useCallback(async () => {
    const outcome = await performCompanySwitch(companyId, destination ? { destination } : {})
    // No refusal: the page is already on its way to the destination.
    if (!outcome) return
    if (outcome.error === 'Unauthorized') {
      window.location.assign(loginHref)
      return
    }
    setFailure(companySwitchErrorKey(outcome.error))
    setRetrying(false)
  }, [companyId, destination, loginHref])

  useEffect(() => {
    // Once per page load: React runs a development effect twice.
    if (started.current) return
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
  }, [open])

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
 * lands where the link pointed.
 */
export function SignInWithAnotherAccount({ loginHref, label }: { loginHref: string; label: string }) {
  const [busy, setBusy] = useState(false)
  return (
    <Button
      size="lg"
      className="w-full"
      loading={busy}
      onClick={() => {
        setBusy(true)
        void signOutAndNavigate(loginHref)
      }}
    >
      {label}
    </Button>
  )
}
