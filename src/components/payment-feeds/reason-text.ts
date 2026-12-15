'use client'

import { useTranslations } from 'next-intl'
import { useToast } from '@/components/ui/use-toast'
import type { PaymentFeedFetchResultJson } from './types'

/** The newest settlement report has no VAT per sale, and no shop feed brings the sales in. */
const REPORT_NO_CONSUMER_VAT = 'PAYMENT_FEED_REPORT_NO_CONSUMER_VAT'

/**
 * Whether a health code names something only a person ends, by a setting at
 * the provider: said as needing action, not as a fetch that is tried again.
 */
export function paymentFeedHealthAsksForAction(code: string | null): boolean {
  return code === REPORT_NO_CONSUMER_VAT
}

/** Why a connection's reading stopped or stumbles, in words a person acts on. */
export function usePaymentFeedHealthText(): (code: string | null) => string {
  const t = useTranslations('payment_feeds')
  return (code) => {
    switch (code) {
      case 'CONNECTOR_PAYMENT_FEEDS_RECONNECT_REQUIRED':
        return t('health_reconnect')
      case 'CONNECTOR_PAYMENT_FEEDS_PROVIDER_ACCESS_DENIED':
        return t('health_access_denied')
      case 'CONNECTOR_CONNECTION_NOT_OWNED':
      case 'PAYMENT_FEEDS_CONNECT_UNCONFIGURED':
      case 'CONNECTOR_SCOPE_MISSING':
      case 'CONNECTOR_KEY_INVALID':
      case 'CONNECTOR_KEY_MISSING':
      case 'CONNECTOR_KEY_SUSPENDED':
        return t('health_connect_refused')
      case 'CONNECTOR_PAYMENT_FEEDS_PROVIDER_RATE_LIMITED':
      case 'CONNECTOR_RATE_LIMITED':
        return t('health_rate_limited')
      case 'CONNECTOR_PAYMENT_FEEDS_ACCOUNT_UNKNOWN':
        return t('health_account_unknown')
      case 'PAYMENT_FEED_STORE_FAILED':
        return t('health_store_failed')
      case 'PAYMENT_FEED_CASH_ACCOUNT_UNUSABLE':
        return t('health_account_unusable')
      case 'PAYMENT_FEED_WINDOW_UNFINISHED':
        return t('health_window_unfinished')
      case 'PAYMENT_FEED_REPORT_REFUSED':
        return t('health_report_refused')
      case REPORT_NO_CONSUMER_VAT:
        return t('health_report_no_consumer_vat')
      case 'PAYMENT_FEED_NO_OWNER':
        return t('health_no_owner')
      case null:
        return ''
      default:
        return t('health_other', { code })
    }
  }
}

/** The toast after "Hämta nu": what arrived, or why a connection could not be read. */
export function usePaymentFeedFetchToast(): (results: PaymentFeedFetchResultJson[]) => void {
  const t = useTranslations('payment_feeds')
  const { toast } = useToast()
  const healthText = usePaymentFeedHealthText()
  return (results) => {
    const failed = results.find((r) => r.status === 'failed')
    const rows = results.reduce((sum, r) => sum + r.transactions.imported, 0)
    const payouts = results.reduce((sum, r) => sum + r.payouts.stored, 0)
    if (rows + payouts > 0) toast({ title: t('fetch_done', { rows, payouts }) })
    if (failed) toast({ title: t('fetch_failed'), description: healthText(failed.errorCode ?? null), variant: 'destructive' })
    else if (rows + payouts === 0) toast({ title: t('fetch_nothing') })
  }
}
