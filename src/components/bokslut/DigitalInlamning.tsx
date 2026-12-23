'use client'

/**
 * Digital inlämning av årsredovisning (iXBRL → Bolagsverket).
 *
 * Three steps below the year-end ÅR editors:
 *   1. Granska: the generated iXBRL rendered in an iframe (the XHTML *is*
 *      the filed presentation) + pre-flight validation results + download
 *      for technical inspection and support diagnostics.
 *   2. Skicka in: only when the bolagsverket extension responds: avtalstext
 *      acceptance → kontrollera-utfall → upload till eget utrymme → kvittens
 *      with "signera hos Bolagsverket"-link. The fastställelseintyg is signed
 *      with e-legitimation at Bolagsverket, never here.
 *   3. Status: submission history driven by webhooks + polling fallback.
 *
 * Year-end surface: copy stays Swedish in both locales (see i18n rules).
 */

import { useCallback, useEffect, useState } from 'react'
import { useTranslations } from 'next-intl'
import { BolagsverketCaseLine, type BolagsverketCase } from '@/components/bokslut/BolagsverketCaseLine'
import { Button } from '@/components/ui/button'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { Badge } from '@/components/ui/badge'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Skeleton, LateReveal } from '@/components/ui/skeleton'
import { LoadError } from '@/components/ui/empty-state'
import { AttnLine } from '@/components/ui/attn-line'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import { useToast } from '@/components/ui/use-toast'
import { formatDate } from '@/lib/utils'
import { expandPersonnummerTo12 } from '@/lib/invariants/personal-number-shape'
import {
  ArrowPathIcon,
  ArrowTopRightOnSquareIcon,
  DocumentArrowDownIcon,
  MagnifyingGlassIcon,
  PaperAirplaneIcon,
  ShieldCheckIcon,
} from '@/components/icons'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { kontrolleraStopsFiling } from '@/lib/bokslut/arsredovisning/bolagsverket-submissions'
import { CONNECTED_FILING_PUBLIC_RELEASED } from '@/lib/bokslut/arsredovisning/capabilities'
import type { AnnualReportVersionSummary } from '@/lib/bokslut/arsredovisning/compliance-types'
import { lockingVersion } from '@/lib/bokslut/arsredovisning/flow/state'
import { certificateRole } from '@/lib/bokslut/ixbrl/certificate-role'
import { Checkbox } from '@/components/ui/checkbox'

/** Inlämningen till Bolagsverket väntar på avtal + organisationscertifikat
 *  (M0). Tills dess visas hela digital inlämning-sektionen blurrad med en
 *  "Kommer snart"-skylt: endast PDF-nedladdningen på ÅR-sidan är användbar.
 *  Flippa till false när integrationen är godkänd. Importeras också av
 *  ÅR-sidan som blurrar sina Bolagsverket-delar med samma flagga. */
export const INLAMNING_COMING_SOON = !CONNECTED_FILING_PUBLIC_RELEASED

interface PreflightIssue {
  code: string
  severity: 'error' | 'warn'
  message: string
}

interface ValidateResponse {
  ok: boolean
  issues: PreflightIssue[]
  error_count: number
  warning_count: number
  generated_bytes: number
  entry_point: string
}

interface KontrolleraUtfall {
  kod: string
  text: string
  typ: string
}

interface SubmissionRow {
  id: string
  status: string
  handling_typ?: 'arsredovisning_komplett' | 'arsredovisning_kompletteras' | 'revisionsberattelse'
  environment: string
  kontrollsumma: string | null
  sha256_checksumma: string | null
  bolagsverket_url: string | null
  undertecknare_namn: string | null
  kontrollera_utfall: KontrolleraUtfall[] | null
  error_message: string | null
  uploaded_at: string | null
  registered_at: string | null
  created_at: string
  annual_report_version_id: string | null
  archive_status: 'pending' | 'stored' | 'failed'
}

interface RegistryInformation {
  namn: string
  status: Array<{ kod?: string; text?: string }>
  rakenskapsperioder: Array<{
    from: string
    tom: string
    kravPaRevisionsberattelse: 'ja' | 'nej' | 'uppgift_saknas'
    revisorsplikt: 'ja' | 'nej' | 'uppgift_saknas'
  }>
}

type SubmitOutcome =
  | { outcome: 'avtal_required'; avtalstext: string; avtalstextAndrad: string }
  | { outcome: 'preflight_failed'; issues: PreflightIssue[] }
  | { outcome: 'kontrollera_stopped'; submissionId: string; utfall: KontrolleraUtfall[] }
  | { outcome: 'uploaded'; submissionId: string; url: string; utfall: KontrolleraUtfall[] }
  | { outcome: 'state_unknown'; submissionId: string; url: string | null; message: string }

const STATUS_BADGES: Record<string, { label: string; variant: 'default' | 'secondary' | 'warning' | 'destructive' | 'outline' | null }> = {
  draft: { label: 'Utkast', variant: 'outline' },
  kontrollerad: { label: 'Kontrollerad', variant: 'secondary' },
  sending: { label: 'Skickar: avvakta', variant: 'warning' },
  uploaded: { label: 'Uppladdad: väntar på signering', variant: 'warning' },
  unknown: { label: 'Okänd extern status: skicka inte igen', variant: 'destructive' },
  inkommen: { label: 'Inkommen till Bolagsverket', variant: 'secondary' },
  forelagd: { label: 'Föreläggande: åtgärd krävs', variant: 'destructive' },
  komplettering: { label: 'Komplettering inlämnad', variant: 'secondary' },
  // null: a finished state is not an exception, so it renders as muted text.
  registrerad: { label: 'Registrerad', variant: null },
  avslutad: { label: 'Avslutad utan registrering', variant: 'destructive' },
  error: { label: 'Fel', variant: 'destructive' },
}

/** RowFailure keys, one per action with buttons of its own. */
const VALIDATE_ROW = 'validate'
const SUBMIT_ROW = 'submit'
const RB_SUBMIT_ROW = 'revisionsberattelse'
const POLL_ROW = 'poll'

export function DigitalInlamning({ periodId }: { periodId: string }) {
  const { toast } = useToast()
  const { canWrite, lockedTitle } = useViewerLock()
  const tStudio = useTranslations('annualReportStudio')
  const tFlow = useTranslations('annualReportFlow')
  const tCommon = useTranslations('common')
  const ixbrlUrl = `/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning/ixbrl`

  const [showPreview, setShowPreview] = useState(false)
  const [validating, setValidating] = useState(false)
  const [validation, setValidation] = useState<ValidateResponse | null>(null)

  // Extension availability: probe the status route; 404 = not enabled. While
  // filing is "Kommer snart" nothing is probed (the section is inert), so the
  // state starts settled instead of on a spinner nobody can act on.
  const [extensionActive, setExtensionActive] = useState<boolean | null>(
    INLAMNING_COMING_SOON ? false : null,
  )
  const [filingEnabled, setFilingEnabled] = useState(false)
  const [environment, setEnvironment] = useState<string>('test')

  // Submission form
  const [avsandarePnr, setAvsandarePnr] = useState('')
  const [pnr, setPnr] = useState('')
  const [fornamn, setFornamn] = useState('')
  const [efternamn, setEfternamn] = useState('')
  const [roll, setRoll] = useState('Styrelseledamot')
  const [epost, setEpost] = useState('')
  // notifieringEpostadresser (API 2.1): the revisor, told that a
  // revisionsberättelse is expected when the årsredovisning is kompletteras.
  const [revisorEpost, setRevisorEpost] = useState('')
  const [submitting, setSubmitting] = useState(false)
  // A failed check, filing or status fetch says so under its own buttons (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  // The revisionsberättelse, uploaded as its own handling after the
  // årsredovisning went up as kompletteras.
  const [rbFile, setRbFile] = useState<File | null>(null)
  const [rbPnr, setRbPnr] = useState('')
  const [rbFornamn, setRbFornamn] = useState('')
  const [rbEfternamn, setRbEfternamn] = useState('')
  const [rbEpost, setRbEpost] = useState('')
  const [rbSubmitting, setRbSubmitting] = useState(false)
  const [rbKvittens, setRbKvittens] = useState<{ url: string } | null>(null)
  const [avtal, setAvtal] = useState<{ text: string; andrad: string; accepted: boolean } | null>(null)
  const [utfall, setUtfall] = useState<KontrolleraUtfall[] | null>(null)
  // The version whose kontroll Bolagsverket stopped with errors in this
  // visit: sending it again would stop the same way.
  const [stoppedVersionId, setStoppedVersionId] = useState<string | null>(null)
  const [kvittens, setKvittens] = useState<{ url: string } | null>(null)

  const [versions, setVersions] = useState<AnnualReportVersionSummary[]>([])
  const [selectedVersionId, setSelectedVersionId] = useState('')
  const [registryInformation, setRegistryInformation] = useState<RegistryInformation | null>(null)
  const [registryCase, setRegistryCase] = useState<BolagsverketCase | null>(null)

  const versionQuery = selectedVersionId
    ? `version=${encodeURIComponent(selectedVersionId)}`
    : ''
  const previewUrl = versionQuery ? `${ixbrlUrl}?${versionQuery}` : ixbrlUrl
  const downloadUrl = `${ixbrlUrl}?download=1${versionQuery ? `&${versionQuery}` : ''}`

  const [submissions, setSubmissions] = useState<SubmissionRow[]>([])
  const [loadingSubmissions, setLoadingSubmissions] = useState(false)
  const [submissionsError, setSubmissionsError] = useState<string | null>(null)
  const [pollingEvents, setPollingEvents] = useState(false)

  useEffect(() => {
    const signer = versions.find((version) => version.id === selectedVersionId)
      ?.certificate_signer
    if (!signer) return
    setFornamn(signer.first_name)
    setEfternamn(signer.last_name)
    setRoll(certificateRole(signer.role))
  }, [selectedVersionId, versions])

  const loadSubmissions = useCallback(async () => {
    setLoadingSubmissions(true)
    try {
      const res = await fetch(
        `/api/extensions/ext/bolagsverket/submissions?fiscal_period_id=${periodId}`,
      )
      if (res.ok) {
        const body = await res.json()
        setSubmissions((body.data ?? []) as SubmissionRow[])
        setSubmissionsError(null)
      } else {
        setSubmissionsError('Kunde inte hämta inlämningshistoriken: försök igen.')
      }
    } catch {
      // Non-blocking: the call sites fire-and-forget (`void loadSubmissions()`),
      // so a network failure must surface here instead of as an unhandled
      // rejection.
      setSubmissionsError('Kunde inte hämta inlämningshistoriken: försök igen.')
    } finally {
      setLoadingSubmissions(false)
    }
  }, [periodId])

  const loadVersions = useCallback(async () => {
    try {
      const res = await fetch(
        `/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning/versions`,
      )
      if (!res.ok) return
      const body = await res.json()
      const rows = (body.data ?? []) as AnnualReportVersionSummary[]
      setVersions(rows)
      // Only the year's newest locked version is filed (the extension
      // refuses any other), so it is the one offered, once it is signed.
      const newest = lockingVersion(rows)
      if (newest?.status === 'signed' && newest.digital_filing_eligible) setSelectedVersionId(newest.id)
    } catch {
      // The version list is also visible in the studio. Submission stays
      // disabled here until a signed version can be selected.
    }
  }, [periodId])

  useEffect(() => {
    void loadVersions()
    // Coming soon: no Bolagsverket call at all. The extension is not enabled
    // on hosted, so every visit to the ÅR page used to cost a 404 on the
    // status route, for a section the user cannot reach.
    if (INLAMNING_COMING_SOON) return
    let cancelled = false
    fetch('/api/extensions/ext/bolagsverket/status')
      .then(async (res) => {
        if (cancelled) return
        if (!res.ok) {
          setExtensionActive(false)
          return
        }
        const body = await res.json()
        setExtensionActive(true)
        setFilingEnabled(body.data?.filing_enabled === true)
        setEnvironment(body.data?.environment ?? 'test')
        void loadSubmissions()
        void Promise.all([
          fetch('/api/extensions/ext/bolagsverket/grunduppgifter'),
          fetch('/api/extensions/ext/bolagsverket/arendestatus'),
        ])
          .then(async ([informationResponse, caseResponse]) => {
            if (informationResponse.ok) {
              const informationBody = await informationResponse.json()
              if (!cancelled) setRegistryInformation(informationBody.data as RegistryInformation)
            }
            if (caseResponse.ok) {
              const caseBody = await caseResponse.json()
              if (!cancelled) setRegistryCase(caseBody.data as BolagsverketCase)
            }
          })
          .catch(() => undefined) // the registry lines are left out; nothing in the filing reads them
      })
      .catch(() => {
        if (!cancelled) setExtensionActive(false)
      })
    return () => {
      cancelled = true
    }
  }, [loadSubmissions, loadVersions])

  const handleValidate = async () => {
    clearRowFailure()
    setValidating(true)
    try {
      const res = await fetch(
        `${ixbrlUrl}/validate${versionQuery ? `?${versionQuery}` : ''}`,
      )
      const body = await res.json()
      if (body?.error) {
        failRow(VALIDATE_ROW, `${'Kunde inte validera'}: ${getUserErrorMessage(body.error)}`)
        return
      }
      setValidation(body.data as ValidateResponse)
    } catch {
      failRow(VALIDATE_ROW, 'Kunde inte validera')
    } finally {
      setValidating(false)
    }
  }

  const handleSubmit = async (opts: { ignoreWarnings?: boolean } = {}) => {
    clearRowFailure()
    // The Bolagsverket token API needs 12 digits (ÅÅÅÅMMDDNNNN); 10-digit
    // input is normalized client-side with a century pivot.
    const normalizedAvsandare = expandPersonnummerTo12(avsandarePnr)
    const normalizedPnr = expandPersonnummerTo12(pnr)
    if (!normalizedAvsandare || !normalizedPnr) {
      failRow(SUBMIT_ROW, 'Ange personnummer med 10 eller 12 siffror')
      return
    }
    if (!fornamn.trim() || !efternamn.trim() || !epost.trim()) {
      failRow(SUBMIT_ROW, 'Fyll i undertecknarens namn och e-post')
      return
    }
    if (!selectedVersionId) {
      failRow(SUBMIT_ROW, 'Lås och underteckna en version före inlämning')
      return
    }
    setSubmitting(true)
    setUtfall(null)
    try {
      const res = await fetch('/api/extensions/ext/bolagsverket/submissions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fiscal_period_id: periodId,
          annual_report_version_id: selectedVersionId,
          avsandare_pnr: normalizedAvsandare,
          undertecknare: {
            pnr: normalizedPnr,
            fornamn: fornamn.trim(),
            efternamn: efternamn.trim(),
            roll,
            epost: epost.trim(),
          },
          ...(revisorEpost.trim() ? { notifiering_epost: [revisorEpost.trim()] } : {}),
          ...(avtal?.accepted ? { accepted_avtalstext_andrad: avtal.andrad } : {}),
          ...(opts.ignoreWarnings ? { ignore_warnings: true } : {}),
        }),
      })
      const body = await res.json()
      if (body?.error) {
        failRow(SUBMIT_ROW, `${'Inlämningen misslyckades'}: ${getUserErrorMessage(body.error)}`)
        return
      }
      const result = body.data as SubmitOutcome
      if (result.outcome === 'avtal_required') {
        setAvtal({ text: result.avtalstext, andrad: result.avtalstextAndrad, accepted: false })
        return
      }
      if (result.outcome === 'preflight_failed') {
        setValidation({
          ok: false,
          issues: result.issues,
          error_count: result.issues.filter((issue) => issue.severity === 'error').length,
          warning_count: result.issues.filter((issue) => issue.severity === 'warn').length,
          generated_bytes: 0,
          entry_point: '',
        })
        failRow(SUBMIT_ROW, `${'Årsredovisningen är inte komplett'}: ${'Åtgärda punkterna under Granska & validera och försök igen.'}`)
        return
      }
      if (result.outcome === 'kontrollera_stopped') {
        setUtfall(result.utfall)
        if (kontrolleraStopsFiling(result.utfall)) setStoppedVersionId(selectedVersionId)
        void loadSubmissions()
        return
      }
      if (result.outcome === 'state_unknown') {
        setKvittens(result.url ? { url: result.url } : null)
        void loadSubmissions()
        failRow(SUBMIT_ROW, `${'Okänd status hos Bolagsverket'}: ${result.message}`)
        return
      }
      setKvittens({ url: result.url })
      setUtfall(result.utfall.length > 0 ? result.utfall : null)
      setAvtal(null)
      void loadSubmissions()
      toast({ title: 'Uppladdad till Bolagsverkets eget utrymme' })
    } catch {
      failRow(SUBMIT_ROW, 'Inlämningen misslyckades')
    } finally {
      setSubmitting(false)
    }
  }

  const handleSubmitRevisionsberattelse = async (opts: { ignoreWarnings?: boolean } = {}) => {
    clearRowFailure()
    const normalizedAvsandare = expandPersonnummerTo12(avsandarePnr)
    const normalizedRevisor = expandPersonnummerTo12(rbPnr)
    if (!normalizedAvsandare || !normalizedRevisor) {
      failRow(RB_SUBMIT_ROW, tStudio('revisor_filing.pnr_invalid'))
      return
    }
    if (!rbFile || !rbFornamn.trim() || !rbEfternamn.trim() || !rbEpost.trim()) {
      failRow(RB_SUBMIT_ROW, tStudio('revisor_filing.missing_fields'))
      return
    }
    setRbSubmitting(true)
    setUtfall(null)
    try {
      const bytes = new Uint8Array(await rbFile.arrayBuffer())
      let binary = ''
      for (let index = 0; index < bytes.length; index += 0x8000) {
        binary += String.fromCharCode(...bytes.subarray(index, index + 0x8000))
      }
      const res = await fetch('/api/extensions/ext/bolagsverket/revisionsberattelse', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fiscal_period_id: periodId,
          avsandare_pnr: normalizedAvsandare,
          undertecknare: {
            pnr: normalizedRevisor,
            fornamn: rbFornamn.trim(),
            efternamn: rbEfternamn.trim(),
            epost: rbEpost.trim(),
          },
          fil: btoa(binary),
          ...(avtal?.accepted ? { accepted_avtalstext_andrad: avtal.andrad } : {}),
          ...(opts.ignoreWarnings ? { ignore_warnings: true } : {}),
        }),
      })
      const body = await res.json()
      if (body?.error) {
        failRow(RB_SUBMIT_ROW, `${tStudio('revisor_filing.failed')}: ${getUserErrorMessage(body.error)}`)
        return
      }
      const result = body.data as SubmitOutcome
      if (result.outcome === 'avtal_required') {
        setAvtal({ text: result.avtalstext, andrad: result.avtalstextAndrad, accepted: false })
        return
      }
      if (result.outcome === 'kontrollera_stopped') {
        setUtfall(result.utfall)
        void loadSubmissions()
        return
      }
      if (result.outcome === 'state_unknown') {
        void loadSubmissions()
        failRow(RB_SUBMIT_ROW, `${tStudio('revisor_filing.state_unknown')}: ${result.message}`)
        return
      }
      if (result.outcome === 'uploaded') {
        setRbKvittens({ url: result.url })
        setAvtal(null)
        void loadSubmissions()
        toast({ title: tStudio('revisor_filing.uploaded') })
      }
    } catch {
      failRow(RB_SUBMIT_ROW, tStudio('revisor_filing.failed'))
    } finally {
      setRbSubmitting(false)
    }
  }

  const handlePollEvents = async () => {
    clearRowFailure()
    setPollingEvents(true)
    try {
      const res = await fetch('/api/extensions/ext/bolagsverket/poll-events', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}),
      })
      const body = await res.json()
      if (body?.error) {
        failRow(POLL_ROW, `${'Kunde inte hämta händelser'}: ${getUserErrorMessage(body.error)}`)
        return
      }
      const refreshed = body.data as { handelser_read: boolean; arendestatus: BolagsverketCase | null }
      if (refreshed.arendestatus) setRegistryCase(refreshed.arendestatus)
      void loadSubmissions()
      toast(
        refreshed.handelser_read === false
          ? { title: tStudio('registry_case.events_unread'), description: tStudio('registry_case.events_unread_hint') }
          : { title: 'Status uppdaterad från Bolagsverket' },
      )
    } catch {
      failRow(POLL_ROW, 'Kunde inte hämta händelser')
    } finally {
      setPollingEvents(false)
    }
  }

  const blockingErrors = validation !== null && validation.error_count > 0
  const utfallHasErrors = kontrolleraStopsFiling(utfall)
  const kontrolleraStopped = stoppedVersionId !== null && stoppedVersionId === selectedVersionId
  const newestLocked = lockingVersion(versions)
  const filableVersion =
    newestLocked?.status === 'signed' && newestLocked.digital_filing_eligible ? newestLocked : null

  return (
    <div className="relative">
      <div
        inert={INLAMNING_COMING_SOON}
        aria-hidden={INLAMNING_COMING_SOON}
        className={
          INLAMNING_COMING_SOON
            ? 'pointer-events-none select-none blur-[3px] opacity-60 space-y-8'
            : 'space-y-8'
        }
      >
      {/* Steg: Granska & validera */}
      <section>
        <div className="mb-1 flex items-center gap-2 px-1">
          <h3 className="font-sans text-xs font-medium text-muted-foreground">Digital inlämning: granska &amp; validera (iXBRL)</h3>
          <div className="h-px flex-1 bg-border/60" />
        </div>
        <p className="px-1 text-sm text-muted-foreground">
          Bolagsverket tar emot årsredovisningen som iXBRL (XHTML). Dokumentet nedan är
          exakt det som lämnas in: granska det som den slutliga presentationen.
        </p>
        <div className="space-y-4 px-1 pt-4 text-sm">
          <div className="flex flex-wrap gap-3">
            <Button variant="outline" onClick={() => setShowPreview((value) => !value)}>
              {showPreview ? 'Dölj förhandsgranskning' : 'Förhandsgranska iXBRL'}
            </Button>
            <Button variant="outline" asChild>
              <a href={downloadUrl}>
                <DocumentArrowDownIcon className="mr-2 h-4 w-4" /> Ladda ner tekniskt iXBRL-underlag
              </a>
            </Button>
            <Button onClick={() => void handleValidate()} loading={validating}>
              {!validating && <MagnifyingGlassIcon className="h-4 w-4" />}
              Validera
            </Button>
          </div>
          <RowFailure className="text-right">{failureFor(VALIDATE_ROW)}</RowFailure>

          {showPreview && (
            <iframe
              src={previewUrl}
              title="Förhandsgranskning av årsredovisning (iXBRL)"
              className="w-full h-[640px] rounded-lg bg-white shadow-raised"
            />
          )}

          {validation && (
            <div className="space-y-2">
              <div className="flex items-center gap-2">
                {validation.ok ? (
                  // Accounted's own checks only: Bolagsverket validates the
                  // file again when it is submitted, so never claim more.
                  <span className="text-xs text-muted-foreground">Inga fel i Accounteds kontroller</span>
                ) : (
                  <Badge variant="destructive">{validation.error_count} fel</Badge>
                )}
                {validation.warning_count > 0 && (
                  <Badge variant="warning">{validation.warning_count} varningar</Badge>
                )}
              </div>
              {validation.issues.length > 0 && (
                <ul className="space-y-1.5">
                  {validation.issues.map((issue, index) => (
                    <li key={`${issue.code}-${index}`} className="flex gap-2 items-start">
                      <Badge
                        variant={issue.severity === 'error' ? 'destructive' : 'warning'}
                        className="mt-0.5 shrink-0"
                      >
                        {issue.code}
                      </Badge>
                      <span className="text-muted-foreground">{issue.message}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      </section>

      {/* Steg: Skicka in */}
      <section>
        <div className="mb-1 flex items-center gap-2 px-1">
          <h3 className="font-sans text-xs font-medium text-muted-foreground">Skicka in till Bolagsverket</h3>
          <div className="h-px flex-1 bg-border/60" />
        </div>
        <p className="px-1 text-sm text-muted-foreground">
          Årsredovisningen laddas upp till företagets eget utrymme hos Bolagsverket.
          Undertecknaren får ett e-postmeddelande och signerar fastställelseintyget med
          e-legitimation hos Bolagsverket: först då är årsredovisningen inlämnad.
        </p>
        <div className="space-y-4 px-1 pt-4 text-sm">
          {extensionActive === null && (
            <LateReveal className="space-y-2" aria-label="Kontrollerar anslutningen till Bolagsverket">
              <Skeleton className="h-4 w-2/3" />
              <Skeleton className="h-4 w-1/2" />
            </LateReveal>
          )}

          {extensionActive === false && (
            <div className="space-y-3">
              <p className="text-muted-foreground">
                Bolagsverket-integrationen är inte aktiverad i den här installationen.
                Digital inlämning kräver en ansluten programvara. Använd PDF-flödet för
                pappersinlämning per post, eller aktivera integrationen efter avtal,
                organisationscertifikat och godkänt acceptanstest.
              </p>
              <Button variant="outline" asChild>
                <a
                  href="https://bolagsverket.se/foretag/aktiebolag/arsredovisningforaktiebolag.759.html"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <ArrowTopRightOnSquareIcon className="mr-2 h-4 w-4" /> Lämna in hos Bolagsverket
                </a>
              </Button>
            </div>
          )}

          {extensionActive === true && !filingEnabled && (
            <p className="text-muted-foreground">
              Anslutningen finns installerad men säkerhetsgrinden för inlämning är stängd.
              Den öppnas först efter genomförd acceptanstest och produktionsgodkännande.
            </p>
          )}

          {extensionActive === true && filingEnabled && (
            <>
              {environment !== 'prod' && (
                <Badge variant="warning">
                  {environment === 'test' ? 'Testmiljö (statiskt testdata)' : 'Acceptansmiljö'}
                </Badge>
              )}

              <div className="space-y-1.5">
                <Label htmlFor="di-version">Undertecknad årsredovisningsversion</Label>
                <Select
                  value={selectedVersionId}
                  onValueChange={(versionId) => {
                    setSelectedVersionId(versionId)
                    const signer = versions.find((version) => version.id === versionId)
                      ?.certificate_signer
                    if (signer) {
                      setFornamn(signer.first_name)
                      setEfternamn(signer.last_name)
                      setRoll(certificateRole(signer.role))
                    }
                  }}
                >
                  <SelectTrigger id="di-version">
                    <SelectValue placeholder="Välj undertecknad version" />
                  </SelectTrigger>
                  <SelectContent>
                    {filableVersion && (
                      <SelectItem key={filableVersion.id} value={filableVersion.id}>
                        Version {filableVersion.version_number}: skapad {formatDate(filableVersion.created_at)}
                      </SelectItem>
                    )}
                  </SelectContent>
                </Select>
                {!filableVersion && newestLocked?.status !== 'filed' && newestLocked?.status !== 'registered' && (
                  <p className="text-xs text-muted-foreground">
                    {newestLocked?.status === 'ready_for_signature' &&
                    versions.some((version) => version.status === 'signed')
                      ? tStudio('no_digital_version_newer_locked')
                      : tStudio('no_digital_version')}
                  </p>
                )}
                {selectedVersionId && (
                  <p className="text-xs text-muted-foreground">
                    Namn och roll för fastställelseintyget kommer från den låsta versionen och
                    måste vara oförändrade vid inlämning.
                  </p>
                )}
              </div>

              <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                  <Label htmlFor="di-avsandare-pnr">Ditt personnummer (avsändare)</Label>
                  <Input
                    id="di-avsandare-pnr"
                   
                    inputMode="numeric"
                    placeholder="ÅÅÅÅMMDDNNNN eller ÅÅMMDD-NNNN"
                    value={avsandarePnr}
                    onChange={(event) => setAvsandarePnr(event.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="di-pnr">Undertecknarens personnummer</Label>
                  <Input
                    id="di-pnr"
                   
                    inputMode="numeric"
                    placeholder="ÅÅÅÅMMDDNNNN eller ÅÅMMDD-NNNN"
                    value={pnr}
                    onChange={(event) => setPnr(event.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="di-fornamn">Undertecknarens förnamn</Label>
                  <Input
                    id="di-fornamn"
                   
                    value={fornamn}
                    onChange={(event) => setFornamn(event.target.value)}
                    readOnly={Boolean(selectedVersionId)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="di-efternamn">Undertecknarens efternamn</Label>
                  <Input
                    id="di-efternamn"
                   
                    value={efternamn}
                    onChange={(event) => setEfternamn(event.target.value)}
                    readOnly={Boolean(selectedVersionId)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="di-roll">Roll</Label>
                  <Select
                    value={roll}
                    onValueChange={setRoll}
                    disabled={Boolean(selectedVersionId)}
                  >
                    <SelectTrigger id="di-roll">
                      <SelectValue />
                    </SelectTrigger>
                    {/* The roles Bolagsverket accepts on the fastställelseintyg
                        (a styrelseordförande signs as Styrelseledamot). */}
                    <SelectContent>
                      <SelectItem value="Styrelseledamot">Styrelseledamot</SelectItem>
                      <SelectItem value="Verkställande direktör">Verkställande direktör</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="di-epost">Undertecknarens e-post</Label>
                  <Input
                    id="di-epost"
                   
                    type="email"
                    placeholder="namn@foretag.se"
                    value={epost}
                    onChange={(event) => setEpost(event.target.value)}
                  />
                </div>
                <div className="space-y-1.5">
                  <Label htmlFor="di-revisor-epost">{tStudio('revisor_filing.revisor_email_label')}</Label>
                  <Input
                    id="di-revisor-epost"
                    type="email"
                    placeholder="revisor@byra.se"
                    value={revisorEpost}
                    onChange={(event) => setRevisorEpost(event.target.value)}
                  />
                </div>
              </div>
              <p className="text-xs text-muted-foreground">{tStudio('revisor_filing.revisor_email_help')}</p>
              <p className="text-xs text-muted-foreground">
                Personnumren skickas till Bolagsverket för att skapa eget utrymme och bjuda
                in undertecknaren. De sparas inte i Accounted och skrivs inte till loggar.
              </p>

              {registryInformation && (
                <div className="border-t-hairline pt-3 text-xs">
                  <p className="font-medium">Grunduppgifter från Bolagsverket</p>
                  <p className="mt-1 text-muted-foreground">
                    {registryInformation.namn}
                    {registryInformation.status[0]?.text
                      ? `: ${registryInformation.status[0].text}`
                      : ''}
                  </p>
                  {registryInformation.rakenskapsperioder[0] && (
                    <p className="mt-1 text-muted-foreground">
                      Senaste period: {registryInformation.rakenskapsperioder[0].from} till{' '}
                      {registryInformation.rakenskapsperioder[0].tom}. Krav på
                      revisionsberättelse:{' '}
                      {registryInformation.rakenskapsperioder[0].kravPaRevisionsberattelse}.
                    </p>
                  )}
                </div>
              )}

              {avtal && (
                <div className="space-y-3 border-y-hairline py-4">
                  <p className="font-medium">Villkor för eget utrymme hos Bolagsverket</p>
                  <p className="text-muted-foreground whitespace-pre-wrap text-xs max-h-48 overflow-y-auto">
                    {avtal.text}
                  </p>
                  <label className="flex cursor-pointer items-start gap-3 text-sm">
                    <Checkbox
                      className="mt-0.5"
                      checked={avtal.accepted}
                      onCheckedChange={(value) =>
                        setAvtal({ ...avtal, accepted: value === true })
                      }
                    />
                    <span>
                      Jag har tagit del av villkoren och är behörig att företräda företaget.
                    </span>
                  </label>
                </div>
              )}

              {utfall && utfall.length > 0 && (
                <div className="space-y-2">
                  <p className="font-medium">Bolagsverkets kontroll hittade följande:</p>
                  <ul className="space-y-1.5">
                    {utfall.map((item, index) => (
                      <li key={`${item.kod}-${index}`} className="flex gap-2 items-start">
                        <Badge
                          variant={item.typ?.toLowerCase() === 'error' ? 'destructive' : 'warning'}
                          className="mt-0.5 shrink-0"
                        >
                          {item.kod}
                        </Badge>
                        <span className="text-muted-foreground">{item.text}</span>
                      </li>
                    ))}
                  </ul>
                  {!utfallHasErrors && (
                    <p className="text-xs text-muted-foreground">
                      Varningarna hindrar inte inlämning, men minskar risken för
                      föreläggande om de åtgärdas.
                    </p>
                  )}
                  {kontrolleraStopped && <AttnLine>{tFlow('filing.bv_kontrollera_stopped')}</AttnLine>}
                </div>
              )}

              <div className="flex flex-wrap gap-3">
                <Button
                 
                  onClick={() => void handleSubmit()}
                  title={lockedTitle}
                  disabled={
                    !canWrite ||
                    blockingErrors ||
                    kontrolleraStopped ||
                    !selectedVersionId ||
                    (avtal !== null && !avtal.accepted)
                  }
                  loading={submitting}
                >
                  {!submitting && <PaperAirplaneIcon className="h-4 w-4" />}
                  {avtal ? 'Godkänn villkoren och skicka in' : 'Kontrollera och skicka in'}
                </Button>
                {utfall && utfall.length > 0 && !utfallHasErrors && (
                  <Button
                   
                    variant="outline"
                    onClick={() => void handleSubmit({ ignoreWarnings: true })}
                    disabled={!canWrite || submitting}
                    title={lockedTitle}
                  >
                    Skicka in trots varningar
                  </Button>
                )}
              </div>
              <RowFailure>{failureFor(SUBMIT_ROW)}</RowFailure>

              {kvittens && (
                <div className="space-y-2 border-t-hairline pt-4">
                  <div className="flex items-center gap-2">
                    <ShieldCheckIcon className="h-4 w-4 text-success" />
                    <p className="font-medium">Uppladdad till eget utrymme</p>
                  </div>
                  <p className="text-muted-foreground text-xs">
                    Undertecknaren har fått e-post från Bolagsverket och signerar
                    fastställelseintyget där. Ärendet startar först efter signering.
                  </p>
                  <Button variant="outline" asChild>
                    <a href={kvittens.url} target="_blank" rel="noopener noreferrer">
                      <ArrowTopRightOnSquareIcon className="mr-2 h-4 w-4" /> Signera hos Bolagsverket
                    </a>
                  </Button>
                </div>
              )}

              {/* The revisionsberättelse as its own handling (API 2.1), once the
                  årsredovisning is uploaded as kompletteras. The revisor can
                  also file it from their own software; this is for a file the
                  revisor handed over. */}
              {submissions.some(
                (row) =>
                  row.handling_typ === 'arsredovisning_kompletteras' &&
                  ['uploaded', 'inkommen', 'forelagd', 'komplettering'].includes(row.status),
              ) && (
                <div className="space-y-3 border-t-hairline pt-4">
                  <p className="font-medium">{tStudio('revisor_filing.title')}</p>
                  <p className="text-xs text-muted-foreground">{tStudio('revisor_filing.intro')}</p>
                  <div className="grid gap-4 sm:grid-cols-2">
                    <div className="space-y-1.5">
                      <Label htmlFor="di-rb-fil">{tStudio('revisor_filing.file_label')}</Label>
                      <Input
                        id="di-rb-fil"
                        type="file"
                        accept=".xhtml,.html,application/xhtml+xml"
                        onChange={(event) => setRbFile(event.target.files?.[0] ?? null)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="di-rb-pnr">{tStudio('revisor_filing.pnr_label')}</Label>
                      <Input
                        id="di-rb-pnr"
                        inputMode="numeric"
                        placeholder="ÅÅÅÅMMDDNNNN eller ÅÅMMDD-NNNN"
                        value={rbPnr}
                        onChange={(event) => setRbPnr(event.target.value)}
                      />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="di-rb-fornamn">{tStudio('revisor_filing.first_name_label')}</Label>
                      <Input id="di-rb-fornamn" value={rbFornamn} onChange={(event) => setRbFornamn(event.target.value)} />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="di-rb-efternamn">{tStudio('revisor_filing.last_name_label')}</Label>
                      <Input id="di-rb-efternamn" value={rbEfternamn} onChange={(event) => setRbEfternamn(event.target.value)} />
                    </div>
                    <div className="space-y-1.5">
                      <Label htmlFor="di-rb-epost">{tStudio('revisor_filing.email_label')}</Label>
                      <Input
                        id="di-rb-epost"
                        type="email"
                        placeholder="revisor@byra.se"
                        value={rbEpost}
                        onChange={(event) => setRbEpost(event.target.value)}
                      />
                    </div>
                  </div>
                  <div className="flex flex-wrap gap-3">
                    <Button
                      variant="outline"
                      onClick={() => void handleSubmitRevisionsberattelse()}
                      disabled={!canWrite || (avtal !== null && !avtal.accepted)}
                      title={lockedTitle}
                      loading={rbSubmitting}
                    >
                      {!rbSubmitting && <PaperAirplaneIcon className="h-4 w-4" />}
                      {tStudio('revisor_filing.submit')}
                    </Button>
                    {utfall && utfall.length > 0 && !utfallHasErrors && (
                      <Button
                        variant="outline"
                        onClick={() => void handleSubmitRevisionsberattelse({ ignoreWarnings: true })}
                        disabled={!canWrite || rbSubmitting}
                        title={lockedTitle}
                      >
                        {tStudio('revisor_filing.submit_despite_warnings')}
                      </Button>
                    )}
                  </div>
                  <RowFailure>{failureFor(RB_SUBMIT_ROW)}</RowFailure>
                  {rbKvittens && (
                    <Button variant="outline" asChild>
                      <a href={rbKvittens.url} target="_blank" rel="noopener noreferrer">
                        <ArrowTopRightOnSquareIcon className="mr-2 h-4 w-4" /> {tStudio('revisor_filing.open_at_bolagsverket')}
                      </a>
                    </Button>
                  )}
                </div>
              )}
            </>
          )}
        </div>
      </section>

      {/* Steg: Status */}
      {extensionActive === true && (
        <section>
          <div className="mb-1 flex items-center gap-2 px-1">
            <h3 className="font-sans text-xs font-medium text-muted-foreground">Inlämningsstatus</h3>
            <div className="h-px flex-1 bg-border/60" />
          </div>
          <p className="px-1 text-sm text-muted-foreground">
            Status uppdateras automatiskt via händelseaviseringar från Bolagsverket.
          </p>
          <div className="space-y-4 px-1 pt-4 text-sm">
            <div className="flex justify-end">
              <Button
                variant="outline"
                loading={pollingEvents}
                onClick={() => void handlePollEvents()}
              >
                {!pollingEvents && <ArrowPathIcon className="h-4 w-4" />}
                {pollingEvents ? 'Uppdaterar …' : 'Uppdatera status'}
              </Button>
            </div>
            <RowFailure className="text-right">{failureFor(POLL_ROW)}</RowFailure>
            {registryCase && <BolagsverketCaseLine value={registryCase} />}
            {submissionsError && submissions.length > 0 && (
              <AttnLine action={{ label: tCommon('retry'), onClick: () => void loadSubmissions() }}>
                {tCommon('refresh_failed')}
              </AttnLine>
            )}
            {submissionsError && submissions.length === 0 && !loadingSubmissions && (
              <LoadError title="Kunde inte hämta inlämningshistoriken" onRetry={() => void loadSubmissions()} />
            )}
            {loadingSubmissions && submissions.length === 0 && (
              <LateReveal className="space-y-2" aria-label={tCommon('loading')}>
                <Skeleton className="h-4 w-1/3" />
                <Skeleton className="h-4 w-2/3" />
                <Skeleton className="h-4 w-1/2" />
              </LateReveal>
            )}
            {!loadingSubmissions && submissions.length === 0 && !submissionsError && (
              <p className="text-muted-foreground italic">Inga inlämningar ännu.</p>
            )}
            {submissions.map((submission) => {
              const badge = STATUS_BADGES[submission.status] ?? {
                label: submission.status,
                variant: 'outline' as const,
              }
              const envLabel =
                submission.environment === 'prod'
                  ? ''
                  : submission.environment === 'test'
                    ? 'Testmiljö'
                    : submission.environment === 'acceptans'
                      ? 'Acceptansmiljö'
                      : submission.environment.charAt(0).toUpperCase() +
                        submission.environment.slice(1)
              return (
                <div
                  key={submission.id}
                  className="flex flex-col gap-3 border-b-hairline pb-3 last:border-b-0 last:pb-0 sm:flex-row sm:items-start sm:justify-between"
                >
                  <div className="space-y-1">
                    {badge.variant ? (
                      <Badge variant={badge.variant}>{badge.label}</Badge>
                    ) : (
                      <span className="text-xs text-muted-foreground">{badge.label}</span>
                    )}
                    <p className="text-xs text-muted-foreground tabular-nums">
                      {envLabel ? `${envLabel} · ` : ''}
                      {formatDate(submission.created_at)}
                      {submission.undertecknare_namn ? ` · ${submission.undertecknare_namn}` : ''}
                    </p>
                    {submission.status === 'forelagd' && (
                      <p className="text-xs text-destructive">{tFlow('filing.bv_forelagd')}</p>
                    )}
                    {submission.status === 'kontrollerad' &&
                      submission.handling_typ !== 'revisionsberattelse' &&
                      submission.annual_report_version_id === selectedVersionId &&
                      kontrolleraStopsFiling(submission.kontrollera_utfall) && (
                        <p className="text-xs text-destructive">{tFlow('filing.bv_kontrollera_stopped')}</p>
                      )}
                    {submission.error_message && (
                      <p className="text-xs text-destructive">{submission.error_message}</p>
                    )}
                  </div>
                  {submission.bolagsverket_url && submission.status === 'uploaded' && (
                    <Button variant="outline" asChild>
                      <a href={submission.bolagsverket_url} target="_blank" rel="noopener noreferrer">
                        <ArrowTopRightOnSquareIcon className="mr-1 h-3.5 w-3.5" /> Signera
                      </a>
                    </Button>
                  )}
                </div>
              )
            })}
          </div>
        </section>
      )}
      </div>
      {INLAMNING_COMING_SOON && (
        <div className="absolute inset-0 z-10 flex items-center justify-center">
          <div className="rounded-lg px-8 py-6 text-center bg-control shadow-raised">
            <p className="text-[15px] font-medium leading-[22px] text-strong">Kommer snart</p>
            <p className="mt-2 max-w-xs text-sm text-muted-foreground">
              Digital inlämning till Bolagsverket öppnar så snart integrationen
              är godkänd. Tills dess: ladda ner PDF-utkastet ovan.
            </p>
          </div>
        </div>
      )}
    </div>
  )
}
