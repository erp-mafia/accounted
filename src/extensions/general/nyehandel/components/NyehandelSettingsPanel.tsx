'use client'

import { useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { KeyIcon, ShoppingCartIcon } from '@/components/icons'
import { FeedConnectorPanel, type FeedConnectArgs } from '@/components/extensions/shared/FeedConnectorPanel'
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

/** What the store's owner copies from the API integration in Nyehandel. */
function ConnectForm({ reload, hasActive, failureCopy }: FeedConnectArgs) {
  const t = useTranslations('nyehandel')
  const tf = useTranslations('feed_connector')
  const locale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const [values, setValues] = useState(EMPTY)
  const [connecting, setConnecting] = useState(false)
  const complete = FIELDS.every(({ name }) => values[name].trim() !== '')

  async function handleConnect() {
    if (connecting) return
    setConnecting(true)
    try {
      const result = await nyehandelRequest({
        url: '/api/extensions/ext/nyehandel/connect',
        body: values,
        locale,
        timeoutMs: NYEHANDEL_CONNECT_TIMEOUT_MS,
      })
      if (!result.ok) {
        const description = failureDescription(result, failureCopy)
        toast({ title: tf('connect_failed_title'), description, variant: 'destructive' })
        return
      }
      toast({ title: t('connected_toast_title'), description: t('connected_toast_description') })
      setValues(EMPTY)
      await reload()
    } finally {
      setConnecting(false)
    }
  }

  return (
    <div className="max-w-prose space-y-4">
      {hasActive && <p className="text-sm font-medium">{t('add_store')}</p>}
      <div className="space-y-2 text-sm text-muted-foreground">
        <p>{t('connect_hint')}</p>
        <p>{t('connect_hint_rights')}</p>
        <p>{t('connect_hint_secret')}</p>
      </div>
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
      <Button onClick={handleConnect} disabled={!complete} loading={connecting}>
        {!connecting && <KeyIcon className="h-4 w-4" />}
        {connecting ? tf('connecting') : t('connect')}
      </Button>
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
