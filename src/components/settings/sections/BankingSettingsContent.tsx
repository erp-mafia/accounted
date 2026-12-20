'use client'

import { useState, useEffect } from 'react'
import { useTranslations } from 'next-intl'
import { useSearchParams, useRouter } from 'next/navigation'
import Link from 'next/link'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { useToast } from '@/components/ui/use-toast'
import {
  ArrowTopRightOnSquareIcon,
  CreditCardIcon,
  ExclamationTriangleIcon,
} from '@/components/icons'
import { getSettingsPanel } from '@/lib/extensions/settings-panel-registry'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import { SettingsBackLink, SettingsSectionHeader } from '@/components/settings/SettingsRows'
import { BankConnectDialog } from '@/components/bank-feed/BankConnectDialog'
import { OpenPaymentsBankSection } from '@/components/bank-feed/OpenPaymentsBankSection'
import { useBankConnectFlow } from '@/components/bank-feed/use-bank-connect-flow'
import { useBankConnectResume } from '@/components/bank-feed/use-bank-connect-resume'
import { useOpenPaymentsAvailability } from '@/components/bank-feed/use-open-payments-availability'
import { useOpenPaymentsConnections } from '@/components/bank-feed/use-open-payments-connections'
import { useCompanyOptional } from '@/contexts/CompanyContext'
import { useBranding } from '@/lib/branding/brand-context'

const BankingPanel = getSettingsPanel('enable-banking')

export function BankingSettingsContent() {
  const t = useTranslations('settings_banking')
  const tNav = useTranslations('settings_nav')
  const tIntro = useTranslations('settings_intro')
  const { appName } = useBranding()
  const searchParams = useSearchParams()
  const router = useRouter()
  const { toast } = useToast()
  const [bankConnectionError, setBankConnectionError] = useState<string | null>(null)
  const [failedBankName, setFailedBankName] = useState<string | null>(null)
  const [isAccessDenied, setIsAccessDenied] = useState(false)
  const [showHbPoaHint, setShowHbPoaHint] = useState(false)
  const hasBankingExtension = ENABLED_EXTENSION_IDS.has('enable-banking')
  // Bank reading through Open Payments, when switched on for the company:
  // its own section above the Enable Banking panel, which keeps managing
  // the older connections until they are switched over. The section also
  // stands when the company may no longer start a consent but holds one (a
  // cardless trial): its connection stays visible and removable, else the
  // panel below would offer the same bank again and fail after the BankID.
  const companyId = useCompanyOptional()?.company?.id ?? null
  const openPayments = useOpenPaymentsAvailability()
  const opAvailable = openPayments.status === 'available'
  const bankFlow = useBankConnectFlow('banking')
  const opConnections = useOpenPaymentsConnections(companyId)
  const showOpSection = opAvailable || opConnections.openPayments.length > 0
  // A bank that signs on its own page sends the person back here with
  // ?bank_connect=<id>: reopen the flow at its BankID step, once.
  useBankConnectResume(bankFlow, opAvailable)

  // Surface a bank connection/authorization failure that the OAuth callback
  // bounced back as `?bank_error=...`. The success path is handled by the
  // callback redirecting to `?select_accounts=<id>`, which the banking panel
  // picks up to open account selection: there is no `bank_connected` param.
  useEffect(() => {
    const bankError = searchParams.get('bank_error')
    if (!bankError) return

    let errorMsg: string
    try { errorMsg = decodeURIComponent(bankError) } catch { errorMsg = bankError }
    const bankName = searchParams.get('bank_name')
    const errorCode = searchParams.get('bank_error_code')
    const errorReason = searchParams.get('bank_error_reason')
    const psuType = searchParams.get('psu_type')
    // The bank often returns a bare "server_error" with no description: show a
    // human message instead of the raw OAuth error code.
    if (errorCode === 'server_error' && errorMsg === 'server_error') {
      errorMsg = t('bank_server_error')
    }

    // Consume the one-shot ?bank_error= param off the render path: a microtask
    // defers these updates out of the effect body (react-hooks/set-state-in-
    // effect) without a user-visible delay, since the param appears at most
    // once per OAuth bounce-back. The cancellation flag drops the deferred work
    // if the effect re-runs or the component unmounts before it flushes (also
    // suppresses a duplicate toast under StrictMode's dev double-invoke).
    let cancelled = false
    queueMicrotask(() => {
      if (cancelled) return
      toast({
        title: t('connect_failed_title'),
        description: errorMsg,
        variant: 'destructive',
      })
      setBankConnectionError(errorMsg)
      if (bankName) setFailedBankName(bankName)
      // The "try Privatkonto" hint only makes sense when the person stopped
      // at the bank or the bank gave no usable reason. A refused login or a
      // closed account-information door is not fixed by switching account
      // type, so those denials get their own guidance instead.
      if (
        psuType === 'business' &&
        errorCode === 'access_denied' &&
        (errorReason === 'cancelled' || errorReason === 'other')
      ) {
        setIsAccessDenied(true)
      }
      // Handelsbanken refuses business connects when the company hasn't
      // registered and linked the open banking fullmakt ("Internet Företag:
      // tilläggstjänst API Företag"): as server_error, or since 2026-09-14
      // as access_denied "Invalid credentials". Surface the fix steps for both.
      if (
        bankName === 'Handelsbanken' &&
        psuType === 'business' &&
        (errorCode === 'server_error' || errorReason === 'invalid_credentials')
      ) {
        setShowHbPoaHint(true)
      }
      router.replace('/settings/banking')
    })
    return () => { cancelled = true }
  }, [searchParams, router, toast, t])

  return (
    <div>
      <SettingsBackLink href="/settings/connections" label={tNav('connections')} />
      <SettingsSectionHeader title={tNav('banking')} intro={tIntro('banking', { appName })} />

      {/* OAuth bounce-back failure: a live warning, so it stays visible in the
          page flow, as compact warning-tone lines instead of a bordered box. */}
      {bankConnectionError && (
        <div role="alert" className="mt-6 flex items-start gap-2 px-1">
          <ExclamationTriangleIcon className="mt-0.5 h-4 w-4 shrink-0 text-attn" />
          <div className="min-w-0 flex-1 space-y-1 text-xs leading-relaxed">
            <p className="text-attn">{bankConnectionError}</p>
            {isAccessDenied && failedBankName && (
              <p className="text-muted-foreground">
                {t('access_denied_hint', { bankName: failedBankName })}
              </p>
            )}
            {showHbPoaHint && (
              <p className="text-muted-foreground">
                {t('hb_business_poa_hint')}{' '}
                <a
                  href="https://tilisy.enablebanking.com/guides/SE/Handelsbanken/"
                  target="_blank"
                  rel="noreferrer"
                  className="underline underline-offset-[3px] hover:text-foreground"
                >
                  {t('hb_business_poa_link')}
                </a>
              </p>
            )}
            <p className="text-muted-foreground">
              {t('import_fallback_text')}<Link href="/import?mode=bank" className="underline underline-offset-[3px] hover:text-foreground">{t('import_fallback_link')}</Link>{t('import_fallback_suffix')}
            </p>
          </div>
          <button
            onClick={() => {
              setBankConnectionError(null)
              setFailedBankName(null)
              setIsAccessDenied(false)
              setShowHbPoaHint(false)
            }}
            className="shrink-0 rounded-sm p-1 text-muted-foreground transition-colors duration-150 hover:text-foreground"
            aria-label={t('dismiss_aria')}
          >
            <span className="text-lg leading-none">&times;</span>
          </button>
        </div>
      )}

      {showOpSection && (
        <OpenPaymentsBankSection flow={bankFlow} connections={opConnections.openPayments} onChanged={opConnections.refresh} canConnect={opAvailable} />
      )}
      {opAvailable && <BankConnectDialog flow={bankFlow} onConnected={opConnections.refresh} />}

      {hasBankingExtension && BankingPanel ? (
        // No BankSyncStatusChip here: on this page the chip links to itself,
        // and the panel now carries its own single attention sentence. The
        // chip stays on /transactions.
        <BankingPanel />
      ) : showOpSection ? null : (
        <div className="pt-8">
          <EmptyState
            icon={CreditCardIcon}
            title={t('not_enabled_title')}
            description={t('not_enabled_description')}
          >
            <Button variant="outline" asChild>
              <Link href="/extensions">
                <ArrowTopRightOnSquareIcon className="mr-2 h-4 w-4" />
                {t('go_to_extensions')}
              </Link>
            </Button>
          </EmptyState>
        </div>
      )}
    </div>
  )
}
