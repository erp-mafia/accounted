'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { AttnLine } from '@/components/ui/attn-line'
import { useToast } from '@/components/ui/use-toast'
import { useBranding } from '@/lib/branding/brand-context'
import type { ErrorLocale } from '@/lib/errors/get-error-message'
import { formatDateLong } from '@/lib/utils'
import { requestOmbudDeepLink } from './ombud-appoint'

type Issued = { alreadyAppointed: true } | { alreadyAppointed: false; url: string; expiresOn: string | null }

/**
 * Skicka länk till firmatecknare, for the ombud: the person in the app is
 * often not the company's firmatecknare (an accounting firm, a colleague),
 * so instead of opening Skatteverket's e-service in their own browser they
 * get the same deep link to copy and pass on. The firmatecknare opens it,
 * signs with BankID at Skatteverket and needs no login here. Minting the link
 * records the company's opt-in (the deep link route), so the hourly ombud
 * sync finds the grant once it is signed. `onClose` hears whether anything
 * changed, so the page can reload its status: a link was asked for, also one
 * the server refused, as its check before the link records the opt-in first.
 */
export function OmbudSignatoryLinkDialog({ open, onClose }: { open: boolean; onClose: (changed: boolean) => void }) {
  if (!open) return null
  return <OmbudSignatoryLinkDialogInner onClose={onClose} />
}

function OmbudSignatoryLinkDialogInner({ onClose }: { onClose: (changed: boolean) => void }) {
  const t = useTranslations('skatteverket_ombud_link')
  const locale = useLocale()
  const { appName } = useBranding()
  const { toast } = useToast()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [issued, setIssued] = useState<Issued | null>(null)
  const [asked, setAsked] = useState(false)

  async function create() {
    setBusy(true)
    setError(null)
    const link = await requestOmbudDeepLink(locale as ErrorLocale, t('create_failed'))
    setBusy(false)
    setAsked(true)
    if (!link.ok) {
      setError(link.error)
      return
    }
    setIssued(link.alreadyAppointed ? { alreadyAppointed: true } : { alreadyAppointed: false, url: link.url, expiresOn: link.expiresOn })
  }

  async function copy() {
    if (!issued || issued.alreadyAppointed) return
    setError(null)
    try {
      await navigator.clipboard.writeText(issued.url)
      toast({ title: t('copied') })
    } catch {
      // Said on the line under the link, where the copy was asked for.
      setError(t('copy_failed'))
    }
  }

  // Not while a link is being asked for: closing then would unmount the
  // dialog before the answer, and the page would not reload its status.
  const close = () => {
    if (!busy) onClose(asked)
  }

  return (
    <Dialog open onOpenChange={(next) => !next && close()}>
      <DialogContent size="confirm">
        <DialogHeader>
          <DialogTitle>{t('title')}</DialogTitle>
          <DialogDescription>{t('description', { appName })}</DialogDescription>
        </DialogHeader>

        {issued?.alreadyAppointed ? (
          <div className="space-y-4">
            <p className="text-[13px] leading-relaxed">{t('already_appointed', { appName })}</p>
            <DialogFooter>
              <Button onClick={close}>{t('close')}</Button>
            </DialogFooter>
          </div>
        ) : issued ? (
          <div className="space-y-4">
            <p className="text-[13px] leading-relaxed">{t('created')}</p>
            <div className="flex items-center gap-2">
              <Input
                readOnly
                value={issued.url}
                aria-label={t('link_label')}
                className="font-mono text-xs"
                onFocus={(e) => e.currentTarget.select()}
              />
              <Button variant="outline" onClick={copy}>
                {t('copy')}
              </Button>
            </div>
            {error && <AttnLine>{error}</AttnLine>}
            <p className="text-xs leading-relaxed text-muted-foreground">
              {issued.expiresOn ? t('valid_until', { date: formatDateLong(issued.expiresOn, locale) }) : t('valid_weeks')}{' '}
              {t('after_signing', { appName })}
            </p>
            <DialogFooter>
              <Button onClick={close}>{t('close')}</Button>
            </DialogFooter>
          </div>
        ) : (
          <div className="space-y-4">
            <p className="text-xs leading-relaxed text-muted-foreground">{t('valid_weeks')}</p>
            {error && <AttnLine>{error}</AttnLine>}
            <DialogFooter>
              <Button variant="ghost" onClick={close} disabled={busy}>
                {t('cancel')}
              </Button>
              <Button onClick={() => void create()} loading={busy}>
                {t('create_link')}
              </Button>
            </DialogFooter>
          </div>
        )}
      </DialogContent>
    </Dialog>
  )
}
