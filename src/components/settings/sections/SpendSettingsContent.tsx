'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useRouter, useSearchParams } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton } from '@/components/ui/skeleton'
import { useToast } from '@/components/ui/use-toast'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import AccountCombobox from '@/components/bookkeeping/AccountCombobox'
import {
  KallorBackLink,
  SettingsGroup,
  SettingsRow,
  SettingsRowEnd,
  SettingsRowNote,
  SettingsSectionHeader,
} from '@/components/settings/SettingsRows'
import { useSpendFetchToast, useSpendHealthText, type SpendFetchResultJson } from '@/components/spend/reason-text'
import type { SpendConnectionJson, SpendProviderJson, SpendSettingsJson } from '@/components/spend/types'
import { isCashLedger } from '@/lib/bookkeeping/bank-leg'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { isAccountNumber } from '@/lib/invariants'
import { useBasCatalog } from '@/lib/hooks/use-bas-catalog'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { useAccounts } from '@/lib/reference-data/hooks'
import { formatDate } from '@/lib/utils'
import { ConnectDialogSlot, useConnectDialog, type ConnectStep } from '@/components/connect/use-connect-dialog'
import { DraftSaveBar } from '@/components/settings/SettingsFormWrapper'

/** A code from the return route's ?spend_error=, never free text from the URL. */
const RETURN_ERROR_CODE = /^[A-Z][A-Z0-9_]{2,63}$/

/**
 * Kopplingar -> Kortköp: connect a company card or spend platform (Pleo
 * first) through Accounted Connect, see whether its expenses arrive, and
 * choose the accounts they book against. The provider's consent page sends
 * the browser back through /api/spend/connections/return, which lands here
 * with ?spend_connected=1 or ?spend_error=CODE.
 */
export function SpendSettingsContent() {
  const t = useTranslations('spend')
  const tNav = useTranslations('settings_nav')
  const tIntro = useTranslations('settings_intro')
  const errorLocale = useLocale() as ErrorLocale
  const searchParams = useSearchParams()
  const router = useRouter()
  const { canWrite } = useCanWrite()
  const { toast } = useToast()
  const { dialogProps, confirm } = useDestructiveConfirm()
  const [connections, setConnections] = useState<SpendConnectionJson[] | null>(null)
  const [available, setAvailable] = useState(true)
  /** The connections could not be read: not the same as an installation without Kortköp. */
  const [connectionsFailed, setConnectionsFailed] = useState(false)
  const [providers, setProviders] = useState<SpendProviderJson[] | null>(null)
  const [providersError, setProvidersError] = useState<string | null>(null)
  // The provider a connect press asked about, and how: at the provider's own page or with a key typed in the dialog.
  const [asked, setAsked] = useState<{ provider: SpendProviderJson; mode: 'service' | 'key' } | null>(null)
  const [apiKey, setApiKey] = useState('')
  const connectDialog = useConnectDialog()

  const load = useCallback(async () => {
    let connectionsRead = false
    try {
      const res = await fetch('/api/spend/connections')
      const json = (await res.json()) as { data?: { connections: SpendConnectionJson[]; available: boolean } }
      // Only an answer says whether Kortköp is available here; a failed read offers Retry.
      if (!res.ok || !json.data) {
        setConnectionsFailed(true)
        setConnections((current) => current ?? [])
        return
      }
      connectionsRead = true
      setConnectionsFailed(false)
      setConnections(json.data.connections)
      setAvailable(json.data.available)
      if (!json.data.available) return
      const providersRes = await fetch('/api/spend/providers')
      const providersJson = await providersRes.json()
      if (!providersRes.ok) {
        setProviders(null)
        setProvidersError(getErrorMessage(providersJson, { statusCode: providersRes.status, locale: errorLocale }))
        return
      }
      setProvidersError(null)
      setProviders((providersJson.data?.providers ?? []) as SpendProviderJson[])
    } catch {
      setConnections((current) => current ?? [])
      if (!connectionsRead) setConnectionsFailed(true)
      else setProvidersError(t('providers_failed'))
    }
  }, [errorLocale, t])

  useEffect(() => {
    void load()
  }, [load])

  // Back from the provider's consent page.
  useEffect(() => {
    const connected = searchParams.get('spend_connected')
    const error = searchParams.get('spend_error')
    if (connected === '1') {
      toast({ title: t('connected_toast'), description: t('connected_toast_description') })
      router.replace('/settings/spend')
    } else if (error) {
      const code = RETURN_ERROR_CODE.test(error) ? error : 'SPEND_CONNECT_FAILED'
      toast({ title: t('connect_failed'), description: getErrorMessage({ error: { code } }, { locale: errorLocale }), variant: 'destructive' })
      router.replace('/settings/spend')
    }
  }, [searchParams, router, toast, t, errorLocale])

  const active = (connections ?? []).filter((c) => c.status === 'active')
  const ended = (connections ?? []).filter((c) => c.status === 'disconnected')
  const connectable = (providers ?? []).filter((p) => !active.some((c) => c.provider === p.ref))

  /** The provider's consent page; the return route brings the browser back here. A refusal is said in the dialog's footer. */
  async function connect(provider: SpendProviderJson): Promise<ConnectStep> {
    const res = await fetch('/api/spend/connections', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: provider.ref }),
    })
    const json = await res.json().catch(() => null)
    const authorizeUrl = json?.data?.authorize_url as string | undefined
    if (!res.ok || !json || json.error || !authorizeUrl) return { text: getErrorMessage(json, { statusCode: res.status, locale: errorLocale }) }
    window.location.assign(authorizeUrl)
    return 'leaving'
  }

  async function connectWithKey(provider: SpendProviderJson): Promise<ConnectStep> {
    const res = await fetch('/api/spend/connections/key', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ provider: provider.ref, api_key: apiKey.trim() }),
    })
    const json = await res.json().catch(() => null)
    if (!res.ok || !json || json.error) return { text: getErrorMessage(json, { statusCode: res.status, locale: errorLocale }) }
    setApiKey('')
    toast({ title: t('connected_toast'), description: t('connected_toast_description') })
    void load()
    return 'done'
  }

  function ask(provider: SpendProviderJson, mode: 'service' | 'key') {
    // A key belongs to one provider: switching starts empty.
    if (asked?.provider.ref !== provider.ref || asked.mode !== mode) setApiKey('')
    setAsked({ provider, mode })
    connectDialog.ask()
  }

  async function disconnect(connection: SpendConnectionJson) {
    await confirm(
      {
        title: t('disconnect_title', { provider: connection.provider_name }),
        description: t('disconnect_description'),
        confirmLabel: t('disconnect_confirm'),
      },
      async () => {
        // A failure stays in the confirm, said in its footer: a request that never answers, or answers unreadably, too.
        let res: Response
        let json: { error?: unknown }
        try {
          res = await fetch(`/api/spend/connections/${connection.id}/disconnect`, { method: 'POST' })
          json = await res.json()
        } catch {
          // Not swallowed: the confirm stays open and says it in its footer.
          return t('disconnect_failed')
        }
        if (!res.ok || json.error) {
          return `${t('disconnect_failed')}: ${getErrorMessage(json, { statusCode: res.status, locale: errorLocale })}`
        }
        void load()
      },
    )
  }

  return (
    <div>
      <KallorBackLink />
      <SettingsSectionHeader title={tNav('spend')} intro={tIntro('spend')} />

      {connections === null ? (
        <div className="space-y-2 pt-8">
          <Skeleton className="h-12 w-full" />
          <Skeleton className="h-12 w-full" />
        </div>
      ) : connectionsFailed || !available ? (
        <SettingsGroup>
          <SettingsRow label={t('unavailable_label')}>
            <SettingsRowNote>{connectionsFailed ? t('load_failed') : t('unavailable')}</SettingsRowNote>
            {connectionsFailed ? (
              <SettingsRowEnd>
                <Button variant="outline" onClick={() => void load()}>
                  {t('retry')}
                </Button>
              </SettingsRowEnd>
            ) : null}
          </SettingsRow>
        </SettingsGroup>
      ) : (
        <>
          {active.map((connection) => (
            <ConnectionSettings
              key={connection.id}
              connection={connection}
              canWrite={canWrite}
              onDisconnect={() => void disconnect(connection)}
              onSaved={() => void load()}
            />
          ))}

          {connectable.length > 0 || active.length === 0 ? (
            <SettingsGroup label={t('group_available')} help={t('group_available_help')}>
              {providersError ? (
                <SettingsRow label={t('providers_label')}>
                  <SettingsRowNote>{providersError}</SettingsRowNote>
                  <SettingsRowEnd>
                    <Button variant="outline" onClick={() => void load()}>
                      {t('retry')}
                    </Button>
                  </SettingsRowEnd>
                </SettingsRow>
              ) : connectable.length === 0 ? (
                <SettingsRow label={t('providers_label')}>
                  <SettingsRowNote>{t('no_providers')}</SettingsRowNote>
                </SettingsRow>
              ) : (
                connectable.map((provider) => {
                  const oauth = provider.connectModes.includes('oauth')
                  const withKey = provider.connectModes.includes('api_key')
                  const busy = connectDialog.busy && asked?.provider.ref === provider.ref
                  return (
                    <SettingsRow key={provider.ref} label={provider.displayName} help={provider.setupNoteSv ?? undefined}>
                      <SettingsRowEnd>
                        {withKey ? (
                          <Button variant="ghost" disabled={!canWrite} onClick={() => ask(provider, 'key')}>
                            {t('connect_key_toggle')}
                          </Button>
                        ) : null}
                        {oauth ? (
                          <Button
                            variant="outline"
                            disabled={!canWrite || connectDialog.busy}
                            loading={busy && asked?.mode === 'service'}
                            onClick={() => ask(provider, 'service')}
                          >
                            {t('connect_button')}
                          </Button>
                        ) : null}
                      </SettingsRowEnd>
                    </SettingsRow>
                  )
                })
              )}
            </SettingsGroup>
          ) : null}

          {ended.length > 0 ? (
            <SettingsGroup label={t('group_ended')}>
              {ended.map((connection) => (
                <SettingsRow key={connection.id} label={connectionLabel(connection)}>
                  <SettingsRowNote>
                    {connection.ended_at ? t('ended_on', { date: formatDate(connection.ended_at) }) : t('ended')}
                  </SettingsRowNote>
                </SettingsRow>
              ))}
            </SettingsGroup>
          ) : null}
        </>
      )}

      <DestructiveConfirmDialog {...dialogProps} />
      {asked ? (
        <ConnectDialogSlot
          dialog={connectDialog}
          service="spend"
          name={asked.provider.displayName}
          mode={asked.mode}
          onContinue={() => (asked.mode === 'key' ? connectWithKey(asked.provider) : connect(asked.provider))}
          continueDisabled={asked.mode === 'key' && apiKey.trim().length < 8}
          hint={asked.mode === 'key' ? <p>{t('api_key_help')}</p> : null}
          fields={
            asked.mode === 'key' ? (
              <div className="space-y-2">
                <Label htmlFor={`spend-key-${asked.provider.ref}`}>{t('api_key_label')}</Label>
                <Input
                  id={`spend-key-${asked.provider.ref}`}
                  type="password"
                  autoComplete="off"
                  value={apiKey}
                  onChange={(e) => setApiKey(e.target.value)}
                  disabled={connectDialog.busy}
                />
              </div>
            ) : null
          }
        />
      ) : null}
    </div>
  )
}

function connectionLabel(connection: SpendConnectionJson): string {
  return connection.provider_company_name ? `${connection.provider_name} (${connection.provider_company_name})` : connection.provider_name
}

function ConnectionSettings({
  connection,
  canWrite,
  onDisconnect,
  onSaved,
}: {
  connection: SpendConnectionJson
  canWrite: boolean
  onDisconnect: () => void
  onSaved: () => void
}) {
  const t = useTranslations('spend')
  const healthText = useSpendHealthText()
  const errorLocale = useLocale() as ErrorLocale
  const { toast } = useToast()
  const fetchToast = useSpendFetchToast()
  const { accounts } = useAccounts()
  // Every BAS account, deactivated ones too: the accounts are settings, not a booking.
  const { catalog } = useBasCatalog({ includeDeactivated: true })
  const [draft, setDraft] = useState<SpendSettingsJson>(connection.resolved_settings)
  const [saving, setSaving] = useState(false)
  const [fetching, setFetching] = useState(false)
  // A failed fetch says so under the connection's row, a failed save in the save bar (never a toast).
  const [fetchFailure, setFetchFailure] = useState<string | null>(null)
  const [saveFailure, setSaveFailure] = useState<string | null>(null)

  // The saved settings the form started from. A refresh (Hämta nu, another
  // save) moves an untouched form along and keeps what the person is editing.
  const savedRef = useRef(connection.resolved_settings)
  useEffect(() => {
    const before = savedRef.current
    savedRef.current = connection.resolved_settings
    setDraft((current) => (JSON.stringify(current) === JSON.stringify(before) ? connection.resolved_settings : current))
  }, [connection.resolved_settings])

  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(connection.resolved_settings), [draft, connection.resolved_settings])

  const state =
    connection.health === 'action_required'
      ? t('health_state_action', { reason: healthText(connection.health_code) })
      : connection.health === 'degraded'
        ? t('health_state_degraded', { reason: healthText(connection.health_code) })
        : connection.last_success_at
          ? t('health_state_ok', { date: formatDate(connection.last_success_at) })
          : t('health_state_waiting')

  async function fetchNow() {
    setFetchFailure(null)
    setFetching(true)
    try {
      const res = await fetch('/api/spend/fetch', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ connection_id: connection.id }),
      })
      const json = await res.json()
      if (!res.ok || json.error) {
        setFetchFailure(`${t('fetch_failed')}: ${getErrorMessage(json, { statusCode: res.status, locale: errorLocale })}`)
        return
      }
      fetchToast((json.data?.results ?? []) as SpendFetchResultJson[])
      onSaved()
    } catch {
      setFetchFailure(t('fetch_failed'))
    } finally {
      setFetching(false)
    }
  }

  async function save() {
    const wallet = draft.wallet_account
    // The wallet is a 19xx cash ledger, the rule of isWalletAccount (lib/spend/settings.ts).
    setSaveFailure(null)
    if ((wallet !== null && !isCashLedger(wallet)) || !isAccountNumber(draft.out_of_pocket_account)) {
      setSaveFailure(`${t('save_failed')}: ${t('save_invalid_account')}`)
      return
    }
    // Only what this person changed: a parallel save of the other account stands.
    const changes: Partial<SpendSettingsJson> = {}
    if (draft.wallet_account !== connection.resolved_settings.wallet_account) changes.wallet_account = draft.wallet_account
    if (draft.out_of_pocket_account !== connection.resolved_settings.out_of_pocket_account) changes.out_of_pocket_account = draft.out_of_pocket_account
    setSaving(true)
    try {
      const res = await fetch(`/api/spend/connections/${connection.id}/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings: changes }),
      })
      const json = await res.json()
      if (!res.ok || json.error) {
        setSaveFailure(`${t('save_failed')}: ${getErrorMessage(json, { statusCode: res.status, locale: errorLocale })}`)
        return
      }
      toast({ title: t('saved_toast', { count: json.data?.reevaluated_items ?? 0 }) })
      // The form takes what was saved, another person's change to the other account included.
      if (json.data?.settings) setDraft(json.data.settings as SpendSettingsJson)
      onSaved()
    } catch {
      setSaveFailure(t('save_failed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <>
      <SettingsGroup label={t('group_connection')}>
        <SettingsRow label={connectionLabel(connection)}>
          <SettingsRowNote className={connection.health === 'ok' ? undefined : 'text-attn'}>{state}</SettingsRowNote>
          <SettingsRowEnd>
            <Button variant="ghost" disabled={!canWrite} loading={fetching} onClick={() => void fetchNow()}>
              {t('fetch_now')}
            </Button>
            <Button variant="outline" disabled={!canWrite} onClick={onDisconnect}>
              {t('disconnect_button')}
            </Button>
          </SettingsRowEnd>
          <RowFailure className="basis-full">{fetchFailure}</RowFailure>
        </SettingsRow>
      </SettingsGroup>

      <SettingsGroup label={t('group_accounts')} help={t('group_accounts_help')}>
        <SettingsRow label={t('wallet_account_label')} align="baseline" help={t('wallet_account_help')}>
          <AccountCombobox
            flat
            value={draft.wallet_account ?? ''}
            accounts={accounts}
            catalog={catalog}
            disabled={!canWrite || saving}
            onChange={(v) => setDraft((d) => ({ ...d, wallet_account: v.trim() === '' ? null : v.trim() }))}
          />
          {draft.wallet_account === null ? <SettingsRowNote>{t('wallet_account_none')}</SettingsRowNote> : null}
        </SettingsRow>
        <SettingsRow label={t('out_of_pocket_account_label')} align="baseline" help={t('out_of_pocket_account_help')}>
          <AccountCombobox
            flat
            value={draft.out_of_pocket_account}
            accounts={accounts}
            catalog={catalog}
            disabled={!canWrite || saving}
            onChange={(v) => setDraft((d) => ({ ...d, out_of_pocket_account: v.trim() }))}
          />
        </SettingsRow>
      </SettingsGroup>

      <DraftSaveBar
        dirty={dirty}
        saving={saving}
        canWrite={canWrite}
        failure={saveFailure}
        onSave={() => void save()}
        onDiscard={() => setDraft(connection.resolved_settings)}
        discardLabel={t('discard')}
      />
    </>
  )
}
