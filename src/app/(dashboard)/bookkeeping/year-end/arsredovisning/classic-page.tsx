'use client'

import { useCallback, useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { useRouter, useSearchParams } from 'next/navigation'
import { useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { RowFailure, useRowFailure } from '@/components/ui/row-failure'
import { Badge } from '@/components/ui/badge'
import { Skeleton, LateReveal } from '@/components/ui/skeleton'
import { EmptyNoFiscalYear, LoadError } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Textarea } from '@/components/ui/textarea'
import { Checkbox } from '@/components/ui/checkbox'
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from '@/components/ui/select'
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu'
import { PageHeader } from '@/components/ui/page-header'
import { HelpPopover } from '@/components/ui/help-popover'
import {
  ArrowDownOnSquareIcon,
  ArrowTopRightOnSquareIcon,
  CheckCircleIcon,
  DocumentArrowDownIcon,
  EllipsisHorizontalIcon,
  PlusIcon,
  TrashIcon,
} from '@/components/icons'
import { useToast } from '@/components/ui/use-toast'
import { AttnLine } from '@/components/ui/attn-line'
import { ConfirmDialog } from '@/components/ui/confirm-dialog'
import { useFiscalScope, useUrlFiscalPeriod } from '@/components/providers/FiscalScopeProvider'
import { onePageYearPath } from '@/components/bokslut/flow/links'
import { OverviewTable } from '@/components/bokslut/flow/directors-report-parts'
import {
  editedNoteTextsPatch,
  ownNoteText,
  ownNoteTexts,
  principleParagraphs,
  storedNoteOverrides,
  type NarrativePatch,
} from '@/lib/bokslut/arsredovisning/flow/notes-questions'
import { DigitalInlamning, INLAMNING_COMING_SOON } from '@/components/bokslut/DigitalInlamning'
import { ArsredovisningBankIdSigning, useVersionSigningRequests } from '@/components/bokslut/ArsredovisningBankIdSigning'
import {
  SignatureEvidencePicker,
  useMarkSignedByHand,
  useSignatureEvidence,
  type HandSigningMethod,
} from '@/components/bokslut/SignatureEvidence'
import { useSigningAvailability } from '@/components/signing/use-signing-availability'
import { QUIET_LINK_CLASS } from '@/components/ui/dry-table'
import { deriveArsredovisningSigningTrack } from '@/lib/bokslut/arsredovisning/signing-track'
import { isAuditorRole } from '@/lib/bokslut/arsredovisning/workflow-schemas'
import { holdsMissingMedelantal } from '@/lib/salary/medelantal'
import {
  AnnualReportStudio,
  type AnnualReportComplianceSummary,
} from '@/components/bokslut/AnnualReportStudio'
import { StepRail } from '@/components/bokslut/StepRail'
import { useReopenClosedYear } from '@/components/bokslut/use-reopen-closed-year'
import { K3DisclosureEditor } from '@/components/bokslut/K3DisclosureEditor'
import { ComparisonFiguresPanel } from '@/components/bokslut/flow/ComparisonFiguresEditor'
import { OverviewYearsPanel, useOverviewYearForm } from '@/components/bokslut/flow/OverviewYearsPanel'
import { enqueueFlowSave } from '@/components/bokslut/flow/save-queue'
import { useViewerLock } from '@/components/ui/viewer-lock'
import { StepSectionHeader, annualReportStepAnchor } from '@/components/bokslut/StepSectionHeader'
import {
  deriveAnnualReportWorkflow,
  type AnnualReportStep,
  type AnnualReportStepKey,
} from '@/lib/bokslut/arsredovisning/workflow-steps'
import { agmDateIssues, agmDateIssueText, isAgmHeld } from '@/lib/bokslut/arsredovisning/agm-date-checks'
import { useFiscalPeriods } from '@/lib/reference-data/hooks'
import type { ArsredovisningData } from '@/lib/bokslut/arsredovisning/types'
import type { SignatureRequest } from '@/lib/bokslut/arsredovisning/signature-service'
import type { AnnualReportVersionSummary } from '@/lib/bokslut/arsredovisning/compliance-types'
import type { ComparisonFiguresPatch, ComparisonFiguresState } from '@/lib/bokslut/arsredovisning/comparison-figures'
import type { OverviewYearsState } from '@/lib/bokslut/arsredovisning/flerarsoversikt-years'
import type { StatedOverviewYearsPatch } from '@/lib/bokslut/arsredovisning/stated-overview-year'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { todayIsoStockholm } from '@/lib/dates/iso'
import {
  ANNUAL_MEETING_MONTHS,
  BOLAGSVERKET_FILING_MONTHS,
  deadlineAfterYearEnd,
} from '@/lib/tax/annual-report-deadlines'
import { parseAmountInput } from '@/lib/money'
import { defaultDispositionText, isGeneratedDispositionText } from '@/lib/bokslut/arsredovisning/disposition-text'
import { useBranding } from '@/lib/branding/brand-context'
import { useCompany } from '@/contexts/CompanyContext'
import { writesArsredovisningUnderEfl } from '@/lib/company/entity-type'
import {
  askRegisterForRegisteredOffice,
  loadReportWithRegisteredOffice,
} from '@/lib/bokslut/arsredovisning/registered-office-fill'

const TEXT_LINK_CLASS =
  'text-foreground underline underline-offset-[3px] decoration-foreground/25 hover:decoration-foreground'

function sameNoteOverrides(a: Record<string, string>, b: Record<string, string>): boolean {
  const keys = Object.keys(a)
  return keys.length === Object.keys(b).length && keys.every((key) => a[key] === b[key])
}

/** Signers added to the roster on screen, each once: a load of the year that landed first may list them already. */
function withAddedSigners(roster: SignatureRequest[], added: SignatureRequest[]): SignatureRequest[] {
  const listed = new Set(roster.map((signature) => signature.id))
  return [...roster, ...added.filter((signature) => !listed.has(signature.id))]
}

/**
 * The disposition sentence the report prints for the dividend in the field
 * when the board writes none (disposition-text.ts). An empty or unreadable
 * amount reads as no dividend; the save refuses an unreadable one anyway.
 */
function dispositionDefaultFor(dividendInput: string, distributable: number): string {
  return defaultDispositionText({ proposed_dividend: parseAmountInput(dividendInput) ?? 0, total: distributable })
}

/** RowFailure keys of the places that save. */
const COMPARISON_ROW = 'comparison-figures'
const OVERVIEW_YEARS_ROW = 'overview-years'
const NARRATIVE_ROW = 'narrative'
const SIGNERS_ROW = 'signers'

export default function ArsredovisningPage() {
  const router = useRouter()
  const searchParams = useSearchParams()
  const periodId = searchParams.get('period')
  // The year is app-wide context: a visit without ?period takes the sidebar
  // year into the URL, and a pick in the sidebar moves the URL.
  // Opened on purpose by a company with the nine steps (?vy=klassisk): a year picked here stays on the one page.
  useUrlFiscalPeriod(periodId, onePageYearPath(searchParams), { allowAll: false, hideFuture: true })
  // With no year in the URL and none begun, there is nothing to pick: the
  // company has no started räkenskapsår yet.
  const { periodId: scopePeriodId, ready: scopeReady } = useFiscalScope({ allowAll: false, hideFuture: true })
  const { toast } = useToast()
  const tStudio = useTranslations('annualReportStudio')
  const tNotes = useTranslations('annualReportNotes')
  const tSteps = useTranslations('annualReportSteps')
  const tHelp = useTranslations('annualReportHelp')
  const tSign = useTranslations('annualReportSigning')
  const tFlow = useTranslations('annualReportFlow')
  const tSettings = useTranslations('settings_bookkeeping')
  const reopenYear = useReopenClosedYear(periodId)
  const tBoard = useTranslations('bolaget_roles')
  // Avtal och åtaganden (Bolaget): what the registers write when a field is left empty.
  const tCommitments = useTranslations('bolaget_commitments')
  const tCommon = useTranslations('common')
  const { appName } = useBranding()
  const { periods: fiscalPeriods, isLoading: periodsLoading } = useFiscalPeriods()

  const [data, setData] = useState<ArsredovisningData | null>(null)
  const distributableEquity = data?.forvaltningsberattelse.resultatdisposition_amounts.total ?? 0
  const [signatures, setSignatures] = useState<SignatureRequest[]>([])
  // The signer roster could not be read: said in the roster, not shown as
  // an empty one.
  const [signaturesFailed, setSignaturesFailed] = useState(false)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<string | null>(null)
  // Bumped by "Försök igen" to load the same year again.
  const [loadAttempt, setLoadAttempt] = useState(0)
  // A missing säte is fetched from the register while the report loads
  // (lib/bokslut/arsredovisning/registered-office-fill.ts). What that needs
  // from the page is read through refs, so it adds nothing to what makes the
  // report load again: a reload replaces unsaved text.
  const { company, role } = useCompany()
  const companyId = company?.id ?? null
  // Storing a säte is an owner's or admin's write, like every company
  // setting: nobody else asks the register.
  const mayStoreRegisteredOffice = role === 'owner' || role === 'admin'
  const registerAskerRef = useRef<{ companyId: string | null; mayStore: boolean }>({ companyId: null, mayStore: false })
  useEffect(() => {
    registerAskerRef.current = { companyId, mayStore: mayStoreRegisteredOffice }
  }, [companyId, mayStoreRegisteredOffice])
  // The register is asked once per company and visit, not once per year
  // picked or retry: every load that finds no säte waits for the same answer,
  // so a year picked while the question is out still gets it.
  const registerAnswerRef = useRef<{ companyId: string; answer: Promise<string | null> } | null>(null)
  // A fetched säte is said once, where it came from and where to change it,
  // also when the person has left this page by the time the register answered.
  const announceRegisteredOfficeRef = useRef<(registeredOffice: string) => void>(() => {})
  useEffect(() => {
    announceRegisteredOfficeRef.current = (registeredOffice) => {
      toast({
        title: tStudio('registered_office_fetched_title'),
        description: tStudio('registered_office_fetched_description', { office: registeredOffice }),
      })
    }
  }, [toast, tStudio])

  // Editable narrative fields: persisted to arsredovisning_narratives so
  // the PDF always reflects the latest saved version and a refresh / new
  // user picks up the same content.
  const [description, setDescription] = useState('')
  const [importantEvents, setImportantEvents] = useState('')
  const [resultatdisposition, setResultatdisposition] = useState('')
  const [proposedDividend, setProposedDividend] = useState('')
  const [savedDescription, setSavedDescription] = useState('')
  const [savedImportantEvents, setSavedImportantEvents] = useState('')
  const [savedResultatdisposition, setSavedResultatdisposition] = useState('')
  const [savedProposedDividend, setSavedProposedDividend] = useState('')
  const [agmDate, setAgmDate] = useState('')
  const [savedAgmDate, setSavedAgmDate] = useState('')
  const [agmDispositionOutcome, setAgmDispositionOutcome] = useState<
    '' | 'proposal_approved' | 'alternative_decision'
  >('')
  const [savedAgmDispositionOutcome, setSavedAgmDispositionOutcome] = useState('')
  const [agmDispositionDecision, setAgmDispositionDecision] = useState('')
  const [savedAgmDispositionDecision, setSavedAgmDispositionDecision] = useState('')
  // Disclosure fields per ÅRL 5:13-15 § + BFNAR koncernförhållanden.
  // Persisted via the same POST endpoint as the förvaltningsberättelse text.
  const [longTermDebt, setLongTermDebt] = useState('')
  const [savedLongTermDebt, setSavedLongTermDebt] = useState('')
  const [securitiesPledged, setSecuritiesPledged] = useState('')
  const [savedSecuritiesPledged, setSavedSecuritiesPledged] = useState('')
  const [contingentLiabilities, setContingentLiabilities] = useState('')
  const [savedContingentLiabilities, setSavedContingentLiabilities] = useState('')
  const [parentName, setParentName] = useState('')
  const [savedParentName, setSavedParentName] = useState('')
  const [parentOrgNr, setParentOrgNr] = useState('')
  const [savedParentOrgNr, setSavedParentOrgNr] = useState('')
  const [parentCity, setParentCity] = useState('')
  const [savedParentCity, setSavedParentCity] = useState('')
  // ÅRL 5:20 §: manual medelantal anställda. Empty = computed from Löner.
  const [medelantalOverride, setMedelantalOverride] = useState('')
  const [savedMedelantalOverride, setSavedMedelantalOverride] = useState('')
  // ÅRL 6 kap. 3 §: ekonomisk förening member disclosures.
  const [memberCountChange, setMemberCountChange] = useState('')
  const [savedMemberCountChange, setSavedMemberCountChange] = useState('')
  const [insatserRepayable, setInsatserRepayable] = useState('')
  const [savedInsatserRepayable, setSavedInsatserRepayable] = useState('')
  const [forlagsDividendRight, setForlagsDividendRight] = useState('')
  const [savedForlagsDividendRight, setSavedForlagsDividendRight] = useState('')
  const [forlagsRedeemable, setForlagsRedeemable] = useState('')
  const [savedForlagsRedeemable, setSavedForlagsRedeemable] = useState('')
  const [longTermDebtConfirmed, setLongTermDebtConfirmed] = useState(false)
  const [savedLongTermDebtConfirmed, setSavedLongTermDebtConfirmed] = useState(false)
  const [securitiesPledgedConfirmed, setSecuritiesPledgedConfirmed] = useState(false)
  const [savedSecuritiesPledgedConfirmed, setSavedSecuritiesPledgedConfirmed] = useState(false)
  const [contingentLiabilitiesConfirmed, setContingentLiabilitiesConfirmed] = useState(false)
  const [savedContingentLiabilitiesConfirmed, setSavedContingentLiabilitiesConfirmed] = useState(false)
  const [parentCompanyConfirmed, setParentCompanyConfirmed] = useState(false)
  const [savedParentCompanyConfirmed, setSavedParentCompanyConfirmed] = useState(false)
  // K3 note texts the user replaced (key -> text). A key absent from the
  // map keeps the generated text, which stays the default.
  const [noteOverrides, setNoteOverrides] = useState<Record<string, string>>({})
  const [savedNoteOverrides, setSavedNoteOverrides] = useState<Record<string, string>>({})
  // K3 kassaflödesanalys omission (ÅRL 2 kap. 1 §, 1 kap. 3 §). The server
  // decides whether the choice is honoured; the UI mirrors its verdict.
  const [omitCashFlow, setOmitCashFlow] = useState(false)
  const [savedOmitCashFlow, setSavedOmitCashFlow] = useState(false)
  const [cashFlowOmissionConfirmed, setCashFlowOmissionConfirmed] = useState(false)
  const [savedCashFlowOmissionConfirmed, setSavedCashFlowOmissionConfirmed] = useState(false)
  // The flerårsöversikt in thousands of kronor (tkr) in the PDF and the
  // iXBRL document; the statements stay in whole kronor.
  const [overviewTkr, setOverviewTkr] = useState(false)
  const [savedOverviewTkr, setSavedOverviewTkr] = useState(false)
  const [savingNarrative, setSavingNarrative] = useState(false)
  // A failed save or signer change says so under the button it came from (RowFailure), never in a toast.
  const { failureFor, fail: failRow, clear: clearRowFailure } = useRowFailure()
  // The narrative is saved from two buttons: the line shows under the one pressed.
  const [narrativeFrom, setNarrativeFrom] = useState<'text' | 'agm'>('text')
  const { canWrite, lockedTitle } = useViewerLock()
  const [k3DisclosuresDirty, setK3DisclosuresDirty] = useState(false)
  const [narrativeRevision, setNarrativeRevision] = useState<string | null>(null)
  // K2: the comparison column post by post, as GET .../arsredovisning answers it (comparison-figures.ts).
  const [comparisonFigures, setComparisonFigures] = useState<ComparisonFiguresState | null>(null)
  // The years of the flerårsöversikt that are not in the books, answered likewise (flerarsoversikt-years.ts).
  const [overviewYears, setOverviewYears] = useState<OverviewYearsState | null>(null)
  // A year was saved but could not be read back: overviewYears is older than what is stored.
  const [overviewYearsStale, setOverviewYearsStale] = useState(false)
  const overviewYearForm = useOverviewYearForm(overviewYears)
  const { setEditing: setEditingOverviewYear } = overviewYearForm

  // The signer a locked version has bound whose removal waits for a yes.
  const [boundSignerToRemove, setBoundSignerToRemove] = useState<SignatureRequest | null>(null)
  // Add-signer form
  const [signerName, setSignerName] = useState('')
  // Board members and VD from Styrelse och firmateckning not yet on the
  // roster; empty outside the Bolaget rollout (the route answers 404).
  const [boardCandidates, setBoardCandidates] = useState(0)
  const [addingBoard, setAddingBoard] = useState(false)
  const [signerRole, setSignerRole] = useState('Styrelseledamot')
  const [versions, setVersions] = useState<AnnualReportVersionSummary[]>([])
  const [selectedSignatureVersionId, setSelectedSignatureVersionId] = useState('')
  // Evidence recorded by hand (SignatureEvidence.tsx): the method, the day,
  // and the signed copy from the archive, one copy for every slot.
  const [signingMethod, setSigningMethod] = useState<HandSigningMethod>('paper_original')
  const [signatureDate, setSignatureDate] = useState(() => todayIsoStockholm())
  const hasLockedVersion = versions.some((version) => version.status === 'ready_for_signature')
  const signatureEvidence = useSignatureEvidence(hasLockedVersion)
  const markSignedByHand = useMarkSignedByHand()
  // The board's BankID signing (lib/bokslut/arsredovisning/bankid-signing.ts):
  // offered only where it is open for this company (its own rollout on top of
  // signing, SIGNING_ARSREDOVISNING_ENABLED, and the plan), one track per version.
  const signingAvailable = useSigningAvailability().arsredovisning
  const [signingReload, setSigningReload] = useState(0)
  const [manualOpen, setManualOpen] = useState(false)
  // A version the board signed with BankID is no longer a locked one: its
  // panel stays, to say what comes next.
  const bankIdSignedVersionId =
    !selectedSignatureVersionId &&
    signatures.length > 0 &&
    signatures.every((sig) => sig.status === 'signed') &&
    signatures.some((sig) => sig.signing_method === 'bankid')
      ? signatures[0]!.annual_report_version_id
      : null
  const signingVersionId = selectedSignatureVersionId || bankIdSignedVersionId || null
  const { requests: versionSigningRequests, failed: signingRequestsFailed } = useVersionSigningRequests(signingVersionId, signingReload)

  // The compliance check as the studio last loaded it (null while loading)
  // and a counter that makes the studio reload it after a signer change:
  // the roster trigger clears the roster confirmation server-side.
  const [complianceSummary, setComplianceSummary] = useState<AnnualReportComplianceSummary | null>(null)
  const [complianceRefresh, setComplianceRefresh] = useState(0)
  const refreshCompliance = useCallback(() => setComplianceRefresh((n) => n + 1), [])

  const handleVersionsChanged = useCallback((nextVersions: AnnualReportVersionSummary[]) => {
    setVersions(nextVersions)
    setSelectedSignatureVersionId((current) => {
      if (nextVersions.some((version) => version.id === current && version.status === 'ready_for_signature')) {
        return current
      }
      return nextVersions.find((version) => version.status === 'ready_for_signature')?.id ?? ''
    })
  }, [])

  // Counts the reads of the document data, the load below and the quiet
  // refreshes after a save: a refresh applies only if no read started after
  // it, so one that started before a switch to another year and back cannot
  // replace the newer load of the same year.
  const reportReadRef = useRef(0)

  useEffect(() => {
    if (!periodId) return
    let cancelled = false
    reportReadRef.current += 1
    // A year switch from the header picker re-runs this effect: show the
    // skeleton instead of the previous year's numbers while the new one
    // loads, and drop a stale error so the picker stays reachable.
    setLoading(true)
    setError(null)
    const loadReport = () =>
      fetch(`/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning`).then((r) => r.json())
    Promise.all([
      // A report without a säte: the register is asked before anything is
      // shown (lib/bokslut/arsredovisning/registered-office-fill.ts).
      loadReportWithRegisteredOffice({
        loadReport,
        askRegister: () => {
          const { companyId: askingFor, mayStore } = registerAskerRef.current
          if (!askingFor || !mayStore) return Promise.resolve(null)
          if (registerAnswerRef.current?.companyId !== askingFor) {
            const answer = askRegisterForRegisteredOffice()
            registerAnswerRef.current = { companyId: askingFor, answer }
            void answer.then((registeredOffice) => {
              if (registeredOffice) announceRegisteredOfficeRef.current(registeredOffice)
            })
          }
          return registerAnswerRef.current.answer
        },
      }),
      // A failed roster read is not an empty roster: null, said in the roster.
      fetch(`/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning/signatures`)
        .then(async (r) => {
          const body = r.ok ? await r.json().catch(() => null) : null
          return Array.isArray(body?.data) ? (body.data as SignatureRequest[]) : null
        })
        .catch(() => null), // null is the failed roster, which the roster section says
    ])
      .then(([arBody, signerRows]) => {
        if (cancelled) return
        if (arBody?.error) {
          setError(getUserErrorMessage(arBody.error) ?? tStudio('classic_load_failed'))
          return
        }
        const d = arBody.data as ArsredovisningData
        setData(d)
        setComparisonFigures((arBody.compliance?.comparison_figures ?? null) as ComparisonFiguresState | null)
        setOverviewYears((arBody.compliance?.overview_years ?? null) as OverviewYearsState | null)
        setOverviewYearsStale(false)
        setEditingOverviewYear(null)
        // buildArsredovisningData merges persisted narrative + boilerplate,
        // so the values here are whatever the user will see in the PDF
        // unless they edit. Track both "current draft" and "last saved" so
        // we can disable Spara when there's nothing pending.
        setDescription(d.forvaltningsberattelse.description)
        setImportantEvents(d.forvaltningsberattelse.important_events)
        setResultatdisposition(d.forvaltningsberattelse.resultatdisposition)
        const dividend = String(d.forvaltningsberattelse.proposed_dividend || '')
        setProposedDividend(dividend)
        setAgmDate(d.forvaltningsberattelse.agm_date ?? '')
        setSavedDescription(d.forvaltningsberattelse.description)
        setSavedImportantEvents(d.forvaltningsberattelse.important_events)
        setSavedResultatdisposition(d.forvaltningsberattelse.resultatdisposition)
        setSavedProposedDividend(dividend)
        setSavedAgmDate(d.forvaltningsberattelse.agm_date ?? '')
        setAgmDispositionOutcome(d.forvaltningsberattelse.agm_disposition_outcome ?? '')
        setSavedAgmDispositionOutcome(d.forvaltningsberattelse.agm_disposition_outcome ?? '')
        setAgmDispositionDecision(d.forvaltningsberattelse.agm_disposition_decision ?? '')
        setSavedAgmDispositionDecision(d.forvaltningsberattelse.agm_disposition_decision ?? '')
        const ltd = d.disclosures.long_term_debt_over_five_years
        const ltdStr = ltd != null ? String(ltd) : ''
        setLongTermDebt(ltdStr)
        setSavedLongTermDebt(ltdStr)
        setSecuritiesPledged(d.disclosures.securities_pledged ?? '')
        setSavedSecuritiesPledged(d.disclosures.securities_pledged ?? '')
        setContingentLiabilities(d.disclosures.contingent_liabilities ?? '')
        setSavedContingentLiabilities(d.disclosures.contingent_liabilities ?? '')
        setParentName(d.disclosures.parent_company_name ?? '')
        setSavedParentName(d.disclosures.parent_company_name ?? '')
        setParentOrgNr(d.disclosures.parent_company_org_number ?? '')
        setSavedParentOrgNr(d.disclosures.parent_company_org_number ?? '')
        setParentCity(d.disclosures.parent_company_city ?? '')
        setSavedParentCity(d.disclosures.parent_company_city ?? '')
        const medel = d.disclosures.medelantal_anstallda_override
        const medelStr = medel != null ? String(medel) : ''
        setMedelantalOverride(medelStr)
        setSavedMedelantalOverride(medelStr)
        setMemberCountChange(d.disclosures.member_count_change ?? '')
        setSavedMemberCountChange(d.disclosures.member_count_change ?? '')
        const repayable = d.disclosures.insatser_repayable_next_year
        const repayableStr = repayable != null ? String(repayable) : ''
        setInsatserRepayable(repayableStr)
        setSavedInsatserRepayable(repayableStr)
        setForlagsDividendRight(d.disclosures.forlagsinsatser_dividend_right ?? '')
        setSavedForlagsDividendRight(d.disclosures.forlagsinsatser_dividend_right ?? '')
        const redeemable = d.disclosures.forlagsinsatser_redeemable_two_years
        const redeemableStr = redeemable != null ? String(redeemable) : ''
        setForlagsRedeemable(redeemableStr)
        setSavedForlagsRedeemable(redeemableStr)
        setLongTermDebtConfirmed(d.disclosures.confirmations.long_term_debt_over_five_years)
        setSavedLongTermDebtConfirmed(d.disclosures.confirmations.long_term_debt_over_five_years)
        setSecuritiesPledgedConfirmed(d.disclosures.confirmations.securities_pledged)
        setSavedSecuritiesPledgedConfirmed(d.disclosures.confirmations.securities_pledged)
        setContingentLiabilitiesConfirmed(d.disclosures.confirmations.contingent_liabilities)
        setSavedContingentLiabilitiesConfirmed(d.disclosures.confirmations.contingent_liabilities)
        setParentCompanyConfirmed(d.disclosures.confirmations.parent_company)
        setSavedParentCompanyConfirmed(d.disclosures.confirmations.parent_company)
        // The own note texts without the K3 principle paragraphs the report
        // prints after note 1: held with them, a save would store them into
        // the own text and print them twice (ownNoteTexts).
        const overrides = ownNoteTexts(d)
        setNoteOverrides(overrides)
        setSavedNoteOverrides(overrides)
        setOmitCashFlow(d.disclosures.omit_kassaflodesanalys ?? false)
        setSavedOmitCashFlow(d.disclosures.omit_kassaflodesanalys ?? false)
        setCashFlowOmissionConfirmed(d.disclosures.kassaflodesanalys_omission_confirmed ?? false)
        setSavedCashFlowOmissionConfirmed(
          d.disclosures.kassaflodesanalys_omission_confirmed ?? false,
        )
        setOverviewTkr(d.forvaltningsberattelse.flerarsoversikt_tkr ?? false)
        setSavedOverviewTkr(d.forvaltningsberattelse.flerarsoversikt_tkr ?? false)
        setSignatures(signerRows ?? [])
        setSignaturesFailed(signerRows === null)
      })
      .catch(() => {
        if (!cancelled) setError(tStudio('classic_load_failed'))
      })
      .finally(() => {
        if (!cancelled) setLoading(false)
      })
    return () => {
      cancelled = true
    }
  }, [periodId, loadAttempt, tStudio, setEditingOverviewYear])

  // The AGM fields are step 7, everything else is step 3; both are saved by
  // the same narrative POST.
  const hasUnsavedAgm =
    agmDate !== savedAgmDate ||
    agmDispositionOutcome !== savedAgmDispositionOutcome ||
    agmDispositionDecision !== savedAgmDispositionDecision
  const hasUnsavedContent =
    description !== savedDescription ||
    importantEvents !== savedImportantEvents ||
    resultatdisposition !== savedResultatdisposition ||
    proposedDividend !== savedProposedDividend ||
    longTermDebt !== savedLongTermDebt ||
    securitiesPledged !== savedSecuritiesPledged ||
    contingentLiabilities !== savedContingentLiabilities ||
    parentName !== savedParentName ||
    parentOrgNr !== savedParentOrgNr ||
    parentCity !== savedParentCity ||
    medelantalOverride !== savedMedelantalOverride ||
    memberCountChange !== savedMemberCountChange ||
    insatserRepayable !== savedInsatserRepayable ||
    forlagsDividendRight !== savedForlagsDividendRight ||
    forlagsRedeemable !== savedForlagsRedeemable ||
    longTermDebtConfirmed !== savedLongTermDebtConfirmed ||
    securitiesPledgedConfirmed !== savedSecuritiesPledgedConfirmed ||
    contingentLiabilitiesConfirmed !== savedContingentLiabilitiesConfirmed ||
    parentCompanyConfirmed !== savedParentCompanyConfirmed ||
    !sameNoteOverrides(noteOverrides, savedNoteOverrides) ||
    omitCashFlow !== savedOmitCashFlow ||
    cashFlowOmissionConfirmed !== savedCashFlowOmissionConfirmed ||
    overviewTkr !== savedOverviewTkr
  // What Spara texten saves. An open year of the flerårsöversikt has a Spara
  // of its own, and holds the approval and the lock all the same.
  const hasUnsavedText = hasUnsavedContent || hasUnsavedAgm || k3DisclosuresDirty
  const enteringOverviewYear = overviewYearForm.editing !== null
  const hasUnsavedNarrative = hasUnsavedText || enteringOverviewYear

  // The year on screen. A request answers for the year it was sent for: when
  // the person picked another year meanwhile, its answer is not applied.
  const activePeriodRef = useRef(periodId)
  useEffect(() => {
    activePeriodRef.current = periodId
  }, [periodId])
  // The roster read started last (reloadSigning): only its answer is
  // applied. An older read that answers later can predate an add or a
  // removal and would take it off the screen.
  const rosterReadRef = useRef(0)

  // The document data read again quietly after a save: what is decided
  // server-side (the cash-flow verdict, generated note texts, the K3
  // summary) then reflects what was saved. Dropped when the year changed,
  // or when a newer read of the document started (reportReadRef). Answers
  // false when the read failed, for a caller that shows what it saved; one
  // dropped for a newer refresh answers when that one is in.
  const latestRefreshRef = useRef<{ read: number; done: Promise<boolean> } | null>(null)
  const refreshReport = useCallback((forPeriodId: string): Promise<boolean> => {
    const read = ++reportReadRef.current
    const done = fetch(`/api/bookkeeping/fiscal-periods/${forPeriodId}/arsredovisning`)
      .then((r) => r.json())
      .then((refreshed): boolean | Promise<boolean> => {
        if (activePeriodRef.current !== forPeriodId) return true
        if (reportReadRef.current !== read) {
          const newer = latestRefreshRef.current
          return newer && newer.read === reportReadRef.current ? newer.done : true
        }
        if (!refreshed?.data) return false
        setData(refreshed.data as ArsredovisningData)
        setComparisonFigures((refreshed.compliance?.comparison_figures ?? null) as ComparisonFiguresState | null)
        setOverviewYears((refreshed.compliance?.overview_years ?? null) as OverviewYearsState | null)
        setOverviewYearsStale(false)
        return true
      })
      .catch(() => false) // a refresh: the save stands, the next load shows it
    latestRefreshRef.current = { read, done }
    return done
  }, [])

  // The K3 disclosure answers save on their own; the document and the check
  // are decided server-side, so refresh both quietly after a save.
  const handleK3DisclosuresSaved = useCallback(
    (updatedAt: string | null) => {
      if (!periodId || activePeriodRef.current !== periodId) return
      refreshReport(periodId)
      setNarrativeRevision(updatedAt)
    },
    [periodId, refreshReport],
  )

  // Figures stated in place of the books save on their own, not with Spara;
  // the document and the check are decided server-side, so both are read
  // again. The saves queue in the order made (save-queue.ts), as the route
  // stores what arrives last, and the field answers once the report is read
  // again, so it shows the stored figure; a read that fails says so (stale).
  const saveStatedFigures = useCallback(
    async (row: string, failedTitle: string, patch: NarrativePatch): Promise<{ stored: boolean; stale: boolean }> => {
      if (!periodId) return { stored: false, stale: false }
      const stored = await enqueueFlowSave(periodId, 'narrative', async () => {
        try {
          const response = await fetch(`/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning/narrative`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(patch),
          })
          const body = await response.json().catch(() => null)
          if (response.ok) return true
          failRow(row, `${failedTitle}: ${getUserErrorMessage(body?.error)}`)
        } catch (err) {
          failRow(row, `${failedTitle}: ${getUserErrorMessage(err)}`)
        }
        return false
      })
      if (!stored || activePeriodRef.current !== periodId) return { stored, stale: false }
      refreshCompliance()
      const stale = !(await refreshReport(periodId)) && activePeriodRef.current === periodId
      if (stale) failRow(row, tCommon('load_error'))
      return { stored, stale }
    },
    [periodId, refreshReport, refreshCompliance, tCommon, failRow],
  )
  // K2: a stated comparison figure, merged post by post (comparison-figures.ts).
  const tComparison = useTranslations('annualReportFlow.comparison_figures')
  const handleComparisonFiguresSave = useCallback(
    async (patch: ComparisonFiguresPatch) =>
      (await saveStatedFigures(COMPARISON_ROW, tComparison('save_failed'), { comparison_figures: patch })).stored,
    [saveStatedFigures, tComparison],
  )
  // A year of the flerårsöversikt that is not in the books, merged year by year (flerarsoversikt-years.ts).
  const tOverviewYears = useTranslations('annualReportFlow.overview_years')
  const handleOverviewYearsSave = useCallback(
    async (patch: StatedOverviewYearsPatch) => {
      clearRowFailure()
      const { stored, stale } = await saveStatedFigures(OVERVIEW_YEARS_ROW, tOverviewYears('save_failed'), {
        flerarsoversikt_years: patch,
      })
      if (stale) setOverviewYearsStale(true)
      return stored
    },
    [saveStatedFigures, clearRowFailure, tOverviewYears],
  )

  const handleSaveNarrative = useCallback(async () => {
    if (!periodId) return
    clearRowFailure()
    // Parse the long-term debt input; empty string and zero both clear the
    // override (the note then falls back to the "Inga." default). Reject
    // non-numeric input with a toast so the API doesn't return a 400.
    let longTermDebtParsed: number | null = null
    if (longTermDebt.trim()) {
      const parsed = parseAmountInput(longTermDebt)
      if (parsed === null || parsed < 0) {
        failRow(
          NARRATIVE_ROW,
          tStudio('classic_invalid_long_term_debt'),
        )
        return
      }
      longTermDebtParsed = parsed
    }
    // Medelantal anställda: empty clears the override (note falls back to
    // the FTE average from Löner); otherwise a whole number of employees.
    let medelantalParsed: number | null = null
    if (medelantalOverride.trim()) {
      const parsed = Number(medelantalOverride.trim())
      if (!Number.isInteger(parsed) || parsed < 0) {
        failRow(NARRATIVE_ROW, tStudio('classic_invalid_medelantal'))
        return
      }
      medelantalParsed = parsed
    }
    let proposedDividendParsed = 0
    if (proposedDividend.trim()) {
      const parsed = parseAmountInput(proposedDividend)
      if (parsed === null || parsed < 0) {
        failRow(NARRATIVE_ROW, tStudio('classic_invalid_dividend'))
        return
      }
      proposedDividendParsed = parsed
    }
    // ÅRL 6 kap. 3 § amounts: empty means "inga"; otherwise a non-negative
    // amount in kronor.
    const parseMemberAmount = (raw: string, label: string): number | null | false => {
      if (!raw.trim()) return null
      const parsed = parseAmountInput(raw)
      if (parsed === null || parsed < 0) {
        failRow(NARRATIVE_ROW, tStudio('classic_invalid_member_amount', { label }))
        return false
      }
      return parsed
    }
    const insatserRepayableParsed = parseMemberAmount(
      insatserRepayable,
      tStudio('classic_insatser_repayable_short'),
    )
    if (insatserRepayableParsed === false) return
    const forlagsRedeemableParsed = parseMemberAmount(
      forlagsRedeemable,
      tStudio('classic_forlags_redeemable_short'),
    )
    if (forlagsRedeemableParsed === false) return
    setSavingNarrative(true)
    try {
      // The route replaces the whole map of own note texts (K3): when a note
      // was edited here, the stored texts are read first and sent back with
      // only the edited notes changed, so a text this page does not show
      // (the legacy one the K3 questions read) stays. A read that fails stops
      // the save: sent as no stored texts, it would remove the others.
      let noteTextsPatch: ReturnType<typeof editedNoteTextsPatch> = null
      if (!sameNoteOverrides(noteOverrides, savedNoteOverrides)) {
        const read = await fetch(`/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning/narrative`)
        const readBody = await read.json().catch(() => null)
        const stored = read.ok ? storedNoteOverrides(readBody) : null
        if (!stored) throw new Error(getUserErrorMessage(readBody?.error))
        noteTextsPatch = editedNoteTextsPatch(stored, savedNoteOverrides, noteOverrides)
      }
      const res = await fetch(
        `/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning/narrative`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            description,
            important_events: importantEvents,
            // The dividend and the text that states it are sent only when
            // edited here: a dividend the nine steps or another tab saved
            // since this page read it would be overwritten by the older one
            // on screen, or left beside this page's older text. The
            // generated sentence is not stored as the board's text: stored,
            // it would keep stating this dividend after the dividend changes.
            // Null lets the report write it per amount.
            ...(resultatdisposition !== savedResultatdisposition
              ? { resultatdisposition: isGeneratedDispositionText(resultatdisposition) ? null : resultatdisposition }
              : {}),
            ...(proposedDividend !== savedProposedDividend ? { proposed_dividend: proposedDividendParsed } : {}),
            agm_date: agmDate || null,
            agm_disposition_outcome: agmDispositionOutcome || null,
            agm_disposition_decision:
              agmDispositionOutcome === 'alternative_decision'
                ? agmDispositionDecision.trim() || null
                : null,
            long_term_debt_over_five_years: longTermDebtParsed,
            securities_pledged: securitiesPledged.trim() || null,
            contingent_liabilities: contingentLiabilities.trim() || null,
            parent_company_name: parentName.trim() || null,
            parent_company_org_number: parentOrgNr.trim() || null,
            parent_company_city: parentCity.trim() || null,
            medelantal_anstallda_override: medelantalParsed,
            member_count_change: memberCountChange.trim() || null,
            insatser_repayable_next_year: insatserRepayableParsed,
            forlagsinsatser_dividend_right: forlagsDividendRight.trim() || null,
            forlagsinsatser_redeemable_two_years: forlagsRedeemableParsed,
            long_term_debt_over_five_years_confirmed: longTermDebtConfirmed,
            securities_pledged_confirmed: securitiesPledgedConfirmed,
            contingent_liabilities_confirmed: contingentLiabilitiesConfirmed,
            parent_company_confirmed: parentCompanyConfirmed,
            ...noteTextsPatch,
            omit_kassaflodesanalys: omitCashFlow,
            kassaflodesanalys_omission_confirmed: cashFlowOmissionConfirmed,
            flerarsoversikt_tkr: overviewTkr,
          }),
        },
      )
      const body = await res.json()
      if (!res.ok) {
        failRow(NARRATIVE_ROW, tStudio('classic_save_text_failed', { reason: getUserErrorMessage(body?.error) }))
        return
      }
      // Another year was picked while the save ran: the fields on screen are
      // that year's, so nothing here is marked saved or read again for it.
      if (activePeriodRef.current !== periodId) return
      setSavedDescription(description)
      setSavedImportantEvents(importantEvents)
      setSavedResultatdisposition(resultatdisposition)
      setSavedProposedDividend(proposedDividend)
      setSavedAgmDate(agmDate)
      setSavedAgmDispositionOutcome(agmDispositionOutcome)
      setSavedAgmDispositionDecision(agmDispositionDecision)
      setSavedLongTermDebt(longTermDebt)
      setSavedSecuritiesPledged(securitiesPledged)
      setSavedContingentLiabilities(contingentLiabilities)
      setSavedParentName(parentName)
      setSavedParentOrgNr(parentOrgNr)
      setSavedParentCity(parentCity)
      setSavedMedelantalOverride(medelantalOverride)
      setSavedMemberCountChange(memberCountChange)
      setSavedInsatserRepayable(insatserRepayable)
      setSavedForlagsDividendRight(forlagsDividendRight)
      setSavedForlagsRedeemable(forlagsRedeemable)
      setSavedLongTermDebtConfirmed(longTermDebtConfirmed)
      setSavedSecuritiesPledgedConfirmed(securitiesPledgedConfirmed)
      setSavedContingentLiabilitiesConfirmed(contingentLiabilitiesConfirmed)
      setSavedParentCompanyConfirmed(parentCompanyConfirmed)
      setSavedNoteOverrides(noteOverrides)
      setSavedOmitCashFlow(omitCashFlow)
      setSavedCashFlowOmissionConfirmed(cashFlowOmissionConfirmed)
      setSavedOverviewTkr(overviewTkr)
      // Whether the cash-flow choice is honoured, and the generated note
      // texts, are decided server-side: refresh the document data quietly
      // so the verdict and the K3 summary reflect what was just saved.
      refreshReport(periodId)
      setNarrativeRevision(
        typeof body.data?.updated_at === 'string' ? body.data.updated_at : null,
      )
    } catch (err) {
      failRow(NARRATIVE_ROW, tStudio('classic_save_text_failed', { reason: err instanceof Error ? getUserErrorMessage(err) : tCommon('unknown_error') }))
    } finally {
      setSavingNarrative(false)
    }
  }, [
    periodId,
    tStudio,
    tCommon,
    description,
    importantEvents,
    resultatdisposition,
    savedResultatdisposition,
    proposedDividend,
    savedProposedDividend,
    agmDate,
    agmDispositionOutcome,
    agmDispositionDecision,
    longTermDebt,
    securitiesPledged,
    contingentLiabilities,
    parentName,
    parentOrgNr,
    parentCity,
    medelantalOverride,
    memberCountChange,
    insatserRepayable,
    forlagsDividendRight,
    forlagsRedeemable,
    longTermDebtConfirmed,
    securitiesPledgedConfirmed,
    contingentLiabilitiesConfirmed,
    parentCompanyConfirmed,
    noteOverrides,
    savedNoteOverrides,
    omitCashFlow,
    cashFlowOmissionConfirmed,
    overviewTkr,
    refreshReport,
    clearRowFailure, failRow,
  ])

  const handleMarkSigned = useCallback(
    async (signatureId: string) => {
      if (!periodId) return
      const signed = await markSignedByHand({
        periodId,
        signatureId,
        versionId: selectedSignatureVersionId,
        method: signingMethod,
        reference: signatureEvidence.reference,
        date: signatureDate,
      })
      if (!signed) return
      setSignatures((prev) => prev.map((s) => (s.id === signatureId ? signed : s)))
      // The last signature moves the version to signed: the studio
      // reloads the versions and hands them back via onVersionsChanged.
      refreshCompliance()
    },
    [
      markSignedByHand,
      periodId,
      refreshCompliance,
      selectedSignatureVersionId,
      signatureDate,
      signatureEvidence.reference,
      signingMethod,
    ],
  )

  // A BankID request was sent, reminded or cancelled, a signature landed, or
  // the roster changed: the slots, the requests and the compliance check are
  // read again. After a roster change the read is what shows the list the
  // next lock binds: the first change after a lock copies the locked roster
  // into new slots (migration 20261208205500), so the slots on screen are
  // not the ones stored any more.
  const reloadSigning = useCallback(() => {
    if (!periodId) return
    const read = ++rosterReadRef.current
    fetch(`/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning/signatures`)
      .then((response) => {
        if (!response.ok) throw new Error(String(response.status))
        return response.json()
      })
      .then((body: { data?: SignatureRequest[] }) => {
        if (!Array.isArray(body?.data)) throw new Error('no roster')
        if (activePeriodRef.current !== periodId || rosterReadRef.current !== read) return
        setSignatures(body.data)
        setSignaturesFailed(false)
      })
      // A refresh: a roster on screen stays, a failed one stays failed.
      .catch(() => undefined) // the roster section already shows the read that failed
    setSigningReload((n) => n + 1)
    refreshCompliance()
  }, [periodId, refreshCompliance])

  const handleAddSigner = useCallback(async () => {
    if (!periodId || !signerName.trim()) return
    clearRowFailure()
    try {
      const res = await fetch(
        `/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning/signatures`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ role: signerRole, signer_name: signerName.trim() }),
        },
      )
      const body = await res.json()
      if (!res.ok) {
        failRow(SIGNERS_ROW, tStudio('classic_add_signer_failed', { reason: getUserErrorMessage(body?.error) }))
        return
      }
      // The signer belongs to the year it was added for: another year picked
      // while the request ran keeps its own roster on screen.
      if (activePeriodRef.current === periodId) {
        setSignatures((prev) => withAddedSigners(prev, [body.data as SignatureRequest]))
      }
      setSignerName('')
      reloadSigning()
      toast({ title: tStudio('classic_signer_added'), description: `${signerRole}: ${signerName}` })
    } catch (err) {
      failRow(SIGNERS_ROW, tStudio('classic_add_signer_failed', { reason: err instanceof Error ? getUserErrorMessage(err) : tCommon('unknown_error') }))
    }
  }, [periodId, reloadSigning, signerName, signerRole, toast, clearRowFailure, failRow, tStudio, tCommon])

  // Ask the roles which board members and VD are missing from the roster.
  useEffect(() => {
    if (!periodId) return
    let cancelled = false
    fetch(`/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning/signatures/from-roles`)
      .then((response) => (response.ok ? response.json() : null))
      .then((body: { data?: { candidates?: unknown[] } } | null) => {
        if (!cancelled) setBoardCandidates(Array.isArray(body?.data?.candidates) ? body!.data!.candidates!.length : 0)
      })
      .catch(() => undefined) // a convenience: without it the roster is typed by hand
    return () => {
      cancelled = true
    }
  }, [periodId, signatures.length])

  const handleAddFromBoard = useCallback(async () => {
    if (!periodId) return
    clearRowFailure()
    setAddingBoard(true)
    try {
      const res = await fetch(`/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning/signatures/from-roles`, { method: 'POST' })
      const body = await res.json().catch(() => ({}))
      if (!res.ok) {
        failRow(SIGNERS_ROW, `${tBoard('roster_failed')}: ${getUserErrorMessage(body?.error)}`)
        return
      }
      const added = (body?.data?.added ?? []) as SignatureRequest[]
      if (activePeriodRef.current === periodId) setSignatures((prev) => withAddedSigners(prev, added))
      reloadSigning()
      toast({ title: tBoard('roster_added', { count: added.length }) })
    } finally {
      setAddingBoard(false)
    }
  }, [periodId, reloadSigning, tBoard, toast, clearRowFailure, failRow])

  const handleRemoveSigner = useCallback(
    async (signatureId: string) => {
      if (!periodId) return
      try {
        const response = await fetch(
          `/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning/signatures/${signatureId}`,
          { method: 'DELETE' },
        )
        if (!response.ok) {
          const body = await response.json()
          throw new Error(getUserErrorMessage(body?.error))
        }
        setSignatures((current) => current.filter((signature) => signature.id !== signatureId))
        reloadSigning()
        toast({ title: tStudio('signer_removed') })
      } catch (err) {
        failRow(SIGNERS_ROW, err instanceof Error ? `${tStudio('signer_remove_error')}: ${getUserErrorMessage(err)}` : tStudio('signer_remove_error'))
      }
    },
    [periodId, reloadSigning, tStudio, toast, failRow],
  )

  // A deep link to a step (#ar-step-agm from the member signing page) lands
  // there once the page has rendered its sections.
  const scrolledToHash = useRef(false)
  useEffect(() => {
    if (loading || scrolledToHash.current) return
    const hash = typeof window === 'undefined' ? '' : window.location.hash.slice(1)
    if (!hash.startsWith('ar-step-')) return
    // A failed load shows no sections: the link waits for the load that
    // renders its section (a retry), and counts once it scrolled there.
    const section = document.getElementById(hash)
    if (!section) return
    scrolledToHash.current = true
    section.scrollIntoView({ block: 'start' })
  }, [loading])

  // A rail step scrolls to its section; the bokslut lives on its own page.
  const goToStep = useCallback(
    (key: string) => {
      if (key === 'bokslut') {
        if (periodId) router.push(`/bookkeeping/year-end?period=${periodId}`)
        return
      }
      const section = document.getElementById(annualReportStepAnchor(key as AnnualReportStepKey))
      if (!section) return
      const reduceMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches
      section.scrollIntoView({ behavior: reduceMotion ? 'auto' : 'smooth', block: 'start' })
    },
    [periodId, router],
  )

  if (!periodId && scopeReady && !scopePeriodId) {
    return (
      <div className="space-y-8">
        <PageHeader title={tFlow('title_plain')} />
        <EmptyNoFiscalYear />
      </div>
    )
  }

  // No year in the URL yet: the sidebar year is on its way into it.
  if (!periodId || loading) {
    return (
      <div className="space-y-8">
        <PageHeader title={tFlow('title_plain')} />
        <LateReveal className="space-y-3">
          <Skeleton className="h-6 w-1/3" />
          <Skeleton className="h-32 w-full" />
        </LateReveal>
      </div>
    )
  }

  if (error || !data) {
    return (
      <div className="space-y-8">
        <PageHeader title={tFlow('title_plain')} />
        <LoadError title={error ?? tStudio('classic_load_data_failed')} onRetry={() => setLoadAttempt((n) => n + 1)} />
      </div>
    )
  }

  // PDF route reads persisted narrative from the new arsredovisning_narratives
  // table. The save button below writes overrides; the URL stays clean.
  const pdfUrl = `/api/bookkeeping/fiscal-periods/${periodId}/arsredovisning/pdf`
  // The K3 principle paragraphs the report prints after note 1's text.
  const notePrincipleParagraphs = principleParagraphs(data)

  // Only versions locked via "Lås version för underskrift" can be signed. An
  // empty "Låst version" select with no explanation was a dead end for a real
  // user (2026-08-20): say what is missing and where the button lives.
  const lockedVersions = versions.filter((version) => version.status === 'ready_for_signature')
  const draftVersionCount = versions.filter((version) => version.status === 'draft').length
  // The version the paper filing prints: the newest signed one, else the
  // newest locked one. Only these carry the signature lines and the
  // fastställelseintyg (pdfModeForVersionStatus); the live draft explains
  // those pages instead.
  const filingVersion = (() => {
    const signed = versions.filter((version) => ['signed', 'filed', 'registered'].includes(version.status))
    const pool = signed.length > 0 ? signed : lockedVersions
    return [...pool].sort((a, b) => b.version_number - a.version_number)[0] ?? null
  })()
  const filingPdfUrl = filingVersion ? `${pdfUrl}?version=${filingVersion.id}` : null
  const agmDeadline = deadlineAfterYearEnd(data.fiscal_period.period_end, ANNUAL_MEETING_MONTHS)
  const bolagsverketDeadline = deadlineAfterYearEnd(data.fiscal_period.period_end, BOLAGSVERKET_FILING_MONTHS)
  // The stämma date's own checks, the ones the filing runs (agm-date-checks.ts):
  // shown next to the date as it is typed, and a saved date one of them stops
  // does not count as a recorded stämma.
  const agmFacts = {
    periodEnd: data.fiscal_period.period_end,
    signedAt: data.signatures.map((signature) => signature.signed_at),
    today: todayIsoStockholm(),
  }
  const agmDateInputIssues = agmDateIssues({ ...agmFacts, agmDate })
  const blockingCount = complianceSummary
    ? complianceSummary.issues.filter((issue) => issue.severity === 'error').length
    : null
  const noLockedVersionHint = (() => {
    if (lockedVersions.length > 0) return null
    const draftNote = draftVersionCount > 0 ? `${tStudio('classic_draft_note')} ` : ''
    if (blockingCount === null) {
      return `${draftNote}${tStudio('classic_lock_hint_unknown')}`
    }
    if (blockingCount > 0) {
      return `${draftNote}${tStudio('classic_lock_hint_blocked', { count: blockingCount })}`
    }
    return `${draftNote}${tStudio('classic_lock_hint_ready')}`
  })()
  const pendingSignatureCount = signatures.filter(
    (sig) => sig.status !== 'signed' && sig.status !== 'declined',
  ).length
  const signingSlots = signingVersionId ? signatures.filter((sig) => sig.annual_report_version_id === signingVersionId) : []
  // The roster changed after a lock (someone added or removed): the slots on
  // screen are the unbound roster the next lock binds, not the locked
  // version's, and a signature is recorded only on a slot a version has
  // bound. As in step 8, the new version is locked first.
  const rosterChangedAfterLock =
    lockedVersions.length > 0 && signatures.some((sig) => sig.annual_report_version_id === null && sig.status === 'pending')
  // A slot a version has bound leaves the roster while that version can be
  // locked again (ready_for_signature, signed) or after the year was reopened
  // (superseded), as in step 8. A version filed or registered at Bolagsverket
  // keeps its signers (the database refuses the removal too).
  const removableBoundVersionIds = new Set(
    versions
      .filter((version) => ['ready_for_signature', 'signed', 'superseded'].includes(version.status))
      .map((version) => version.id),
  )
  // While the requests load, or after a read that failed, they are unknown, not none: a
  // version the slots leave on no track offers neither way until a read succeeds.
  const signingTrack = deriveArsredovisningSigningTrack(signingSlots, versionSigningRequests ?? [])
  // One track per version: a BankID request open, or a BankID signature
  // made, closes recording by hand; while both ways are open and BankID is
  // available, recording by hand is the secondary way, folded away.
  // The revisor's påteckning is recorded by hand whichever way the board
  // signs (bankid-signing.ts): on the BankID track only those slots stay open.
  const boardSigningSlots = signingSlots.filter((sig) => !isAuditorRole(sig.role))
  const revisorPending = signingSlots.some((sig) => isAuditorRole(sig.role) && sig.status === 'pending')
  const manualBlocked = signingTrack.kind === 'bankid' && !revisorPending
  const manualFolded = signingAvailable && signingTrack.kind === 'none' && !manualOpen
  const signReadinessHint = !selectedSignatureVersionId
    ? tStudio('classic_sign_hint_version')
    : !signatureEvidence.ready
      ? tSteps('signature_evidence_hint')
      : !signatureDate
        ? tStudio('classic_sign_hint_date')
        : null

  // The steps, derived from what is stored (workflow-steps.ts). They wait
  // for the compliance check and the fiscal-year list so the rail never
  // shows a guess.
  const period = fiscalPeriods.find((candidate) => candidate.id === periodId)
  const workflow =
    complianceSummary && !periodsLoading
      ? deriveAnnualReportWorkflow({
          yearClosed: Boolean(period && (period.is_closed || period.closing_entry_id)),
          issues: complianceSummary.issues,
          signerRosterConfirmed: complianceSummary.signerRosterConfirmed,
          unsavedContent: hasUnsavedContent,
          unsavedAgm: hasUnsavedAgm,
          signers: signatures,
          versions,
          agmRecorded: isAgmHeld(
            {
              agm_date: savedAgmDate,
              agm_disposition_outcome: savedAgmDispositionOutcome,
              agm_disposition_decision: savedAgmDispositionDecision,
            },
            agmFacts,
          ),
        })
      : null
  const primaryAction = workflow?.next?.action ?? null
  const stepSub = (step: AnnualReportStep): { sub: string | null; warn: boolean } => {
    const detail = step.detail
    switch (detail.kind) {
      case 'done':
        return { sub: tSteps('sub_done'), warn: false }
      case 'errors':
        return { sub: tSteps('sub_errors', { count: detail.count }), warn: true }
      case 'unsaved':
        return { sub: tSteps('sub_unsaved'), warn: true }
      case 'draft':
        return { sub: tSteps('sub_draft'), warn: false }
      case 'version':
        return { sub: tSteps('sub_version', { number: detail.number }), warn: false }
      case 'progress':
        return { sub: tSteps('sub_progress', { done: detail.done, total: detail.total }), warn: false }
      case 'k3_draft_only':
        return { sub: tSteps('sub_k3'), warn: true }
      default:
        return { sub: step.state === 'current' ? tSteps('sub_next') : null, warn: false }
    }
  }

  return (
    <div className="space-y-8">
      <PageHeader
        title={tStudio('classic_title_year', { year: data.fiscal_period.name })}
        description={
          <span data-ph-mask="">
            {data.company.org_number
              ? `${data.company.name} · ${data.company.org_number}`
              : data.company.name}
          </span>
        }
        // The year is the sidebar's (app-wide context); the way back to
        // the bokslut is the rail's first step (Bokslut).
        action={
          reopenYear.offered ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" size="icon-toolbar" aria-label={tFlow('menu.label')}>
                  <EllipsisHorizontalIcon className="h-4 w-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end">
                <DropdownMenuItem onSelect={reopenYear.ask}>
                  {tSettings('fy_reopen_closed_submit')}
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : undefined
        }
      />
      {reopenYear.dialog}

      {/* One numbered sequence for the whole page: what is done, what is
          next and what blocks (crm#1172). Each step scrolls to its section. */}
      {workflow ? (
        <div className="space-y-3">
          <StepRail
            compact
            ariaLabel={tSteps('rail_label')}
            steps={workflow.steps.map((step) => ({
              key: step.key,
              label: tSteps(`step_${step.key}`),
              state: step.state,
              ...stepSub(step),
            }))}
            onSelect={goToStep}
          />
          {/* The next step is up to three lines on a phone: the room is kept,
              here and in the placeholder below. */}
          <p className="min-h-15 px-1 text-[13px] leading-5 sm:min-h-5">
            {workflow.next ? (
              <>
                <span className="text-muted-foreground">{tSteps('next_label')}</span>{' '}
                {tSteps(`next_${workflow.next.action}`)}{' '}
                {workflow.next.action === 'close_year' ? (
                  <Link href={`/bookkeeping/year-end?period=${periodId}`} className={TEXT_LINK_CLASS}>
                    {tSteps('open_bokslut')}
                  </Link>
                ) : (
                  <button
                    type="button"
                    onClick={() => goToStep(workflow.next?.step ?? 'scope')}
                    className={TEXT_LINK_CLASS}
                  >
                    {tSteps('go_to_step')}
                  </button>
                )}
              </>
            ) : (
              <span className="text-muted-foreground">{tSteps('all_done')}</span>
            )}
          </p>
        </div>
      ) : (
        <LateReveal className="space-y-3" aria-hidden="true">
          <Skeleton className="h-8 w-full" />
          <div className="min-h-15 px-1 sm:min-h-5">
            <Skeleton className="h-4 w-2/3" />
          </div>
        </LateReveal>
      )}

      {/* Steps 2 to 5 render inside the studio, which owns the compliance
          check; steps 3 and 4 are this page's inputs, passed in so each
          step's fields, open points and confirm button sit together. */}
      <AnnualReportStudio
        periodId={periodId}
        periodStart={data.fiscal_period.period_start}
        periodEnd={data.fiscal_period.period_end}
        framework={data.accounting_framework}
        k3Release={data.k3_release}
        hasUnsavedNarrative={hasUnsavedNarrative}
        unsavedNote={enteringOverviewYear && !hasUnsavedText ? tOverviewYears('save_first') : undefined}
        narrativeRevision={narrativeRevision}
        refreshKey={complianceRefresh}
        primaryAction={primaryAction}
        onVersionsChanged={handleVersionsChanged}
        // A relock copies the roster onto the new version: the slots on screen
        // are the old version's until they are read again.
        onLocked={reloadSigning}
        onComplianceChanged={setComplianceSummary}
        contentHelp={
          <HelpPopover>
            <div className="space-y-2">
              <p>{tHelp('content_pdf')}</p>
              {data.accounting_framework === 'k3' && (
                <>
                  <p className="font-medium">{tHelp('k3_title')}</p>
                  {/* Enumerate only what buildK3Noter and buildArsredovisningData
                      actually emit. The uppskjuten skatt-noten needs a 2240/8940
                      balance (which the engine no longer creates: K3 29.37 gross in
                      juridisk person), the anläggningsnoter need assets in the
                      register, and the kassaflödesanalys is dropped with a warning
                      when it cannot be generated. Promising any of them
                      unconditionally is false in the normal case. */}
                  <p>
                    {data.kassaflodesanalys
                      ? tHelp('k3_template')
                      : data.kassaflodesanalys_omission?.omitted
                        ? tNotes('cashflow_omitted_notice')
                        : tHelp('k3_template_cashflow_failed')}{' '}
                    {tHelp('k3_notes_scope')}
                  </p>
                </>
              )}
            </div>
          </HelpPopover>
        }
        boardHelp={<HelpPopover>{tSteps('board_intro')}</HelpPopover>}
        contentSection={
          <>
            <div className="max-w-[760px] space-y-4 px-1 pt-2">
              <div className="space-y-2">
                <Label htmlFor="ar-description">{tStudio('classic_label_description')}</Label>
                <Textarea
                  id="ar-description"
                  value={description}
                  onChange={(e) => setDescription(e.target.value)}
                  rows={3}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="ar-events">{tStudio('classic_label_events')}</Label>
                <Textarea
                  id="ar-events"
                  value={importantEvents}
                  onChange={(e) => setImportantEvents(e.target.value)}
                  rows={4}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="ar-rd">{tFlow('steps.disposition')}</Label>
                <Textarea
                  id="ar-rd"
                  value={resultatdisposition}
                  onChange={(e) => setResultatdisposition(e.target.value)}
                  rows={3}
                />
              </div>
              <div className="space-y-2">
                <Label htmlFor="ar-dividend">{tStudio('classic_label_dividend')}</Label>
                <Input
                  id="ar-dividend"
                  inputMode="decimal"
                  value={proposedDividend}
                  onChange={(event) => {
                    const next = event.target.value
                    // A text that is still the generated sentence follows
                    // the dividend, so it never says the result is carried
                    // forward beside a dividend. A text the board wrote stays.
                    if (isGeneratedDispositionText(resultatdisposition)) {
                      setResultatdisposition(dispositionDefaultFor(next, distributableEquity))
                    }
                    setProposedDividend(next)
                  }}
                  placeholder="0"
                  className="max-w-[220px] tabular-nums"
                />
                <p className="text-xs text-muted-foreground">
                  {tStudio('classic_dividend_hint')}
                </p>
              </div>
              <div className="pt-4 border-t-hairline space-y-4">
                <div className="flex items-center gap-2">
                  <h3 className="font-sans text-xs font-medium text-muted-foreground">
                    {tStudio('classic_statutory_disclosures')}
                  </h3>
                  <HelpPopover>
                    <div className="space-y-2">
                      <p>{tHelp('disclosures_intro')}</p>
                      <ul className="list-disc space-y-1 pl-4">
                        <li>{tHelp('ref_medelantal')}</li>
                        <li>{tHelp('ref_long_term_debt')}</li>
                        <li>{tHelp('ref_securities')}</li>
                        <li>{tHelp('ref_contingent')}</li>
                        <li>{tHelp('ref_parent')}</li>
                      </ul>
                      <p>{tHelp('parent_org_nr_format')}</p>
                    </div>
                  </HelpPopover>
                </div>
                {writesArsredovisningUnderEfl(data?.company.entity_type) && (
                  <div className="space-y-4 pb-4 border-b-hairline">
                    <div className="flex items-center gap-2">
                      <h4 className="text-sm font-medium">{tHelp('members_title')}</h4>
                      <HelpPopover>
                        <div className="space-y-2">
                          <p>{tHelp('members_intro')}</p>
                          <p>{tHelp('members_refs')}</p>
                        </div>
                      </HelpPopover>
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="ar-member-count">{tStudio('classic_label_member_count')}</Label>
                      <Textarea
                        id="ar-member-count"
                        value={memberCountChange}
                        onChange={(e) => setMemberCountChange(e.target.value)}
                        placeholder={tStudio('classic_member_count_placeholder')}
                        rows={2}
                      />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="ar-insatser-repayable">
                        {tStudio('classic_label_insatser_repayable')}
                      </Label>
                      <Input
                        id="ar-insatser-repayable"
                        type="text"
                        inputMode="decimal"
                        value={insatserRepayable}
                        onChange={(e) => setInsatserRepayable(e.target.value)}
                        placeholder="0"
                        className="max-w-[220px] tabular-nums"
                      />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="ar-forlags-right">{tStudio('classic_label_forlags_right')}</Label>
                      <Textarea
                        id="ar-forlags-right"
                        value={forlagsDividendRight}
                        onChange={(e) => setForlagsDividendRight(e.target.value)}
                        placeholder={tStudio('classic_forlags_right_placeholder')}
                        rows={2}
                      />
                    </div>
                    <div className="space-y-2">
                      <Label htmlFor="ar-forlags-redeemable">
                        {tStudio('classic_label_forlags_redeemable')}
                      </Label>
                      <Input
                        id="ar-forlags-redeemable"
                        type="text"
                        inputMode="decimal"
                        value={forlagsRedeemable}
                        onChange={(e) => setForlagsRedeemable(e.target.value)}
                        placeholder="0"
                        className="max-w-[220px] tabular-nums"
                      />
                    </div>
                  </div>
                )}
                <div className="space-y-2">
                  <Label htmlFor="ar-medelantal">{tStudio('classic_label_medelantal')}</Label>
                  <Input
                    id="ar-medelantal"
                    type="text"
                    inputMode="numeric"
                    value={medelantalOverride}
                    onChange={(e) => setMedelantalOverride(e.target.value)}
                    placeholder={holdsMissingMedelantal(data.noter) ? undefined : tStudio('classic_medelantal_placeholder')}
                    className="max-w-[220px] tabular-nums"
                  />
                  <p className="text-xs text-muted-foreground">{tHelp('medelantal_hint')}</p>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="ar-ltd">
                    {tStudio('classic_label_long_term_debt')}
                  </Label>
                  <Input
                    id="ar-ltd"
                    type="text"
                    inputMode="decimal"
                    value={longTermDebt}
                    onChange={(e) => setLongTermDebt(e.target.value)}
                    placeholder="0"
                    className="max-w-[220px] tabular-nums"
                  />
                  <p className="text-xs text-muted-foreground">{tHelp('long_term_debt_hint')}</p>
                  <label className="flex cursor-pointer items-center gap-3 text-sm">
                    <Checkbox
                      id="ar-ltd-confirmed"
                      checked={longTermDebtConfirmed}
                      onCheckedChange={(checked) => setLongTermDebtConfirmed(Boolean(checked))}
                    />
                    {tStudio('classic_confirm_long_term_debt')}
                  </label>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="ar-securities">{tStudio('classic_label_securities')}</Label>
                  <Textarea
                    id="ar-securities"
                    value={securitiesPledged}
                    onChange={(e) => setSecuritiesPledged(e.target.value)}
                    rows={2}
                    placeholder={data?.disclosures.from_registers?.securities_pledged ?? tStudio('classic_securities_placeholder')}
                  />
                  {data?.disclosures.from_registers?.securities_pledged && (
                    <p className="text-xs text-muted-foreground">{tCommitments('ar_register_hint')}</p>
                  )}
                  <label className="flex cursor-pointer items-center gap-3 text-sm">
                    <Checkbox
                      id="ar-securities-confirmed"
                      checked={securitiesPledgedConfirmed}
                      onCheckedChange={(checked) => setSecuritiesPledgedConfirmed(Boolean(checked))}
                    />
                    {tStudio('classic_confirm_securities')}
                  </label>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="ar-contingent">{tStudio('classic_label_contingent')}</Label>
                  <Textarea
                    id="ar-contingent"
                    value={contingentLiabilities}
                    onChange={(e) => setContingentLiabilities(e.target.value)}
                    rows={2}
                    placeholder={data?.disclosures.from_registers?.contingent_liabilities ?? tStudio('classic_contingent_placeholder')}
                  />
                  {data?.disclosures.from_registers?.contingent_liabilities && (
                    <p className="text-xs text-muted-foreground">{tCommitments('ar_register_hint')}</p>
                  )}
                  <label className="flex cursor-pointer items-center gap-3 text-sm">
                    <Checkbox
                      id="ar-contingent-confirmed"
                      checked={contingentLiabilitiesConfirmed}
                      onCheckedChange={(checked) => setContingentLiabilitiesConfirmed(Boolean(checked))}
                    />
                    {tStudio('classic_confirm_contingent')}
                  </label>
                </div>
                <div className="space-y-2">
                  <Label htmlFor="ar-parent-name">
                    {tStudio('classic_label_parent_name')}
                  </Label>
                  <Input
                    id="ar-parent-name"
                    value={parentName}
                    onChange={(e) => setParentName(e.target.value)}
                    placeholder={data?.disclosures.from_registers?.parent_company?.name ?? tStudio('classic_parent_name_placeholder')}
                  />
                  <p className="text-xs text-muted-foreground">{tHelp('parent_name_hint')}</p>
                  {data?.disclosures.from_registers?.parent_company && (
                    <p className="text-xs text-muted-foreground">{tCommitments('ar_register_parent_hint')}</p>
                  )}
                </div>
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div className="space-y-2">
                    <Label htmlFor="ar-parent-orgnr">{tStudio('classic_label_parent_orgnr')}</Label>
                    <Input
                      id="ar-parent-orgnr"
                      value={parentOrgNr}
                      onChange={(e) => setParentOrgNr(e.target.value)}
                      placeholder={tStudio('classic_parent_orgnr_placeholder')}
                    />
                  </div>
                  <div className="space-y-2">
                    <Label htmlFor="ar-parent-city">{tStudio('classic_label_parent_city')}</Label>
                    <Input
                      id="ar-parent-city"
                      value={parentCity}
                      onChange={(e) => setParentCity(e.target.value)}
                      placeholder={tStudio('classic_parent_city_placeholder')}
                    />
                  </div>
                </div>
                <label className="flex cursor-pointer items-center gap-3 text-sm">
                  <Checkbox
                    id="ar-parent-confirmed"
                    checked={parentCompanyConfirmed}
                    onCheckedChange={(checked) => setParentCompanyConfirmed(Boolean(checked))}
                  />
                  {tStudio('classic_confirm_parent')}
                </label>
              </div>

              {data.noter.some((note) => note.key) && (
                <div className="pt-4 border-t-hairline space-y-4">
                  <div className="flex items-center gap-2">
                    <h3 className="font-sans text-xs font-medium text-muted-foreground">
                      {tNotes('notes_title')}
                    </h3>
                    <HelpPopover>{tNotes('notes_description')}</HelpPopover>
                  </div>
                  {data.noter
                    .filter((note) => note.key)
                    .map((note) => {
                      const key = note.key as string
                      // Note 1's K3 principle paragraphs print after its text,
                      // own or generated: the text edited here leaves them out
                      // (ownNoteText), as in the nine steps' Noter.
                      const own = ownNoteText(note, notePrincipleParagraphs)
                      if (!own) return null
                      const generated = own.generated
                      const edited = key in noteOverrides
                      return (
                        <div key={key} className="space-y-2">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <Label htmlFor={`ar-note-${key}`}>
                              {tNotes('note_label', { number: note.number, title: note.title })}
                            </Label>
                            {edited && (
                              <div className="flex items-center gap-2">
                                <Badge variant="secondary">{tNotes('note_edited')}</Badge>
                                <Button
                                  type="button"
                                  variant="ghost"
                                  onClick={() =>
                                    setNoteOverrides((prev) => {
                                      const next = { ...prev }
                                      delete next[key]
                                      return next
                                    })
                                  }
                                >
                                  {tNotes('reset_note')}
                                </Button>
                              </div>
                            )}
                          </div>
                          <Textarea
                            id={`ar-note-${key}`}
                            value={noteOverrides[key] ?? generated}
                            onChange={(event) => {
                              const value = event.target.value
                              setNoteOverrides((prev) => {
                                const next = { ...prev }
                                if (value === generated || value.trim() === '') delete next[key]
                                else next[key] = value
                                return next
                              })
                            }}
                            rows={key.startsWith('redovisningsprinciper') ? 10 : 3}
                            maxLength={8000}
                          />
                          {note.body !== own.text && (
                            <p className="text-xs text-muted-foreground">{tNotes('paragraphs_after')}</p>
                          )}
                        </div>
                      )
                    })}
                </div>
              )}

              {/* K2: only when the books call for a note the person has to write. */}
              {data.accounting_framework === 'k2' && data.k2_disclosures && (
                <K3DisclosureEditor
                  framework="k2"
                  periodId={periodId}
                  evaluations={data.k2_disclosures}
                  answers={data.disclosures.disclosure_answers ?? {}}
                  equityYear={null}
                  equityOverrides={{}}
                  equityStatementSeparate={false}
                  onSaved={handleK3DisclosuresSaved}
                  onDirtyChange={setK3DisclosuresDirty}
                />
              )}

              {data.accounting_framework === 'k3' && data.k3_disclosures && (
                <K3DisclosureEditor
                  periodId={periodId}
                  evaluations={data.k3_disclosures}
                  answers={data.disclosures.disclosure_answers ?? {}}
                  equityYear={data.equity_specification?.current ?? null}
                  equityOverrides={data.disclosures.equity_movement_overrides ?? {}}
                  equityStatementSeparate={data.disclosures.equity_statement_separate ?? false}
                  previousEquityYear={data.equity_specification?.previous ?? null}
                  previousYearMovements={data.disclosures.previous_year_equity_movements}
                  onSaved={handleK3DisclosuresSaved}
                  onDirtyChange={setK3DisclosuresDirty}
                />
              )}

              {comparisonFigures && (
                <ComparisonFiguresPanel
                  state={comparisonFigures}
                  canWrite={canWrite}
                  lockedTitle={lockedTitle}
                  registered={versions.some((version) => version.status === 'registered')}
                  onSave={handleComparisonFiguresSave}
                  frame={(header, body) => (
                    <div className="pt-4 border-t-hairline space-y-3">
                      <div className="flex items-center justify-between gap-2">
                        <h3 className="font-sans text-xs font-medium text-muted-foreground">{header.title}</h3>
                        {header.right}
                      </div>
                      {body}
                    </div>
                  )}
                />
              )}
              <RowFailure>{failureFor(COMPARISON_ROW)}</RowFailure>

              {data.accounting_framework === 'k3' && data.kassaflodesanalys_omission && (
                <div className="pt-4 border-t-hairline space-y-3">
                  <div className="flex items-center gap-2">
                    <h3 className="font-sans text-xs font-medium text-muted-foreground">
                      {tNotes('cashflow_title')}
                    </h3>
                    <HelpPopover>{tNotes('cashflow_rule')}</HelpPopover>
                  </div>
                  {data.kassaflodesanalys_omission.rule === 'forbidden' ? (
                    <>
                      <p className="text-sm">
                        {tNotes(
                          data.kassaflodesanalys_omission.required_by_form
                            ? 'cashflow_required_by_form'
                            : 'cashflow_forbidden',
                        )}
                      </p>
                      {/* A choice saved before the company became a större
                          företag is not honoured; let the user clear it. */}
                      {savedOmitCashFlow && (
                        <label className="flex cursor-pointer items-center gap-3 text-sm">
                          <Checkbox
                            id="ar-omit-cashflow"
                            checked={omitCashFlow}
                            onCheckedChange={(checked) => setOmitCashFlow(Boolean(checked))}
                          />
                          {tNotes('cashflow_omit')}
                        </label>
                      )}
                    </>
                  ) : (
                    <>
                      <p className="text-xs text-muted-foreground">
                        {data.kassaflodesanalys_omission.rule === 'allowed'
                          ? tNotes('cashflow_allowed')
                          : tNotes('cashflow_needs_confirmation')}
                      </p>
                      <label className="flex cursor-pointer items-center gap-3 text-sm">
                        <Checkbox
                          id="ar-omit-cashflow"
                          checked={omitCashFlow}
                          onCheckedChange={(checked) => setOmitCashFlow(Boolean(checked))}
                        />
                        {tNotes('cashflow_omit')}
                      </label>
                      {data.kassaflodesanalys_omission.rule === 'requires_confirmation' && omitCashFlow && (
                        <label className="flex cursor-pointer items-center gap-3 text-sm">
                          <Checkbox
                            id="ar-omit-cashflow-confirmed"
                            checked={cashFlowOmissionConfirmed}
                            onCheckedChange={(checked) =>
                              setCashFlowOmissionConfirmed(Boolean(checked))
                            }
                          />
                          {tNotes('cashflow_confirm')}
                        </label>
                      )}
                    </>
                  )}
                </div>
              )}

              <div className="space-y-2 border-t-hairline pt-4">
                <h3 className="font-sans text-xs font-medium text-muted-foreground">
                  {tFlow('directors_report.overview.title')}
                </h3>
                {/* As the PDF prints it: a row per key figure, a column per year, newest first. */}
                <OverviewTable rows={data.forvaltningsberattelse.flerarsoversikt} thousands={overviewTkr} />
                {overviewYears && (
                  <OverviewYearsPanel
                    state={overviewYears}
                    form={overviewYearForm}
                    k3={data.accounting_framework === 'k3'}
                    thousands={overviewTkr}
                    canWrite={canWrite}
                    lockedTitle={lockedTitle}
                    registered={versions.some((version) => version.status === 'registered')}
                    stale={overviewYearsStale}
                    onSave={handleOverviewYearsSave}
                  />
                )}
                <RowFailure>{failureFor(OVERVIEW_YEARS_ROW)}</RowFailure>
                <label className="flex cursor-pointer items-center gap-3 text-sm">
                  <Checkbox
                    id="ar-overview-tkr"
                    checked={overviewTkr}
                    onCheckedChange={(checked) => setOverviewTkr(Boolean(checked))}
                  />
                  {tNotes('overview_tkr')}
                </label>
                <p className="text-xs text-muted-foreground">{tNotes('overview_tkr_hint')}</p>
              </div>

              <div className="flex items-center justify-between pt-2">
                <div className="text-xs text-muted-foreground">
                  {hasUnsavedText ? (
                    <span>{tStudio('classic_unsaved_note')}</span>
                  ) : enteringOverviewYear ? (
                    <span>{tOverviewYears('save_first')}</span>
                  ) : narrativeRevision ? (
                    <span className="inline-flex items-center gap-1 text-success">
                      <CheckCircleIcon className="h-3.5 w-3.5" /> Sparat
                    </span>
                  ) : (
                    <span>{tStudio('classic_saved_note')}</span>
                  )}
                </div>
                <Button
                  variant={primaryAction === 'save_text' ? 'default' : 'outline'}
                  onClick={() => {
                    setNarrativeFrom('text')
                    void handleSaveNarrative()
                  }}
                  disabled={!canWrite || !hasUnsavedText}
                  title={lockedTitle}
                  loading={savingNarrative}
                >
                  {savingNarrative ? (
                    tCommon('saving')
                  ) : (
                    <>
                      <ArrowDownOnSquareIcon className="h-4 w-4" /> {tStudio('classic_save_text')}
                    </>
                  )}
                </Button>
              </div>
              {narrativeFrom === 'text' && <RowFailure className="text-right">{failureFor(NARRATIVE_ROW)}</RowFailure>}
            </div>
          </>
        }
        boardSection={
          <div className="max-w-[760px] space-y-4 px-1 pt-2">
            {signingAvailable && <p className="text-xs leading-5 text-muted-foreground">{tSign('board_name_rule')}</p>}
            {signaturesFailed ? (
              <AttnLine action={{ label: tCommon('retry'), onClick: reloadSigning }}>{tSteps('board_load_failed')}</AttnLine>
            ) : signatures.length === 0 ? (
              <p className="text-sm text-muted-foreground italic">{tSteps('board_empty')}</p>
            ) : (
              signatures.map((sig) => (
                <div
                  key={sig.id}
                  className="flex items-center justify-between gap-3 border-b-hairline pb-3 last:border-b-0 last:pb-0"
                >
                  <div>
                    <p className="text-sm font-medium">{sig.signer_name}</p>
                    <p className="text-xs text-muted-foreground">{sig.role}</p>
                  </div>
                  {/* An unbound slot is removed at once. A slot a version has bound stays
                      with that version: the person leaves the roster of the next lock, after a yes. */}
                  {(sig.annual_report_version_id === null
                    ? sig.status === 'pending'
                    : removableBoundVersionIds.has(sig.annual_report_version_id)) && (
                    <Button
                      size="icon"
                      variant="ghost"
                      className="min-w-11"
                      aria-label={tStudio('remove_signer')}
                      disabled={!canWrite}
                      title={lockedTitle}
                      onClick={() =>
                        sig.annual_report_version_id === null ? void handleRemoveSigner(sig.id) : setBoundSignerToRemove(sig)
                      }
                    >
                      <TrashIcon className="h-4 w-4" />
                    </Button>
                  )}
                </div>
              ))
            )}
            <div className="flex flex-col gap-3 pt-2 sm:flex-row sm:flex-wrap sm:items-end">
              <div className="space-y-1">
                <Label htmlFor="signer-role" className="text-xs">
                  {tStudio('classic_signer_role')}
                </Label>
                <Select value={signerRole} onValueChange={setSignerRole}>
                  <SelectTrigger id="signer-role" className="sm:w-56">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="Styrelseledamot">{tStudio('classic_role_styrelseledamot')}</SelectItem>
                    <SelectItem value="Styrelseordförande">{tStudio('classic_role_styrelseordforande')}</SelectItem>
                    <SelectItem value="Verkställande direktör">{tStudio('classic_role_vd')}</SelectItem>
                    {/* The revisor's slot holds the revisorspåteckning (ABL 9 kap. 28 §). */}
                    <SelectItem value="Auktoriserad revisor">{tStudio('classic_role_auktoriserad_revisor')}</SelectItem>
                    <SelectItem value="Godkänd revisor">{tStudio('classic_role_godkand_revisor')}</SelectItem>
                    <SelectItem value="Huvudansvarig revisor">{tStudio('classic_role_huvudansvarig_revisor')}</SelectItem>
                  </SelectContent>
                </Select>
              </div>
              <div className="space-y-1 flex-1 min-w-[200px]">
                <Label htmlFor="signer-name" className="text-xs">
                  {tStudio('classic_signer_name')}
                </Label>
                <Input
                  id="signer-name"
                  value={signerName}
                  onChange={(e) => setSignerName(e.target.value)}
                  placeholder={tStudio('classic_signer_name_placeholder')}
               
                />
              </div>
              <Button
                variant={primaryAction === 'add_signer' ? 'default' : 'outline'}
                className="w-full sm:w-auto"
                onClick={handleAddSigner}
                disabled={!canWrite || !signerName.trim()}
                title={lockedTitle}
              >
                <PlusIcon className="h-4 w-4" /> {tFlow('signatures.add')}
              </Button>
              {boardCandidates > 0 && (
                <Button variant="outline" className="w-full sm:w-auto" onClick={handleAddFromBoard} loading={addingBoard} disabled={!canWrite} title={lockedTitle}>
                  {tBoard('roster_from_board', { count: boardCandidates })}
                </Button>
              )}
            </div>
            <RowFailure>{failureFor(SIGNERS_ROW)}</RowFailure>
          </div>
        }
      />

      <section id={annualReportStepAnchor('signatures')} className="scroll-mt-24">
        <StepSectionHeader
          step="signatures"
          title={tSteps('section_signatures')}
          help={
            <HelpPopover>
              <div className="space-y-2">
                <p>{tSteps('signatures_intro')}</p>
                <p>{tHelp('signatures_evidence', { appName })}</p>
              </div>
            </HelpPopover>
          }
        />
        <div className="max-w-[760px] space-y-4 px-1 pt-2">
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="signature-version">{tStudio('classic_label_locked_version')}</Label>
              <Select
                value={selectedSignatureVersionId}
                onValueChange={setSelectedSignatureVersionId}
                disabled={lockedVersions.length === 0}
              >
                <SelectTrigger id="signature-version">
                  <SelectValue
                    placeholder={tStudio(lockedVersions.length === 0 ? 'classic_no_locked_version' : 'classic_choose_version')}
                  />
                </SelectTrigger>
                <SelectContent>
                  {lockedVersions.map((version) => (
                    <SelectItem key={version.id} value={version.id}>
                      {tStudio('classic_version_option', { number: version.version_number, hash: version.content_hash.slice(0, 12) })}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
              {noLockedVersionHint && (
                <p className="text-xs leading-5 text-muted-foreground">
                  {noLockedVersionHint}{' '}
                  <a href={`#${annualReportStepAnchor('lock')}`} className={TEXT_LINK_CLASS}>
                    {tStudio('classic_go_to_lock')}
                  </a>
                </p>
              )}
            </div>
          </div>
          {signingVersionId && signingRequestsFailed ? (
            <AttnLine action={{ label: tCommon('retry'), onClick: () => setSigningReload((n) => n + 1) }}>
              {tSign('requests_load_failed')}
            </AttnLine>
          ) : null}
          {signingVersionId && !signingRequestsFailed && (signingAvailable || signingTrack.kind === 'bankid') && (
            <ArsredovisningBankIdSigning
              fiscalPeriodId={periodId}
              versionId={signingVersionId}
              slots={boardSigningSlots}
              requests={versionSigningRequests}
              track={signingTrack}
              available={signingAvailable}
              onChanged={reloadSigning}
            />
          )}
          {manualBlocked ? (
            <p className="text-[13px] text-muted-foreground">{tSign('manual_blocked_bankid')}</p>
          ) : versionSigningRequests === null && signingTrack.kind === 'none' ? null : (
            <>
              {signingAvailable && signingTrack.kind === 'none' && (
                <div className="space-y-1">
                  <button type="button" className={QUIET_LINK_CLASS} aria-expanded={manualOpen} onClick={() => setManualOpen((open) => !open)}>
                    {manualOpen ? tSign('manual_hide') : tSign('manual_show')}
                  </button>
                  <p className="text-xs text-muted-foreground">{tSign('manual_when')}</p>
                </div>
              )}
              {!manualFolded && (
                <>
          <div className="grid gap-4 md:grid-cols-2">
            <div className="space-y-2">
              <Label htmlFor="signature-method">{tStudio('classic_label_signing_method')}</Label>
              <Select
                value={signingMethod}
                onValueChange={(next) => setSigningMethod(next as 'paper_original' | 'advanced_e_signature')}
              >
                <SelectTrigger id="signature-method">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="paper_original">{tSign('method_paper')}</SelectItem>
                  <SelectItem value="advanced_e_signature">{tSign('method_e_signature')}</SelectItem>
                </SelectContent>
              </Select>
            </div>
            <div className="space-y-2">
              <Label htmlFor="signature-date">{tStudio('classic_label_signing_date')}</Label>
              <Input
                id="signature-date"
                type="date"
               
                value={signatureDate}
                onChange={(event) => setSignatureDate(event.target.value)}
              />
            </div>
            <SignatureEvidencePicker
              evidence={signatureEvidence}
              uploadDisabled={!canWrite || !hasLockedVersion}
              title={lockedTitle}
            />
          </div>
          {pendingSignatureCount > 0 && signReadinessHint && (
            <p className="text-xs leading-5 text-muted-foreground">{signReadinessHint}</p>
          )}
          {canWrite && rosterChangedAfterLock && (
            <AttnLine action={{ label: tSteps('section_lock'), onClick: () => goToStep('lock') }}>
              {tFlow('signatures.relock_roster_changed')}
            </AttnLine>
          )}
          {signatures.filter((sig) => signingTrack.kind !== 'bankid' || isAuditorRole(sig.role)).map((sig) => (
            <div
              key={sig.id}
              className="flex flex-col gap-3 border-b-hairline pb-3 last:border-b-0 last:pb-0 sm:flex-row sm:items-center sm:justify-between"
            >
              <div>
                <p className="text-sm font-medium">{sig.signer_name}</p>
                <p className="text-xs text-muted-foreground">{sig.role}</p>
              </div>
              <div className="flex w-full flex-wrap items-center justify-end gap-2 sm:w-auto">
                {sig.status === 'signed' ? (
                  <span className="text-xs text-muted-foreground">{tStudio('classic_status_signed')}</span>
                ) : sig.status === 'declined' ? (
                  <Badge variant="destructive">{tStudio('classic_status_declined')}</Badge>
                ) : (
                  <>
                    <span className="text-xs text-muted-foreground">{tStudio('classic_status_pending')}</span>
                    <Button
                      variant="outline"
                     
                      onClick={() => void handleMarkSigned(sig.id)}
                      title={lockedTitle}
                      disabled={
                        !canWrite ||
                        // On the roster of the next lock, not on a locked version.
                        sig.annual_report_version_id === null ||
                        !selectedSignatureVersionId ||
                        !signatureEvidence.ready ||
                        !signatureDate
                      }
                    >
                      {tStudio('classic_mark_signed')}
                    </Button>
                  </>
                )}
              </div>
            </div>
          ))}
                </>
              )}
            </>
          )}
        </div>
      </section>

      <section id={annualReportStepAnchor('agm')} className="scroll-mt-24">
        <StepSectionHeader
          step="agm"
          title={tSteps('section_agm')}
          help={<HelpPopover>{tSteps('agm_intro')}</HelpPopover>}
        />
        <div className="max-w-[760px] space-y-4 px-1 pt-2">
          <div className="space-y-2">
            <Label htmlFor="ar-agm-date">{tStudio('classic_label_agm_date')}</Label>
            <Input
              id="ar-agm-date"
              type="date"
              value={agmDate}
              onChange={(e) => setAgmDate(e.target.value)}
              className="max-w-[220px]"
            />
            <p className="text-xs text-muted-foreground">
              {tStudio('classic_agm_date_hint')}
            </p>
            {agmDateInputIssues.map((issue) => (
              <AttnLine key={issue.code}>{agmDateIssueText(issue)}</AttnLine>
            ))}
          </div>
          <div className="space-y-2">
            <Label htmlFor="ar-agm-outcome">{tStudio('classic_label_agm_outcome')}</Label>
            <Select
              value={agmDispositionOutcome}
              onValueChange={(next) =>
                setAgmDispositionOutcome(
                  next as 'proposal_approved' | 'alternative_decision',
                )
              }
            >
              <SelectTrigger id="ar-agm-outcome" className="max-w-xl">
                <SelectValue placeholder={tStudio('classic_agm_outcome_placeholder')} />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="proposal_approved">{tStudio('classic_agm_proposal_approved')}</SelectItem>
                <SelectItem value="alternative_decision">{tStudio('classic_agm_alternative_decision')}</SelectItem>
              </SelectContent>
            </Select>
          </div>
          {agmDispositionOutcome === 'alternative_decision' && (
            <div className="space-y-2">
              <Label htmlFor="ar-agm-decision">{tStudio('classic_label_agm_decision')}</Label>
              <Textarea
                id="ar-agm-decision"
                value={agmDispositionDecision}
                onChange={(event) => setAgmDispositionDecision(event.target.value)}
                rows={3}
              />
            </div>
          )}

          <div className="flex justify-end pt-2">
            <Button
              variant={primaryAction === 'save_agm' ? 'default' : 'outline'}
              onClick={() => {
                setNarrativeFrom('agm')
                void handleSaveNarrative()
              }}
              disabled={!canWrite || !hasUnsavedText}
              title={lockedTitle}
              loading={savingNarrative}
            >
              {!savingNarrative && <ArrowDownOnSquareIcon className="h-4 w-4" />}
              {tSteps('save_agm')}
            </Button>
          </div>
          {narrativeFrom === 'agm' && <RowFailure className="text-right">{failureFor(NARRATIVE_ROW)}</RowFailure>}
        </div>
      </section>

      <section id={annualReportStepAnchor('filing')} className="scroll-mt-24">
        <StepSectionHeader step="filing" title={tSteps('section_filing')} />
        <div className="space-y-4 px-1 pt-2 text-sm">
          <div className="space-y-2">
            <p className="font-medium">{tSteps('filing_paper_title')}</p>
            <ol className="list-decimal space-y-1 pl-5 text-muted-foreground">
              <li>{tSteps('filing_paper_step_sign')}</li>
              <li>{tSteps('filing_paper_step_agm', { date: agmDeadline })}</li>
              <li>{tSteps('filing_paper_step_certify')}</li>
              <li>
                {tSteps('filing_paper_step_send')} {tSteps('filing_due_after_meeting', { date: bolagsverketDeadline })}
              </li>
            </ol>
            <p className="text-xs text-muted-foreground">{tSteps('filing_pdf_not_digital')}</p>
          </div>
          {!filingPdfUrl && (
            <p className="text-xs text-muted-foreground">{tSteps('filing_no_locked_version')}</p>
          )}
          <div className="flex flex-wrap gap-3">
            {filingPdfUrl && (
              <Button asChild>
                <Link href={filingPdfUrl} target="_blank" rel="noopener noreferrer">
                  <DocumentArrowDownIcon className="mr-2 h-4 w-4" />
                  {tSteps('filing_download_version', { number: filingVersion!.version_number })}
                </Link>
              </Button>
            )}
            <Button variant="outline" asChild>
              <Link href={pdfUrl} target="_blank" rel="noopener noreferrer">
                <DocumentArrowDownIcon className="mr-2 h-4 w-4" /> {tSteps('filing_preview_draft')}
              </Link>
            </Button>
            {/* Bolagsverket-delarna blurras tills integrationen är godkänd:
                rubriken, instruktionstexten och PDF-knappen förblir skarpa. */}
            <span
              inert={INLAMNING_COMING_SOON}
              aria-hidden={INLAMNING_COMING_SOON}
              className={
                INLAMNING_COMING_SOON
                  ? 'pointer-events-none select-none blur-[3px] opacity-60'
                  : undefined
              }
            >
              <Button variant="outline" asChild>
                <Link
                  href="https://bolagsverket.se/foretag/aktiebolag/arsredovisningforaktiebolag.759.html"
                  target="_blank"
                  rel="noopener noreferrer"
                >
                  <ArrowTopRightOnSquareIcon className="mr-2 h-4 w-4" /> {tStudio('classic_bolagsverket_link')}
                </Link>
              </Button>
            </span>
          </div>
          {/* The warning list stays SHARP even while direct submission is
              gated: the warnings describe problems in the user's own report
              (unmapped accounts, resultat vs 2099, AGM dates) and apply to
              the paper PDF just as much as to digital inlämning. Blurring
              them alongside the coming-soon Bolagsverket parts made the
              pre-submission checklist unreadable in the default config. */}
          {data.warnings.length > 0 && (
            <div className="space-y-1 border-t-hairline pt-3 text-xs">
              <p className="font-medium">{tStudio('classic_before_filing')}</p>
              <ul className="list-disc space-y-1 pl-5 text-muted-foreground">
                {data.warnings.map((w, i) => (
                  <li key={i}>{w}</li>
                ))}
              </ul>
            </div>
          )}
        </div>
      </section>

      {/* Digital filing for a report Accounted makes an iXBRL document of (capabilities.ts): a K3
          report only once its own iXBRL flag is on. Every K2 report keeps it as before, of a form
          without a taxonomy too. */}
      {periodId && (data.accounting_framework === 'k2' || complianceSummary?.capabilities.ixbrl_preview.enabled === true) && (
        <DigitalInlamning periodId={periodId} />
      )}

      <ConfirmDialog
        open={boundSignerToRemove !== null}
        onOpenChange={(open) => {
          if (!open) setBoundSignerToRemove(null)
        }}
        title={tStudio('remove_bound_signer_title')}
        description={tStudio('remove_bound_signer_body', { name: boundSignerToRemove?.signer_name ?? '' })}
        confirmLabel={tStudio('remove_signer')}
        onConfirm={async () => {
          if (boundSignerToRemove) await handleRemoveSigner(boundSignerToRemove.id)
        }}
      />
    </div>
  )
}
