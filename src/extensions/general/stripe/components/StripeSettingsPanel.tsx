'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { CreditCardIcon, LinkIcon } from '@/components/icons'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { failureDescription } from '@/lib/browser/action-failure'
import type { ErrorLocale } from '@/lib/errors/get-error-message'
import { FeedConnectorPanel } from '@/components/extensions/shared/FeedConnectorPanel'
import { ConnectDialogSlot, useConnectDialog, type ConnectStep } from '@/components/connect/use-connect-dialog'
import {
  stripeRequest,
  syncSummary,
  STRIPE_SYNC_TIMEOUT_MS,
  type StripeSyncPayload,
} from '../lib/settings-actions'
import { MAX_BACKFILL_YEARS } from '../types'
import type { StripeConnectionStatus } from '../types'
import { InvoicePaymentLinksRow } from './InvoicePaymentLinksRow'
import { StripeBalanceAccountRow } from './StripeBalanceAccountRow'

type ConnectionInfo = StripeConnectionStatus

/**
 * The connection whose Stripe account makes the invoice payment links (the
 * first connected, as lib/payment-links.ts picks it): the company-wide switch
 * is shown on its card alone.
 */
function linksConnectionId(connections: readonly ConnectionInfo[]): string | null {
  const active = connections.filter((c) => c.status === 'active')
  active.sort((a, b) => (a.connected_at ?? '').localeCompare(b.connected_at ?? ''))
  return active[0]?.id ?? null
}

/**
 * Changes when any card's balance number may have moved: a sync or backfill
 * on any account (its cursor, and every request that ended, also one that
 * failed after its balance account was made), or a change on any card.
 * Further accounts take free numbers in turn, so one account's first sync can
 * take the number another card planned.
 */
function balanceRefreshKey(connections: readonly ConnectionInfo[], changes: number): string {
  return `${changes}:${connections.map((c) => c.last_balance_txn_synced_at ?? '').join(',')}`
}

/** Error codes the Connect callback appends as ?stripe_error, the rest are generic. */
const GENERIC_CONNECT_ERRORS = ['invalid_state', 'missing_parameters', 'connection_failed', 'activation_failed']

/**
 * Stripe on the shared feed panel; connecting is Stripe Connect OAuth. A
 * company may connect several Stripe accounts, each with a balance account
 * of its own.
 */
export default function StripeSettingsPanel() {
  const t = useTranslations('settings_payments')
  const locale = useLocale() as ErrorLocale
  // Anslut Stripe says what connecting means first; Stripe opens from the dialog.
  const connectDialog = useConnectDialog()
  // Bumped after a balance-account change on any card and after every sync or
  // backfill request (balanceRefreshKey).
  const [balanceChanges, setBalanceChanges] = useState(0)

  return (
    <FeedConnectorPanel<ConnectionInfo, StripeSyncPayload>
      extensionId="stripe"
      namespace="settings_payments"
      icon={CreditCardIcon}
      request={stripeRequest}
      syncTimeoutMs={STRIPE_SYNC_TIMEOUT_MS}
      maxBackfillYears={MAX_BACKFILL_YEARS}
      summarize={syncSummary}
      onSyncSettled={() => setBalanceChanges((n) => n + 1)}
      multiple
      identity={(c) => ({
        name: c.display_name || c.stripe_account_id || t('unnamed_account'),
        detail: null,
      })}
      lastSyncedAt={(c) => c.last_balance_txn_synced_at}
      connectErrorMessage={(code) =>
        code === 'account_already_connected'
          ? t('error_account_already_connected')
          : code === 'access_denied'
            ? t('error_access_denied')
            : GENERIC_CONNECT_ERRORS.includes(code)
              ? t('error_generic')
              : code
      }
      // Non-SEK balance transactions get their own sentence on any counted
      // outcome: where they are, or that some could not come in.
      syncNote={(outcome) => {
        if (!('values' in outcome)) return null
        const notes = [
          outcome.values.foreignCurrency > 0
            ? t('sync_foreign_currency', { count: outcome.values.foreignCurrency })
            : null,
          outcome.values.foreignCurrencyLeftOut > 0
            ? t('sync_foreign_currency_left_out', { count: outcome.values.foreignCurrencyLeftOut })
            : null,
        ].filter((note): note is string => note !== null)
        return notes.length > 0 ? notes.join(' ') : null
      }}
      renderBadges={(c) =>
        !c.livemode && c.status === 'active' ? <Badge variant="warning">{t('test_mode')}</Badge> : null
      }
      // Connecting does not turn invoice links on (that is the opt-in under
      // Settings > Invoicing): show the switch where the merchant expects it,
      // on the card of the account that makes the links. Each account's
      // balance account is chosen on its card, before the first sync if need be.
      renderExtras={(c, { connections }) =>
        c.status === 'active' ? (
          <>
            <StripeBalanceAccountRow
              connectionId={c.id}
              refreshKey={balanceRefreshKey(connections, balanceChanges)}
              onChanged={() => setBalanceChanges((n) => n + 1)}
            />
            {linksConnectionId(connections) === c.id && <InvoicePaymentLinksRow />}
          </>
        ) : null
      }
      renderConnect={({ hasActive, failureCopy }) => {
        /** Asks the route for Stripe's consent URL and leaves for it; a refusal is said in the dialog's footer. */
        async function handleConnect(): Promise<ConnectStep> {
          // The route ignores the request body, so none is sent.
          const result = await stripeRequest<{ url?: string }>({
            url: '/api/extensions/ext/stripe/connect',
            locale,
          })
          if (!result.ok || !result.data?.url) {
            // A 2xx with no url is a route bug: nothing more specific is known.
            return { text: result.ok ? t('error_generic') : failureDescription(result, failureCopy) }
          }
          window.location.href = result.data.url
          return 'leaving'
        }
        return (
          <div>
            <Button onClick={connectDialog.ask}>
              <LinkIcon className="h-4 w-4" />
              {hasActive ? t('add_account') : t('connect')}
            </Button>
            <ConnectDialogSlot dialog={connectDialog} service="stripe" onContinue={handleConnect} />
          </div>
        )
      }}
    />
  )
}
