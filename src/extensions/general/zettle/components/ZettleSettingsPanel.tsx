'use client'

import { useLocale, useTranslations } from 'next-intl'
import { CreditCardIcon, LinkIcon } from '@/components/icons'
import { Button } from '@/components/ui/button'
import { failureDescription } from '@/lib/browser/action-failure'
import type { ErrorLocale } from '@/lib/errors/get-error-message'
import { PaymentMethodMappingForm } from '@/components/orders/PaymentMethodMappingForm'
import { FeedConnectorPanel } from '@/components/extensions/shared/FeedConnectorPanel'
import { ConnectDialogSlot, useConnectDialog, type ConnectStep } from '@/components/connect/use-connect-dialog'
import {
  zettleRequest,
  syncSummary,
  ZETTLE_CONNECT_TIMEOUT_MS,
  ZETTLE_SYNC_TIMEOUT_MS,
  type ZettleSyncPayload,
} from '../lib/settings-actions'
import { MAX_BACKFILL_YEARS } from '../types'
import type { ZettleStatusResponse } from '../types'

type ConnectionInfo = NonNullable<ZettleStatusResponse['connection']>

/** Zettle on the shared feed panel; connecting is an OAuth round trip to Zettle. */
export default function ZettleSettingsPanel() {
  const t = useTranslations('zettle')
  const locale = useLocale() as ErrorLocale
  // Anslut Zettle says what connecting means first; Zettle opens from the dialog.
  const connectDialog = useConnectDialog()

  return (
    <FeedConnectorPanel<ConnectionInfo, ZettleSyncPayload>
      extensionId="zettle"
      namespace="zettle"
      icon={CreditCardIcon}
      request={zettleRequest}
      syncTimeoutMs={ZETTLE_SYNC_TIMEOUT_MS}
      maxBackfillYears={MAX_BACKFILL_YEARS}
      summarize={syncSummary}
      identity={(c) => ({
        name: c.organization_name || c.organization_uuid || t('unnamed_store'),
        detail: c.organization_name ? c.organization_uuid : null,
      })}
      lastSyncedAt={(c) => c.last_order_synced_at}
      // The store scope is the organization UUID (client twin of
      // zettleStoreScope(), which is the identity).
      renderExtras={(c) =>
        c.status === 'active' && c.organization_uuid ? (
          <PaymentMethodMappingForm platform="zettle" storeScope={c.organization_uuid} />
        ) : null
      }
      renderConnect={({ failureCopy }) => {
        /** Asks the route for Zettle's consent URL and leaves for it; a refusal is said in the dialog's footer. */
        async function handleConnect(): Promise<ConnectStep> {
          const result = await zettleRequest<{ url?: string }>({
            url: '/api/extensions/ext/zettle/connect',
            locale,
            timeoutMs: ZETTLE_CONNECT_TIMEOUT_MS,
          })
          if (!result.ok || !result.data?.url) return { text: result.ok ? '' : failureDescription(result, failureCopy) }
          window.location.href = result.data.url
          return 'leaving'
        }
        return (
          <div>
            <Button onClick={connectDialog.ask}>
              <LinkIcon className="h-4 w-4" />
              {t('connect')}
            </Button>
            <ConnectDialogSlot dialog={connectDialog} service="zettle" onContinue={handleConnect} />
          </div>
        )
      }}
    />
  )
}
