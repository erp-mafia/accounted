'use client'

import { useEffect, useRef, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { parseMailCallback, type MailCallbackCode } from '@/components/extensions/general/mail-connections'
import { KallorGallery } from '@/components/kallor/KallorGallery'
import { SettingsSectionHeader } from '@/components/settings/SettingsRows'
import { WAYS_IN_HREF } from '@/lib/navigation/settings-sections'

/**
 * Inställningar › Källor: every way money and underlag come into the
 * company, as the gallery of logo tiles (components/kallor/KallorGallery),
 * the same page Att göra › Källor opens where the decision inbox is on.
 *
 * Gmail's OAuth callback lands here with ?mail=<code> (and ?connection=<id>
 * for a mailbox the company already reads); /settings/mail, where Gmail
 * lived before, sends the browser here with its query. The code is read
 * once, at mount, and leaves the address: the notice it says, or the toast
 * for a new mailbox once the mailboxes are read, has to outlive that.
 */
export function WaysInSettingsContent({ hintClosed = false }: { hintClosed?: boolean }) {
  const tNav = useTranslations('settings_nav')
  const tIntro = useTranslations('settings_intro')
  const searchParams = useSearchParams()
  const router = useRouter()

  const [callback] = useState<MailCallbackCode | null>(() => parseMailCallback(searchParams.get('mail')))
  const [callbackConnectionId] = useState<string | null>(() => searchParams.get('connection'))
  const handled = useRef(false)
  useEffect(() => {
    if (handled.current || !searchParams.has('mail')) return
    handled.current = true
    router.replace(WAYS_IN_HREF)
  }, [router, searchParams])

  return (
    <div>
      <SettingsSectionHeader title={tNav('ways_in')} intro={tIntro('ways_in')} />
      <div className="pt-4">
        <KallorGallery
          hintClosed={hintClosed}
          mailCallback={{
            notice: callback && callback !== 'connected' ? callback : null,
            connectionId: callbackConnectionId,
            justConnected: callback === 'connected',
          }}
        />
      </div>
    </div>
  )
}
