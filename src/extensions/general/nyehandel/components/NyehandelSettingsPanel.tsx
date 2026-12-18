'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { KeyIcon, ShoppingCartIcon } from '@/components/icons'
import { FeedConnectorPanel, type FeedConnectArgs } from '@/components/extensions/shared/FeedConnectorPanel'
import { ConnectDialogSlot, useConnectDialog, type ConnectStep } from '@/components/connect/use-connect-dialog'
import { CountryAccountRulesForm } from '@/components/orders/CountryAccountRulesForm'
import { PaymentMethodMappingForm } from '@/components/orders/PaymentMethodMappingForm'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { useToast } from '@/components/ui/use-toast'
import { failureDescription } from '@/lib/browser/action-failure'
import type { ErrorLocale } from '@/lib/errors/get-error-message'
import type { FeedSyncPayload } from '@/lib/feed-sync/sync-outcome'
import {
  NYEHANDEL_CONNECT_TIMEOUT_MS,
  NYEHANDEL_SYNC_TIMEOUT_MS,
  nyehandelRequest,
  syncSummary,
  vatUnclearCount,
} from '../lib/settings-actions'
import { MAX_BACKFILL_YEARS, storeLabelOf, type NyehandelConnectionStatus } from '../types'

const EMPTY = { store_identifier: '', client_id: '', client_secret: '' }
/** The three fields, in the order Nyehandel shows them. */
const FIELDS = [
  { name: 'store_identifier', label: 'identifier_label', secret: false },
  { name: 'client_id', label: 'client_id_label', secret: false },
  { name: 'client_secret', label: 'client_secret_label', secret: true },
] as const

/**
 * Anslut butik: the connect dialog, with what the store's owner copies from
 * the API integration in Nyehandel under its lines.
 */
function ConnectForm({ reload, hasActive, failureCopy }: FeedConnectArgs) {
  const t = useTranslations('nyehandel')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const [values, setValues] = useState(EMPTY)
  const connectDialog = useConnectDialog()
  const connecting = connectDialog.busy
  const complete = FIELDS.every(({ name }) => values[name].trim() !== '')

  async function handleConnect(): Promise<ConnectStep> {
    const result = await nyehandelRequest({
      url: '/api/extensions/ext/nyehandel/connect',
      body: values,
      locale,
      timeoutMs: NYEHANDEL_CONNECT_TIMEOUT_MS,
    })
    if (!result.ok) return { text: failureDescription(result, failureCopy) }
    toast({ title: t('connected_toast_title'), description: t('connected_toast_description') })
    setValues(EMPTY)
    await reload()
    return 'done'
  }

  return (
    <div>
      <Button onClick={connectDialog.ask}>
        <KeyIcon className="h-4 w-4" />
        {hasActive ? t('add_store') : t('connect')}
      </Button>
      <ConnectDialogSlot
        dialog={connectDialog}
        service="nyehandel"
        onContinue={handleConnect}
        continueDisabled={!complete}
        hint={
          <>
            <p>{t('connect_hint')}</p>
            <p>{t('connect_hint_rights')}</p>
            <p>{t('connect_hint_secret')}</p>
          </>
        }
        fields={
          <div className="space-y-4">
            {FIELDS.map(({ name, label, secret }) => (
              <div key={name} className="space-y-2">
                <Label htmlFor={`nyehandel-${name}`}>{t(label)}</Label>
                <Input
                  id={`nyehandel-${name}`}
                  type={secret ? 'password' : 'text'}
                  autoComplete="off"
                  spellCheck={false}
                  value={values[name]}
                  onChange={(event) => setValues((prev) => ({ ...prev, [name]: event.target.value }))}
                  disabled={connecting}
                />
              </div>
            ))}
          </div>
        }
      />
    </div>
  )
}

/**
 * Nyehandel on the shared feed panel. A company may connect several stores,
 * each with an API integration of its own.
 */
export default function NyehandelSettingsPanel() {
  const t = useTranslations('nyehandel')
  return (
    <FeedConnectorPanel<NyehandelConnectionStatus, FeedSyncPayload>
      extensionId="nyehandel"
      namespace="nyehandel"
      icon={ShoppingCartIcon}
      request={nyehandelRequest}
      syncTimeoutMs={NYEHANDEL_SYNC_TIMEOUT_MS}
      maxBackfillYears={MAX_BACKFILL_YEARS}
      summarize={syncSummary}
      multiple
      identity={({ store_identifier: identifier }) => {
        const name = storeLabelOf(identifier)
        return { name, detail: name === identifier ? null : identifier }
      }}
      lastSyncedAt={(connection) => connection.last_order_synced_at}
      syncNote={(outcome) => {
        const count = vatUnclearCount(outcome)
        return count > 0 ? t('sync_vat_unclear', { count }) : null
      }}
      // The store scope is the identifier as stored.
      renderExtras={(connection) =>
        connection.status === 'active' ? (
          <>
            <PaymentMethodMappingForm platform="nyehandel" storeScope={connection.store_identifier} />
            <CountryAccountRulesForm platform="nyehandel" storeScope={connection.store_identifier} />
          </>
        ) : null
      }
      renderConnect={(args) => <ConnectForm {...args} />}
    />
  )
}
