'use client'

import { useCallback, useEffect, useMemo, useState, type ReactNode } from 'react'
import { useTranslations } from 'next-intl'
import { hasEnded, todayIsoStockholm } from '@/lib/dates/iso'
import { useFormat } from '@/lib/hooks/use-format'
import {
  ArrowDownOnSquareIcon,
  CheckCircleIcon,
  DocumentIcon,
  ExclamationCircleIcon,
  LockClosedIcon,
} from '@/components/icons'
import { AttnLine } from '@/components/ui/attn-line'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton, LateReveal } from '@/components/ui/skeleton'
import { LoadError } from '@/components/ui/empty-state'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { useBranding } from '@/lib/branding/brand-context'
import { cn } from '@/lib/utils'
import type { AnnualReportCapabilities } from '@/lib/bokslut/arsredovisning/capabilities'
import type {
  AnnualReportComplianceIssue,
  AnnualReportProfile,
  AnnualReportValidationResult,
  AnnualReportVersionSummary,
} from '@/lib/bokslut/arsredovisning/compliance-types'
import {
  stepForIssue,
  type AnnualReportNextAction,
  type AnnualReportStepKey,
} from '@/lib/bokslut/arsredovisning/workflow-steps'
import { StepSectionHeader, annualReportStepAnchor } from '@/components/bokslut/StepSectionHeader'
import type { ArsredovisningData } from '@/lib/bokslut/arsredovisning/types'
import { AUDITOR_OPINIONS } from '@/lib/bokslut/arsredovisning/workflow-schemas'

interface ComplianceResponse {
  profile: AnnualReportProfile
  eligibility: {
    k2_eligible: boolean
    digital_filing_eligible: boolean
    size_classification: 'smaller' | 'larger' | 'unknown'
    issues: AnnualReportComplianceIssue[]
    digital_issues: AnnualReportComplianceIssue[]
  }
  validation: AnnualReportValidationResult
  capabilities: AnnualReportCapabilities
  report_summary: {
    proposed_dividend: number
    distributable_equity: number
  }
}

/** What the page needs from the compliance check to derive the steps, and what it can offer. */
export interface AnnualReportComplianceSummary {
  issues: AnnualReportComplianceIssue[]
  signerRosterConfirmed: boolean
  capabilities: AnnualReportCapabilities
}

interface AnnualReportStudioProps {
  periodId: string
  periodStart: string
  periodEnd: string
  framework: 'k2' | 'k3'
  /**
   * K3 only: the server's release answer for the report (report.k3_release).
   * Anything but 'final' is a granskningsutkast. Read from the report, not a
   * flag in the browser: a company's own K3 switch is known to the server only.
   */
  k3Release: ArsredovisningData['k3_release']
  hasUnsavedNarrative: boolean
  /** What to save first when it is not a text (an open form with a Spara of its own). */
  unsavedNote?: string
  narrativeRevision: string | null
  /**
   * Bumped by the page after a change the server reacts to: adding or
   * removing a signer clears the roster confirmation.
   */
  refreshKey?: number
  /**
   * The inputs of step 3 (texts, disclosures, notes) and step 4 (board and
   * VD), owned by the page. Each is followed by what is still missing in
   * that step and the step's confirm button, so a step's inputs, its open
   * points and its action sit together in page order.
   */
  contentSection: ReactNode
  boardSection: ReactNode
  /** The "?" beside the step 3 and step 4 headings: each step's intro and § references. */
  contentHelp?: ReactNode
  boardHelp?: ReactNode
  /** The next action on the page: only its button gets the primary style. */
  primaryAction: AnnualReportNextAction | null
  onVersionsChanged?: (versions: AnnualReportVersionSummary[]) => void
  /** After a lock: a new version may hold new signer slots (a copy of the locked roster). */
  onLocked?: () => void
  /** The compliance check once it has loaded, null while loading. */
  onComplianceChanged?: (summary: AnnualReportComplianceSummary | null) => void
}

function IssueList({ issues }: { issues: AnnualReportComplianceIssue[] }) {
  if (issues.length === 0) return null
  return (
    <ul className="space-y-3">
      {issues.map((issue, index) => (
        <li key={`${issue.code}-${index}`} className="flex gap-3 text-sm">
          <ExclamationCircleIcon className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <div>
            <p>{issue.message}</p>
            {issue.remediation && <p className="mt-1 text-xs text-muted-foreground">{issue.remediation}</p>}
          </div>
        </li>
      ))}
    </ul>
  )
}

type NullableBoolean = boolean | null

function BooleanQuestion({
  id,
  label,
  value,
  onChange,
}: {
  id: string
  label: string
  value: NullableBoolean
  onChange: (value: NullableBoolean) => void
}) {
  const t = useTranslations('annualReportStudio')
  return (
    <div className="space-y-2">
      <Label htmlFor={id}>{label}</Label>
      <Select
        value={value === null ? '' : value ? 'yes' : 'no'}
        onValueChange={(next) => onChange(next === 'yes')}
      >
        <SelectTrigger id={id}>
          <SelectValue placeholder={t('choose')} />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="no">{t('no')}</SelectItem>
          <SelectItem value="yes">{t('yes')}</SelectItem>
        </SelectContent>
      </Select>
    </div>
  )
}

/** RowFailure keys: one per action row of the studio. */
const SCOPE_ROW = 'scope'
const CONTENT_ROW = 'content'
const ROSTER_ROW = 'roster'
const SNAPSHOT_ROW = 'snapshot'
const LOCK_ROW = 'lock'

export function AnnualReportStudio({
  periodId,
  periodStart,
  periodEnd,
  framework,
  k3Release,
  hasUnsavedNarrative,
  unsavedNote,
  narrativeRevision,
  refreshKey = 0,
  contentSection,
  boardSection,
  contentHelp,
  boardHelp,
  primaryAction,
  onVersionsChanged,
  onLocked,
  onComplianceChanged,
}: AnnualReportStudioProps) {
  const t = useTranslations('annualReportStudio')
  const tSteps = useTranslations('annualReportSteps')
  const tCommon = useTranslations('common')
  const { appName } = useBranding()
  const { formatDateLong } = useFormat()
  // A year still running is not locked: its bokslut is not booked yet (the flow's step 8 holds the same).
  const [today] = useState(() => todayIsoStockholm())
  const yearEnded = hasEnded(periodEnd, today)
  const { toast } = useToast()
  const { canWrite, lockedTitle } = useViewerLock()
  const [compliance, setCompliance] = useState<ComplianceResponse | null>(null)
  // The last load's failure, said in the page (Stil v3 states), never a toast.
  const [loadError, setLoadError] = useState<string | null>(null)
  const [profile, setProfile] = useState<AnnualReportProfile | null>(null)
  const [versions, setVersions] = useState<AnnualReportVersionSummary[]>([])
  const [saving, setSaving] = useState(false)
  const [creatingVersion, setCreatingVersion] = useState<'snapshot' | 'finalize' | null>(null)
  // A failed save, confirm, draft or lock says so under the button that was pressed (RowFailure).
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  const saveFirst = unsavedNote ?? t('save_content_first')

  const complianceUrl = `/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning/compliance`
  const versionsUrl = `/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning/versions`

  // Reloads keep the current sections on screen: the page's own inputs
  // render inside this component, so a skeleton swap on every save would
  // unmount them and jump the scroll position.
  const load = useCallback(async () => {
    try {
      const [complianceResponse, versionsResponse] = await Promise.all([
        fetch(complianceUrl),
        fetch(versionsUrl),
      ])
      const [complianceBody, versionsBody] = await Promise.all([
        complianceResponse.json(),
        versionsResponse.json(),
      ])
      if (!complianceResponse.ok) throw new Error(getUserErrorMessage(complianceBody.error))
      if (!versionsResponse.ok) throw new Error(getUserErrorMessage(versionsBody.error))
      setCompliance(complianceBody.data as ComplianceResponse)
      setProfile((complianceBody.data as ComplianceResponse).profile)
      const nextVersions = (versionsBody.data ?? []) as AnnualReportVersionSummary[]
      setVersions(nextVersions)
      onVersionsChanged?.(nextVersions)
      setLoadError(null)
    } catch (err) {
      setLoadError(err instanceof Error ? getUserErrorMessage(err) : t('load_error'))
    }
  }, [complianceUrl, versionsUrl, onVersionsChanged, t])

  useEffect(() => {
    void load()
  }, [load, narrativeRevision, refreshKey])

  const showNewK2Questions =
    periodStart > '2025-12-31' || (periodStart > '2025-06-30' && periodEnd >= '2026-12-31')
  const blockingIssues = useMemo(
    () => compliance?.validation.issues.filter((issue) => issue.severity === 'error') ?? [],
    [compliance],
  )
  const issuesFor = (step: AnnualReportStepKey) =>
    blockingIssues.filter((issue) => stepForIssue(issue) === step)
  // The page derives the steps from this, so it must stay null (not "no
  // issues") while the check is still loading.
  useEffect(() => {
    onComplianceChanged?.(
      compliance
        ? {
            issues: compliance.validation.issues,
            signerRosterConfirmed: Boolean(compliance.profile.signer_roster_confirmed_at),
            capabilities: compliance.capabilities,
          }
        : null,
    )
  }, [compliance, onComplianceChanged])
  const digitalOnlyIssues = useMemo(() => {
    const generalCodes = new Set(compliance?.validation.issues.map((issue) => issue.code) ?? [])
    return (
      compliance?.eligibility.digital_issues.filter((issue) => !generalCodes.has(issue.code)) ?? []
    )
  }, [compliance])

  const updateProfile = <K extends keyof AnnualReportProfile>(
    key: K,
    value: AnnualReportProfile[K],
  ) => {
    setProfile((current) => (current ? { ...current, [key]: value } : current))
  }

  const saveProfile = async () => {
    clearRowFailure()
    if (!profile) return
    setSaving(true)
    try {
      const response = await fetch(complianceUrl, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          is_public_limited_company: profile.is_public_limited_company,
          is_in_liquidation: profile.is_in_liquidation,
          securities_traded_on_regulated_market:
            profile.securities_traded_on_regulated_market,
          is_parent_company: profile.is_parent_company,
          parent_group_size: profile.is_parent_company ? profile.parent_group_size : null,
          prepares_consolidated_accounts: profile.is_parent_company
            ? profile.prepares_consolidated_accounts
            : null,
          has_foreign_branch: profile.has_foreign_branch,
          has_crypto_assets: profile.has_crypto_assets,
          has_share_based_payments: profile.has_share_based_payments,
          has_convertible_debt: profile.has_convertible_debt,
          building_revenue_share_pct: profile.building_revenue_share_pct,
          has_material_deferred_tax: profile.has_material_deferred_tax,
          ...(framework === 'k3'
            ? {
                previous_year_framework: profile.previous_year_framework,
                has_other_temporary_differences: profile.has_other_temporary_differences,
              }
            : {}),
          reporting_currency: profile.reporting_currency,
          auditor_report_required: profile.auditor_report_required,
          auditor_report_included: profile.auditor_report_included,
          auditor_firm_name: profile.auditor_firm_name,
          auditor_opinion: profile.auditor_opinion,
          dividend_prudence_confirmed: profile.dividend_prudence_confirmed,
          k2_assessment_confirmed: true,
        }),
      })
      const body = await response.json()
      if (!response.ok) throw new Error(getUserErrorMessage(body.error))
      const next = body.data as ComplianceResponse
      setCompliance(next)
      setProfile(next.profile)
      toast({ title: t('scope_saved') })
    } catch (err) {
      failRow(SCOPE_ROW, err instanceof Error ? `${t('save_error')}: ${getUserErrorMessage(err)}` : t('save_error'))
    } finally {
      setSaving(false)
    }
  }

  const confirmNarrative = async () => {
    clearRowFailure()
    if (hasUnsavedNarrative) {
      failRow(CONTENT_ROW, saveFirst)
      return
    }
    setSaving(true)
    try {
      const response = await fetch(complianceUrl, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ narrative_confirmed: true }),
      })
      const body = await response.json()
      if (!response.ok) throw new Error(getUserErrorMessage(body.error))
      const next = body.data as ComplianceResponse
      setCompliance(next)
      setProfile(next.profile)
      toast({ title: t('content_confirmed') })
    } catch (err) {
      failRow(CONTENT_ROW, err instanceof Error ? `${t('save_error')}: ${getUserErrorMessage(err)}` : t('save_error'))
    } finally {
      setSaving(false)
    }
  }

  const confirmSignerRoster = async () => {
    clearRowFailure()
    setSaving(true)
    try {
      const response = await fetch(complianceUrl, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ signer_roster_confirmed: true }),
      })
      const body = await response.json()
      if (!response.ok) throw new Error(getUserErrorMessage(body.error))
      const next = body.data as ComplianceResponse
      setCompliance(next)
      setProfile(next.profile)
      toast({ title: t('signer_roster_confirmed') })
    } catch (err) {
      failRow(ROSTER_ROW, err instanceof Error ? `${t('save_error')}: ${getUserErrorMessage(err)}` : t('save_error'))
    } finally {
      setSaving(false)
    }
  }

  const createVersion = async (action: 'snapshot' | 'finalize') => {
    clearRowFailure()
    if (hasUnsavedNarrative) {
      failRow(action === 'finalize' ? LOCK_ROW : SNAPSHOT_ROW, saveFirst)
      return
    }
    setCreatingVersion(action)
    try {
      const response = await fetch(versionsUrl, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ action }),
      })
      const body = await response.json()
      if (!response.ok) {
        if (body.error?.details?.issues) {
          setCompliance((current) =>
            current
              ? { ...current, validation: body.error.details as AnnualReportValidationResult }
              : current,
          )
        }
        throw new Error(getUserErrorMessage(body.error))
      }
      toast({ title: action === 'finalize' ? t('version_locked') : t('snapshot_created') })
      await load()
      if (action === 'finalize') onLocked?.()
    } catch (err) {
      const title = action === 'finalize' ? t('lock_error') : t('snapshot_error')
      failRow(action === 'finalize' ? LOCK_ROW : SNAPSHOT_ROW, err instanceof Error ? `${title}: ${getUserErrorMessage(err)}` : title)
    } finally {
      setCreatingVersion(null)
    }
  }

  const ready = compliance !== null && profile !== null
  const variantFor = (action: AnnualReportNextAction) =>
    primaryAction === action ? ('default' as const) : ('outline' as const)
  const skeleton = (
    <LateReveal className="space-y-3 px-1 py-6" aria-label={t('loading')}>
      <Skeleton className="h-4 w-1/3" />
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-5/6" />
      <Skeleton className="h-4 w-2/3" />
    </LateReveal>
  )

  // Step 2 as it will stand: the intro line and its fields, two to a row (a
  // 16px label over the control). The K2 and K3 questions are known up front.
  const scopeFields = 6 + (framework === 'k3' ? 2 : 0) + (framework === 'k2' && showNewK2Questions ? 6 : 0)
  const scopeSkeleton = (
    <LateReveal className="px-1" aria-label={t('loading')}>
      <Skeleton className="h-5 w-2/3" />
      <div className="grid max-w-[760px] gap-4 pt-4 md:grid-cols-2">
        {Array.from({ length: scopeFields }, (_, i) => (
          <div key={i} className="space-y-2">
            <Skeleton className="h-4 w-40" />
            <Skeleton className="h-8 w-full rounded-md pointer-coarse:h-10" />
          </div>
        ))}
      </div>
    </LateReveal>
  )
  // Steps 3 and 4 stand under step 2, whose height is the check's answer
  // (the questions, then one row per open point): they come with it, so the
  // fields never move while someone types in them.
  const settled = ready || Boolean(loadError)

  return (
    <div className="space-y-8">
      {/* A failed reload keeps the sections on screen and takes the page's
          one attention line; a failed first load says so in the first step. */}
      {ready && loadError ? (
        <div className="px-1">
          <AttnLine action={{ label: tCommon('retry'), onClick: () => void load() }}>
            {tCommon('refresh_failed')}
          </AttnLine>
        </div>
      ) : framework === 'k3' && k3Release !== 'final' ? (
        <div className="px-1">
          <AttnLine>{t('k3_draft_notice')}</AttnLine>
        </div>
      ) : null}

      <section id={annualReportStepAnchor('scope')} className="scroll-mt-24">
        <StepSectionHeader step="scope" title={t('scope_title')} />
        {!ready ? (
          loadError ? (
            <LoadError title={t('load_error')} description={loadError} onRetry={() => void load()} />
          ) : (
            scopeSkeleton
          )
        ) : (
          <>
            <p className="px-1 text-sm text-muted-foreground">{t('scope_description', { appName })}</p>
            <div className="max-w-[760px] space-y-6 px-1 pt-4">
              <div className="grid gap-4 md:grid-cols-2">
                <BooleanQuestion
                  id="ar-public"
                  label={t('public_company')}
                  value={profile.is_public_limited_company}
                  onChange={(value) => updateProfile('is_public_limited_company', value)}
                />
                <BooleanQuestion
                  id="ar-liquidation"
                  label={t('in_liquidation')}
                  value={profile.is_in_liquidation}
                  onChange={(value) => updateProfile('is_in_liquidation', value)}
                />
                <BooleanQuestion
                  id="ar-listed"
                  label={t('listed_securities')}
                  value={profile.securities_traded_on_regulated_market}
                  onChange={(value) => updateProfile('securities_traded_on_regulated_market', value)}
                />
                <BooleanQuestion
                  id="ar-parent"
                  label={t('parent_company')}
                  value={profile.is_parent_company}
                  onChange={(value) => updateProfile('is_parent_company', value)}
                />
                <BooleanQuestion
                  id="ar-audit"
                  label={t('audit_required')}
                  value={profile.auditor_report_required}
                  onChange={(value) => updateProfile('auditor_report_required', value)}
                />
                <div className="space-y-2">
                  <Label htmlFor="ar-reporting-currency">{t('reporting_currency')}</Label>
                  <Select
                    value={profile.reporting_currency}
                    onValueChange={(next) =>
                      updateProfile(
                        'reporting_currency',
                        next as AnnualReportProfile['reporting_currency'],
                      )
                    }
                  >
                    <SelectTrigger id="ar-reporting-currency">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="SEK">SEK</SelectItem>
                      <SelectItem value="EUR">EUR</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                {profile.auditor_report_required && (
                  <BooleanQuestion
                    id="ar-auditor-report-included"
                    label={t('auditor_report_included')}
                    value={profile.auditor_report_included}
                    onChange={(value) => updateProfile('auditor_report_included', Boolean(value))}
                  />
                )}
                {/* The revisorspåteckning (ABL 9 kap. 28 §): the revisor sits in
                    the signer roster; the firm and what the revisionsberättelse
                    says belong to the year. */}
                {profile.auditor_report_required && (
                  <div className="space-y-2">
                    <Label htmlFor="ar-auditor-firm">{t('auditor_firm_name')}</Label>
                    <Input
                      id="ar-auditor-firm"
                      value={profile.auditor_firm_name ?? ''}
                      maxLength={200}
                      placeholder={t('auditor_firm_name_placeholder')}
                      onChange={(event) => updateProfile('auditor_firm_name', event.target.value || null)}
                    />
                  </div>
                )}
                {profile.auditor_report_required && (
                  <div className="space-y-2">
                    <Label htmlFor="ar-auditor-opinion">{t('auditor_opinion')}</Label>
                    <Select
                      value={profile.auditor_opinion ?? ''}
                      onValueChange={(next) =>
                        updateProfile('auditor_opinion', (next || null) as AnnualReportProfile['auditor_opinion'])
                      }
                    >
                      <SelectTrigger id="ar-auditor-opinion">
                        <SelectValue placeholder={t('auditor_opinion_unanswered')} />
                      </SelectTrigger>
                      <SelectContent>
                        {AUDITOR_OPINIONS.map((opinion) => (
                          <SelectItem key={opinion} value={opinion}>
                            {t(`auditor_opinion_options.${opinion}`)}
                          </SelectItem>
                        ))}
                      </SelectContent>
                    </Select>
                  </div>
                )}
              </div>

              {profile.is_parent_company && (
                <div className="grid gap-4 border-t-hairline pt-4 md:grid-cols-2">
                  <div className="space-y-2">
                    <Label htmlFor="ar-group-size">{t('group_size')}</Label>
                    <Select
                      value={profile.parent_group_size ?? ''}
                      onValueChange={(next) =>
                        updateProfile(
                          'parent_group_size',
                          next as AnnualReportProfile['parent_group_size'],
                        )
                      }
                    >
                      <SelectTrigger id="ar-group-size">
                        <SelectValue placeholder={t('choose')} />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="small">{t('group_small')}</SelectItem>
                        <SelectItem value="large">{t('group_large')}</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                  <BooleanQuestion
                    id="ar-consolidated"
                    label={t('consolidated_accounts')}
                    value={profile.prepares_consolidated_accounts}
                    onChange={(value) => updateProfile('prepares_consolidated_accounts', value)}
                  />
                </div>
              )}

              {framework === 'k3' && (
                <div className="space-y-4 border-t-hairline pt-4">
                  <p className="text-sm font-medium">{t('k3_scope_title')}</p>
                  <div className="grid gap-4 md:grid-cols-2">
                    <div className="space-y-2">
                      <Label htmlFor="ar-previous-framework">{t('previous_year_framework')}</Label>
                      <Select
                        value={profile.previous_year_framework ?? ''}
                        onValueChange={(next) =>
                          updateProfile(
                            'previous_year_framework',
                            next as AnnualReportProfile['previous_year_framework'],
                          )
                        }
                      >
                        <SelectTrigger id="ar-previous-framework">
                          <SelectValue placeholder={t('choose')} />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="k3">{t('previous_year_k3')}</SelectItem>
                          <SelectItem value="k2">{t('previous_year_k2')}</SelectItem>
                          <SelectItem value="none">{t('previous_year_none')}</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                    <BooleanQuestion
                      id="ar-other-temporary-differences"
                      label={t('other_temporary_differences')}
                      value={profile.has_other_temporary_differences}
                      onChange={(value) => updateProfile('has_other_temporary_differences', value)}
                    />
                  </div>
                </div>
              )}

              {framework === 'k2' && showNewK2Questions && (
                <div className="space-y-4 border-t-hairline pt-4">
                  <p className="text-sm font-medium">{t('k2_2026_title')}</p>
                  <div className="grid gap-4 md:grid-cols-2">
                    <BooleanQuestion id="ar-foreign-branch" label={t('foreign_branch')} value={profile.has_foreign_branch} onChange={(value) => updateProfile('has_foreign_branch', value)} />
                    <BooleanQuestion id="ar-crypto" label={t('crypto_assets')} value={profile.has_crypto_assets} onChange={(value) => updateProfile('has_crypto_assets', value)} />
                    <BooleanQuestion id="ar-share-payments" label={t('share_payments')} value={profile.has_share_based_payments} onChange={(value) => updateProfile('has_share_based_payments', value)} />
                    <BooleanQuestion id="ar-convertible" label={t('convertible_debt')} value={profile.has_convertible_debt} onChange={(value) => updateProfile('has_convertible_debt', value)} />
                    <BooleanQuestion id="ar-deferred-tax" label={t('material_deferred_tax')} value={profile.has_material_deferred_tax} onChange={(value) => updateProfile('has_material_deferred_tax', value)} />
                    <div className="space-y-2">
                      <Label htmlFor="ar-building-revenue">{t('building_revenue')}</Label>
                      <Input
                        id="ar-building-revenue"
                        type="number"
                        min={0}
                        max={100}
                   
                        value={profile.building_revenue_share_pct ?? ''}
                        onChange={(event) =>
                          updateProfile(
                            'building_revenue_share_pct',
                            event.target.value === '' ? null : Number(event.target.value),
                          )
                        }
                      />
                    </div>
                  </div>
                </div>
              )}

              {compliance.report_summary.proposed_dividend > 0 && (
                <div className="space-y-3 border-t-hairline pt-4">
                  <BooleanQuestion
                    id="ar-dividend-prudence"
                    label={t('dividend_prudence')}
                    value={profile.dividend_prudence_confirmed}
                    onChange={(value) => updateProfile('dividend_prudence_confirmed', value)}
                  />
                  <p className="text-xs text-muted-foreground">
                    {t('dividend_prudence_description', {
                      dividend: compliance.report_summary.proposed_dividend,
                      equity: compliance.report_summary.distributable_equity,
                    })}
                  </p>
                </div>
              )}

              <IssueList issues={issuesFor('scope')} />

              <div className="flex justify-end">
                <Button variant={variantFor('save_scope')} onClick={() => void saveProfile()} loading={saving} disabled={!canWrite} title={lockedTitle}>
                  {!saving && <ArrowDownOnSquareIcon className="h-4 w-4" />}
                  {t('save_scope')}
                </Button>
              </div>
              <RowFailure className="text-right">{failureFor(SCOPE_ROW)}</RowFailure>
            </div>
          </>
        )}
      </section>

      <section id={annualReportStepAnchor('content')} className={cn('scroll-mt-24', !settled && 'invisible')}>
        <StepSectionHeader step="content" title={tSteps('section_content')} help={contentHelp} />
        {settled ? contentSection : skeleton}
        {ready && (
          <div className="space-y-4 px-1 pt-6">
            <IssueList issues={issuesFor('content')} />
            <div className="flex flex-col items-end gap-1">
              <Button
                variant={variantFor('confirm_content')}
                onClick={() => void confirmNarrative()}
                disabled={!canWrite || saving || hasUnsavedNarrative || Boolean(profile.narrative_confirmed_at)}
                title={lockedTitle}
              >
                <CheckCircleIcon className="h-4 w-4" />
                {profile.narrative_confirmed_at ? t('content_confirmed') : t('confirm_content')}
              </Button>
              {/* Why the button is grey while text is unsaved, as the lock button says it. */}
              {canWrite && hasUnsavedNarrative && !profile.narrative_confirmed_at && (
                <p className="text-xs leading-5 text-muted-foreground">{saveFirst}</p>
              )}
              <RowFailure>{failureFor(CONTENT_ROW)}</RowFailure>
            </div>
          </div>
        )}
      </section>

      <section id={annualReportStepAnchor('board')} className={cn('scroll-mt-24', !settled && 'invisible')}>
        <StepSectionHeader step="board" title={tSteps('section_board')} help={boardHelp} />
        {settled ? boardSection : skeleton}
        {ready && (
          <div className="space-y-4 px-1 pt-6">
            <IssueList issues={issuesFor('board')} />
            <div className="flex justify-end">
              <Button
                variant={variantFor('confirm_roster')}
                onClick={() => void confirmSignerRoster()}
                disabled={!canWrite || saving || Boolean(profile.signer_roster_confirmed_at)}
                title={lockedTitle}
              >
                <CheckCircleIcon className="h-4 w-4" />
                {profile.signer_roster_confirmed_at
                  ? t('signer_roster_confirmed')
                  : t('confirm_signer_roster')}
              </Button>
            </div>
            <RowFailure className="text-right">{failureFor(ROSTER_ROW)}</RowFailure>
          </div>
        )}
      </section>

      <section id={annualReportStepAnchor('lock')} className={cn('scroll-mt-24', !settled && 'invisible')}>
        <StepSectionHeader step="lock" title={tSteps('section_lock')} />
        {!ready ? (
          loadError ? null : skeleton
        ) : (
          <div className="max-w-[760px] space-y-4 px-1 pt-2">
            {blockingIssues.length === 0 ? (
              <div className="flex items-center gap-2 text-sm text-muted-foreground">
                <CheckCircleIcon className="h-4 w-4" /> {t('no_blockers')}
              </div>
            ) : (
              <IssueList issues={issuesFor('lock')} />
            )}
            {digitalOnlyIssues.length > 0 && (
              <div className="space-y-2">
                <p className="text-xs font-medium leading-5 text-attn">{t('digital_checks_title')}</p>
                <ul className="space-y-2">
                  {digitalOnlyIssues.map((issue) => (
                    <li key={issue.code} className="text-sm text-muted-foreground">
                      {issue.message}
                    </li>
                  ))}
                </ul>
              </div>
            )}
            {/* Two ways to freeze the document, explained side by side:
                the draft is a review copy, the lock is what gets signed. */}
            <div className="divide-y-hairline border-y-hairline">
              <div className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="max-w-2xl">
                  <p className="text-sm font-medium">{tSteps('draft_title')}</p>
                  <p className="mt-1 text-xs leading-5 text-muted-foreground">{tSteps('draft_body')}</p>
                  <RowFailure className="mt-1">{failureFor(SNAPSHOT_ROW)}</RowFailure>
                </div>
                <Button
                  variant="outline"
                  className="w-full shrink-0 sm:w-auto"
                  onClick={() => void createVersion('snapshot')}
                  disabled={!canWrite || creatingVersion !== null}
                  title={lockedTitle}
                  loading={creatingVersion === 'snapshot'}
                >
                  {creatingVersion !== 'snapshot' && <DocumentIcon className="h-4 w-4" />}
                  {t('create_snapshot')}
                </Button>
              </div>
              <div className="flex flex-col gap-3 py-4 sm:flex-row sm:items-center sm:justify-between">
                <div className="max-w-2xl">
                  <p className="text-sm font-medium">{tSteps('lock_title')}</p>
                  <p className="mt-1 text-xs leading-5 text-muted-foreground">{tSteps('lock_body')}</p>
                  {(!yearEnded || blockingIssues.length > 0 || hasUnsavedNarrative) && (
                    <p className="mt-1 text-xs leading-5 text-muted-foreground">
                      {!yearEnded
                        ? t('lock_hint_year_not_ended', { date: formatDateLong(periodEnd) })
                        : hasUnsavedNarrative
                          ? t('lock_hint_unsaved')
                          : t('lock_hint_blocked', { count: blockingIssues.length })}
                    </p>
                  )}
                  <RowFailure className="mt-1">{failureFor(LOCK_ROW)}</RowFailure>
                </div>
                <Button
                  variant={variantFor('lock_version')}
                  className="w-full shrink-0 sm:w-auto"
                  onClick={() => void createVersion('finalize')}
                  disabled={!canWrite || creatingVersion !== null || !yearEnded || blockingIssues.length > 0 || hasUnsavedNarrative}
                  title={lockedTitle}
                  loading={creatingVersion === 'finalize'}
                >
                  {creatingVersion !== 'finalize' && <LockClosedIcon className="h-4 w-4" />}
                  {t('lock_version')}
                </Button>
              </div>
            </div>

            <div className="pt-2">
              <h4 className="text-sm font-medium">{t('versions_title')}</h4>
              {versions.length === 0 ? (
                <p className="text-sm text-muted-foreground">{t('versions_empty')}</p>
              ) : (
                <div className="divide-y-hairline">
                  {versions.map((version) => (
                    <div key={version.id} className="flex min-h-14 flex-wrap items-center justify-between gap-3 py-3 text-sm">
                      <div>
                        <p className="font-medium">{t('version_label', { number: version.version_number })}</p>
                        <p className="text-xs text-muted-foreground">{version.content_hash.slice(0, 12)}</p>
                      </div>
                      <div className="flex items-center gap-2">
                        {version.status === 'registered' ? (
                          <span className="text-xs text-muted-foreground">{t(`status_${version.status}`)}</span>
                        ) : (
                          <Badge variant={version.status === 'draft' ? 'outline' : 'secondary'}>
                            {t(`status_${version.status}`)}
                          </Badge>
                        )}
                        <Button variant="outline" asChild>
                          <a href={`/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning/pdf?version=${version.id}`} target="_blank" rel="noopener noreferrer">
                            {t('open_pdf')}
                          </a>
                        </Button>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        )}
      </section>
    </div>
  )
}
