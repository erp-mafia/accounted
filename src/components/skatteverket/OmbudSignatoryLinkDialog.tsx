'use client'

import { useEffect, useId, useRef, useState, type FormEvent } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogConsequence,
  DialogContent,
  DialogDescription,
  DialogFailure,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { AttnLine } from '@/components/ui/attn-line'
import { useToast } from '@/components/ui/use-toast'
import { fetchCompanyMemberOptions } from '@/components/signing/signing-client'
import { useCompany } from '@/contexts/CompanyContext'
import { useBranding } from '@/lib/branding/brand-context'
import type { ErrorLocale } from '@/lib/errors/get-error-message'
import { EMAIL_PATTERN } from '@/lib/invoices/email-recipients'
import { formatDateLong } from '@/lib/utils'
import {
  mailOmbudLink,
  previewOmbudLinkMail,
  requestOmbudDeepLink,
  type OmbudLinkMailPreview,
  type OmbudLinkMailResult,
} from './ombud-appoint'

/** `mail`: what came of mailing it; undefined for a link that was only made. */
type Issued = { alreadyAppointed: true } | { alreadyAppointed: false; url: string; expiresOn: string | null; mail?: OmbudLinkMailResult }

/**
 * Skicka länk till firmatecknare, for the ombud: the person in the app is
 * often not the company's firmatecknare (an accounting firm, a colleague),
 * so instead of opening Skatteverket's e-service in their own browser they
 * mail the same deep link, or get it to copy and pass on. The firmatecknare
 * opens it, signs with BankID at Skatteverket and needs no login here.
 *
 * With an address the mail is shown before it is sent, and the server makes
 * the link as it sends. Without one, and during the trial, which mails
 * nothing (OMBUD_LINK_MAIL_TRIAL), the link is only made. Either way the
 * link is shown to copy, also when the mail did not go out.
 *
 * Minting the link records the company's opt-in (the deep link route), so the
 * hourly ombud sync finds the grant once it is signed. `onClose` hears
 * whether anything changed, so the page can reload its status: a link was
 * asked for, also one the server refused, as its check before the link
 * records the opt-in first.
 */
export function OmbudSignatoryLinkDialog({ open, onClose }: { open: boolean; onClose: (changed: boolean) => void }) {
  if (!open) return null
  return <OmbudSignatoryLinkDialogInner onClose={onClose} />
}

/** The addresses of the company's members, to pick from; none when they are not wanted or cannot be read. */
function useMemberAddresses(wanted: boolean): string[] {
  const [addresses, setAddresses] = useState<string[]>([])
  useEffect(() => {
    if (!wanted) return
    let gone = false
    fetchCompanyMemberOptions()
      .then((members) => {
        if (!gone) setAddresses(members.map((member) => member.email))
      })
      .catch(() => {
        // The field takes any address; the list is only a shortcut.
      })
    return () => {
      gone = true
    }
  }, [wanted])
  return addresses
}

function OmbudSignatoryLinkDialogInner({ onClose }: { onClose: (changed: boolean) => void }) {
  const t = useTranslations('skatteverket_ombud_link')
  const locale = useLocale()
  const errorLocale = locale as ErrorLocale
  const { appName } = useBranding()
  const canMail = useCompany().entitlementState !== 'trial'
  const { toast } = useToast()
  const fieldId = useId()
  const members = useMemberAddresses(canMail)
  const [email, setEmail] = useState('')
  const [preview, setPreview] = useState<OmbudLinkMailPreview | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [issued, setIssued] = useState<Issued | null>(null)
  const [asked, setAsked] = useState(false)
  const sending = useRef(false)

  const address = email.trim()
  const addressValid = address === '' || EMAIL_PATTERN.test(address)

  async function run<T>(work: () => Promise<T>): Promise<T> {
    setBusy(true)
    setError(null)
    try {
      return await work()
    } finally {
      setBusy(false)
    }
  }

  async function create() {
    const link = await run(() => requestOmbudDeepLink(errorLocale, t('create_failed')))
    setAsked(true)
    if (link.ok) setIssued(link)
    else setError(link.error)
  }

  async function show() {
    const answer = await run(() => previewOmbudLinkMail(address, errorLocale, t('preview_failed')))
    if (answer.ok) setPreview(answer.mail)
    else setError(answer.error)
  }

  async function send() {
    // The second click of a double click, before the button is locked: the
    // server would refuse it, and that answer would stand beside the first.
    if (sending.current) return
    sending.current = true
    const link = await run(() => mailOmbudLink(address, errorLocale, t('mail_no_answer')))
    sending.current = false
    setAsked(true)
    if (link.ok) setIssued(link)
    else setError(link.error)
  }

  function submitAddress(event: FormEvent) {
    event.preventDefault()
    if (busy || !addressValid) return
    void (address ? show() : create())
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

  // Not while the server is asked: closing then would unmount the dialog
  // before the answer, and the page would not reload its status.
  const close = () => {
    if (!busy) onClose(asked)
  }

  function result(mail: OmbudLinkMailResult | undefined) {
    if (mail === 'sent') return <p className="break-words text-[13px] leading-relaxed" data-ph-mask="">{t('sent_to', { email: address })}</p>
    if (mail === undefined) return <p className="text-[13px] leading-relaxed">{t('created')}</p>
    return <AttnLine>{t(`mail_${mail}`)}</AttnLine>
  }

  return (
    <Dialog open onOpenChange={(next) => !next && close()}>
      <DialogContent size={preview && !issued ? 'form' : 'confirm'}>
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
            {result(issued.mail)}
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
        ) : preview ? (
          <div className="space-y-4">
            <div className="space-y-2">
              <p className="break-words text-[13px]" data-ph-mask="">
                <span className="text-muted-foreground">{t('mail_subject')}</span> {preview.subject}
              </p>
              {/* An empty sandbox: the mail runs no script and opens nothing from here.
                  ph-no-capture, as on the list of members below: a replay records attributes unmasked. */}
              <iframe
                title={t('mail_frame_title')}
                srcDoc={preview.html}
                sandbox=""
                className="ph-no-capture h-[420px] w-full rounded-lg bg-control shadow-raised"
              />
            </div>
            <p className="break-words text-xs leading-relaxed text-muted-foreground" data-ph-mask="">
              {t('mail_note', { email: preview.replyTo })}
            </p>
            <DialogFooter>
              {error ? (
                <DialogFailure>{error}</DialogFailure>
              ) : (
                <DialogConsequence>
                  <span className="break-all" data-ph-mask="">{t('send_consequence', { email: address })}</span>
                </DialogConsequence>
              )}
              <Button
                variant="ghost"
                onClick={() => {
                  setPreview(null)
                  setError(null)
                }}
                disabled={busy}
              >
                {t('back')}
              </Button>
              <Button onClick={() => void send()} loading={busy}>
                {t('send')}
              </Button>
            </DialogFooter>
          </div>
        ) : (
          <form className="space-y-4" onSubmit={submitAddress}>
            {canMail && (
              <label className="block space-y-2 text-[13px]">
                <span className="block text-muted-foreground">{t('email_label')}</span>
                <Input
                  type="email"
                  autoComplete="off"
                  list={`${fieldId}-members`}
                  value={email}
                  onChange={(e) => {
                    setEmail(e.target.value)
                    setError(null)
                  }}
                  readOnly={busy}
                  aria-invalid={!addressValid || undefined}
                  aria-describedby={`${fieldId}-hint`}
                  data-ph-mask=""
                />
                <datalist id={`${fieldId}-members`} className="ph-no-capture">
                  {members.map((member) => (
                    <option key={member} value={member} />
                  ))}
                </datalist>
                <span id={`${fieldId}-hint`} className="block text-xs text-muted-foreground">
                  {t('email_hint')}
                </span>
              </label>
            )}
            <p className="text-xs leading-relaxed text-muted-foreground">{t('valid_weeks')}</p>
            <DialogFooter>
              {error ? (
                <DialogFailure>{error}</DialogFailure>
              ) : (
                <DialogConsequence>{t(address ? 'show_consequence' : 'create_link_consequence')}</DialogConsequence>
              )}
              <Button type="button" variant="ghost" onClick={close} disabled={busy}>
                {t('cancel')}
              </Button>
              <Button type="submit" loading={busy} disabled={!addressValid}>
                {t(address ? 'show_mail' : 'create_link')}
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  )
}
