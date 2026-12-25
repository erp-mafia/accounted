'use client'

import { vatFilingTaxPeriod } from '@/lib/vat/filing-record'
import { vatReturnToSignHref } from '@/lib/vat/period-selection'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import React, { useState, useEffect, useCallback } from 'react'
import { useLocale, useTranslations } from 'next-intl'
import { useCompanySettings } from '@/lib/reference-data/hooks'
import { Button } from '@/components/ui/button'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { Skeleton } from '@/components/ui/skeleton'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import {
  DestructiveConfirmDialog,
  useDestructiveConfirm,
} from '@/components/ui/destructive-confirm-dialog'
import { ArrowTopRightOnSquareIcon, CheckCircleIcon, EllipsisHorizontalIcon, ExclamationCircleIcon, InformationCircleIcon, PaperAirplaneIcon, SpinnerIcon } from '@/components/icons'
import type { VatPeriodType } from '@/types'
import { formatRedovisare, formatRedovisningsperiod } from '@/lib/skatteverket/format'
import { readVatFilings, vatFilingAfterLock, type VatFiling, type VatLock } from '@/lib/skatteverket/inlamnat'
import { kontrollErrorCount, readKontrollResultat, type SkvKontroll } from '@/lib/skatteverket/kontroll'
import { FilingIdentityError } from '@/lib/invariants/org-number'
import { useCapability, useCompanyOptional } from '@/contexts/CompanyContext'
import { CAPABILITY } from '@/lib/entitlements/keys'
import { BankIdMark } from '@/components/bankid/BankIdMark'
import { UpgradeNote } from '@/components/billing/UpgradeNote'
import { formatAmount, formatDateLong } from '@/lib/utils'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { StatusGlyph } from '@/components/ui/status-glyph'

interface SkatteverketStatus {
  connected: boolean
  expired?: boolean
  canRefresh?: boolean
  scope?: string
  expiresAt?: string
}

/**
 * Codes from /lib/api-client.ts's SkatteverketAuthError that mean "the user
 * needs to reconnect with BankID before this action can succeed". When the API
 * returns one of these codes we flip the local status.expired flag so the
 * expired-session attn line with its "Förnya med BankID" action surfaces,
 * even if the upstream /status endpoint hasn't reflected the change yet.
 */
const AUTH_RECONNECT_CODES = new Set([
  'NOT_CONNECTED',
  'SESSION_EXPIRED',
  'REFRESH_EXHAUSTED',
  'TOKEN_REVOKED',
  'TOKEN_CORRUPTED',
  'MISSING_SCOPE',
])

/** When Skatteverket recorded the filing, in Swedish time: `2026-07-01 10:00`. */
const FILED_AT_FORMAT = new Intl.DateTimeFormat('sv-SE', {
  timeZone: 'Europe/Stockholm',
  dateStyle: 'short',
  timeStyle: 'short',
})

interface SkatteverketPanelProps {
  periodType: VatPeriodType
  year: number
  period: number
  /**
   * Selected räkenskapsår for helårsmoms. The SKV redovisningsperiod for
   * yearly filers is the FY-end month (broken FYs do not end in December),
   * and the `year` prop is not maintained in yearly mode, so both the period
   * id and the fiscal-year end ride along explicitly.
   */
  fiscalPeriodId?: string
  fiscalYearEnd?: { year: number; month: number }
  /**
   * True when the momsdeklaration's filing gate is closed. Blocks
   * validate/submit: SKV only validates internal arithmetic, so a locally
   * broken declaration would pass their checks and still be materially wrong.
   *
   * The panel deliberately owns NO gate logic of its own. The value is
   * `isFilingBlocked(checks)` (`lib/reports/vat-filing-gate.ts`) computed once
   * in VatDeclarationView over the exact same check array that feeds the
   * "Kontroll av underlaget" banner and the stegen counters, so this button
   * can never be enabled while that section claims (or hides) a problem.
   * Never re-derive it here from a narrower source.
   */
  localBlocked: boolean
  /**
   * The rest of "Lämna in" (Ladda ner, Markera som inlämnad or the filed
   * line), rendered after the panel's own primary action so the step is one
   * action row. Rendered on its own when the extension is not enabled.
   */
  actions?: React.ReactNode
  /** The step's single "?" (convention 7), last in the row. */
  help?: React.ReactNode
  /**
   * Called when Skatteverket confirms the period as filed (a kvittens or a
   * beslut was found): the server records the filing, and the owner
   * refetches its filing records so the row stops offering "Markera som
   * inlämnad".
   */
  onFilingConfirmed?: () => void
}

/**
 * One feedback slot: exactly one message at a time, replaced at the end of
 * each action. 'info' is for neutral lookups ("inget utkast hittades"):
 * rendering those as success taught users that green means nothing.
 */
interface Notice {
  kind: 'error' | 'success' | 'info'
  text: string
}

/** What getRedovisare throws when the company has no organisation number. */
const ORG_NUMBER_MISSING = 'org_number_missing'

/**
 * What the panel says when getRedovisare refused, or null for any other
 * failure. `orgNumberMissing` is skv_panel.org_number_missing in the reader's
 * language.
 */
function redovisareNotice(err: unknown, orgNumberMissing: string): Notice | null {
  if (err instanceof FilingIdentityError) return { kind: 'error', text: err.message }
  return err instanceof Error && err.message === ORG_NUMBER_MISSING ? { kind: 'error', text: orgNumberMissing } : null
}

/**
 * In-flight labels (skv_panel.*) for actions with no visible button while
 * running (the overflow-menu actions close the menu on select): rendered as
 * a status row so a slow SKV round-trip is never silent.
 */
const ACTION_IN_FLIGHT_KEYS: Record<string, string> = {
  validate: 'in_flight_validate',
  draft: 'in_flight_draft',
  lock: 'in_flight_lock',
  fetchDraft: 'in_flight_fetch_draft',
  check: 'in_flight_check',
  fetchDecided: 'in_flight_fetch_decided',
  unlock: 'in_flight_unlock',
  delete: 'in_flight_delete',
  disconnect: 'in_flight_disconnect',
}

const SKV_ENABLED = ENABLED_EXTENSION_IDS.has('skatteverket')

/** Whether direct filing exists in this build (the skatteverket extension). */
export const SKATTEVERKET_DIRECT_FILING = SKV_ENABLED

/** "Lämna in" as one row: the primary action, then the step's own actions. */
function ActionRow({ children }: { children: React.ReactNode }) {
  return <div className="flex flex-wrap items-center gap-2">{children}</div>
}

export function SkatteverketPanel(props: SkatteverketPanelProps) {
  if (!SKV_ENABLED) {
    // Core build: no direct filing, but the step's own actions still form
    // the row.
    if (!props.actions && !props.help) return null
    return (
      <ActionRow>
        {props.actions}
        {props.help}
      </ActionRow>
    )
  }
  return <SkatteverketPanelInner {...props} />
}

function SkatteverketPanelInner({
  periodType,
  year,
  period,
  fiscalPeriodId,
  fiscalYearEnd,
  localBlocked,
  actions,
  help,
  onFilingConfirmed,
}: SkatteverketPanelProps) {
  // In yearly mode the year picker is replaced by the räkenskapsår selector,
  // so the `year` prop is stale (stuck at the current year). Every SKV call
  // must target the FY-end year instead.
  const effectiveYear = periodType === 'yearly' && fiscalYearEnd ? fiscalYearEnd.year : year
  const hasSkvCapability = useCapability(CAPABILITY.skatteverket)
  const tSigning = useTranslations('skv_signing')
  const tKontroll = useTranslations('skv_kontroll')
  const t = useTranslations('skv_panel')
  const locale = useLocale()
  const { canWrite, lockedTitle } = useViewerLock()
  const { dialogProps, confirm } = useDestructiveConfirm()
  const [status, setStatus] = useState<SkatteverketStatus | null>(null)
  const [loading, setLoading] = useState(true)
  const [actionLoading, setActionLoading] = useState<string | null>(null)
  const [notice, setNotice] = useState<Notice | null>(null)
  const [kontroller, setKontroller] = useState<SkvKontroll[]>([])
  const [signeringslank, setSigneringslank] = useState<string | null>(null)
  const [submitted, setSubmitted] = useState<VatFiling | null>(null)

  // Per-period SKV state resets when the picker changes (render-phase
  // adjustment): a signing link, kvittens, or kontrollresultat fetched for
  // one period must never render as if it belonged to another. Without this,
  // the visibilitychange auto-check could stamp "Deklarationen har lämnats
  // in" for a different period than the one being signed.
  const periodKey = `${periodType}:${effectiveYear}:${period}:${fiscalPeriodId ?? ''}`
  const [appliedPeriodKey, setAppliedPeriodKey] = useState(periodKey)
  if (appliedPeriodKey !== periodKey) {
    setAppliedPeriodKey(periodKey)
    setKontroller([])
    setSigneringslank(null)
    setSubmitted(null)
    setNotice(null)
  }

  /**
   * Apply an API JSON error result. When the error indicates the SKV session
   * has expired/been revoked/lost scope, immediately reflect that in the
   * local status so the "Förnya session" CTA appears next to the message:
   * the user shouldn't have to wait for /status to catch up.
   * The Skatteverket routes answer a FLAT { error: string, code }, shown
   * verbatim; the dispatcher in front of them refuses with the nested envelope
   * (a viewer's read-only refusal), and `text` is rendered, so an object here
   * takes the whole page down.
   */
  const applyApiError = useCallback((result: { error?: unknown; code?: string } | null) => {
    if (!result?.error) return false
    setNotice({ kind: 'error', text: typeof result.error === 'string' ? result.error : getErrorMessage(result) })
    if (result.code && AUTH_RECONNECT_CODES.has(result.code)) {
      setStatus((prev) => prev ? { ...prev, expired: true } : prev)
    }
    return true
  }, [])

  const fetchStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/extensions/ext/skatteverket/status')
      if (res.ok) {
        const data = await res.json()
        setStatus(data)
      }
    } catch {
      // Extension might not be enabled
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    fetchStatus()

    // Check URL params for OAuth callback results
    const params = new URLSearchParams(window.location.search)
    if (params.get('skv_connected') === 'true') {
      setNotice({ kind: 'success', text: t('connected_notice') })
      fetchStatus()
      // Clean URL
      const url = new URL(window.location.href)
      url.searchParams.delete('skv_connected')
      window.history.replaceState({}, '', url.toString())
    }
    const skvError = params.get('skv_error')
    if (skvError) {
      setNotice({ kind: 'error', text: decodeURIComponent(skvError) })
      const url = new URL(window.location.href)
      url.searchParams.delete('skv_error')
      window.history.replaceState({}, '', url.toString())
    }
  }, [fetchStatus, t])

  const handleConnect = () => {
    // return_to brings the user back to this period, on this step, after the
    // BankID round-trip: the bare page opens on another step, sometimes on
    // another period, where neither the answer nor this panel is. The callback
    // appends skv_connected/skv_error itself.
    const taxPeriod = vatFilingTaxPeriod(periodType, effectiveYear, period, fiscalYearEnd?.month ?? 12)
    window.location.href =
      '/api/extensions/ext/skatteverket/authorize?return_to=' +
      encodeURIComponent(vatReturnToSignHref(taxPeriod))
  }

  const handleDisconnect = async () => {
    setActionLoading('disconnect')
    setNotice(null)
    try {
      const res = await fetch('/api/extensions/ext/skatteverket/disconnect', {
        method: 'POST',
      })
      if (res.ok) {
        setStatus({ connected: false })
        setNotice(null)
        setKontroller([])
        setSigneringslank(null)
        setSubmitted(null)
      } else {
        const result = await res.json().catch(() => ({}))
        if (!applyApiError(result)) {
          setNotice({ kind: 'error', text: t('disconnect_failed_status', { status: res.status }) })
        }
      }
    } catch {
      setNotice({ kind: 'error', text: t('disconnect_failed') })
    } finally {
      setActionLoading(null)
    }
  }

  const handleValidate = async () => {
    if (localBlocked) {
      setNotice({ kind: 'error', text: t('blocked_before_send') })
      return
    }
    setActionLoading('validate')
    setNotice(null)
    setKontroller([])
    try {
      const res = await fetch('/api/extensions/ext/skatteverket/declaration/validate', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ periodType, year: effectiveYear, period, fiscalPeriodId }),
      })
      const result = await res.json()
      if (applyApiError(result)) {
        // surfaced + status updated; nothing more to do
      } else {
        const kontroll = readKontrollResultat(result.data)
        const controls = kontroll?.resultat ?? []
        setKontroller(controls)
        const errorCount = kontrollErrorCount(kontroll)
        if (errorCount > 0) {
          setNotice({ kind: 'error', text: t('validation_errors', { count: errorCount }) })
        } else if (controls.length > 0) {
          // Rimlighetskontroller only: shown in the list below, and the
          // declaration can still be signed (Tjänstebeskrivning 4.1.1.6).
          setNotice({ kind: 'info', text: tKontroll('warnings_only') })
        } else {
          // SKV's OK only confirms arithmetic: it does NOT confirm that the
          // declaration is materially correct. We say so explicitly so the
          // user doesn't read this as a green light for actual filing.
          setNotice({ kind: 'success', text: t('validate_ok') })
        }
      }
    } catch {
      setNotice({ kind: 'error', text: t('validate_failed') })
    } finally {
      setActionLoading(null)
    }
  }

  const handleSaveDraft = async () => {
    if (localBlocked) {
      setNotice({ kind: 'error', text: t('blocked_before_draft') })
      return
    }
    setActionLoading('draft')
    setNotice(null)
    try {
      const res = await fetch('/api/extensions/ext/skatteverket/declaration/draft', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ periodType, year: effectiveYear, period, fiscalPeriodId }),
      })
      const result = await res.json()
      if (applyApiError(result)) {
        // surfaced + status updated; nothing more to do
      } else {
        const kontroll = readKontrollResultat(result.data)
        setKontroller(kontroll?.resultat ?? [])
        const errorCount = kontrollErrorCount(kontroll)
        if (errorCount === 0) {
          setNotice({ kind: 'success', text: t('draft_saved') })
        } else {
          setNotice({ kind: 'error', text: t('draft_saved_with_errors', { count: errorCount }) })
        }
      }
    } catch {
      setNotice({ kind: 'error', text: t('draft_save_failed') })
    } finally {
      setActionLoading(null)
    }
  }

  // Redovisare from the session-cached settings row (lib/reference-data).
  // entity_type falls back to the company row, as /api/settings did.
  const { settings: companySettings } = useCompanySettings()
  const companyEntityType = useCompanyOptional()?.company?.entity_type ?? null
  const getRedovisare = useCallback(async (): Promise<string> => {
    const orgNumber = companySettings?.org_number
    if (!orgNumber) throw new Error(ORG_NUMBER_MISSING)
    return formatRedovisare(orgNumber, companySettings?.entity_type ?? companyEntityType)
  }, [companySettings, companyEntityType])

  const getRedovisningsperiod = useCallback((): string => {
    return formatRedovisningsperiod(periodType, year, period, fiscalYearEnd)
  }, [periodType, year, period, fiscalYearEnd])

  const handleLock = async () => {
    setActionLoading('lock')
    setNotice(null)
    try {
      const res = await fetch(
        `/api/extensions/ext/skatteverket/declaration/lock?redovisare=${encodeURIComponent(
          await getRedovisare()
        )}&redovisningsperiod=${getRedovisningsperiod()}&periodType=${periodType}&year=${effectiveYear}&period=${period}`,
        { method: 'PUT' }
      )
      const result = await res.json()
      if (applyApiError(result)) {
        // surfaced + status updated; nothing more to do
      } else if (result.data?.signeringsLank) {
        setSigneringslank(result.data.signeringsLank)
        setNotice({ kind: 'success', text: t('locked_notice') })
      }
    } catch (err) {
      setNotice(
        redovisareNotice(err, t('org_number_missing')) ?? { kind: 'error', text: t('lock_failed') },
      )
    } finally {
      setActionLoading(null)
    }
  }

  /**
   * One-click filing: the server chains kontrollera -> utkast -> lås and
   * returns the signing link. Stage-aware failures come back with a `stage`
   * discriminator: `validation` stopped before anything was written at SKV,
   * `lock` with `draft_saved` means the draft survives in Eget utrymme and
   * only the lock step needs a retry (available under Fler åtgärder), and
   * `lock` with `locked_without_link` that the draft is locked at Skatteverket
   * but no signing link came back.
   */
  const handleSubmit = async () => {
    if (localBlocked) {
      setNotice({ kind: 'error', text: t('blocked_before_send') })
      return
    }
    setActionLoading('submit')
    setNotice(null)
    setKontroller([])
    try {
      const res = await fetch('/api/extensions/ext/skatteverket/declaration/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ periodType, year: effectiveYear, period, fiscalPeriodId }),
      })
      const result = await res.json()

      if (res.ok && result.data?.signeringsLank) {
        setKontroller(readKontrollResultat(result.data)?.resultat ?? [])
        setSigneringslank(result.data.signeringsLank)
        setNotice({ kind: 'success', text: t('submitted_notice') })
        return
      }

      if (result.stage) {
        const controls = readKontrollResultat(result)?.resultat ?? []
        if (controls.length > 0) setKontroller(controls)
        if (result.stage === 'validation') {
          setNotice({
            kind: 'error',
            text: getErrorMessage(result, { fallback: t('submit_validation_failed') }),
          })
        } else if (result.stage === 'lock' && result.locked_without_link) {
          // Locked at Skatteverket without a signing link: the server's
          // sentence says where to sign, or to unlock and send again. A retry
          // of the lock alone would meet the lock.
          setNotice({ kind: 'error', text: getErrorMessage(result, { fallback: tSigning('locked_without_link') }) })
        } else if (result.stage === 'lock' && result.draft_saved) {
          // The server's sentence says what Skatteverket answered to the
          // lock; how to retry the lock alone is this panel's own.
          setNotice({
            kind: 'error',
            text: `${getErrorMessage(result, { fallback: t('submit_lock_failed') })} ${t('submit_lock_retry')}`,
          })
        } else {
          setNotice({
            kind: 'error',
            text: getErrorMessage(result, { fallback: t('submit_failed') }),
          })
        }
        return
      }

      if (!applyApiError(result)) {
        setNotice({ kind: 'error', text: t('submit_failed') })
      }
    } catch {
      setNotice({ kind: 'error', text: t('submit_failed') })
    } finally {
      setActionLoading(null)
    }
  }

  const handleUnlock = async () => {
    setActionLoading('unlock')
    setNotice(null)
    try {
      const res = await fetch(
        `/api/extensions/ext/skatteverket/declaration/lock?redovisare=${encodeURIComponent(
          await getRedovisare()
        )}&redovisningsperiod=${getRedovisningsperiod()}`,
        { method: 'DELETE' }
      )
      const result = await res.json()
      if (applyApiError(result)) {
        // surfaced + status updated; nothing more to do
      } else {
        setSigneringslank(null)
        setNotice({ kind: 'success', text: t('unlocked_notice') })
      }
    } catch (err) {
      setNotice(
        redovisareNotice(err, t('org_number_missing')) ?? { kind: 'error', text: t('unlock_failed') },
      )
    } finally {
      setActionLoading(null)
    }
  }

  /**
   * `silent` suppresses the "inget hittades" notice: used by the automatic
   * re-check when the tab regains focus after the user signed at SKV, where
   * a recurring "nothing found" message would just be noise.
   */
  const handleCheckSubmitted = useCallback(async (silent = false) => {
    setActionLoading('check')
    setNotice(null)
    try {
      // periodType/year/period let the server complete the period's moms
      // deadline when the filing is confirmed.
      const res = await fetch(
        `/api/extensions/ext/skatteverket/declaration/submitted?redovisare=${encodeURIComponent(
          await getRedovisare()
        )}&redovisningsperiod=${getRedovisningsperiod()}&periodType=${periodType}&year=${effectiveYear}&period=${period}`
      )
      const result = (await res.json()) as { error?: unknown; code?: string; data?: unknown; lock?: VatLock }
      // Skatteverket lists every filing of the period. With a declaration
      // locked for signing, only one filed after the lock is its signature:
      // the others are what a correction corrects (lib/skatteverket/inlamnat.ts).
      const failed = applyApiError(result)
      const filings = failed ? [] : readVatFilings(result.data ?? null)
      const filed = result.lock ? vatFilingAfterLock(filings, result.lock) : (filings[0] ?? null)
      if (failed) {
        // surfaced + status updated; nothing more to do
      } else if (filed) {
        setSubmitted(filed)
        setSigneringslank(null)
        setNotice({ kind: 'success', text: tSigning('filed_notice') })
        onFilingConfirmed?.()
      } else if (filings.length > 0) {
        // The period is filed, but not the declaration waiting for its
        // signature: its link stays, and so does the check on return.
        if (!silent) setNotice({ kind: 'info', text: tSigning('earlier_filing_only') })
        onFilingConfirmed?.()
      } else if (!silent) {
        setNotice({ kind: 'info', text: tSigning('not_found') })
      }
    } catch (err) {
      const notice = redovisareNotice(err, t('org_number_missing'))
      if (notice) {
        setNotice(notice)
      } else if (!silent) {
        setNotice({ kind: 'error', text: t('check_failed') })
      }
    } finally {
      setActionLoading(null)
    }
  }, [applyApiError, getRedovisare, getRedovisningsperiod, periodType, effectiveYear, period, onFilingConfirmed, tSigning, t])

  // While a signing link is outstanding, re-check submission status when the
  // user returns to this tab: signing happens on Skatteverket's site, so the
  // return trip is the natural moment for the kvittens to appear.
  useEffect(() => {
    if (!signeringslank || submitted) return
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible' && actionLoading === null) {
        handleCheckSubmitted(true)
      }
    }
    document.addEventListener('visibilitychange', onVisibilityChange)
    return () => document.removeEventListener('visibilitychange', onVisibilityChange)
  }, [signeringslank, submitted, actionLoading, handleCheckSubmitted])

  // A declaration locked for signing elsewhere (an approved
  // submit_vat_declaration in /pending, or before a reload) waits here with
  // its signing link until the kvittens cron sees it filed (crm#1478). Keyed
  // on the period string: a fresh fiscalYearEnd object must not refetch.
  const storedStatePeriod = getRedovisningsperiod()
  useEffect(() => {
    if (!hasSkvCapability) return
    let ignore = false
    fetch(`/api/extensions/ext/skatteverket/declaration/signing?redovisningsperiod=${storedStatePeriod}`)
      .then((res) => (res.ok ? res.json() : null))
      .then((json: { data?: { signeringsLank?: unknown } | null; expired?: unknown } | null) => {
        if (ignore) return
        const link = json?.data?.signeringsLank
        if (typeof link === 'string') setSigneringslank((current) => current ?? link)
        // Skatteverket deleted the locked draft unsigned after 30 days: its
        // link leads nowhere, and the declaration is sent again from here.
        else if (json?.expired) setNotice((current) => current ?? { kind: 'info', text: tSigning('draft_expired_notice') })
      })
      .catch(() => {
        // Best effort: without the stored state the panel shows what it did before.
      })
    return () => {
      ignore = true
    }
  }, [hasSkvCapability, storedStatePeriod, tSigning])

  const handleDeleteDraft = async () => {
    setActionLoading('delete')
    setNotice(null)
    try {
      const res = await fetch(
        `/api/extensions/ext/skatteverket/declaration/draft?redovisare=${encodeURIComponent(
          await getRedovisare()
        )}&redovisningsperiod=${getRedovisningsperiod()}`,
        { method: 'DELETE' }
      )
      if (res.status === 204 || res.ok) {
        setKontroller([])
        setSigneringslank(null)
        setNotice({ kind: 'success', text: t('draft_deleted') })
      } else {
        const result = await res.json().catch(() => ({}))
        if (!applyApiError(result)) {
          setNotice({ kind: 'error', text: t('delete_failed_status', { status: res.status }) })
        }
      }
    } catch (err) {
      setNotice(
        redovisareNotice(err, t('org_number_missing')) ?? { kind: 'error', text: t('delete_failed') },
      )
    } finally {
      setActionLoading(null)
    }
  }

  const handleFetchDraft = async () => {
    setActionLoading('fetchDraft')
    setNotice(null)
    try {
      const res = await fetch(
        `/api/extensions/ext/skatteverket/declaration/draft?redovisare=${encodeURIComponent(
          await getRedovisare()
        )}&redovisningsperiod=${getRedovisningsperiod()}`
      )
      const result = await res.json()
      if (applyApiError(result)) {
        // surfaced + status updated; nothing more to do
      } else if (!result.data) {
        setNotice({ kind: 'info', text: t('no_draft') })
      } else {
        const summa = result.data?.momsuppgift?.summaMoms
        const summaLabel = summa !== undefined ? `, summaMoms = ${formatAmount(summa)}` : ''
        setNotice({ kind: 'success', text: `${t(result.data?.locked ? 'draft_found_locked' : 'draft_found')}${summaLabel}` })
      }
    } catch (err) {
      setNotice(
        redovisareNotice(err, t('org_number_missing')) ?? { kind: 'error', text: t('fetch_draft_failed') },
      )
    } finally {
      setActionLoading(null)
    }
  }

  const handleFetchDecided = async () => {
    setActionLoading('fetchDecided')
    setNotice(null)
    try {
      const res = await fetch(
        `/api/extensions/ext/skatteverket/declaration/decided?redovisare=${encodeURIComponent(
          await getRedovisare()
        )}&redovisningsperiod=${getRedovisningsperiod()}&periodType=${periodType}&year=${effectiveYear}&period=${period}`
      )
      const result = await res.json()
      if (applyApiError(result)) {
        // surfaced + status updated; nothing more to do
      } else if (!result.data) {
        setNotice({ kind: 'info', text: t('no_decision') })
      } else {
        const tid = result.data?.beslutadTidpunkt
        setNotice({
          kind: 'success',
          text: tid ? t('decision_found_at', { date: formatDateLong(tid, locale) }) : t('decision_found'),
        })
        onFilingConfirmed?.()
      }
    } catch (err) {
      setNotice(
        redovisareNotice(err, t('org_number_missing')) ?? { kind: 'error', text: t('fetch_decided_failed') },
      )
    } finally {
      setActionLoading(null)
    }
  }

  const handleDeleteDraftConfirmed = async () => {
    const ok = await confirm({
      title: t('delete_confirm_title'),
      description: t('delete_confirm_description'),
      confirmLabel: t('delete_confirm_label'),
    })
    if (!ok) return
    await handleDeleteDraft()
  }

  const handleDisconnectConfirmed = async () => {
    const ok = await confirm({
      title: t('disconnect_confirm_title'),
      description: t('disconnect_confirm_description'),
      confirmLabel: t('disconnect_confirm_label'),
    })
    if (!ok) return
    await handleDisconnect()
  }

  const signingBlock = signeringslank ? (
    <div className="rounded-lg p-3 space-y-2 bg-control shadow-raised">
      <p className="text-sm font-medium">{tSigning('awaiting_title')}</p>
      <p className="text-xs text-muted-foreground">{t('signing_hint')}</p>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" asChild className="gap-2">
          <a href={signeringslank} target="_blank" rel="noopener noreferrer">
            <ArrowTopRightOnSquareIcon className="h-4 w-4" />
            {tSigning('sign_action')}
          </a>
        </Button>
        <Button
          variant="outline"
          onClick={() => handleCheckSubmitted()}
          disabled={actionLoading !== null}
          loading={actionLoading === 'check'}
        >
          {actionLoading !== 'check' && <CheckCircleIcon className="h-4 w-4" />}
          {t('check_filing')}
        </Button>
      </div>
    </div>
  ) : null

  if (loading) {
    // The primary action's silhouette in the row, so the row does not change
    // shape once the connection status lands.
    return (
      <section aria-busy>
        <ActionRow>
          <Skeleton className="h-8 w-44 rounded-md" />
          {actions}
          {help}
        </ActionRow>
      </section>
    )
  }

  // Paywall: direct API submission is the paid convenience; manual filing at
  // skatteverket.se stays free (Ladda ner in the same row). Rendered BEFORE
  // the connected check so a company that connected during trial sees the
  // upsell instead of action buttons that would 403. The action stays on
  // screen, disabled, with the note saying why (UpgradeNote's contract).
  if (!hasSkvCapability) {
    return (
      <section className="space-y-3">
        <ActionRow>
          <Button disabled className="gap-2">
            <PaperAirplaneIcon className="h-4 w-4" />
            {t('send')}
          </Button>
          {actions}
          {help}
        </ActionRow>
        <UpgradeNote>{t('upgrade_note')}</UpgradeNote>
      </section>
    )
  }

  // Not connected. The momsdeklaration can be filed manually with no
  // connection (Ladda ner in the same row); connecting is an optional
  // convenience for submitting directly from Accounted. Why and how lives
  // behind the step's "?".
  if (!status?.connected) {
    return (
      <section className="space-y-3">
        <ActionRow>
          <Button onClick={handleConnect} className="gap-2" disabled={!canWrite} title={lockedTitle}>
            <BankIdMark size={16} className="invert dark:invert-0" />
            {t('connect')}
          </Button>
          {actions}
          {help}
        </ActionRow>
        {/* Signing needs no connection here: it happens at Skatteverket. */}
        {signingBlock}
        {notice?.kind === 'error' && (
          <div
            role="alert"
            className="flex items-start gap-2 text-sm text-destructive bg-destructive/5 rounded-lg p-3"
          >
            <ExclamationCircleIcon className="h-4 w-4 mt-1 shrink-0" />
            <span>{notice.text}</span>
          </div>
        )}
      </section>
    )
  }

  // Connected: show actions
  const hasErrors = kontroller.some(k => k.status === 'ERROR')

  return (
    <section className="space-y-4">
      <div>
        {/* Forward lifecycle: one primary action, then the step's own
            actions. The individual steps, read-only lookups and recovery
            live in the overflow menu; what Skicka does is behind the step's
            "?". Connected is the normal state, so it is not announced; the
            expired session is the exception and gets the attn sentence. */}
        <ActionRow>
          <Button
            onClick={handleSubmit}
            disabled={!canWrite || localBlocked || actionLoading !== null}
            title={lockedTitle}
            loading={actionLoading === 'submit'}
          >
            {actionLoading !== 'submit' && <PaperAirplaneIcon className="h-4 w-4" />}
            {t('send')}
          </Button>
          {actions}
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon" aria-label={t('more_actions')}>
                <EllipsisHorizontalIcon className="h-4 w-4" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-72">
              {/* The demoted step-by-step actions: the visible surface is
                  the one-click "Skicka till Skatteverket" button; these
                  remain for partial retries (e.g. lock-only after a lock
                  failure) and for users who want to inspect each step. */}
              <DropdownMenuLabel>{t('menu_steps')}</DropdownMenuLabel>
              <DropdownMenuItem
                disabled={localBlocked || actionLoading !== null}
                onSelect={() => handleValidate()}
              >
                <div>
                  <p>{t('menu_validate')}</p>
                  <p className="text-xs text-muted-foreground">{t('menu_validate_hint')}</p>
                </div>
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!canWrite || localBlocked || actionLoading !== null}
                onSelect={() => handleSaveDraft()}
              >
                <div>
                  <p>{t('menu_save_draft')}</p>
                  <p className="text-xs text-muted-foreground">{t('menu_save_draft_hint')}</p>
                </div>
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!canWrite || actionLoading !== null}
                onSelect={() => handleLock()}
              >
                <div>
                  <p>{t('menu_lock')}</p>
                  <p className="text-xs text-muted-foreground">{t('menu_lock_hint')}</p>
                </div>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuLabel>{t('menu_status')}</DropdownMenuLabel>
              <DropdownMenuItem
                disabled={actionLoading !== null}
                onSelect={() => handleFetchDraft()}
              >
                <div>
                  <p>{t('menu_fetch_draft')}</p>
                  <p className="text-xs text-muted-foreground">{t('menu_fetch_draft_hint')}</p>
                </div>
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={actionLoading !== null}
                onSelect={() => handleCheckSubmitted()}
              >
                <div>
                  <p>{t('check_filing')}</p>
                  <p className="text-xs text-muted-foreground">{t('menu_check_hint')}</p>
                </div>
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={actionLoading !== null}
                onSelect={() => handleFetchDecided()}
              >
                <div>
                  <p>{t('menu_fetch_decided')}</p>
                  <p className="text-xs text-muted-foreground">{t('menu_fetch_decided_hint')}</p>
                </div>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuLabel>{t('menu_recovery')}</DropdownMenuLabel>
              <DropdownMenuItem
                disabled={!canWrite || actionLoading !== null}
                onSelect={() => handleUnlock()}
              >
                <div>
                  <p>{t('menu_unlock')}</p>
                  <p className="text-xs text-muted-foreground">{t('menu_unlock_hint')}</p>
                </div>
              </DropdownMenuItem>
              <DropdownMenuItem
                disabled={!canWrite || actionLoading !== null}
                onSelect={() => handleDeleteDraftConfirmed()}
              >
                <div>
                  <p>{t('menu_delete')}</p>
                  <p className="text-xs text-muted-foreground">{t('menu_delete_hint')}</p>
                </div>
              </DropdownMenuItem>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                disabled={!canWrite || actionLoading !== null}
                onSelect={() => handleDisconnectConfirmed()}
                className="text-destructive focus:text-destructive"
              >
                <div>
                  <p>{t('menu_disconnect')}</p>
                  <p className="text-xs text-muted-foreground">{t('menu_disconnect_hint')}</p>
                </div>
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
          {help}
        </ActionRow>
        {status.expired && (
          <p className="mt-2 text-xs leading-5 text-attn">
            {t('session_expired')}{' '}
            <button
              type="button"
              onClick={handleConnect}
              disabled={!canWrite}
              title={lockedTitle}
              className="underline underline-offset-[3px] hover:opacity-80"
            >
              {t('renew')}
            </button>
          </p>
        )}
      </div>
      <div className="space-y-4">
        {/* In-flight status for overflow-menu actions: their menu closes on
            select, so this row is the only visible sign of work. */}
        {actionLoading && ACTION_IN_FLIGHT_KEYS[actionLoading] && (
          <div
            role="status"
            aria-live="polite"
            className="flex items-center gap-2 text-sm text-muted-foreground"
          >
            <SpinnerIcon className="h-4 w-4 animate-spin" />
            {t(ACTION_IN_FLIGHT_KEYS[actionLoading])}
          </div>
        )}

        {/* Single feedback slot: errors are assertive alerts, success/info are
            polite status messages on the neutral surface. */}
        {notice && (
          notice.kind === 'error' ? (
            <div
              role="alert"
              className="flex items-start gap-2 text-sm text-destructive bg-destructive/5 rounded-lg p-3"
            >
              <ExclamationCircleIcon className="h-4 w-4 mt-1 shrink-0" />
              <span>{notice.text}</span>
            </div>
          ) : (
            <div
              role="status"
              aria-live="polite"
              className="flex items-start gap-2 text-sm rounded-lg p-3 bg-control shadow-raised"
            >
              {notice.kind === 'success' ? (
                <CheckCircleIcon className="h-4 w-4 mt-1 shrink-0 text-success" />
              ) : (
                <InformationCircleIcon className="h-4 w-4 mt-1 shrink-0 text-muted-foreground" />
              )}
              <span>{notice.text}</span>
            </div>
          )
        )}

        {/* Validation results from Skatteverket */}
        {kontroller.length > 0 && (
          <div className="space-y-2">
            <h3 className="font-sans text-xs font-medium text-muted-foreground">{t('validation_results')}</h3>
            {kontroller.map((k, i) => (
              <div
                key={`${k.kod}-${i}`}
                className="flex items-start gap-2 text-[13px] leading-5 text-foreground/80"
              >
                <StatusGlyph tone={k.status === 'ERROR' ? 'error' : 'warning'} className="mt-[3px]" />
                <div>
                  <span className="font-mono text-xs mr-2">{k.kod}</span>
                  {k.beskrivning}
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Submitted confirmation: a normal state, so muted text (convention
            12), never a green box. */}
        {submitted && (
          <p role="status" className="text-[13px] leading-5 text-muted-foreground tabular-nums">
            {tSigning('filed')}
            {submitted.filedAt && ` ${FILED_AT_FORMAT.format(new Date(submitted.filedAt))}`}
            {submitted.kvittensnummer && (
              <>
                {` · ${tSigning('kvittens_label')} `}
                <span className="font-mono">{submitted.kvittensnummer}</span>
              </>
            )}
          </p>
        )}

        {/* Signing link */}
        {signingBlock}

        {/* Visible disabled-state explanations: title attributes never show
            on disabled buttons. */}
        {localBlocked && (
          <p className="text-sm text-destructive">{t('blocked_step_one')}</p>
        )}
        {hasErrors && !localBlocked && (
          <p className="text-sm text-muted-foreground">{t('validation_errors_block')}</p>
        )}
      </div>
      <DestructiveConfirmDialog {...dialogProps} />
    </section>
  )
}
