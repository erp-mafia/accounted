'use client'

import { useTranslations } from 'next-intl'
import { useState } from 'react'
import { XMarkIcon } from '@/components/icons'
import { signOutAndNavigate } from '@/lib/auth/session-client'

export function SandboxBanner() {
  const [dismissed, setDismissed] = useState(false)
  const t = useTranslations('common')

  if (dismissed) return null

  async function handleCreateAccount() {
    await signOutAndNavigate('/register')
  }

  // Primary-on-secondary, not a solid amber bar: the sandbox notice is
  // environment chrome, and chrome never wears the warning fill.
  return (
    <div className="relative z-50 flex items-center justify-center gap-x-3 gap-y-1 border-b-hairline bg-secondary px-10 py-2 text-sm text-secondary-foreground sm:px-4 flex-wrap">
      <span className="font-medium text-center text-xs sm:text-sm">
        {t('sandbox_banner')}
      </span>
      <button
        onClick={handleCreateAccount}
        className="shrink-0 rounded-md bg-foreground/10 px-3 py-0.5 text-xs font-semibold hover:bg-foreground/15 transition-colors"
      >
        {t('sandbox_create_account')}
      </button>
      <button
        onClick={() => setDismissed(true)}
        className="absolute right-2 top-1/2 -translate-y-1/2 rounded-sm p-1 hover:bg-foreground/10 transition-colors"
        aria-label={t('close')}
      >
        <XMarkIcon className="h-3.5 w-3.5" />
      </button>
    </div>
  )
}
