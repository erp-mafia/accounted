'use client'

import { useTranslations } from 'next-intl'
import { useCallback, useEffect, useState } from 'react'
import { UpgradeNote } from '@/components/billing/UpgradeNote'
import { Button } from '@/components/ui/button'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { Switch } from '@/components/ui/switch'
import { LoadError } from '@/components/ui/empty-state'
import { SupportLink } from '@/components/ui/support-link'
import { useToast } from '@/components/ui/use-toast'
import {
  SettingsGroup,
  SettingsRow,
  SettingsRowEnd,
  SettingsRowNote,
} from '@/components/settings/SettingsRows'
import { useCompany } from '@/contexts/CompanyContext'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { getErrorEntry, loadErrorTexts } from '@/lib/errors/structured-errors'
import { peppolReceivingOn } from '@/lib/invoices/peppol-access'
import { isSelfHosted } from '@/lib/env/public-flags'
import { formatCurrency } from '@/lib/utils'
import { ConnectDialogSlot, useConnectDialog, type ConnectStep } from '@/components/connect/use-connect-dialog'
import { peppolOrderReceiving } from '@/lib/invoices/peppol-order-receiving'
import { useLocale } from 'next-intl'
import { Checkbox } from '@/components/ui/checkbox'

interface PeppolRegistrationView {
  participant_scheme: string
  participant_identifier: string
  status: 'pending' | 'registered' | 'failed' | 'deregistered'
  registered_at: string | null
  /** Stable code behind the last failure; the raw provider text never leaves the server. */
  last_error_code: string | null
  /** A pending row the server considers abandoned (older than five minutes). */
  stale_pending: boolean
  /** Server verdict: the stored code is retryable and the row is in a state a retry can change. */
  can_retry: boolean
  updated_at: string
}

interface PeppolAccessView {
  status: 'none' | 'requested' | 'enabled' | 'disabled'
  send_enabled: boolean
  receive_enabled: boolean
  max_sends: number | null
  sent_count: number
  remaining_sends: number | null
  /** Peppol is part of the plan, not the add-on. */
  included_in_plan: boolean
}

interface PeppolParticipantView {
  ok: boolean
  code: string | null
}

interface PeppolSettingsPayload {
  transport: { available: boolean }
  receiving_supported: boolean
  access: PeppolAccessView
  /** No Peppol yet and no paid plan: it switches on by itself once the company pays. */
  plan_required: boolean
  /** No Peppol yet, not part of the plan, and the add-on not open: an owner or an admin of a company with a payer opens it with the order, else support does. */
  addon_required: boolean
  /** The add-on's price, from the server's price registry. */
  addon: { monthly_ore: number; sends_included_per_month: number; send_price_ore: number }
  /** Whether the company can use Peppol at all: send, which is what access opens. */
  participant: PeppolParticipantView
  /** Whether it can also register to receive (a legal person only). */
  receiving_participant: PeppolParticipantView
  /**
   * The company's own GLN: its Peppol id when it sends, for a sole trader
   * (`applicable`). Read-only here: support sets it once it has checked that
   * the GLN is the firm's, since sending as a participant is an identity claim.
   */
  sender_gln: { applicable: boolean; value: string | null }
  registration: PeppolRegistrationView | null
}

type UiLocale = 'sv' | 'en'

/** RowFailure keys: the access row (ask for Peppol) and the receiving rows (switch, retry). */
const ACCESS_ROW = 'access'
const RECEIVE_ROW = 'receive'

/** Registry text for a stable code, in the UI locale; null when the registry does not know the code. */
function registryText(code: string, locale: UiLocale): string | null {
  const entry = getErrorEntry(code)
  if (!entry) return null
  return locale === 'en' ? entry.message_en : entry.message_sv
}

/**
 * E-invoicing via Peppol for one company. Peppol is an add-on to the paid
 * plans, except for a company that had it before the add-on existed, where
 * it is part of the plan: a company orders it here, at the price the row
 * states, and the order carries that price. When an owner or an admin of a
 * company with a payer orders, the add-on opens at that price and Peppol is
 * on at once; an order that still waits for the add-on (made by another
 * member, by an agent, or before the company paid) is opened the same way
 * from this row. Otherwise support opens the add-on, and Peppol switches on
 * by itself once the company also pays. The
 * first row is that access; receiving is the company's own choice, and its
 * switch publishes the company's 0007:orgnr through the Access Point.
 */
export function PeppolReceiveSettings() {
  const t = useTranslations('settings_peppol')
  const locale = useLocale()
  const { toast } = useToast()
  const { canWrite } = useCanWrite()
  const { role } = useCompany()
  // Accepting the add-on's price for the company is an owner's or an admin's; the server holds the same rule.
  const canOpenAddon = role === 'owner' || role === 'admin'
  const [state, setState] = useState<PeppolSettingsPayload | null>(null)
  const [loadFailed, setLoadFailed] = useState(false)
  const [isSaving, setIsSaving] = useState(false)
  const [isRequesting, setIsRequesting] = useState(false)
  // A failed request or switch says so under its row (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  const [wantsReceiving, setWantsReceiving] = useState(false)
  // Beställ Peppol says what ordering means first; the order is placed from the dialog.
  const orderDialog = useConnectDialog()

  const load = useCallback(async () => {
    try {
      // registryText reads any code the state names, and the browser has the
      // registry's sentences only once loadErrorTexts has resolved: the state
      // waits for both.
      const [response] = await Promise.all([fetch('/api/settings/peppol'), loadErrorTexts()])
      if (!response.ok) throw new Error()
      const payload = (await response.json()) as { data?: PeppolSettingsPayload }
      if (!payload.data) throw new Error()
      setState(payload.data)
      setLoadFailed(false)
    } catch {
      setLoadFailed(true)
    }
  }, [])

  useEffect(() => {
    void load()
  }, [load])

  const localeKey: UiLocale = locale.startsWith('sv') ? 'sv' : 'en'
  const access = state?.access ?? null
  const registration = state?.registration ?? null
  const isOn = peppolReceivingOn(registration?.status)
  const transportAvailable = !!state?.transport.available
  // Receiving comes with access; the switch records the company's choice.
  const receivingAvailable = transportAvailable && !!state?.receiving_supported && !!access?.send_enabled
  const planRequired = !!state?.plan_required
  const addonRequired = !!state?.addon_required
  const addonPrice = {
    price: formatCurrency((state?.addon.monthly_ore ?? 0) / 100),
    sends: state?.addon.sends_included_per_month ?? 0,
    sendPrice: formatCurrency((state?.addon.send_price_ore ?? 0) / 100),
  }
  // The company cannot use Peppol at all (no org number, a sole trader
  // without its GLN, no name): the access request is refused. Say why where
  // the request would otherwise be.
  const participantBlocked = state !== null && !state.participant.ok
  const eligibilityText = participantBlocked
    ? registryText(state.participant.code ?? 'PEPPOL_REGISTRATION_ORG_NUMBER_REQUIRED', localeKey)
    : null
  // It can send but not register to receive (a sole trader sends as its GLN):
  // receiving is neither offered nor asked for.
  const receivingBlocked = state !== null && !state.receiving_participant.ok
  const receivingBlockedText = receivingBlocked
    ? registryText(state.receiving_participant.code ?? 'PEPPOL_REGISTRATION_PERSONAL_NUMBER', localeKey)
    : null
  // A sole trader's own GLN, its Peppol id when it sends.
  const glnApplicable = !!state?.sender_gln.applicable
  const gln = state?.sender_gln.value ?? null
  // Translated through the error registry; an unknown code falls back to the
  // generic registration failure text rather than leaking anything raw.
  const registrationErrorText = registration?.last_error_code && registration.status !== 'deregistered'
    ? registryText(registration.last_error_code, localeKey) ?? registryText('PEPPOL_REGISTRATION_FAILED', localeKey)
    : null
  // A retry on a live row repeats the withdrawal (the toggle stays on); on a
  // failed or stale row it repeats the registration.
  const retryRepeatsWithdrawal = registration?.status === 'registered'
  const canRetry = !!registration
    && registration.can_retry
    && registration.status !== 'deregistered'
    && (retryRepeatsWithdrawal ? transportAvailable : receivingAvailable && !participantBlocked && !receivingBlocked)

  /** Orders Peppol. From the connect dialog (`inDialog`) a refusal is said in its footer instead of a toast. */
  const requestAccess = useCallback(async (inDialog = false): Promise<ConnectStep> => {
    clearRowFailure()
    setIsRequesting(true)
    try {
      const response = await fetch('/api/settings/peppol/access', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // The add-on's price as this page states it: the add-on opens at it or not at all.
        body: JSON.stringify({ wants_receiving: wantsReceiving, addon_monthly_ore: state?.addon.monthly_ore }),
      })
      const body = await response.json().catch(() => null) as {
        data?: { plan_required?: boolean; addon_required?: boolean; addon_price_changed?: { monthly_ore: number } }
        error?: { code?: string; message?: string; message_en?: string }
      } | null
      if (!response.ok) throw body?.error ?? new Error()
      toast(body?.data?.addon_price_changed
        ? {
            title: t('request_addon_price_changed_title'),
            description: t('request_addon_price_changed_description', { price: formatCurrency(body.data.addon_price_changed.monthly_ore / 100) }),
          }
        : body?.data?.plan_required
        ? {
            title: t('request_plan_required_title'),
            description: body.data.addon_required ? t('request_plan_required_addon_description') : t('request_plan_required_description'),
          }
        : body?.data?.addon_required
          // Asked, not opened: a member is told who can open it; an owner or an admin whose order did not open it waits for us.
          ? { title: t('request_addon_title'), description: canOpenAddon ? t('request_addon_description') : t('request_addon_member_description') }
          : { title: t('request_sent_title'), description: t('request_sent_description') })
      await load()
      return 'done'
    } catch (error) {
      const description = getUserErrorMessage(error, { locale: localeKey })
      if (inDialog) return { text: description }
      failRow(ACCESS_ROW, `${t('request_failed_title')}: ${description}`)
      return 'done'
    } finally {
      setIsRequesting(false)
    }
  }, [canOpenAddon, clearRowFailure, failRow, load, localeKey, state?.addon.monthly_ore, t, toast, wantsReceiving])

  const toggleReceiving = useCallback(async (next: boolean) => {
    clearRowFailure()
    setIsSaving(true)
    try {
      const response = await fetch('/api/settings/peppol', { method: next ? 'POST' : 'DELETE' })
      const body = await response.json().catch(() => null) as {
        error?: { code?: string; message?: string; message_en?: string }
      } | null
      if (!response.ok) throw body?.error ?? new Error()
      toast({
        title: next ? t('toast_registered_title') : t('toast_deregistered_title'),
        description: next ? t('toast_registered_description') : t('toast_deregistered_description'),
      })
      await load()
    } catch (error) {
      failRow(RECEIVE_ROW, `${t('toast_failed_title')}: ${getUserErrorMessage(error, { locale: localeKey })}`)
      await load()
    } finally {
      setIsSaving(false)
    }
  }, [clearRowFailure, failRow, load, localeKey, t, toast])

  // Without a paid plan the upgrade note below says what to do instead, and a
  // company that cannot be a participant is told why under the line.
  const accessLine = (() => {
    if (!access) return null
    switch (access.status) {
      case 'enabled':
        if (access.receive_enabled) return t('access_enabled_receiving')
        return receivingBlocked ? t('access_enabled_send') : t('access_enabled_send_only')
      case 'requested':
        if (planRequired || participantBlocked) return null
        if (!addonRequired) return t('access_requested')
        return canOpenAddon ? t('access_requested_addon_open', addonPrice) : t('access_requested_addon')
      case 'disabled': return t('access_disabled')
      default:
        if (planRequired) return null
        return access.included_in_plan ? t('access_none_included') : t('access_none', addonPrice)
    }
  })()
  // What Peppol costs once it is on as the add-on; nothing when it is part of the plan.
  const addonLine = access?.send_enabled && !access.included_in_plan ? t('access_addon_on', { price: addonPrice.price }) : null
  const sendsLine = access?.send_enabled
    ? access.max_sends === null
      ? t('sends_unlimited', { used: access.sent_count })
      : t('sends_used', { used: access.sent_count, max: access.max_sends })
    : null
  const registrationStatusLabel = !registration || registration.status === 'deregistered'
    ? t('status_off')
    : registration.stale_pending
      ? t('status_pending_stale')
      : t(`status_${registration.status}`)

  // A read that failed says so with a retry: what the company has is not
  // known, so no row below may be offered from a stale or empty state.
  if (loadFailed) {
    return (
      <SettingsGroup label={t('heading')}>
        <LoadError title={t('load_failed')} onRetry={() => void load()} className="pt-4" />
      </SettingsGroup>
    )
  }

  return (
    <SettingsGroup label={t('heading')}>
      <SettingsRow label={t('access_label')} align="baseline">
        <div className="min-w-0 flex-1 space-y-2 text-sm">
          {state === null ? (
            <SettingsRowNote>{t('loading')}</SettingsRowNote>
          ) : !transportAvailable ? (
            // Why, and the way on: on a self-hosted installation the one who
            // runs it connects an access point; on the hosted one, support.
            <SettingsRowNote>
              {t('provider_required')}{' '}
              {isSelfHosted() ? (
                t('provider_required_self_hosted')
              ) : (
                <SupportLink variant="inline" className="text-xs" subject={t('provider_required_support_subject')}>
                  {t('provider_required_support')}
                </SupportLink>
              )}
            </SettingsRowNote>
          ) : (
            <div className="space-y-1">
              {accessLine && <span className="block">{accessLine}</span>}
              {sendsLine && <SettingsRowNote className="block tabular-nums">{sendsLine}</SettingsRowNote>}
              {addonLine && <SettingsRowNote className="block tabular-nums">{addonLine}</SettingsRowNote>}
            </div>
          )}
          {state !== null && transportAvailable && planRequired && !participantBlocked && (
            <UpgradeNote linkLabel={t('upgrade_link')}>
              {addonRequired ? t('access_plan_required_addon', { price: addonPrice.price }) : t('access_plan_required')}
            </UpgradeNote>
          )}
          {/* The request controls live under the status text and wrap: a long
              checkbox label next to a button in a shrink-0 end slot pushed the
              whole settings panel wider than its column. */}
          {state !== null && transportAvailable && participantBlocked && access?.status !== 'enabled' && (
            <SettingsRowNote className="block min-w-0">{eligibilityText}</SettingsRowNote>
          )}
          {/* An order that waits for the add-on, at a company that pays: an
              owner or an admin opens it here, at the price the line states. */}
          {state !== null && transportAvailable && !participantBlocked && access?.status === 'requested' && addonRequired && !planRequired && canOpenAddon && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              <Button
                type="button"
                variant="outline"
                className="ml-auto"
                onClick={() => void requestAccess()}
                loading={isRequesting}
                disabled={isRequesting || !canWrite}
              >
                {t('addon_open_button', { price: addonPrice.price })}
              </Button>
            </div>
          )}
          {/* A row the operators switched off is not asked for again here:
              the plan would switch it straight back on. */}
          {state !== null && transportAvailable && !participantBlocked && access?.status === 'none' && (
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
              {!receivingBlocked && (
                <label className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
                  <Checkbox
                    className="shrink-0"
                    checked={wantsReceiving}
                    onCheckedChange={(value) => setWantsReceiving(value === true)}
                    disabled={isRequesting || !canWrite}
                  />
                  <span>{t('request_receiving_label')}</span>
                </label>
              )}
              <Button
                type="button"
                variant="outline"
                className="ml-auto"
                onClick={orderDialog.ask}
                disabled={isRequesting || !canWrite}
              >
                {t('request_button')}
              </Button>
              <ConnectDialogSlot
                dialog={orderDialog}
                service="peppol"
                receiving={peppolOrderReceiving({ receivingBlocked, receivingSupported: !!state?.receiving_supported, wantsReceiving })}
                onContinue={() => requestAccess(true)}
              />
            </div>
          )}
          <RowFailure>{failureFor(ACCESS_ROW)}</RowFailure>
        </div>
      </SettingsRow>

      {/* A sole trader sends as its own GLN, never as the personnummer.
          Support adds it once it has checked that the GLN is the firm's. */}
      {state !== null && transportAvailable && glnApplicable && (
        <SettingsRow label={t('gln_label')} help={t('gln_help')} align="baseline">
          <div className="min-w-0 flex-1 space-y-1 text-sm">
            {gln ? (
              <span className="block tabular-nums">{gln}</span>
            ) : (
              <SettingsRowNote className="block">
                {t('gln_missing')}{' '}
                <SupportLink variant="inline" className="text-xs" subject={t('gln_support_subject')}>
                  {t('gln_support_link')}
                </SupportLink>
              </SettingsRowNote>
            )}
            <SettingsRowNote className="block">{t('gln_note')}</SettingsRowNote>
          </div>
        </SettingsRow>
      )}

      {/* Receiving is the company's choice once it has access, or a
          registration already exists that it must be able to see and withdraw. */}
      {(receivingAvailable || isOn) && (
        <>
          <SettingsRow label={t('enable_label')} help={t('enable_help')}>
            {(participantBlocked || receivingBlocked) && !isOn ? (
              <SettingsRowNote className="min-w-0">{eligibilityText ?? receivingBlockedText}</SettingsRowNote>
            ) : (
              <SettingsRowEnd>
                <Switch
                  checked={isOn}
                  onCheckedChange={(value) => void toggleReceiving(value)}
                  disabled={isSaving || !canWrite || !receivingAvailable || state === null}
                  aria-label={t('enable_label')}
                />
              </SettingsRowEnd>
            )}
          </SettingsRow>
          <SettingsRow label={t('status_label')} borderless>
            <div className="min-w-0 space-y-1 text-sm">
              <span>{registrationStatusLabel}</span>
              {registration && registration.status !== 'deregistered' && (
                <SettingsRowNote className="block tabular-nums">
                  {t('peppol_id_label')} {registration.participant_scheme}:{registration.participant_identifier}
                </SettingsRowNote>
              )}
              {registrationErrorText && (
                <SettingsRowNote className="block">{registrationErrorText}</SettingsRowNote>
              )}
              {canRetry && (
                <div className="pt-1">
                  <Button
                    loading={isSaving}
                    type="button"
                    variant="outline"
                    onClick={() => void toggleReceiving(!retryRepeatsWithdrawal)}
                    disabled={isSaving || !canWrite}
                  >
                    {isSaving ? t('retry_sending') : t('retry_button')}
                  </Button>
                </div>
              )}
            </div>
            <RowFailure className="basis-full">{failureFor(RECEIVE_ROW)}</RowFailure>
          </SettingsRow>
        </>
      )}
    </SettingsGroup>
  )
}
