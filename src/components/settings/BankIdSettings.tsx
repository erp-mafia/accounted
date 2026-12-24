'use client'

import Image from 'next/image'
import { useTranslations } from 'next-intl'
import { useState, useEffect, useCallback } from 'react'
import { createClient } from '@/lib/supabase/client'
import { fetchSessionUser } from '@/lib/auth/session-client'
import { BankIdAuth } from '@/components/auth/BankIdAuth'
import type { BankIdResult } from '@/components/auth/BankIdAuth'
import { Button } from '@/components/ui/button'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { RowFailure } from '@/components/ui/row-failure'
import { Skeleton } from '@/components/ui/skeleton'
import { useToast } from '@/components/ui/use-toast'
import { useFormat } from '@/lib/hooks/use-format'
import {
  SettingsRow,
  SettingsRowEnd,
  SettingsRowNote,
} from '@/components/settings/SettingsRows'

interface BankIdIdentity {
  given_name: string | null
  surname: string | null
  linked_at: string
}

export function BankIdSettings() {
  const t = useTranslations('settings_bankid')
  const { formatDateLong } = useFormat()
  const [identity, setIdentity] = useState<BankIdIdentity | null>(null)
  const [isLoading, setIsLoading] = useState(true)
  const [isLinking, setIsLinking] = useState(false)
  const [isUnlinking, setIsUnlinking] = useState(false)
  // A link that failed says so under the row (RowFailure), never in a toast.
  const [linkFailure, setLinkFailure] = useState<string | null>(null)
  const { dialogProps, confirm } = useDestructiveConfirm()
  const { toast } = useToast()

  const fetchIdentity = useCallback(async () => {
    const supabase = createClient()
    const user = await fetchSessionUser()
    if (!user) { setIsLoading(false); return }

    // A link that was never confirmed signs nobody in: offer linking instead.
    const { data } = await supabase
      .from('bankid_identities')
      .select('given_name, surname, linked_at')
      .eq('user_id', user.id)
      .not('email_verified_at', 'is', null)
      .maybeSingle()

    setIdentity(data)
    setIsLoading(false)
  }, [])

  useEffect(() => {
    fetchIdentity()
  }, [fetchIdentity])

  const handleLinkComplete = async (result: BankIdResult) => {
    setLinkFailure(null)
    if (result.error) {
      const message = result.error === 'already_linked'
        ? t('toast_already_linked')
        : t('toast_link_failed')
      setLinkFailure(message)
      setIsLinking(false)
      return
    }

    toast({ title: t('toast_linked') })
    setIsLinking(false)
    fetchIdentity()
  }

  // The app's own confirm, not the browser's: a failed unlink stays in it with the reason.
  const handleUnlink = () =>
    void confirm(
      {
        title: t('confirm_unlink'),
        description: t('unlink_confirm_description'),
        confirmLabel: t('unlink_button'),
        variant: 'warning',
      },
      async () => {
        setIsUnlinking(true)
        try {
          const res = await fetch('/api/extensions/ext/tic/bankid/unlink', { method: 'POST' })
          if (!res.ok) return t('toast_unlink_failed')
          setIdentity(null)
          toast({ title: t('toast_unlinked') })
          return null
        } catch {
          // A request that never answered: the confirm stays open and says the unlink failed, so it can be tried again.
          return t('toast_unlink_failed')
        } finally {
          setIsUnlinking(false)
        }
      },
    )

  if (isLoading) {
    return (
      <SettingsRow label={t('title')}>
        <Skeleton aria-busy className="h-4 w-32" />
      </SettingsRow>
    )
  }

  return (
    <>
      <SettingsRow
        label={
          <span className="inline-flex items-center gap-2">
            <Image
              src="/logos/bankid-seeklogo.svg"
              alt=""
              aria-hidden="true"
              width={16}
              height={16}
              className="dark:invert"
            />
            {t('title')}
          </span>
        }
        help={identity ? t('linked_description') : t('not_linked_description')}
        borderless={isLinking}
      >
        {identity ? (
          <>
            <span className="text-sm font-medium">
              {identity.given_name} {identity.surname}
            </span>
            <SettingsRowNote>
              {t('linked_on', { date: formatDateLong(identity.linked_at) })}
            </SettingsRowNote>
            <SettingsRowEnd>
              <Button
                variant="outline"
                onClick={handleUnlink}
                disabled={isUnlinking}
                className="text-destructive hover:text-destructive"
              >
                {isUnlinking ? t('unlinking') : t('unlink_button')}
              </Button>
            </SettingsRowEnd>
          </>
        ) : isLinking ? (
          // Active flow: the scan instruction is the actionable content and
          // stays visible while the QR block below is open.
          <SettingsRowNote>{t('link_bankid_description')}</SettingsRowNote>
        ) : (
          <SettingsRowEnd>
            <Button variant="outline" onClick={() => setIsLinking(true)}>
              <Image
                src="/logos/bankid-seeklogo.svg"
                alt=""
                aria-hidden="true"
                width={16}
                height={16}
                className="mr-2 dark:invert"
              />
              {t('link_button')}
            </Button>
          </SettingsRowEnd>
        )}
        <RowFailure className="basis-full">{linkFailure}</RowFailure>
      </SettingsRow>

      {/* QR flow: an expanding block below the row. Mounted only while
          linking so the BankID session starts exactly when requested. */}
      {isLinking && (
        <div className="flex flex-col items-center gap-3 border-b-hairline px-1 py-4">
          <BankIdAuth mode="link" onComplete={handleLinkComplete} />
          {/* BankIdAuth's own Avbryt only resets its internal session; give
              the row an exit so isLinking can't get stuck. */}
          <Button variant="outline" onClick={() => setIsLinking(false)}>
            {t('cancel_linking')}
          </Button>
        </div>
      )}
      <DestructiveConfirmDialog {...dialogProps} />
    </>
  )
}
