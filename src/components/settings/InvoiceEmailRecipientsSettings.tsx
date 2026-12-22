'use client'

import { useEffect, useRef, useState } from 'react'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { useToast } from '@/components/ui/use-toast'
import { useSaveSettings } from '@/components/settings/use-save-settings'
import {
  SettingsGroup,
  SettingsInput,
  SettingsRow,
  SettingsTextarea,
} from '@/components/settings/SettingsRows'
import {
  EMAIL_PATTERN,
  MAX_INVOICE_EMAIL_COPY_RECIPIENTS,
  parseInvoiceRecipientText,
} from '@/lib/invoices/email-recipients'
import { useCompany } from '@/contexts/CompanyContext'
import type { CompanySettings } from '@/types'

interface InvoiceEmailRecipientsSettingsProps {
  settings: CompanySettings
  onUpdate: (updates: Partial<CompanySettings>) => void
}

function listText(addresses: readonly string[]): string {
  return addresses.join('\n')
}

export function InvoiceEmailRecipientsSettings({
  settings,
  onUpdate,
}: InvoiceEmailRecipientsSettingsProps) {
  const t = useTranslations('settings_invoice_email_recipients')
  const { toast } = useToast()
  const saveSettings = useSaveSettings()
  const { role } = useCompany()
  // What is shown is exactly what is sent: no implicit fallback address.
  const serverReplyTo = settings.invoice_email_reply_to ?? ''
  const serverCcText = listText(settings.invoice_email_cc_addresses ?? [])
  const serverBccText = listText(settings.invoice_email_bcc_addresses ?? [])
  const [replyTo, setReplyTo] = useState(serverReplyTo)
  const [ccText, setCcText] = useState(serverCcText)
  const [bccText, setBccText] = useState(serverBccText)
  const [isSaving, setIsSaving] = useState(false)
  // A failed save or an address to fix says so under Spara (RowFailure), never in a toast.
  const [failure, setFailure] = useState<string | null>(null)
  const previousServerText = useRef({ replyTo: serverReplyTo, cc: serverCcText, bcc: serverBccText })

  useEffect(() => {
    const previous = previousServerText.current
    setReplyTo((current) => current === previous.replyTo ? serverReplyTo : current)
    setCcText((current) => current === previous.cc ? serverCcText : current)
    setBccText((current) => current === previous.bcc ? serverBccText : current)
    previousServerText.current = { replyTo: serverReplyTo, cc: serverCcText, bcc: serverBccText }
  }, [serverBccText, serverCcText, serverReplyTo])

  if (role !== 'owner' && role !== 'admin') return null

  async function save() {
    const replyToAddress = replyTo.trim()
    const cc = parseInvoiceRecipientText(ccText)
    const bcc = parseInvoiceRecipientText(bccText)
    const invalid = [replyToAddress, ...cc, ...bcc].find(
      (address) => address !== '' && !EMAIL_PATTERN.test(address),
    )

    setFailure(null)
    if (invalid) {
      setFailure(`${t('invalid_title')}: ${t('invalid_description', { address: invalid })}`)
      return
    }
    if (cc.length + bcc.length > MAX_INVOICE_EMAIL_COPY_RECIPIENTS) {
      setFailure(`${t('too_many_title')}: ${t('too_many_description', { count: MAX_INVOICE_EMAIL_COPY_RECIPIENTS })}`)
      return
    }

    const updates = {
      invoice_email_reply_to: replyToAddress || null,
      invoice_email_cc_addresses: cc,
      invoice_email_bcc_addresses: bcc,
    }

    setIsSaving(true)
    const saved = await saveSettings(updates, { failedTitle: t('save_failed_title'), onFailure: setFailure })
    setIsSaving(false)
    if (!saved) return

    onUpdate(updates)
    setReplyTo(replyToAddress)
    setCcText(listText(cc))
    setBccText(listText(bcc))
    toast({ title: t('saved_title'), description: t('saved_description') })
  }

  return (
    <SettingsGroup label={t('heading')} help={t('description')}>
      <SettingsRow
        label={t('reply_to_label')}
        htmlFor="invoice-email-reply-to"
        help={t('reply_to_hint')}
      >
        <SettingsInput
          id="invoice-email-reply-to"
          type="email"
          autoComplete="off"
          value={replyTo}
          onChange={(event) => setReplyTo(event.target.value)}
          placeholder={t('reply_to_placeholder')}
        />
      </SettingsRow>
      <SettingsRow
        label={t('cc_label')}
        htmlFor="invoice-email-cc"
        help={t('cc_hint')}
        align="baseline"
      >
        <SettingsTextarea
          id="invoice-email-cc"
          value={ccText}
          onChange={(event) => setCcText(event.target.value)}
          placeholder={t('cc_placeholder')}
          rows={3}
        />
      </SettingsRow>
      <SettingsRow
        label={t('bcc_label')}
        htmlFor="invoice-email-bcc"
        help={t('bcc_hint')}
        align="baseline"
      >
        <SettingsTextarea
          id="invoice-email-bcc"
          value={bccText}
          onChange={(event) => setBccText(event.target.value)}
          placeholder={t('bcc_placeholder')}
          rows={3}
        />
      </SettingsRow>

      <div className="flex flex-wrap justify-end gap-y-1 px-1 pt-4">
        <Button loading={isSaving} type="button" onClick={save} disabled={isSaving}>
          {isSaving ? t('saving') : t('save')}
        </Button>
        <RowFailure className="basis-full text-right">{failure}</RowFailure>
      </div>
    </SettingsGroup>
  )
}
