'use client'

import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RowFailure } from '@/components/ui/row-failure'
import { LoadError } from '@/components/ui/empty-state'
import { useToast } from '@/components/ui/use-toast'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { SettingsLoadingSkeleton } from '@/components/settings/SettingsLoadingSkeleton'
import {
  KallorBackLink,
  SettingsGroup,
  SettingsInput,
  SettingsRow,
  SettingsRowEnd,
  SettingsRowNote,
  SettingsSectionHeader,
  SettingsSelect,
} from '@/components/settings/SettingsRows'
import AccountCombobox from '@/components/bookkeeping/AccountCombobox'
import { ConnectPaymentFeedDialog } from '@/components/payment-feeds/ConnectPaymentFeedDialog'
import { PaymentProviderMark } from '@/components/payment-feeds/PaymentProviderMark'
import { LogoTile } from '@/components/settings/ConnectionLogo'
import { paymentFeedHealthAsksForAction, usePaymentFeedFetchToast, usePaymentFeedHealthText } from '@/components/payment-feeds/reason-text'
import type {
  PaymentFeedAccountJson,
  PaymentFeedConnectionJson,
  PaymentFeedFetchResultJson,
  PaymentFeedProviderJson,
  PaymentFeedSettingsJson,
} from '@/components/payment-feeds/types'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { DEFAULT_PAYMENT_ACCOUNT } from '@/lib/webshop-orders/booking-lines'
import { cashAccountsOfOtherBalances, feedCashAccountRefusal } from '@/lib/webshop-orders/payment-feeds/cash-account-choice'
import { isPayoutsAccount } from '@/lib/webshop-orders/payment-feeds/payouts-account'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { useCanWrite } from '@/lib/hooks/use-can-write'
import { useBasCatalog } from '@/lib/hooks/use-bas-catalog'
import { useAccounts, useCashAccounts } from '@/lib/reference-data/hooks'
import { formatDate } from '@/lib/utils'
import { DraftSaveBar } from '@/components/settings/SettingsFormWrapper'
import { paymentFeedLabel } from '@/lib/webshop-orders/payment-feeds/provider-label'

const API = '/api/webshop-orders/payment-feeds'

/**
 * Kopplingar -> Betaltjänster: connect a payment provider through Accounted
 * Connect with the credentials the company created at the provider, see
 * whether its transactions and payouts arrive, and choose, per balance the
 * provider keeps, which of the company's accounts its rows land on and from
 * which day.
 */
export function PaymentFeedsSettingsContent() {
  const t = useTranslations('payment_feeds')
  const tNav = useTranslations('settings_nav')
  const tIntro = useTranslations('settings_intro')
  const errorLocale = useLocale() as ErrorLocale
  const { canWrite } = useCanWrite()
  const { toast } = useToast()
  const { dialogProps, confirm } = useDestructiveConfirm()
  const [connections, setConnections] = useState<PaymentFeedConnectionJson[] | null>(null)
  const [available, setAvailable] = useState(true)
  /** The connections could not be read: not the same as an installation without Accounted Connect. */
  const [connectionsFailed, setConnectionsFailed] = useState(false)
  const [providers, setProviders] = useState<PaymentFeedProviderJson[] | null>(null)
  const [providersError, setProvidersError] = useState<string | null>(null)
  const [connectingTo, setConnectingTo] = useState<PaymentFeedProviderJson | null>(null)
  // Koppla igen asks for the same keys again: it needs no picture of what connecting means.
  const [reconnecting, setReconnecting] = useState(false)

  const load = useCallback(async () => {
    let connectionsRead = false
    try {
      const res = await fetch(`${API}/connections`)
      const json = (await res.json()) as { data?: { connections: PaymentFeedConnectionJson[]; available: boolean } }
      // Only an answer says whether the capability is available here; a failed read offers Retry.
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
      const providersRes = await fetch(`${API}/providers`)
      const providersJson = await providersRes.json()
      if (!providersRes.ok) {
        setProviders(null)
        setProvidersError(getErrorMessage(providersJson, { statusCode: providersRes.status, locale: errorLocale }))
        return
      }
      setProvidersError(null)
      setProviders((providersJson.data?.providers ?? []) as PaymentFeedProviderJson[])
    } catch {
      setConnections((current) => current ?? [])
      if (!connectionsRead) setConnectionsFailed(true)
      else setProvidersError(t('providers_failed'))
    }
  }, [errorLocale, t])

  useEffect(() => {
    // eslint-disable-next-line react-hooks/set-state-in-effect -- the page's first read: load() sets state only after its requests answer
    void load()
  }, [load])

  const live = (connections ?? []).filter((c) => c.status !== 'disconnected')
  const ended = (connections ?? []).filter((c) => c.status === 'disconnected')
  const offered = providers ?? []

  /** Ends the connection; says so where it fails, and throws so the confirm dialog stays open. */
  /** Ends the connection; answers why it failed (the confirm says it in its footer), null when it went through. */
  async function requestDisconnect(connection: PaymentFeedConnectionJson): Promise<string | null> {
    let description: string | undefined
    try {
      const res = await fetch(`${API}/connections/${connection.id}/disconnect`, { method: 'POST' })
      const json = (await res.json()) as { error?: unknown; warnings?: Array<{ message_sv?: string; message_en?: string }> }
      if (res.ok && !json.error) {
        // What the end leaves for the person to do, such as invoices the provider still holds.
        for (const warning of json.warnings ?? []) {
          const message = errorLocale === 'en' ? warning.message_en : warning.message_sv
          if (message) toast({ title: message })
        }
        void load()
        return null
      }
      description = getErrorMessage(json, { statusCode: res.status, locale: errorLocale })
    } catch {
      // A request that never answers, or answers unreadably: reported below like a refusal, without a reason.
    }
    return description ? `${t('disconnect_failed')}: ${description}` : t('disconnect_failed')
  }

  const disconnect = (connection: PaymentFeedConnectionJson) =>
    confirm(
      {
        title: t('disconnect_title', { provider: paymentFeedLabel(connection.provider_name) }),
        description: t('disconnect_description'),
        confirmLabel: t('disconnect_confirm'),
      },
      () => requestDisconnect(connection),
    )

  return (
    <div>
      <KallorBackLink />
      <SettingsSectionHeader title={tNav('payment_feeds')} intro={tIntro('payment_feeds')} />

      {connections === null ? (
        <SettingsLoadingSkeleton groups={[2]} />
      ) : connectionsFailed ? (
        <LoadError title={t('load_failed')} onRetry={() => void load()} />
      ) : !available ? (
        <SettingsGroup>
          <SettingsRow label={t('unavailable_label')}>
            <SettingsRowNote>{t('unavailable')}</SettingsRowNote>
          </SettingsRow>
        </SettingsGroup>
      ) : (
        <>
          {live.map((connection) => {
            // Connecting the same merchant again is the reconnect: the provider's own form, when Connect still lists it.
            const provider = offered.find((p) => p.ref === connection.provider) ?? null
            return (
              <ConnectionSettings
                key={connection.id}
                connection={connection}
                otherConnections={live.filter((other) => other.id !== connection.id)}
                canWrite={canWrite}
                onReconnect={
                  provider
                    ? () => {
                        setReconnecting(true)
                        setConnectingTo(provider)
                      }
                    : null
                }
                onDisconnect={() => void disconnect(connection)}
                onChanged={() => void load()}
              />
            )
          })}

          {offered.length > 0 || live.length === 0 ? (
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
              ) : offered.length === 0 ? (
                <SettingsRow label={t('providers_label')}>
                  <SettingsRowNote>{t('no_providers')}</SettingsRowNote>
                </SettingsRow>
              ) : (
                offered.map((provider) => (
                  <SettingsRow key={provider.ref} label={<MarkedLabel provider={provider.displayName}>{paymentFeedLabel(provider.displayName)}</MarkedLabel>} help={provider.setupNoteSv ?? undefined}>
                    <SettingsRowEnd>
                      <Button
                        variant="outline"
                        disabled={!canWrite}
                        onClick={() => {
                          setReconnecting(false)
                          setConnectingTo(provider)
                        }}
                      >
                        {t('connect_button')}
                      </Button>
                    </SettingsRowEnd>
                  </SettingsRow>
                ))
              )}
            </SettingsGroup>
          ) : null}

          {ended.length > 0 ? (
            <SettingsGroup label={t('group_ended')}>
              {ended.map((connection) => (
                <SettingsRow key={connection.id} label={connectionLabel(connection)}>
                  <SettingsRowNote>{connection.ended_at ? t('ended_on', { date: formatDate(connection.ended_at) }) : t('ended')}</SettingsRowNote>
                </SettingsRow>
              ))}
            </SettingsGroup>
          ) : null}
        </>
      )}

      <ConnectPaymentFeedDialog
        provider={connectingTo}
        explained={!reconnecting}
        onOpenChange={(open) => {
          if (!open) setConnectingTo(null)
        }}
        onConnected={(reconnected) => {
          toast(reconnected ? { title: t('reconnected_toast') } : { title: t('connected_toast'), description: t('connected_toast_description') })
          void load()
        }}
      />
      <DestructiveConfirmDialog {...dialogProps} />
    </div>
  )
}

function connectionLabel(connection: PaymentFeedConnectionJson): string {
  return `${paymentFeedLabel(connection.provider_name)} (${connection.merchant_name ?? connection.merchant_ref})`
}

/** A row's label behind the provider's mark, as the rows on Kopplingar start. */
function MarkedLabel({ provider, children }: { provider: string; children: React.ReactNode }) {
  return (
    <span className="flex items-center gap-3">
      <LogoTile>
        <PaymentProviderMark name={provider} />
      </LogoTile>
      <span className="min-w-0">{children}</span>
    </span>
  )
}

/** The form over a refreshed connection: what the person changed stays, everything else follows what is stored now. */
function rebaseDraft(draft: PaymentFeedSettingsJson, before: PaymentFeedSettingsJson, now: PaymentFeedSettingsJson): PaymentFeedSettingsJson {
  return {
    accounts: now.accounts.map((stored) => {
      const mine = draft.accounts.find((entry) => entry.ref === stored.ref)
      const was = before.accounts.find((entry) => entry.ref === stored.ref)
      return {
        ref: stored.ref,
        cash_account_id: mine && mine.cash_account_id !== was?.cash_account_id ? mine.cash_account_id : stored.cash_account_id,
        sync_from: mine && mine.sync_from !== was?.sync_from ? mine.sync_from : stored.sync_from,
      }
    }),
    payouts_from: draft.payouts_from !== before.payouts_from ? draft.payouts_from : now.payouts_from,
    payouts_account: draft.payouts_account !== before.payouts_account ? draft.payouts_account : now.payouts_account,
  }
}

function ConnectionSettings({
  connection,
  otherConnections,
  canWrite,
  onReconnect,
  onDisconnect,
  onChanged,
}: {
  connection: PaymentFeedConnectionJson
  /** The company's other live connections: an account one of their balances lands on is taken. */
  otherConnections: PaymentFeedConnectionJson[]
  canWrite: boolean
  /** Null when Accounted Connect no longer lists the provider. */
  onReconnect: (() => void) | null
  onDisconnect: () => void
  onChanged: () => void
}) {
  const t = useTranslations('payment_feeds')
  const healthText = usePaymentFeedHealthText()
  const fetchToast = usePaymentFeedFetchToast()
  const errorLocale = useLocale() as ErrorLocale
  const { toast } = useToast()
  // Every account, the switched-off ones too: a choice made earlier is named even when it can no longer be made.
  const { cashAccounts } = useCashAccounts()
  const { accounts } = useAccounts()
  const { catalog } = useBasCatalog()
  // Only accounts payouts can clear: the save refuses the rest.
  const payoutsAccounts = useMemo(() => accounts.filter((a) => isPayoutsAccount(a.account_number)), [accounts])
  const payoutsCatalog = useMemo(() => catalog.filter((a) => isPayoutsAccount(a.account_number)), [catalog])
  // Kustom's settlement report brings the orders too: their store's settings say where they book, and the payouts follow.
  const mapsOrdersPerStore = connection.provider === 'kustom'
  const [draft, setDraft] = useState<PaymentFeedSettingsJson>(connection.resolved_settings)
  const payoutsAccount = draft.payouts_account ?? DEFAULT_PAYMENT_ACCOUNT
  const [saving, setSaving] = useState(false)
  // A failed save says so in the save bar, where Spara was pressed (never a toast).
  const [saveFailure, setSaveFailure] = useState<string | null>(null)
  const [fetching, setFetching] = useState(false)
  // A fetch that failed says so under the connection's row (RowFailure), never in a toast.
  const [fetchFailure, setFetchFailure] = useState<string | null>(null)
  const today = todayIsoStockholm()

  // The saved settings the form started from. A refresh (Hämta nu, another
  // save) moves an untouched form along and keeps what the person is editing.
  const savedRef = useRef(connection.resolved_settings)
  useEffect(() => {
    const before = savedRef.current
    savedRef.current = connection.resolved_settings
    setDraft((current) => rebaseDraft(current, before, connection.resolved_settings))
  }, [connection.resolved_settings])

  const dirty = useMemo(() => JSON.stringify(draft) !== JSON.stringify(connection.resolved_settings), [draft, connection.resolved_settings])
  const waitsForReconnect = connection.status === 'reconnect_required'

  const state = waitsForReconnect
    ? t('health_state_action', { reason: t('health_reconnect') })
    : connection.health === 'action_required' || paymentFeedHealthAsksForAction(connection.health_code)
      ? t('health_state_action', { reason: healthText(connection.health_code) })
      : connection.health === 'degraded'
        ? t('health_state_degraded', { reason: healthText(connection.health_code) })
        : connection.last_success_at
          ? t('health_state_ok', { date: formatDate(connection.last_success_at) })
          : t('health_state_waiting')

  const setAccount = (ref: string, change: Partial<PaymentFeedSettingsJson['accounts'][number]>) =>
    setDraft((current) => ({ ...current, accounts: current.accounts.map((entry) => (entry.ref === ref ? { ...entry, ...change } : entry)) }))

  async function fetchNow() {
    setFetchFailure(null)
    setFetching(true)
    try {
      const res = await fetch(`${API}/fetch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ connection_id: connection.id }),
      })
      const json = await res.json()
      if (!res.ok || json.error) {
        setFetchFailure(`${t('fetch_failed')}: ${getErrorMessage(json, { statusCode: res.status, locale: errorLocale })}`)
        return
      }
      fetchToast((json.data?.results ?? []) as PaymentFeedFetchResultJson[])
      onChanged()
    } catch {
      setFetchFailure(t('fetch_failed'))
    } finally {
      setFetching(false)
    }
  }

  async function save() {
    // Only what this person changed: a parallel save of another balance stands.
    const saved = connection.resolved_settings
    const accounts = draft.accounts.filter((entry) => {
      const before = saved.accounts.find((a) => a.ref === entry.ref)
      return !before || before.cash_account_id !== entry.cash_account_id || before.sync_from !== entry.sync_from
    })
    const settings = {
      ...(accounts.length > 0 ? { accounts } : {}),
      ...(draft.payouts_from !== saved.payouts_from ? { payouts_from: draft.payouts_from } : {}),
      ...(draft.payouts_account !== saved.payouts_account ? { payouts_account: draft.payouts_account } : {}),
    }
    setSaveFailure(null)
    setSaving(true)
    try {
      const res = await fetch(`${API}/connections/${connection.id}/settings`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ settings }),
      })
      const json = await res.json()
      if (!res.ok || json.error) {
        setSaveFailure(`${t('save_failed')}: ${getErrorMessage(json, { statusCode: res.status, locale: errorLocale })}`)
        return
      }
      toast({ title: t('saved_toast') })
      if (json.data?.settings) setDraft(json.data.settings as PaymentFeedSettingsJson)
      onChanged()
    } catch {
      setSaveFailure(t('save_failed'))
    } finally {
      setSaving(false)
    }
  }

  const accountName = (account: PaymentFeedAccountJson) => account.name ?? account.ref
  const readsTransactions = connection.feeds.includes('transactions') && connection.accounts.length > 0

  return (
    <>
      <SettingsGroup label={t('group_connection')}>
        <SettingsRow label={<MarkedLabel provider={connection.provider_name}>{connectionLabel(connection)}</MarkedLabel>}>
          <SettingsRowNote className={connection.health === 'ok' && !waitsForReconnect ? undefined : 'text-attn'}>{state}</SettingsRowNote>
          <SettingsRowEnd>
            {waitsForReconnect ? (
              onReconnect ? (
                <Button variant="outline" disabled={!canWrite} onClick={onReconnect}>
                  {t('reconnect_button')}
                </Button>
              ) : null
            ) : (
              <Button variant="ghost" disabled={!canWrite} loading={fetching} onClick={() => void fetchNow()}>
                {t('fetch_now')}
              </Button>
            )}
            <Button variant="outline" disabled={!canWrite} onClick={onDisconnect}>
              {t('disconnect_button')}
            </Button>
          </SettingsRowEnd>
          <RowFailure className="basis-full">{fetchFailure}</RowFailure>
        </SettingsRow>
      </SettingsGroup>

      {readsTransactions ? (
        <SettingsGroup label={t('group_accounts')} help={t('group_accounts_help')}>
          {connection.accounts.map((account) => {
            const entry = draft.accounts.find((a) => a.ref === account.ref)
            // Only what the settings write accepts (cash-account-choice.ts): an
            // account in use, of the balance's currency, that holds no other
            // feed and that no other balance, here or on another connection,
            // lands on.
            const taken = cashAccountsOfOtherBalances(
              otherConnections.map((other) => other.resolved_settings),
              { accounts: draft.accounts, ref: account.ref },
            )
            // The reference list reads every column of a cash account, the provider mark included.
            const options = cashAccounts.filter((cash) => feedCashAccountRefusal(cash, account.currency) === null && !taken.has(cash.id))
            const labelOf = (cash: { ledger_account: string; name: string | null }) => (cash.name ? `${cash.ledger_account} ${cash.name}` : cash.ledger_account)
            // The account chosen for the balance can no longer take its rows
            // (a bank connection feeds it now, it was switched off, it is
            // gone): the run reads nothing onto it. Shown as the choice it is,
            // with what to do, instead of an empty picker over a stored choice.
            const chosenId = entry?.cash_account_id ?? null
            const unusable = chosenId !== null && !options.some((cash) => cash.id === chosenId)
            const chosen = unusable ? cashAccounts.find((cash) => cash.id === chosenId) : undefined
            const selectId = `payment-feed-account-${connection.id}-${account.ref}`
            const dateId = `payment-feed-from-${connection.id}-${account.ref}`
            return (
              <div key={account.ref}>
                <SettingsRow
                  label={t('account_label', { name: accountName(account), currency: account.currency })}
                  htmlFor={selectId}
                  align="baseline"
                  borderless={!!entry?.cash_account_id}
                >
                  <SettingsSelect
                    id={selectId}
                    value={entry?.cash_account_id ?? ''}
                    disabled={!canWrite || saving}
                    onChange={(e) => setAccount(account.ref, { cash_account_id: e.target.value === '' ? null : e.target.value })}
                  >
                    <option value="">{t('account_none')}</option>
                    {unusable && chosenId !== null ? (
                      <option value={chosenId} disabled>
                        {chosen ? labelOf(chosen) : t('account_unusable_option')}
                      </option>
                    ) : null}
                    {options.map((cash) => (
                      <option key={cash.id} value={cash.id}>
                        {labelOf(cash)}
                      </option>
                    ))}
                  </SettingsSelect>
                  {unusable ? (
                    <SettingsRowNote className="text-attn">{t('account_unusable')}</SettingsRowNote>
                  ) : options.length === 0 ? (
                    <SettingsRowNote>{t('account_no_match', { currency: account.currency })}</SettingsRowNote>
                  ) : null}
                </SettingsRow>
                {entry?.cash_account_id ? (
                  <SettingsRow label={t('sync_from_label', { name: accountName(account) })} htmlFor={dateId} help={t('first_day_help')} align="baseline">
                    <SettingsInput
                      id={dateId}
                      type="date"
                      max={today}
                      value={entry.sync_from ?? ''}
                      disabled={!canWrite || saving}
                      onChange={(e) => setAccount(account.ref, { sync_from: e.target.value === '' ? null : e.target.value })}
                    />
                  </SettingsRow>
                ) : null}
              </div>
            )
          })}
        </SettingsGroup>
      ) : null}

      {connection.feeds.includes('payouts') ? (
        <SettingsGroup label={t('group_payouts')} help={t('group_payouts_help')}>
          <SettingsRow label={t('payouts_from_label')} htmlFor={`payment-feed-payouts-${connection.id}`} help={t('first_day_help')} align="baseline">
            <SettingsInput
              id={`payment-feed-payouts-${connection.id}`}
              type="date"
              max={today}
              value={draft.payouts_from ?? ''}
              disabled={!canWrite || saving}
              onChange={(e) => setDraft((current) => ({ ...current, payouts_from: e.target.value === '' ? null : e.target.value }))}
            />
          </SettingsRow>
          {mapsOrdersPerStore ? null : (
            <SettingsRow
              label={t('payouts_account_label')}
              htmlFor={`payment-feed-payouts-account-${connection.id}`}
              help={t('payouts_account_help', { provider: paymentFeedLabel(connection.provider_name) })}
              align="baseline"
            >
              <AccountCombobox
                flat
                id={`payment-feed-payouts-account-${connection.id}`}
                value={payoutsAccount}
                selectedName={[...payoutsAccounts, ...payoutsCatalog].find((a) => a.account_number === payoutsAccount)?.account_name}
                accounts={payoutsAccounts}
                catalog={payoutsCatalog}
                disabled={!canWrite || saving}
                onChange={(v) => setDraft((current) => ({ ...current, payouts_account: v === DEFAULT_PAYMENT_ACCOUNT ? null : v }))}
              />
            </SettingsRow>
          )}
        </SettingsGroup>
      ) : null}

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
