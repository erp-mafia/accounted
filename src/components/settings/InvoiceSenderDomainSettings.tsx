'use client'

import { useCallback, useEffect, useState, Fragment } from 'react'
import { useTranslations } from 'next-intl'
import { Badge } from '@/components/ui/badge'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Switch } from '@/components/ui/switch'
import { Skeleton } from '@/components/ui/skeleton'
import { useToast } from '@/components/ui/use-toast'
import { ArrowPathIcon, CheckIcon, PlusIcon, Square2StackIcon, TrashIcon } from '@/components/icons'
import {
  SettingsGroup,
  SettingsRow,
  SettingsRowNote,
} from '@/components/settings/SettingsRows'
import type { CompanySendingDomain, SendingDomainDnsRecord } from '@/types'
import { getErrorMessage as getUserErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useFormat } from '@/lib/hooks/use-format'
import { useCompany } from '@/contexts/CompanyContext'
import { copyToClipboard } from '@/lib/browser/copy-to-clipboard'
import { VTD_CLASS, VTH_CLASS } from '@/components/ui/dry-table'
import { cn } from '@/lib/utils'

const BASE = '/api/extensions/ext/email/sending-domain'

// Verified is the expected state, so it renders as muted text, not a chip.
const STATUS_VARIANT: Record<Exclude<CompanySendingDomain['status'], 'verified'>, 'secondary' | 'destructive'> = {
  pending: 'secondary',
  failed: 'destructive',
}

/** RowFailure keys: the rows whose actions can fail. */
const CLAIM_ROW = 'claim'
const DOMAIN_ROW = 'domain'
const ENABLED_ROW = 'enabled'
const SENDER_ROW = 'sender'

/**
 * Opt-in "send invoice email from our own domain" section. Rendered only
 * when the company holds the capability grant: the GET answers 403
 * capability_blocked otherwise and the section renders nothing, so every
 * other company keeps the unchanged invoicing settings page.
 *
 * Three states: no domain (claim form), pending (DNS records + re-check),
 * verified (sender address/name, pause toggle). Everything that touches the
 * From header is decided server-side; this surface only manages the claim.
 */
export function InvoiceSenderDomainSettings({ companyName }: { companyName: string | null }) {
  const t = useTranslations('settings_invoice_sender_domain')
  const { toast } = useToast()
  const { locale, formatDateLong } = useFormat()
  const errorLocale = locale as ErrorLocale
  const { role } = useCompany()
  const canManage = role === 'owner' || role === 'admin'

  const [available, setAvailable] = useState(false)
  const [isLoading, setIsLoading] = useState(true)
  const [loadFailed, setLoadFailed] = useState(false)
  const [domain, setDomain] = useState<CompanySendingDomain | null>(null)
  const [domainInput, setDomainInput] = useState('')
  const [localPart, setLocalPart] = useState('faktura')
  const [senderName, setSenderName] = useState('')
  const [isClaiming, setIsClaiming] = useState(false)
  const [isChecking, setIsChecking] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  const [isRemoving, setIsRemoving] = useState(false)
  const { dialogProps, confirm } = useDestructiveConfirm()

  const applyRow = useCallback((row: CompanySendingDomain | null) => {
    setDomain(row)
    setLocalPart(row?.sender_local_part ?? 'faktura')
    setSenderName(row?.sender_name ?? '')
  }, [])

  const fetchDomain = useCallback(async () => {
    setIsLoading(true)
    setLoadFailed(false)
    try {
      const res = await fetch(BASE)
      if (res.status === 403 || res.status === 404) {
        // Not opted in (no capability grant) or extension not mounted:
        // stay invisible rather than advertise a feature the company lacks.
        setAvailable(false)
        return
      }
      if (!res.ok) {
        setAvailable(true)
        setLoadFailed(true)
        return
      }
      const json = await res.json()
      // The read answers `available: false` for a company without the grant.
      if (json.available === false) {
        setAvailable(false)
        return
      }
      setAvailable(true)
      applyRow(json.data ?? null)
    } catch {
      setAvailable(true)
      setLoadFailed(true)
    } finally {
      setIsLoading(false)
    }
  }, [applyRow])

  useEffect(() => {
    // Only owners/admins can ever see the section: skip the request (and its
    // capability lookups) for everyone else.
    if (!canManage) return
    void fetchDomain()
  }, [canManage, fetchDomain])

  // A failed action says so under the row it was pressed in (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  const fail = useCallback(
    (row: string, title: string, err: unknown) => {
      failRow(row, `${title}: ${err instanceof Error ? getUserErrorMessage(err, { locale: errorLocale }) : t('try_again')}`)
    },
    [errorLocale, failRow, t],
  )

  const handleClaim = useCallback(async () => {
    clearRowFailure()
    if (!domainInput.trim()) return
    setIsClaiming(true)
    try {
      const res = await fetch(BASE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ domain: domainInput }),
      })
      const json = await res.json()
      // The platform's email provider account is out of domains (crm#1288):
      // nothing the user did or can fix, and their invoice mail is unaffected.
      if (json.code === 'SENDING_DOMAIN_CLAIM_PROVIDER_LIMIT') {
        toast({ title: t('claim_unavailable_title'), description: t('claim_unavailable_description') })
        return
      }
      if (!res.ok) throw new Error(getUserErrorMessage(json, { locale: errorLocale, fallback: t('claim_error_title') }))
      applyRow(json.data)
      setDomainInput('')
      toast({ title: t('claim_success_title'), description: t('claim_success_description') })
    } catch (err) {
      fail(CLAIM_ROW, t('claim_error_title'), err)
    } finally {
      setIsClaiming(false)
    }
  }, [applyRow, clearRowFailure, domainInput, fail, t, toast])

  const handleVerify = useCallback(async () => {
    clearRowFailure()
    setIsChecking(true)
    try {
      const res = await fetch(`${BASE}/verify`, { method: 'POST' })
      const json = await res.json()
      if (!res.ok) throw new Error(getUserErrorMessage(json, { locale: errorLocale, fallback: t('verify_error_title') }))
      applyRow(json.data)
      toast(
        json.data.status === 'verified'
          ? { title: t('verify_success_title'), description: t('verify_success_description') }
          : { title: t('verify_pending_title'), description: t('verify_pending_description') },
      )
    } catch (err) {
      fail(DOMAIN_ROW, t('verify_error_title'), err)
    } finally {
      setIsChecking(false)
    }
  }, [applyRow, clearRowFailure, fail, t, toast])

  const patch = useCallback(
    async (body: { sender_local_part?: string; sender_name?: string | null; enabled?: boolean }, row: string) => {
      clearRowFailure()
      setIsSaving(true)
      try {
        const res = await fetch(BASE, {
          method: 'PATCH',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(body),
        })
        const json = await res.json()
        if (!res.ok) throw new Error(getUserErrorMessage(json, { locale: errorLocale, fallback: t('save_error_title') }))
        applyRow(json.data)
        toast({ title: t('saved_title') })
      } catch (err) {
        fail(row, t('save_error_title'), err)
      } finally {
        setIsSaving(false)
      }
    },
    [applyRow, clearRowFailure, fail, t, toast],
  )

  const handleSaveSender = useCallback(() => {
    const name = senderName.trim()
    void patch({ sender_local_part: localPart.trim(), sender_name: name ? name : null }, SENDER_ROW)
  }, [localPart, patch, senderName])

  // The app's own confirm, not the browser's: a failed removal stays in it with the reason.
  const handleRemove = useCallback(() => {
    if (!domain) return
    void confirm(
      {
        title: t('remove_confirm_title', { domain: domain.domain }),
        description: t('remove_confirm_description'),
        confirmLabel: t('remove_confirm_label'),
        // The domain can be added and verified again: not an irreversible delete.
        variant: 'warning',
      },
      async () => {
        setIsRemoving(true)
        try {
          const res = await fetch(BASE, { method: 'DELETE' })
          const json = await res.json()
          if (!res.ok) return `${t('remove_error_title')}: ${getUserErrorMessage(json, { locale: errorLocale, fallback: t('try_again') })}`
          applyRow(null)
          toast({ title: t('remove_success_title') })
          return null
        } catch (err) {
          return `${t('remove_error_title')}: ${err instanceof Error ? getUserErrorMessage(err, { locale: errorLocale }) : t('try_again')}`
        } finally {
          setIsRemoving(false)
        }
      },
    )
  }, [applyRow, confirm, domain, errorLocale, t, toast])

  // A value the browser would not copy says so under its record row (the value stays there to copy by hand).
  const [copyFailure, setCopyFailure] = useState<{ key: string; text: string } | null>(null)
  const handleCopy = useCallback(
    async (key: string, value: string) => {
      setCopyFailure(null)
      const result = await copyToClipboard(value)
      if (result === 'copied') toast({ title: t('copied') })
      else setCopyFailure({ key, text: `${t('copy_failed_title')}: ${t('copy_failed_description')}` })
    },
    [t, toast],
  )

  if (!canManage) return null
  // Stay invisible until the opt-in is confirmed: no skeleton flash for the
  // companies that do not hold the grant (i.e. almost all of them).
  if (!available) return null

  const records: SendingDomainDnsRecord[] = domain?.dns_records ?? []
  const statusLabels: Record<CompanySendingDomain['status'], string> = {
    pending: t('status_pending'),
    verified: t('status_verified'),
    failed: t('status_failed'),
  }
  const effectiveName = (domain?.sender_name ?? companyName ?? '').trim()
  const previewAddress = domain ? `${domain.sender_local_part}@${domain.domain}` : ''

  return (
    <SettingsGroup label={t('heading')} help={t('description')}>
      {isLoading ? (
        <div className="space-y-3 px-1 py-3">
          <Skeleton className="h-8 w-full" />
          <Skeleton className="h-16 w-full" />
        </div>
      ) : loadFailed ? (
        <div role="status" className="flex items-center justify-between gap-4 px-1 py-3 text-sm">
          <p className="text-muted-foreground">{t('load_error')}</p>
          <Button variant="outline" onClick={() => void fetchDomain()}>
            {t('retry')}
          </Button>
        </div>
      ) : !domain ? (
        <>
          <SettingsRow label={t('domain_label')} htmlFor="invoice-sender-domain" help={t('domain_hint')}>
            <Input
              id="invoice-sender-domain"
              value={domainInput}
              onChange={(e) => setDomainInput(e.target.value)}
              placeholder="dittbolag.se"
              className="max-w-xs"
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing) return
                if (e.key === 'Enter') void handleClaim()
              }}
            />
            <Button onClick={() => void handleClaim()} disabled={!domainInput.trim()} loading={isClaiming}>
              <PlusIcon className="h-4 w-4" />
              {t('add_button')}
            </Button>
            <RowFailure className="basis-full">{failureFor(CLAIM_ROW)}</RowFailure>
          </SettingsRow>
          <SettingsRowNote className="block px-1 pt-2">{t('fallback_note')}</SettingsRowNote>
        </>
      ) : (
        <>
          <SettingsRow label={t('domain_label')}>
            <code className="truncate font-mono text-sm">{domain.domain}</code>
            {domain.status === 'verified' ? (
              <span className="text-xs text-muted-foreground">{statusLabels[domain.status]}</span>
            ) : (
              <Badge variant={STATUS_VARIANT[domain.status]}>{statusLabels[domain.status]}</Badge>
            )}
            <div className="ml-auto flex shrink-0 items-center gap-2">
              <Button variant="outline" onClick={() => void handleVerify()} loading={isChecking}>
                {!isChecking && <ArrowPathIcon className="h-3.5 w-3.5" />}
                {t('check_again')}
              </Button>
              <Button
                variant="outline"
                size="icon"
                onClick={() => void handleRemove()}
                loading={isRemoving}
                aria-label={t('remove_aria')}
              >
                {!isRemoving && <TrashIcon className="h-3.5 w-3.5" />}
              </Button>
            </div>
            <RowFailure className="basis-full">{failureFor(DOMAIN_ROW)}</RowFailure>
          </SettingsRow>

          {domain.status === 'verified' ? (
            <>
              <SettingsRow label={t('enabled_label')} help={t('enabled_hint')}>
                <Switch
                  checked={domain.enabled}
                  disabled={isSaving}
                  onCheckedChange={(checked) => void patch({ enabled: checked }, ENABLED_ROW)}
                  aria-label={t('enabled_label')}
                />
                <SettingsRowNote>{domain.enabled ? t('enabled_on') : t('enabled_off')}</SettingsRowNote>
                <RowFailure className="basis-full">{failureFor(ENABLED_ROW)}</RowFailure>
              </SettingsRow>
              <SettingsRow label={t('address_label')} htmlFor="invoice-sender-local-part" help={t('address_hint')}>
                <Input
                  id="invoice-sender-local-part"
                  value={localPart}
                  onChange={(e) => setLocalPart(e.target.value)}
                  className="max-w-[10rem] font-mono"
                />
                <span className="font-mono text-sm text-muted-foreground">@{domain.domain}</span>
              </SettingsRow>
              <SettingsRow label={t('name_label')} htmlFor="invoice-sender-name" help={t('name_hint')}>
                <Input
                  id="invoice-sender-name"
                  value={senderName}
                  onChange={(e) => setSenderName(e.target.value)}
                  placeholder={companyName ?? ''}
                  className="max-w-xs"
                />
              </SettingsRow>
              <div className="flex items-start gap-3 rounded-lg p-4 text-sm bg-control shadow-raised">
                <CheckIcon className="mt-0.5 h-4 w-4 shrink-0 text-muted-foreground" />
                <div className="space-y-1">
                  <p className="font-medium">
                    {t('preview_label')}{' '}
                    <code className="font-mono text-xs">
                      {effectiveName ? `${effectiveName} <${previewAddress}>` : previewAddress}
                    </code>
                  </p>
                  <p className="text-muted-foreground">
                    {domain.verified_at
                      ? t('verified_description_with_date', { date: formatDateLong(domain.verified_at) })
                      : t('verified_description')}
                  </p>
                </div>
              </div>
              <div className="flex justify-end px-1 pt-4">
                <Button loading={isSaving} type="button" onClick={handleSaveSender} disabled={isSaving}>
                  {isSaving ? t('saving') : t('save')}
                </Button>
              </div>
              <RowFailure className="px-1 pt-1 text-right">{failureFor(SENDER_ROW)}</RowFailure>
            </>
          ) : (
            <div className="space-y-3 px-1 py-3">
              <p className="text-sm text-muted-foreground">{t('dns_instructions')}</p>
              {records.length > 0 ? (
                <div className="overflow-x-auto">
                  <table className="w-full text-sm">
                    <thead>
                      <tr>
                        <th className={VTH_CLASS}>{t('dns_type')}</th>
                        <th className={VTH_CLASS}>{t('dns_name')}</th>
                        <th className={VTH_CLASS}>{t('dns_value')}</th>
                        <th className={VTH_CLASS}>{t('dns_status')}</th>
                        <th className={cn(VTH_CLASS, 'pr-0')} />
                      </tr>
                    </thead>
                    <tbody>
                      {records.map((r, i) => {
                        const key = `${r.type}-${r.name}-${i}`
                        return (
                          <Fragment key={key}>
                            <tr>
                              <td className={cn(VTD_CLASS, 'font-mono text-xs')}>{r.type}</td>
                              <td className={cn(VTD_CLASS, 'font-mono text-xs break-all')}>{r.name}</td>
                              <td className={cn(VTD_CLASS, 'font-mono text-xs break-all')}>{r.value}</td>
                              <td className={cn(VTD_CLASS, 'font-mono text-xs')}>{r.status}</td>
                              <td className={cn(VTD_CLASS, 'pr-0 text-right')}>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  size="icon"
                                  onClick={() => void handleCopy(key, r.value)}
                                  aria-label={t('copy_record_aria', { type: r.type })}
                                >
                                  <Square2StackIcon className="h-4 w-4" />
                                </Button>
                              </td>
                            </tr>
                            {copyFailure?.key === key && (
                              <tr>
                                <td colSpan={5} className="pb-2">
                                  <RowFailure>{copyFailure.text}</RowFailure>
                                </td>
                              </tr>
                            )}
                          </Fragment>
                        )
                      })}
                    </tbody>
                  </table>
                </div>
              ) : (
                <p className="text-sm text-muted-foreground">{t('dns_empty')}</p>
              )}
              <SettingsRowNote className="block">{t('fallback_note')}</SettingsRowNote>
            </div>
          )}
        </>
      )}
      <DestructiveConfirmDialog {...dialogProps} />
    </SettingsGroup>
  )
}
