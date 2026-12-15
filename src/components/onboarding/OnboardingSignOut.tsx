'use client'

import { useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { reloadTo, signOut } from '@/lib/auth/session-client'

/**
 * "Logga ut och byt konto" on the screens a company is set up on: the
 * journey (/onboarding, /select-company) and the books act. They show none
 * of the app's menus, and /login sends a signed-in person straight back to
 * them, so someone who signed in with the wrong account had no way to leave
 * it: every path led back to the journey.
 *
 * Leaves for /login only once the sign-out went through: with the session
 * still in place, /login would send the person back here, so a failure stays
 * on the page and says so.
 */
export function OnboardingSignOut({ className }: { className?: string }) {
  const t = useTranslations('onboarding')
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  return (
    <div className={className}>
      <Button
        variant="ghost"
        className="text-muted-foreground"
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
          // Full page load: nothing rendered for this account stays in memory.
          reloadTo('/login')
        }}
      >
        {t('sign_out_switch')}
      </Button>
      {failed && (
        <p role="alert" className="max-w-64 text-right text-xs text-destructive">
          {t('sign_out_switch_failed')}
        </p>
      )}
    </div>
  )
}
