'use client'

import { useEffect, useMemo, useRef, useState } from 'react'
import { useAccounts, useCashAccounts, useCompanySettings, useFiscalPeriods } from '@/lib/reference-data/hooks'
import Link from 'next/link'
import { useTranslations, useLocale } from 'next-intl'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogFailure,
  useDialogFailure,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Input } from '@/components/ui/input'
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { cardLedgerChoices } from '@/components/bank-feed/ledger-rows'
import { useMayMakeCards } from '@/components/bank-feed/use-may-make-cards'
import { useToast } from '@/components/ui/use-toast'
import { ChevronRightIcon } from '@/components/icons'
import { cn, formatCurrency, formatDate } from '@/lib/utils'
import { CURRENCY_LEDGER_DEFAULTS } from '@/lib/cash-accounts/ledger-slots'
import { createClient } from '@/lib/supabase/client'
import { useCompany } from '@/contexts/CompanyContext'
import {
  getPreviousFiscalYearStart,
  daysBetween,
} from '@/lib/company/fiscal-year'
import {
  resolveBookedCoverage,
  resolveFiscalYearStart,
  resolveGapFillStart,
} from '../lib/date-suggestions'
import { describeClaimedElsewhere, describeMirrorCards, partitionAccounts } from '../lib/claimed-accounts'
import { withCardLedgers } from '../lib/picker-card-ledgers'
import { isMirrorCardAccount } from '@/lib/bank-sync/mirror-card-account'
import { useBankLedgerSuggestions } from '@/lib/hooks/use-bank-ledger-suggestions'
import { forgetLedgerSuggestions, relinkBankTransactions } from '@/lib/cash-accounts/ledger-suggestion-client'
import { ledgerSuggestionPickerReason, pickerPreselection, pickerSuggestions } from '@/lib/cash-accounts/ledger-suggestion-view'
import type { StoredAccount } from '../types'
import {
  BankSyncProgressDialog,
  type SyncProgressState,
} from './BankSyncProgressDialog'
import { todayIsoStockholm } from '@/lib/dates/iso'
import { getErrorMessage, type ErrorLocale } from '@/lib/errors/get-error-message'
import { cardLedgerOfListedAccount, isCardLedgerAccount } from '@/lib/cash-accounts/card-ledger'
import { classifyInitialSyncError } from '@/lib/bank-sync/initial-sync-error'
import { whereMigrationImportInPlace } from '@/lib/bookkeeping/sie-import-in-place'
import { ISO_DATE_RE } from '@/lib/invariants/iso-date'

interface AccountPickerDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  connectionId: string
  bankName: string
  accounts: StoredAccount[]
  // True when the connection is still in pending_selection: closing without
  // saving is allowed but the user is reminded that no sync runs until they
  // confirm.
  isInitialSelection: boolean
  // From which date the next scheduled sync fetches an account this save
  // switches on (lib/connection-state.ts nextScheduledSyncFrom); null when
  // something else follows the save. Said before the save, once an account
  // that was off is ticked: it gets no history from the connection's start.
  newAccountsSyncFrom?: string | null
  onSaved: () => void
  // Start a new login at the same bank. Offered only when a waiting
  // connection leaves nothing to pick; the login replaces it.
  onReauthorize?: () => void
}

interface ChartAccount {
  account_number: string
  account_name: string
}

const ledgerItem = (acc: ChartAccount) => (
  <SelectItem key={acc.account_number} value={acc.account_number}>
    <span className="tabular-nums">{acc.account_number}</span> {acc.account_name}
  </SelectItem>
)

type LookbackMode = 'gap-fill' | 'fast' | 'fiscal-year' | 'custom'
type CustomSubMode = 'date' | 'previous-fiscal-year'

// Suggested BAS account per currency, the table the server allocates from.
// The mapping engine falls back to 1930 when ledger_account is unset, so the
// SEK case is just an explicit hint. Foreign-currency accounts default to the
// BAS-recommended numbers; if the company hasn't created them yet, the user
// must pick or seed them first.
const CURRENCY_DEFAULTS = CURRENCY_LEDGER_DEFAULTS

export function AccountPickerDialog({
  open,
  onOpenChange,
  connectionId,
  bankName,
  accounts,
  isInitialSelection,
  newAccountsSyncFrom = null,
  onSaved,
  onReauthorize,
}: AccountPickerDialogProps) {
  const { toast } = useToast()
  // Memoise so the client has a stable reference across re-renders. Without this,
  // listing `supabase` in the data-fetch effects' deps would re-fire those queries
  // on every checkbox tick or parent re-render.
  const supabase = useMemo(() => createClient(), [])
  const { company } = useCompany()

  const [selected, setSelected] = useState<Set<string>>(new Set())
  const [isSaving, setIsSaving] = useState(false)
  // A choice to fix says so in the footer, by Spara (DialogFailure), never in a toast.
  const [failure, setFailure] = useDialogFailure(open)
  // Accounts the callback found booked by another of the user's companies
  // (one SEB consent covers every company the signer represents). They are
  // kept out of the main list so the picker shows THIS company's accounts,
  // and live behind a collapsed disclosure: still reachable, never pre-checked.
  // A card account that only mirrors the main account (Svea's
  // SVEA_MQ_Debit_B2B) is not a choice at all, on or off, in either list: one
  // muted line says why, and the selection save keeps it off whatever is sent
  // (and turns off one switched on before that rule). It is taken out before
  // the claim split, so no claim flag can put it behind the disclosure. The
  // connection's details in settings split by the same function.
  const { own: ownAccounts, claimedElsewhere, mirrorCards } = useMemo(
    () => partitionAccounts(accounts),
    [accounts],
  )
  const [claimedOpen, setClaimedOpen] = useState(false)
  // Server-side save rejection (validation / ledger conflict). Shown inline in
  // the dialog: a rejected save persisted nothing and started no sync, so the
  // user must see why and be able to correct the picks.
  const [saveError, setSaveError] = useState<string | null>(null)
  const [lastBookedDate, setLastBookedDate] = useState<string | null>(null)
  // Earliest completed SIE import coverage start: present = migrator flow.
  const [sieCoverageStart, setSieCoverageStart] = useState<string | null>(null)
  // Reference data from the session cache (lib/reference-data), seeded by
  // the dashboard layout: settings, the period containing today and the
  // chart are known when the dialog opens, no requests of its own. A failed
  // load keeps settingsLoaded false so the calendar-year fallback is never
  // presented as the authoritative fiscal-year start (issue #917).
  const {
    settings: companySettings,
    isLoading: settingsLoading,
    error: settingsError,
  } = useCompanySettings()
  const { periods, isLoading: periodsLoading, error: periodsError } = useFiscalPeriods()
  // Inactive accounts included: the old chart query did not filter on is_active.
  const { accounts: allAccounts, error: chartLoadError } = useAccounts(false)
  // The company's cash rows: an account that already is a company card starts
  // on the card's liability account, as the save holds it there.
  const { cashAccounts } = useCashAccounts()
  const settingsLoaded = !settingsLoading && !periodsLoading && !settingsError && !periodsError
  const currentPeriodStart = useMemo(() => {
    const today = todayIsoStockholm()
    const containing = periods
      .filter((p) => p.period_start <= today && today <= p.period_end)
      .sort((a, b) => b.period_start.localeCompare(a.period_start))
    return containing[0]?.period_start || null
  }, [periods])
  // 19xx accounts for the per-account ledger combobox. Class 19 = bank/cash
  // on the BAS chart.
  const chartAccounts = useMemo<ChartAccount[]>(
    () =>
      allAccounts
        .filter((a) => a.account_number.startsWith('19'))
        .sort((a, b) => a.account_number.localeCompare(b.account_number))
        .map((a) => ({ account_number: a.account_number, account_name: a.account_name })),
    [allAccounts],
  )
  // Surface the failure: without the 19xx chart the ledger picker is
  // silently empty, which reads as "no bank accounts exist".
  const chartError = Boolean(chartLoadError)
  const [ledgerByUid, setLedgerByUid] = useState<Record<string, string>>({})
  // The ledger account the books say an account belongs on, when that is
  // another one than it books on now (crm#1066): preselected below, with the
  // reason beside the account. Empty for an account without such evidence,
  // whose default is unchanged. Read while the dialog is open only.
  const tLedger = useTranslations('bank_ledger_suggestion')
  const t = useTranslations('bank_account_picker')
  // The words for a company card, as on the account's row under the connection.
  const tCard = useTranslations('bank_ledger_change')
  const mayMakeCards = useMayMakeCards()
  const tSync = useTranslations('bank_sync_text')
  const errorLocale = useLocale() as ErrorLocale
  const { suggestions: ledgerSuggestions } = useBankLedgerSuggestions({ enabled: open, connectionId })
  const suggestedByUid = useMemo(
    () => pickerPreselection(ledgerSuggestions, connectionId),
    [ledgerSuggestions, connectionId],
  )
  // Accounts whose ledger account the user picked by hand in this dialog: a
  // suggestion that arrives afterwards must not overwrite the pick.
  const ledgerTouched = useRef<Set<string>>(new Set())

  // Default 'fast' (90 days): the known-good PSD2 window. The fiscal-year
  // default used to send 365+-day requests that some banks (Swedbank) answer
  // by TERMINATING the session: zero transactions, connection expired, no
  // error surfaced (E2E 2026-08-26). Longer ranges stay available as explicit
  // choices with the risk spelled out.
  const [lookbackMode, setLookbackMode] = useState<LookbackMode>('fast')
  const [customSubMode, setCustomSubMode] = useState<CustomSubMode>('date')
  const [customDate, setCustomDate] = useState<string>('')
  // Newest transaction date this CONNECTION has already imported (date null on
  // a first connect). A date means this is a renewal, where the default must be
  // "fill the gap", not a fresh long lookback over bookkept periods. Keyed by
  // connectionId so a stale value can never render into another connection's
  // dialog between open and probe: the gapFill memo ignores mismatched keys.
  const [latestImported, setLatestImported] = useState<{ connectionId: string; date: string | null } | null>(null)
  // Ref, not state: only the async default below reads it, and putting it in
  // the effect's deps would re-fire the query on the first radio click.
  const lookbackTouched = useRef(false)

  const [progressOpen, setProgressOpen] = useState(false)
  const [progressState, setProgressState] = useState<SyncProgressState>({ kind: 'syncing' })
  // Bumped on each new backfill so the progress dialog is keyed per attempt and
  // remounts fresh: the dialog stays mounted across attempts, so without this a
  // second sync would inherit the previous run's elapsed timer for a frame and
  // briefly compute overGrace/blockClose from stale state.
  const [syncAttempt, setSyncAttempt] = useState(0)

  useEffect(() => {
    if (open) {
      const initial = new Set<string>(
        accounts.filter(a => a.enabled !== false && !isMirrorCardAccount(a)).map(a => a.uid)
      )
      setSelected(initial)
      setSaveError(null)
      setClaimedOpen(false)
      setLookbackMode('fast')
      setCustomSubMode('date')
      setCustomDate('')
      lookbackTouched.current = false

      // Pre-populate ledger picks from existing StoredAccount values, falling
      // back to currency-based suggestions for accounts the user hasn't mapped
      // yet. The currency default is suggested at most once - two SEK accounts
      // both pre-filled with 1930 would collide on the UNIQUE
      // (company_id, ledger_account) constraint at save; the second account is
      // left blank so the user picks a distinct slot. A card account that is
      // never a choice must not use up the SEK suggestion ahead of the main
      // account it mirrors.
      const initialLedger: Record<string, string> = {}
      const suggested = new Set<string>()
      for (const a of accounts) {
        if (isMirrorCardAccount(a)) continue
        const fromStored = a.ledger_account
        const fromDefault = CURRENCY_DEFAULTS[a.currency] ?? ''
        const pick = fromStored ?? (suggested.has(fromDefault) ? '' : fromDefault)
        if (pick) suggested.add(pick)
        initialLedger[a.uid] = pick
      }
      setLedgerByUid(initialLedger)
      ledgerTouched.current = new Set()
    }
  }, [open, accounts])

  // An account that already is a company card books on the card's liability
  // account, whatever the reset above put there: the save holds it to that
  // card (withCardLedgers), and a session reused from another company lists
  // a card a disconnect released with no ledger at all. An effect of its own,
  // never part of the reset: the company's cash rows can arrive after the
  // dialog opened, and a second reset would undo the ticks, the suggestions
  // and the history window chosen meanwhile. Only card accounts change here.
  useEffect(() => {
    if (!open) return
    setLedgerByUid((prev) => withCardLedgers(prev, accounts, connectionId, cashAccounts))
  }, [open, accounts, connectionId, cashAccounts])

  // Preselect the ledger account the books point at. A separate effect, after
  // the reset above: the suggestions arrive after the dialog has opened, and
  // re-running the reset for them would undo the user's ticks. `accounts` is
  // a dep because the reset runs again when its identity changes (the panel's
  // visibility refetch) and puts the stored ledger accounts back.
  // A suggestion is preselected whole or not at all: the two accounts of a
  // swap trade ledger accounts, and one half alone would put both on the same
  // one, which the save refuses ("Flera bankkonton kan inte bokföras på samma
  // konto"). So a swap is skipped as soon as the user has picked a ledger
  // account for either of its accounts.
  useEffect(() => {
    if (!open) return
    const preselectable = pickerSuggestions(ledgerSuggestions, connectionId)
    if (preselectable.length === 0) return
    setLedgerByUid((prev) => {
      let next = prev
      for (const suggestion of preselectable) {
        const uids = suggestion.accounts.map((account) => account.uid as string)
        if (uids.some((uid) => ledgerTouched.current.has(uid))) continue
        for (const account of suggestion.accounts) {
          const uid = account.uid as string
          if (next[uid] === account.to_ledger) continue
          if (next === prev) next = { ...prev }
          next[uid] = account.to_ledger
        }
      }
      return next
    })
  }, [open, ledgerSuggestions, connectionId, accounts])

  // fiscal_year_start_month + entity_type make "Sedan räkenskapsårets början"
  // resolve to the right date for non-calendar fiscal years, and the actual
  // fiscal_periods row containing today wins when it exists: the recurring
  // setting cannot represent an extended or shortened first year. Both are
  // derived above from the session cache.

  // Fetch the latest posted verifikat date so we can offer "day after the last
  // booked entry" as a one-click escape from the default fiscal-year start.
  // Deliberately NOT sie_imports.fiscal_year_end (issue #917): that is the
  // fiscal period's end, which can lie months past the last actually booked
  // transaction and would make the user skip everything unbooked in between.
  // Only matters on the initial activation flow: selection edits don't re-run sync.
  //
  // Alongside it: the earliest completed SIE import's coverage start. For a
  // migrator the right move is the OPPOSITE of skipping the booked overlap:
  // fetch the whole period and let the post-sync sweep match bank rows against
  // the imported verifikat. The nudge below flips accordingly.
  useEffect(() => {
    if (!open || !isInitialSelection || !company?.id) {
      setLastBookedDate(null)
      setSieCoverageStart(null)
      return
    }
    let cancelled = false
    ;(async () => {
      const [entryRes, sieRes] = await Promise.all([
        supabase
          .from('journal_entries')
          .select('entry_date')
          .eq('company_id', company.id)
          .eq('status', 'posted')
          .order('entry_date', { ascending: false })
          .limit(1)
          .maybeSingle(),
        whereMigrationImportInPlace(
          supabase
            .from('sie_imports')
            .select('fiscal_year_start')
            .eq('company_id', company.id),
        )
          .not('fiscal_year_start', 'is', null)
          .order('fiscal_year_start', { ascending: true })
          .limit(1)
          .maybeSingle(),
      ])
      if (cancelled) return
      setLastBookedDate((entryRes.data as { entry_date?: string } | null)?.entry_date || null)
      setSieCoverageStart(
        (sieRes.data as { fiscal_year_start?: string } | null)?.fiscal_year_start || null,
      )
    })()
    return () => { cancelled = true }
  }, [open, isInitialSelection, company?.id, supabase])

  // Fetch the newest transaction this connection has already imported. Any row
  // means this pending_selection is a RENEWAL: the flow re-runs the initial
  // backfill, and a fresh consent often makes the bank release history the
  // first connect never delivered. Defaulting to the fiscal-year lookback then
  // re-imports whole bookkept periods as "ohanterade" (the 2026-08 renewal
  // flood), so a renewal defaults to gap-fill instead, unless the user has
  // already picked a mode by the time the query lands.
  useEffect(() => {
    // `accounts` is deliberately a dep even though only its length is read: the
    // reset effect above re-runs on every accounts identity change (the panel's
    // visibility refetch produces a fresh array mid-open, e.g. returning from a
    // BankID app switch) and resets the lookback default. Re-probing on the
    // same trigger re-establishes the gap-fill default; without it the reset
    // would silently strand a renewal back on the fiscal-year default.
    if (!open || !isInitialSelection || !company?.id || accounts.length === 0) return
    let cancelled = false
    ;(async () => {
      // Include rows this connection superseded: a renewal that arrived via a
      // fresh connect owns no transactions until the callback's supersede has
      // re-pointed them, and the gap-fill default must not depend on winning
      // that race. A failed lookup (e.g. column not deployed yet) falls back
      // to probing this connection alone.
      let probeConnectionIds: string[] = [connectionId]
      const { data: supersededRows, error: supersededError } = await supabase
        .from('bank_connections')
        .select('id')
        .eq('company_id', company.id)
        .eq('superseded_by', connectionId)
      if (cancelled) return
      if (!supersededError && supersededRows) {
        probeConnectionIds = [
          connectionId,
          ...(supersededRows as Array<{ id: string }>).map((r) => r.id),
        ]
      }
      const { data, error } = await supabase
        .from('transactions')
        .select('date')
        .eq('company_id', company.id)
        .in('bank_connection_id', probeConnectionIds)
        .order('date', { ascending: false })
        .limit(1)
        .maybeSingle()
      if (cancelled) return
      if (error) {
        // A failed probe must not read as "first connect": deriving the
        // fiscal-year default from an unknown state is the flood case itself.
        console.warn('[enable-banking] latest-import probe failed', error.message)
        return
      }
      const date = (data as { date?: string } | null)?.date || null
      setLatestImported({ connectionId, date })
      if (date && !lookbackTouched.current) setLookbackMode('gap-fill')
    })()
    return () => { cancelled = true }
  }, [open, isInitialSelection, company?.id, connectionId, supabase, accounts])

  // "Alla" means this company's accounts: a claimed account is only ever
  // selected by an explicit tick inside the disclosure. Vacuously true when
  // there are no own accounts, so "Markera alla" is disabled instead of
  // being a live button that does nothing.
  const allSelected = ownAccounts.every((a) => selected.has(a.uid))
  const noneSelected = selected.size === 0
  // Claimed accounts the user deliberately ticked inside the disclosure. They
  // count in "x av y valda" and are named on the disclosure line even while
  // it is collapsed, so the counter never exceeds what the user can see.
  const selectedClaimedCount = claimedElsewhere.filter((a) => selected.has(a.uid)).length
  const selectableCount = ownAccounts.length + selectedClaimedCount
  // An account that was off and is ticked now. The initial backfill ran once,
  // for the accounts chosen then, so this one gets only the next scheduled
  // sync's window (crm#1097), and the dialog says so before the save.
  const switchesAccountOn = accounts.some((a) => a.enabled === false && selected.has(a.uid))

  const byDisplayName = (a: StoredAccount, b: StoredAccount) =>
    (a.name || a.iban || '').localeCompare(b.name || b.iban || '')
  const sortedAccounts = useMemo(() => [...ownAccounts].sort(byDisplayName), [ownAccounts])
  const sortedClaimed = useMemo(() => [...claimedElsewhere].sort(byDisplayName), [claimedElsewhere])

  // Detect cases where the user routed two enabled accounts with different
  // currencies to the same BAS account, usually a mistake, but allowed.
  const currencyConflicts = useMemo(() => {
    const byLedger = new Map<string, Set<string>>()
    for (const a of accounts) {
      if (!selected.has(a.uid)) continue
      const ledger = ledgerByUid[a.uid]
      if (!ledger) continue
      if (!byLedger.has(ledger)) byLedger.set(ledger, new Set())
      byLedger.get(ledger)!.add(a.currency)
    }
    return Array.from(byLedger.entries())
      .filter(([, currencies]) => currencies.size > 1)
      .map(([ledger, currencies]) => ({ ledger, currencies: Array.from(currencies) }))
  }, [accounts, selected, ledgerByUid])

  function toggle(uid: string) {
    // A card's liability account another ticked account was put on while this
    // one was off is no longer its choice: two accounts cannot book there.
    const ledger = ledgerByUid[uid]
    if (!selected.has(uid) && isCardLedgerAccount(ledger) && [...selected].some(other => ledgerByUid[other] === ledger)) {
      setLedgerByUid(prev => ({ ...prev, [uid]: '' }))
    }
    setSelected(prev => {
      const next = new Set(prev)
      if (next.has(uid)) next.delete(uid)
      else next.add(uid)
      return next
    })
  }

  function selectAll() {
    // Own accounts only; a claimed account already ticked stays ticked.
    setSelected(prev => {
      const next = new Set(prev)
      for (const a of ownAccounts) next.add(a.uid)
      return next
    })
  }

  function selectNone() {
    setSelected(new Set())
  }

  async function handleSave() {
    setFailure(null)
    if (noneSelected) {
      setFailure(`${t('toast_none_title')}: ${t('toast_none_description')}`)
      return
    }

    // Block save when any enabled account has no ledger picked. The currency
    // defaults cover SEK/EUR/USD/GBP; other currencies require an explicit pick.
    const missingLedger = accounts.filter(a => selected.has(a.uid) && !ledgerByUid[a.uid])
    if (missingLedger.length > 0) {
      setFailure(`${t('toast_ledger_title')}: ${t('toast_ledger_description', { accounts: missingLedger.map(a => a.name || a.iban || a.uid).join(', ') })}`)
      return
    }

    // Block save when the chosen mode resolved to no request body: a blank
    // custom date, or gap-fill whose suggestion vanished. Without this guard,
    // lookback.body is null and the PATCH would silently fall back to the
    // backend's 120-day default, not what the user asked for.
    if (
      isInitialSelection &&
      ((lookbackMode === 'custom' && customSubMode === 'date') || lookbackMode === 'gap-fill') &&
      !lookback.body
    ) {
      setFailure(`${t('toast_date_title')}: ${t('toast_date_description')}`)
      return
    }

    setIsSaving(true)
    setSaveError(null)

    // Cap the client wait at the route's 300s budget so a hung backfill can't
    // leave the progress modal in 'syncing' forever. The save+backfill is one
    // request; on abort we don't know if it finished, so the message stays
    // neutral and the parent refetch reflects the true state.
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 300_000)

    // For the initial-selection path, open the progress modal up-front so the
    // user has visible feedback during the 30-60s backfill. Selection edits
    // (no backfill) keep the existing toast-only feedback. Do NOT signal the
    // parent to close here (issue #916): the parent unmounts this component on
    // close, which would tear down the progress modal too and swallow every
    // outcome, including a rejected save. The picker Dialog hides itself while
    // progressOpen is true and comes back if the save is rejected.
    if (isInitialSelection) {
      setSyncAttempt((n) => n + 1)
      setProgressState({ kind: 'syncing' })
      setProgressOpen(true)
    }

    try {
      // Send a mapping entry per selected account. Account_mappings doesn't
      // include disabled accounts: their existing ledger_account stays untouched.
      const account_mappings = Array.from(selected).map(uid => ({
        uid,
        ledger_account: ledgerByUid[uid] || null,
      }))

      const response = await fetch('/api/extensions/ext/enable-banking/accounts', {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          connection_id: connectionId,
          enabled_uids: Array.from(selected),
          account_mappings,
          ...(isInitialSelection && lookback.body ? lookback.body : {}),
        }),
        signal: controller.signal,
      })

      const data = await response.json()

      if (!response.ok) {
        // Rejected save (400 conflicting_accounts / duplicate_accounts / other
        // validation): nothing was persisted and no sync started. Surface the
        // server's message inside the still-open picker; the progress modal's
        // failed state would wrongly claim "we retry in the background".
        setSaveError(getErrorMessage(data, { locale: errorLocale, fallback: t('save_failed') }))
        if (isInitialSelection) setProgressOpen(false)
        return
      }

      // The mapping may have changed: every suggestion is read again. And
      // when the save moved an account onto the ledger account the books
      // point at, its transactions can now be linked to the verifikat that
      // already describe them. The save itself runs no matching for an active
      // connection, so run the existing matcher for those ledger accounts
      // here, as the notice's own button does. In the background: the save
      // is done.
      const movedOnto = [...suggestedByUid]
        .filter(([uid, { account }]) => selected.has(uid) && ledgerByUid[uid] === account.to_ledger)
        .map(([, { account }]) => account.to_ledger)
      forgetLedgerSuggestions()
      if (movedOnto.length > 0) {
        void relinkBankTransactions(movedOnto).then((relinked) => {
          toast({
            title: tLedger('applied_title'),
            description: relinked
              ? tLedger('applied_description', { linked: relinked.linked, suggested: relinked.suggested })
              : tLedger('applied_matching_failed'),
          })
        })
      }

      if (isInitialSelection && data.initial_sync) {
        setProgressState({ kind: 'done', summary: data.initial_sync })
      } else if (isInitialSelection && data.initial_sync_error) {
        setProgressState({
          kind: 'failed',
          error: {
            // A bank that had not handed out every page (PH 195) is said as
            // such: the rows that came are kept and the import is asked again.
            message: classifyInitialSyncError(data.initial_sync_error) === 'incomplete'
              ? t('sync_incomplete')
              : t('sync_failed'),
          },
        })
      } else {
        // Counted like "x av y valda" above and the details' "x av y konton
        // synkas" (crm#1097): the route's total_count also counts a mirror
        // card account and accounts left with another company.
        toast({
          title: t('saved_title'),
          description: t('saved_description', { enabled: data.enabled_count, total: selectableCount }),
        })
        onOpenChange(false)
      }

      onSaved()
    } catch (error) {
      const aborted = controller.signal.aborted
      const message = aborted
        ? t('slow_description')
        : (error instanceof Error ? error.message : t('save_failed'))
      if (isInitialSelection) {
        setProgressState({ kind: 'failed', error: { message } })
      } else {
        toast({
          title: aborted ? t('slow_title') : t('error_title'),
          description: message,
          variant: aborted ? undefined : 'destructive',
        })
      }
    } finally {
      clearTimeout(timeout)
      setIsSaving(false)
    }
  }

  const bookedCoverage = useMemo(
    () => resolveBookedCoverage(lastBookedDate),
    [lastBookedDate],
  )

  const gapFill = useMemo(
    () => (latestImported?.connectionId === connectionId
      ? resolveGapFillStart(latestImported.date)
      : null),
    [latestImported, connectionId],
  )

  const fiscalYearStart = useMemo(
    () => resolveFiscalYearStart(currentPeriodStart, companySettings),
    [currentPeriodStart, companySettings],
  )

  const previousFiscalYearStart = useMemo(
    () => getPreviousFiscalYearStart(companySettings),
    [companySettings],
  )

  // Resolve mode → concrete request payload and a "resolved from-date" for display.
  const lookback = useMemo(() => {
    if (lookbackMode === 'gap-fill') {
      // The gap-fill radio only renders when gapFill resolved, but guard the
      // body anyway: a null body falls into the same save-block as a blank
      // custom date instead of silently syncing the server's 120-day default.
      if (gapFill) {
        return {
          body: { initial_lookback_from_date: gapFill.suggestedStartDate },
          fromDate: gapFill.suggestedStartDate,
          days: daysBetween(gapFill.suggestedStartDate),
        }
      }
      return { body: null as Record<string, string | number> | null, fromDate: null as string | null, days: 0 }
    }
    if (lookbackMode === 'fast') {
      return { body: { initial_lookback_days: 90 }, fromDate: null as string | null, days: 90 }
    }
    if (lookbackMode === 'fiscal-year') {
      return { body: { initial_lookback_from_date: fiscalYearStart }, fromDate: fiscalYearStart, days: daysBetween(fiscalYearStart) }
    }
    // custom
    const date = customSubMode === 'previous-fiscal-year' ? previousFiscalYearStart : customDate
    if (date && ISO_DATE_RE.test(date)) {
      return { body: { initial_lookback_from_date: date }, fromDate: date, days: daysBetween(date) }
    }
    return { body: null as Record<string, string | number> | null, fromDate: null as string | null, days: 0 }
  }, [lookbackMode, customSubMode, customDate, fiscalYearStart, previousFiscalYearStart, gapFill])

  const showLongRangeHelper = lookback.days > 90

  // On a renewal, a lookback reaching past what the connection already
  // delivered re-imports periods that may already be bookkept: with a fresh
  // consent the bank often releases history the first connect never returned.
  const reimportsFetchedPeriod = Boolean(
    gapFill &&
    lookbackMode !== 'gap-fill' &&
    (lookback.fromDate
      ? lookback.fromDate < gapFill.latestImportedDate
      : lookback.days > daysBetween(gapFill.latestImportedDate)),
  )

  // One account row; shared by the main list and the claimed-elsewhere
  // disclosure so the two can never drift apart.
  function renderAccountRow(account: StoredAccount) {
    const isChecked = selected.has(account.uid)
    const ledger = ledgerByUid[account.uid] || ''
    const ledgerExistsInChart = chartAccounts.some(c => c.account_number === ledger)
    const cardLedger = isCardLedgerAccount(ledger) ? ledger : null
    const cardLedgerName = allAccounts.find(a => a.account_number === cardLedger)?.account_name ?? tCard('card_ledger_name')
    // An account that already is a company card keeps its liability account
    // here: only the ledger change (lib/cash-accounts/ledger-change.ts) moves
    // it, and the save refuses it.
    const cardLocked = cardLedger !== null
      && (account.ledger_account === cardLedger || cardLedgerOfListedAccount(account, connectionId, cashAccounts) !== null)
    // Any other account can be put on one, by those who may make it a card,
    // while no other account books there or was put there in this dialog.
    const heldLedgers = new Set(cashAccounts.map(row => row.ledger_account))
    for (const uid of selected) if (uid !== account.uid && ledgerByUid[uid]) heldLedgers.add(ledgerByUid[uid])
    const cardChoices = mayMakeCards && !cardLocked
      ? cardLedgerChoices(cardLedger ?? '', allAccounts, heldLedgers, () => tCard('card_ledger_name'))
      : []
    const bankItems = chartAccounts.map(ledgerItem)
    // Shown only while the preselected ledger account still stands: once the
    // user picks another one, nothing here is "förvalt" any more.
    const suggested = suggestedByUid.get(account.uid)
    const preselectedReason =
      suggested && isChecked && ledger === suggested.account.to_ledger ? ledgerSuggestionPickerReason(suggested) : null
    return (
      <div
        key={account.uid}
        className="flex flex-wrap items-center gap-x-3 gap-y-2 p-3 hover:bg-secondary/35 sm:flex-nowrap"
      >
        {/* Toggle area: label + Checkbox (a Radix Checkbox renders as
            its own <button role="checkbox">, so wrapping it in another
            <button> would be nested interactive elements: invalid HTML
            that browsers silently flatten and breaks event routing). */}
        <label className="flex min-w-0 flex-1 basis-full cursor-pointer items-center gap-3 sm:basis-0">
          <Checkbox
            checked={isChecked}
            onCheckedChange={() => toggle(account.uid)}
            disabled={isSaving}
          />
          <div className="flex-1 min-w-0">
            <p className="text-sm font-medium truncate">
              {account.name || account.iban || t('unknown_account')}
              <span className="ml-2 text-xs font-normal text-muted-foreground">
                {account.currency}
              </span>
            </p>
            {account.iban && (
              <p className="text-xs text-muted-foreground tabular-nums">
                {account.iban.replace(/(.{4})/g, '$1 ').trim()}
              </p>
            )}
            {/* The callback found this IBAN already booked by another
                of the user's companies (one consent can cover several
                companies' accounts at e.g. SEB). Unchecked by default;
                naming the claimant is what stops a reflexive
                select-all from booking it here too. */}
            {account.claimed_by_company_id && (
              <p className="text-xs text-muted-foreground">
                {t.rich('synced_in', {
                  name: account.claimed_by_company_name || t('another_company'),
                  company: (chunks) => <span data-ph-mask="">{chunks}</span>,
                })}
              </p>
            )}
            {/* Carried deselection: the user said "Hämtas inte" to this
                IBAN on another connection. An unexplained unchecked
                box reads as a glitch; a silent one hides a sync gap. */}
            {!account.claimed_by_company_id && account.deselected_elsewhere && (
              <p className="text-xs text-muted-foreground">
                {t('deselected_before')}
              </p>
            )}
            {/* Why this account's ledger account is not the one it had: the
                books already hold its transactions, or its balance, on the
                preselected one (crm#1066). */}
            {preselectedReason && (
              <p className="text-xs text-muted-foreground" data-ph-mask="">
                {tLedger(preselectedReason.key, preselectedReason.values)}
              </p>
            )}
            {isChecked && cardLedger && !cardLocked && (
              <p className="text-xs text-muted-foreground">
                {tCard('becomes_card', { to: `${cardLedger} ${cardLedgerName}` })}
              </p>
            )}
          </div>
          {account.balance !== undefined && (
            <p className="text-sm font-medium tabular-nums shrink-0">
              {formatCurrency(account.balance, account.currency)}
            </p>
          )}
        </label>
        {/* Ledger picker is a sibling of the label, not inside it:
            otherwise clicking the Select would also toggle the checkbox. On a
            phone it takes a line of its own, or the name has no room. */}
        <div className={cn('shrink-0 sm:block sm:w-44 sm:pl-0', isChecked ? 'w-full pl-7' : 'hidden')}>
          {isChecked && (
            <Select
              value={ledger}
              onValueChange={(v) => {
                ledgerTouched.current.add(account.uid)
                setLedgerByUid(prev => ({ ...prev, [account.uid]: v }))
              }}
              disabled={isSaving || cardLocked}
            >
              <SelectTrigger className="w-full">
                <SelectValue placeholder={t('ledger_placeholder')} />
              </SelectTrigger>
              <SelectContent>
                {cardLocked && cardLedger && (
                  <SelectItem value={cardLedger} disabled>
                    <span className="tabular-nums">{cardLedger}</span> {cardLedgerName}
                  </SelectItem>
                )}
                {/* Surface a non-existent default so the user can see/correct it. */}
                {ledger && !cardLedger && !ledgerExistsInChart && (
                  <SelectItem value={ledger} disabled>
                    {t('ledger_not_in_chart', { ledger })}
                  </SelectItem>
                )}
                {cardChoices.length === 0 ? bankItems : (
                  <>
                    <SelectGroup>
                      <SelectLabel>{tCard('bank_group')}</SelectLabel>
                      {bankItems}
                    </SelectGroup>
                    <SelectGroup>
                      <SelectLabel>{tCard('card_group')}</SelectLabel>
                      {cardChoices.map(ledgerItem)}
                    </SelectGroup>
                  </>
                )}
              </SelectContent>
            </Select>
          )}
        </div>
      </div>
    )
  }

  return (
    <>
    <BankSyncProgressDialog
      key={syncAttempt}
      open={progressOpen}
      onOpenChange={(next) => {
        setProgressOpen(next)
        // When the user dismisses the progress modal the initial-selection
        // flow is over: propagate the saved/refresh signal and close the
        // picker. The parent unmounts this whole component on close, which is
        // exactly why the picker must stay open until this point: closing it
        // earlier would unmount the progress modal mid-flight and swallow the
        // sync summary or error. (onSaved was already emitted on success;
        // repeating it just guards the failure case where we still refresh.)
        if (!next) {
          onSaved()
          onOpenChange(false)
        }
      }}
      bankName={bankName}
      accounts={accounts.filter((a) => selected.has(a.uid))}
      state={progressState}
    />
    {/* Visually yield to the progress modal while it is up, but WITHOUT
        signaling the parent (open stays true): the parent unmounts the
        component on close, and a rejected save must return to a live picker
        with the user's picks intact. */}
    <Dialog open={open && !progressOpen} onOpenChange={onOpenChange}>
      <DialogContent size="wide">
        <DialogHeader>
          <DialogTitle>{t.rich('title', { bank: bankName, mask: (chunks) => <span data-ph-mask="">{chunks}</span> })}</DialogTitle>
          <DialogDescription>
            {isInitialSelection ? t('description_initial') : t('description_edit')}
          </DialogDescription>
        </DialogHeader>

        {/* Which company's books this lands in. The connection is bound to the
            company that was active when it was authorized, and the account
            list below is that company's chart: without naming it here, a bank
            authorized while the wrong company was active looks identical to
            the right one. */}
        {company?.name && (
          <p className="text-xs leading-relaxed text-muted-foreground">
            {t.rich('books_in', {
              name: company.name,
              company: (chunks) => <span className="font-medium text-foreground">{chunks}</span>,
            })}
          </p>
        )}

        {isInitialSelection && (
          <div className="space-y-3 rounded-lg p-4 text-sm bg-control shadow-raised">
            <div>
              <label className="block text-xs font-medium text-muted-foreground">
                {t('history_label')}
              </label>
              <p className="mt-1 text-xs text-muted-foreground">
                {t('history_help')}
              </p>
            </div>

            {sieCoverageStart ? (
              <div className="space-y-2 rounded-md border border-border bg-background/60 p-3">
                {/* Migrator flow: a completed SIE import exists, so the booked
                    overlap is exactly what the post-sync sweep matches bank
                    rows against. Pulling from the SIE year's start is the
                    recommended move; skipping the overlap (the non-migrator
                    nudge) would leave the imported verifikat unreconciled. */}
                <div className="flex items-start justify-between gap-3">
                  <p className="text-xs text-muted-foreground">
                    {t.rich('sie_imported', {
                      date: sieCoverageStart,
                      em: (chunks) => <span className="font-medium tabular-nums text-foreground">{chunks}</span>,
                    })}
                  </p>
                  <button
                    type="button"
                    className="shrink-0 text-xs text-foreground underline underline-offset-[3px]"
                    onClick={() => {
                      // Explicit choice: the async gap-fill probe must not
                      // override it if it resolves after this click.
                      lookbackTouched.current = true
                      setLookbackMode('custom')
                      setCustomSubMode('date')
                      setCustomDate(sieCoverageStart)
                    }}
                    disabled={isSaving}
                  >
                    {t('fetch_from_this_date')}
                  </button>
                </div>
                {daysBetween(sieCoverageStart) > 90 && (
                  <p className="text-xs text-muted-foreground">
                    {t.rich('sie_older_history', {
                      strong: (chunks) => <span className="font-medium">{chunks}</span>,
                    })}
                  </p>
                )}
                {bookedCoverage && (
                  <p className="text-xs text-muted-foreground">
                    {t.rich('skip_booked', {
                      date: bookedCoverage.suggestedStartDate,
                      start: (chunks) => (
                        <button
                          type="button"
                          className="text-foreground underline underline-offset-[3px]"
                          onClick={() => {
                            lookbackTouched.current = true
                            setLookbackMode('custom')
                            setCustomSubMode('date')
                            setCustomDate(bookedCoverage.suggestedStartDate)
                          }}
                          disabled={isSaving}
                        >
                          {chunks}
                        </button>
                      ),
                    })}
                  </p>
                )}
              </div>
            ) : bookedCoverage && (
              <div className="flex items-start justify-between gap-3 rounded-md border border-border bg-background/60 p-3">
                {/* Stated as a fact with an opt-in shortcut, not as "vi
                    föreslår": the selected default below is the fiscal-year
                    start, and a recommendation that contradicts the selected
                    option reads as a broken prefill. Mid-year is the normal
                    place for the last verifikat to sit, so this line must not
                    push the user off a full-year backfill. */}
                <p className="text-xs text-muted-foreground">
                  {t.rich('booked_through', {
                    last: bookedCoverage.lastBookedDate,
                    start: bookedCoverage.suggestedStartDate,
                    lastdate: (chunks) => <span className="font-medium tabular-nums text-foreground">{chunks}</span>,
                    startdate: (chunks) => <span className="font-medium tabular-nums text-foreground">{chunks}</span>,
                  })}
                </p>
                <button
                  type="button"
                  className="shrink-0 text-xs text-foreground underline underline-offset-[3px]"
                  onClick={() => {
                    lookbackTouched.current = true
                    setLookbackMode('custom')
                    setCustomSubMode('date')
                    setCustomDate(bookedCoverage.suggestedStartDate)
                  }}
                  disabled={isSaving}
                >
                  {t('use_this_date')}
                </button>
              </div>
            )}

            <div className="space-y-2">
              {gapFill && (
                <label className="flex cursor-pointer items-start gap-2">
                  <input
                    type="radio"
                    name="lookback-mode"
                    value="gap-fill"
                    checked={lookbackMode === 'gap-fill'}
                    onChange={() => { lookbackTouched.current = true; setLookbackMode('gap-fill') }}
                    disabled={isSaving}
                    className="mt-1 h-4 w-4 shrink-0 accent-foreground"
                  />
                  <span>
                    <span className="block">{t('gap_fill_label')} <span className="text-muted-foreground">{t('recommended')}</span></span>
                    <span className="text-xs text-muted-foreground tabular-nums">
                      {t('gap_fill_hint', { date: gapFill.suggestedStartDate })}
                    </span>
                  </span>
                </label>
              )}

              <label className="flex cursor-pointer items-start gap-2">
                <input
                  type="radio"
                  name="lookback-mode"
                  value="fast"
                  checked={lookbackMode === 'fast'}
                  onChange={() => { lookbackTouched.current = true; setLookbackMode('fast') }}
                  disabled={isSaving}
                  className="mt-1 h-4 w-4 shrink-0 accent-foreground"
                />
                <span>
                  <span className="block">{t('last_90_days')}{!gapFill && <span className="text-muted-foreground"> {t('recommended')}</span>}</span>
                  <span className="text-xs text-muted-foreground">
                    {t('last_90_days_hint')}
                  </span>
                </span>
              </label>

              <label className="flex cursor-pointer items-start gap-2">
                <input
                  type="radio"
                  name="lookback-mode"
                  value="fiscal-year"
                  checked={lookbackMode === 'fiscal-year'}
                  onChange={() => { lookbackTouched.current = true; setLookbackMode('fiscal-year') }}
                  disabled={isSaving}
                  className="mt-1 h-4 w-4 shrink-0 accent-foreground"
                />
                <span>
                  <span className="block">{t('fiscal_year_label')}</span>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {t('from_date', { date: settingsLoaded ? fiscalYearStart : '…' })}
                    {settingsLoaded && daysBetween(fiscalYearStart) > 90 && t('long_request_warning')}
                  </span>
                </span>
              </label>

              <label className="flex cursor-pointer items-start gap-2">
                <input
                  type="radio"
                  name="lookback-mode"
                  value="custom"
                  checked={lookbackMode === 'custom'}
                  onChange={() => { lookbackTouched.current = true; setLookbackMode('custom') }}
                  disabled={isSaving}
                  className="mt-1 h-4 w-4 shrink-0 accent-foreground"
                />
                <span className="flex-1">
                  <span className="block">{t('custom_label')}</span>
                  {lookbackMode === 'custom' && (
                    <div className="mt-2 space-y-2">
                      <Select
                        value={customSubMode}
                        onValueChange={(v) => setCustomSubMode(v as CustomSubMode)}
                        disabled={isSaving}
                      >
                        <SelectTrigger className="w-full">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="date">{t('custom_specific_date')}</SelectItem>
                          <SelectItem value="previous-fiscal-year">
                            {t('custom_previous_fiscal_year', { date: settingsLoaded ? previousFiscalYearStart : '…' })}
                          </SelectItem>
                        </SelectContent>
                      </Select>
                      {customSubMode === 'date' && (
                        <Input
                          type="date"
                          value={customDate}
                          onChange={(e) => setCustomDate(e.target.value)}
                          max={todayIsoStockholm()}
                          min={new Date(Date.now() - 365 * 24 * 60 * 60 * 1000).toISOString().split('T')[0]}
                          disabled={isSaving}
                          className="tabular-nums"
                        />
                      )}
                    </div>
                  )}
                </span>
              </label>
            </div>

            {reimportsFetchedPeriod && gapFill && (
              <p className="attn text-xs">
                {t('refetch_warning', { date: gapFill.latestImportedDate })}
              </p>
            )}

            {showLongRangeHelper && (
              <p className="attn text-xs">
                {t.rich('long_range_helper', {
                  link: (chunks) => (
                    <Link
                      href="/import?mode=sie"
                      className="text-foreground underline underline-offset-[3px]"
                    >
                      {chunks}
                    </Link>
                  ),
                })}
              </p>
            )}
          </div>
        )}

        <div className="flex items-center justify-between text-xs text-muted-foreground">
          <span>
            {t('selected_count', { selected: selected.size, total: selectableCount })}
          </span>
          <div className="flex gap-2">
            <button
              type="button"
              onClick={selectAll}
              disabled={allSelected || isSaving}
              className="underline-offset-[3px] hover:underline disabled:opacity-50 disabled:no-underline"
            >
              {t('select_all')}
            </button>
            <span aria-hidden>·</span>
            <button
              type="button"
              onClick={selectNone}
              disabled={noneSelected || isSaving}
              className="underline-offset-[3px] hover:underline disabled:opacity-50 disabled:no-underline"
            >
              {t('select_none')}
            </button>
          </div>
        </div>

        {currencyConflicts.length > 0 && (
          <div className="rounded-lg p-3 text-xs text-muted-foreground bg-control shadow-raised">
            {t('currency_conflict', { list: currencyConflicts.map(c => ` ${c.ledger} (${c.currencies.join(', ')})`).join(';') })}
          </div>
        )}

        {chartError && (
          <div className="bg-destructive/8 rounded-lg p-3 text-xs text-destructive">
            {t('chart_error')}
          </div>
        )}

        {saveError && (
          <div
            role="alert"
            className="bg-destructive/8 rounded-lg p-3 text-xs text-destructive"
          >
            {t('save_error', { error: saveError })}
          </div>
        )}

        <div className="max-h-[50vh] overflow-y-auto divide-y-hairline">
          {sortedAccounts.map(renderAccountRow)}
          {/* Two distinct empty states: every account in the consent belongs
              to another company (the text below says so and points at the
              disclosure), or the consent simply carries no accounts (a failed
              connect, or nothing ticked at the bank), where a claim would be
              a false statement. Either way there is no choice to finish here,
              only a new login, which replaces this waiting connection. */}
          {sortedAccounts.length === 0 && (
            <div className="space-y-2 p-3">
              <p className="text-xs text-muted-foreground">
                {claimedElsewhere.length > 0 ? t('empty_claimed') : t('empty_none')}
              </p>
              {isInitialSelection && onReauthorize && (
                <Button type="button" variant="outline" onClick={onReauthorize}>
                  {t('sign_in_again')}
                </Button>
              )}
            </div>
          )}
        </div>

        {/* An account that was off and is ticked now gets no history from the
            connection's start: the initial backfill ran once, for the
            accounts chosen then, and the next scheduled sync fetches only
            its own window (crm#1097). The row's Synka (POST /sync) fetches
            120 days for every switched-on account. Said before the save,
            with both ways to the older transactions. */}
        {!isInitialSelection && newAccountsSyncFrom && switchesAccountOn && (
          <p className="text-xs text-muted-foreground">
            {t.rich('new_accounts_sync', {
              date: formatDate(newAccountsSyncFrom),
              em: (chunks) => <span className="tabular-nums">{chunks}</span>,
            })}
          </p>
        )}

        {/* Card account that only mirrors the main account (Svea's
            SVEA_MQ_Debit_B2B, issue #2565): every purchase already arrives on
            the main account, so syncing it would only add an opposite-sign
            twin per purchase. Never a choice, so one line instead of a row.
            One switched on before the save refused it is not fetched either
            (isSyncedAccount), and this save turns its flag off. */}
        {mirrorCards.length > 0 && (
          <p className="text-xs text-muted-foreground">{describeMirrorCards(mirrorCards, tSync)}</p>
        )}

        {/* Accounts another of the user's companies already books (one SEB
            consent covers every company the signer represents). Collapsed by
            default so this company's picker shows this company's accounts;
            expandable because a claim is a strong hint, not proof, and an
            account that belongs here must stay reachable. */}
        {claimedElsewhere.length > 0 && (
          <div>
            <button
              type="button"
              onClick={() => setClaimedOpen((v) => !v)}
              aria-expanded={claimedOpen}
              className="flex min-h-9 items-center gap-1 text-xs text-muted-foreground transition-colors duration-150 hover:text-foreground"
            >
              <ChevronRightIcon
                className={cn('h-3.5 w-3.5 transition-transform duration-150', claimedOpen && 'rotate-90')}
              />
              <span className="tabular-nums" data-ph-mask="">
                {describeClaimedElsewhere(claimedElsewhere, tSync)}
                {selectedClaimedCount > 0 && ` (${t('selected_here', { count: selectedClaimedCount })})`}
              </span>
            </button>
            {claimedOpen && (
              <div className="max-h-[30vh] overflow-y-auto divide-y-hairline">
                {sortedClaimed.map(renderAccountRow)}
              </div>
            )}
            {/* Ticking one is allowed and stays allowed: the app cannot know
                which company is the account's right home. It only says what
                follows, once, when the tick has happened (issue #2647). */}
            {selectedClaimedCount > 0 && (
              <p className="mt-2 text-xs text-muted-foreground">
                {t('claimed_both_books')}
              </p>
            )}
          </div>
        )}

        <DialogFooter>
          {failure && <DialogFailure>{failure}</DialogFailure>}
          <Button
            type="button"
            variant="ghost"
            onClick={() => onOpenChange(false)}
            disabled={isSaving}
          >
            {t('cancel')}
          </Button>
          <Button type="button" onClick={handleSave} disabled={noneSelected} loading={isSaving}>
            {isSaving ? (
              isInitialSelection ? t('saving_and_fetching') : t('saving')
            ) : (
              t('save')
            )}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    </>
  )
}
