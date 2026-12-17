'use client'

import { useState, useCallback, useEffect, useMemo, useRef } from 'react'
import SIEJobProgress from '@/components/import/SIEJobProgress'
import SIEBatchFiles, { type SIEBatchProgress } from '@/components/import/SIEBatchFiles'
import { mergeSIEBatchMappings, planSIEBatch, sieBatchIssues, sieBatchNextFileRefusal, sieBatchPreview, sieBatchYearOpenedOff, type SIEBatchFile, type SIEBatchRefusal } from '@/lib/import/sie-batch'
import { resultTransferAccounts } from '@/lib/import/sie-result-transfer-shape'
import { useUnsavedChanges } from '@/lib/hooks/use-unsaved-changes'
import { ImportWizardRail } from '@/components/import/ImportWizardRail'
import { useInitialFile } from '@/components/import/use-initial-file'
import { useOpenPaymentsAvailability } from '@/components/bank-feed/use-open-payments-availability'
import { uploadSIEFile } from '@/lib/import/sie-job-client'
import { describeImportResponseFailure, formatImportFailure } from '@/lib/import/import-failure'
import { legacyNotices, type ImportNotice } from '@/lib/import/notices'
import { parseCsvDataEntity, type CsvDataEntity } from '@/lib/import/register-import-link'
import { fetchAccounts } from '@/lib/reference-data/fetchers'
import { invalidateReferenceData } from '@/lib/reference-data/invalidate'
import Link from 'next/link'
import { useSearchParams, useRouter } from 'next/navigation'
import { useLocale, useTranslations } from 'next-intl'
import { Button } from '@/components/ui/button'
import { PageHeader } from '@/components/ui/page-header'
import { HelpPopover } from '@/components/ui/help-popover'
import { AttnLine } from '@/components/ui/attn-line'
import { SegmentedControl } from '@/components/ui/segmented-control'
import { EmptyState } from '@/components/ui/empty-state'
import { useToast } from '@/components/ui/use-toast'
import { getErrorMessage } from '@/lib/errors/get-error-message'
import { noteActiveCompanyChanged } from '@/lib/company/active-company-changed'
import {
  ArrowLeftIcon,
  BuildingLibraryIcon,
  CreditCardIcon,
  ShoppingBagIcon,
  ShoppingCartIcon,
} from '@/components/icons'
import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { cn, formatDate } from '@/lib/utils'
import { LIST_BLEED_CLASS } from '@/components/ui/dry-table-classes'
import { createClient } from '@/lib/supabase/client'
import { fetchSessionUser } from '@/lib/auth/session-client'
import { useCompany } from '@/contexts/CompanyContext'
import { DestructiveConfirmDialog, useDestructiveConfirm } from '@/components/ui/destructive-confirm-dialog'
import { getSettingsPanel } from '@/lib/extensions/settings-panel-registry'

import type { OpeningBalanceParseResult, OpeningBalanceExecuteResult, DetectedColumns } from '@/lib/import/opening-balance/types'


import type { ImportExecuteOptions } from '@/components/import/ImportReviewStep'
import type { ExistingYearMode } from '@/components/import/SIEExistingYearChoice'
import type { SIEAppendPlan } from '@/lib/import/sie-append'
import { applyMappingOverride, getMappingStats, isLowConfidenceMapping, isValidBASRange } from '@/lib/import/account-mapper'
import { decodeFileContent } from '@/lib/import/shared/encoding'
import type { BankFileParseResult, BankFileFormatId, BankFileDuplicateInfo, GenericCSVColumnMapping } from '@/lib/import/bank-file/types'
import type { BankFileExecuteOptions } from '@/components/import/BankFileConfirmStep'
import type { FileAccountMatch } from '@/lib/cash-accounts/file-account'
import { isCardCashAccount } from '@/lib/cash-accounts/card-ledger'
import { cardStatementPrintsPurchasesAsPlus, flipCardStatementSigns } from '@/lib/import/bank-file/card-statement'
import { useCashAccounts, useCompanySettings } from '@/lib/reference-data/hooks'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import type { SkattekontoFileParseResult } from '@/lib/import/skattekonto-file/types'
import type { SkattekontoFileImportResult } from '@/components/import/SkattekontoFileResultStep'
import type { IngestResult } from '@/types'
import type {
  ImportWizardStep,
  ParsedSIEFile,
  AccountMapping,
  ImportPreview,
  ImportResult,
  ParseIssue,
} from '@/lib/import/types'
import {
  applyVatTreatmentReview,
  applyVatTreatmentReviewAll,
  enrichChangedAccountMappingWithVat,
  enrichAccountMappingsWithVat,
  vatReviewToAsk,
} from '@/lib/import/account-vat-treatment'
import {
  applySourceChartCsv,
  emptySourceChartSummary,
  type SourceChartSummary,
} from '@/lib/import/source-chart/apply-source-chart'
import type { AccountVatTreatment } from '@/lib/vat/account-vat-treatment'
import type { TheaterModel } from '@/lib/import/theater-model'

import type { BASAccount } from '@/types'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'
import dynamic from 'next/dynamic'
import { ImportDropZone, type ImportDropTarget } from '@/components/import/ImportDropZone'
import { ImportRow, LogoChip } from '@/components/import/ImportRow'
import { MIGRATION_PROVIDERS } from '@/lib/providers/catalog'
import { WAYS_IN_HREF } from '@/lib/navigation/settings-sections'
import { useViewerLock } from '@/components/ui/viewer-lock'
import BankSyncStatusChip from '@/components/transactions/BankSyncStatusChip'
import { useCameFrom } from '@/components/dashboard/use-came-from'

const MigrationWizard = dynamic(
  () => import('@/components/extensions/general/ArcimMigrationWorkspace'),
  { ssr: false, loading: () => <ImportStepLoading /> }
)
// Renders nothing unless the company moved invoices from Visma, so no
// loading placeholder: it would flash on every other company's landing.
const MigratedDeductionCard = dynamic(
  () => import('@/components/extensions/general/MigratedDeductionCard'),
  { ssr: false }
)

// The step's silhouette while its chunk loads: a heading, the body, the
// action row. Hidden for the first 300ms, so a cached chunk never flashes it.
function ImportStepLoading() {
  return (
    <LateReveal role="status" className="space-y-4 py-2">
      <Skeleton className="h-4 w-48" />
      <Skeleton className="h-32 w-full rounded-lg" />
      <Skeleton className="h-7 w-28" />
    </LateReveal>
  )
}

const BankFileUploadStep = dynamic(() => import('@/components/import/BankFileUploadStep'), { loading: ImportStepLoading })
const BankFilePreviewStep = dynamic(() => import('@/components/import/BankFilePreviewStep'), { loading: ImportStepLoading })
const BankFileColumnMappingStep = dynamic(() => import('@/components/import/BankFileColumnMappingStep'), { loading: ImportStepLoading })
const BankFileConfirmStep = dynamic(() => import('@/components/import/BankFileConfirmStep'), { loading: ImportStepLoading })
const BankFileResultStep = dynamic(() => import('@/components/import/BankFileResultStep'), { loading: ImportStepLoading })
const BankDepositSpecStep = dynamic(() => import('@/components/import/BankDepositSpecStep'), { loading: ImportStepLoading })
const KustomSettlementImport = dynamic(() => import('@/components/import/KustomSettlementImport'), { loading: ImportStepLoading })
const ApiOrderStoresPanel = dynamic(() => import('@/components/orders/ApiOrderStoresPanel'), { loading: ImportStepLoading })
const OpeningBalanceUploadStep = dynamic(() => import('@/components/import/OpeningBalanceUploadStep'), { loading: ImportStepLoading })
const OpeningBalanceColumnMappingStep = dynamic(() => import('@/components/import/OpeningBalanceColumnMappingStep'), { loading: ImportStepLoading })
const OpeningBalanceEditStep = dynamic(() => import('@/components/import/OpeningBalanceEditStep'), { loading: ImportStepLoading })
const OpeningBalancePeriodStep = dynamic(() => import('@/components/import/OpeningBalancePeriodStep'), { loading: ImportStepLoading })
const OpeningBalanceResultStep = dynamic(() => import('@/components/import/OpeningBalanceResultStep'), { loading: ImportStepLoading })
const RegisterImportFlow = dynamic(() => import('@/components/import/RegisterImportFlow'), { loading: ImportStepLoading })
const SkattekontoFileUploadStep = dynamic(() => import('@/components/import/SkattekontoFileUploadStep'), { loading: ImportStepLoading })
const SkattekontoFilePreviewStep = dynamic(() => import('@/components/import/SkattekontoFilePreviewStep'), { loading: ImportStepLoading })
const SkattekontoFileResultStep = dynamic(() => import('@/components/import/SkattekontoFileResultStep'), { loading: ImportStepLoading })
const SIEUploadStep = dynamic(() => import('@/components/import/SIEUploadStep'), { loading: ImportStepLoading })
const SIEPreviewStep = dynamic(() => import('@/components/import/SIEPreviewStep'), { loading: ImportStepLoading })
const AccountMappingStep = dynamic(() => import('@/components/import/AccountMappingStep'), { loading: ImportStepLoading })
const ImportReviewStep = dynamic(() => import('@/components/import/ImportReviewStep'), { loading: ImportStepLoading })
const ImportResultStep = dynamic(() => import('@/components/import/ImportResultStep'), { loading: ImportStepLoading })
const SIEImportHistory = dynamic(() => import('@/components/import/SIEImportHistory'), { loading: ImportStepLoading })
const SIEExistingYearChoice = dynamic(() => import('@/components/import/SIEExistingYearChoice').then((m) => m.SIEExistingYearChoice), { loading: ImportStepLoading })
const BankFileImportHistory = dynamic(() => import('@/components/import/BankFileImportHistory'), { loading: ImportStepLoading })
const RegisterImportHistory = dynamic(() => import('@/components/import/RegisterImportHistory'), { loading: ImportStepLoading })
const UnderlagImportWizard = dynamic(() => import('@/components/import/UnderlagImportWizard'), { loading: ImportStepLoading })

// ============================================================
// Bank File Import Wizard Steps
// ============================================================

type BankFileStep = 'upload' | 'preview' | 'column_mapping' | 'confirm' | 'result'

const BANK_STEPS: BankFileStep[] = ['upload', 'preview', 'confirm', 'result']
const BANK_STEPS_WITH_MAPPING: BankFileStep[] = ['upload', 'column_mapping', 'confirm', 'result']
// A card statement always shows the preview, after the mapping too: its sign
// switch decides how every row lands.
const CARD_STEPS_WITH_MAPPING: BankFileStep[] = ['upload', 'column_mapping', 'preview', 'confirm', 'result']

const BANK_STEP_LABELS: Record<BankFileStep, string> = {
  upload: 'Ladda upp',
  preview: 'Förhandsgranskning',
  column_mapping: 'Kolumnmappning',
  confirm: 'Bekräfta',
  result: 'Resultat',
}

function BankFileImportWizard({ onBack, initialFile, onInitialFileTaken }: {
  onBack: () => void
  /** A file the import page's drop zone handed over: read as if dropped here. */
  initialFile?: File | null
  /** Called once initialFile is being read. */
  onInitialFileTaken?: () => void
}) {
  const { toast } = useToast()
  const t = useTranslations('import')
  const tTx = useTranslations('transactions')
  const { company } = useCompany()
  const wizardSearch = useSearchParams()

  // The import's target: the bank (the file names its own account, or the
  // confirm step picks one) or one of the company's cards, chosen up front
  // because a card statement's sign is flipped before the preview
  // (lib/import/bank-file/card-statement.ts). ?account=<card id> preselects
  // it (the add-card dialog lands here).
  const { cashAccounts, isLoading: cashAccountsLoading } = useCashAccounts({ enabledOnly: true })
  const cards = useMemo(() => cashAccounts.filter(isCardCashAccount), [cashAccounts])
  const [cardTargetId, setCardTargetId] = useState<string | null>(() => wizardSearch.get('account'))
  const cardTarget = useMemo(() => cards.find((card) => card.id === cardTargetId) ?? null, [cards, cardTargetId])
  // Whether the file prints purchases as plus: preset by detection, the
  // preview's switch overrides it. Only read with a card target.
  const [flipCardSigns, setFlipCardSigns] = useState(false)

  const [bankStep, setBankStep] = useState<BankFileStep>('upload')
  const [bankIsLoading, setBankIsLoading] = useState(false)
  const [bankError, setBankError] = useState<string | null>(null)
  const [bankErrorTitle, setBankErrorTitle] = useState<string | null>(null)
  // The uploaded file was recognized as a skattekontoutdrag: the upload step
  // renders a pointer to the dedicated importer instead of a parse error.
  const [skattekontoDetected, setSkattekontoDetected] = useState(false)
  // The uploaded file is Bankgirot's deposit specification (BG Max,
  // crm#1170): it creates no rows; its own step attaches its payments to the
  // bank rows that already exist.
  const [depositSpecFile, setDepositSpecFile] = useState<File | null>(null)

  // Parse results: as the file reads, and as the rows will be stored (a
  // card statement flipped to the company's side when it prints purchases
  // as plus). Preview, duplicate check and execute all read the stored form.
  const [parsedResult, setParsedResult] = useState<BankFileParseResult | null>(null)
  const parseResult = useMemo(
    () => (parsedResult && cardTarget && flipCardSigns ? flipCardStatementSigns(parsedResult) : parsedResult),
    [parsedResult, cardTarget, flipCardSigns],
  )
  const [detectedFormat, setDetectedFormat] = useState<string | null>(null)
  const [detectedFormatName, setDetectedFormatName] = useState<string | null>(null)
  const [fileHash, setFileHash] = useState<string>('')
  const [filename, setFilename] = useState<string>('')
  const [rawFileContent, setRawFileContent] = useState<string>('')

  // Import result
  const [ingestResult, setIngestResult] = useState<IngestResult | null>(null)

  // Advisory duplicate preview: which parsed rows ingest will skip because
  // they already exist. Fetched from check-duplicates after every (re-)parse;
  // a failed check leaves this null and the wizard proceeds without warning
  // (execute-side dedup still skips, and the result step reports the count).
  const [duplicateInfo, setDuplicateInfo] = useState<BankFileDuplicateInfo | null>(null)
  // A neutral note on the upload step (e.g. a bank fetch with nothing new), not an error.
  const [bankInfo, setBankInfo] = useState<string | null>(null)

  // The cash account the file's own bank account already is (crm#1204), from
  // the parse route. The confirm step pre-selects it and offers no other;
  // execute refuses any other ledger.
  const [accountMatch, setAccountMatch] = useState<FileAccountMatch | null>(null)

  const checkDuplicates = useCallback(async (
    transactions: BankFileParseResult['transactions'],
    format: BankFileFormatId,
    settlementAccount?: string,
  ) => {
    setDuplicateInfo(null)
    if (transactions.length === 0) return null
    try {
      const res = await fetch('/api/import/bank-file/check-duplicates', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        // A known settlement account makes the preview guard accounts the way
        // execute does, so rows of another bank account are not flagged.
        body: JSON.stringify({ transactions, format, settlement_account: settlementAccount }),
      })
      if (!res.ok) return null
      const data = await res.json()
      const preview = data?.data
      if (preview && Array.isArray(preview.duplicate_row_indexes)) {
        const duplicateCount: number = typeof preview.duplicate_count === 'number'
          ? preview.duplicate_count
          : preview.duplicate_row_indexes.length
        setDuplicateInfo({
          duplicate_row_indexes: preview.duplicate_row_indexes,
          duplicate_count: duplicateCount,
        })
        return duplicateCount
      }
    } catch {
      // Advisory only: never block the wizard on a failed preview.
    }
    return null
  }, [])

  // Active PSD2 connections: drives an overlap warning so users don't
  // accidentally upload a CSV covering periods we already sync nightly.
  const [activePsd2Banks, setActivePsd2Banks] = useState<string[]>([])
  useEffect(() => {
    if (!company?.id) return
    let cancelled = false
    const supabase = createClient()
    supabase
      .from('bank_connections')
      .select('bank_name')
      .eq('company_id', company.id)
      .eq('status', 'active')
      .then(({ data }) => {
        if (cancelled) return
        const names = Array.from(new Set((data ?? []).map((r) => r.bank_name).filter(Boolean)))
        setActivePsd2Banks(names)
      })
    return () => {
      cancelled = true
    }
  }, [company?.id])

  const steps = parseResult?.format === 'generic_csv'
    ? (cardTarget ? CARD_STEPS_WITH_MAPPING : BANK_STEPS_WITH_MAPPING)
    : BANK_STEPS

  // A card statement: preset the sign switch from the rows and check for
  // duplicates on the card's own ledger with the sign they will be stored with.
  const checkCardStatement = useCallback((result: BankFileParseResult) => {
    if (!cardTarget) return
    const flip = cardStatementPrintsPurchasesAsPlus(result.transactions)
    setFlipCardSigns(flip)
    const stored = flip ? flipCardStatementSigns(result) : result
    void checkDuplicates(stored.transactions, stored.format, cardTarget.ledger_account)
  }, [cardTarget, checkDuplicates])

  const handleFlipCardSigns = useCallback((flip: boolean) => {
    setFlipCardSigns(flip)
    if (!parsedResult || !cardTarget) return
    const stored = flip ? flipCardStatementSigns(parsedResult) : parsedResult
    void checkDuplicates(stored.transactions, stored.format, cardTarget.ledger_account)
  }, [parsedResult, cardTarget, checkDuplicates])

  const handleFileSelect = useCallback(async (file: File, formatOverride?: BankFileFormatId, origin?: { fetched?: boolean }) => {
    setBankError(null)
    setBankErrorTitle(null)
    setBankInfo(null)
    setSkattekontoDetected(false)
    setBankIsLoading(true)

    try {
      const formData = new FormData()
      formData.append('file', file)
      if (formatOverride) {
        formData.append('format', formatOverride)
      }

      const res = await fetch('/api/import/bank-file/parse', {
        method: 'POST',
        body: formData,
      })

      const data = await res.json()

      if (!res.ok) {
        // Structured error envelope: { error: { code, message, message_en, details } }
        const err = data?.error
        if (err && typeof err === 'object') {
          if (err.code === 'BANK_FILE_DUPLICATE' && origin?.fetched) {
            // A fetch from the bank that brought back exactly what was imported before: nothing new.
            setBankInfo(NO_NEW_FETCHED_ROWS)
          } else if (err.code === 'BANK_FILE_DUPLICATE') {
            const importedAt = err.details?.importedAt ? formatDate(err.details.importedAt) : null
            const count = typeof err.details?.importedCount === 'number' ? err.details.importedCount : null
            const when = importedAt
              ? ` ${importedAt}${count !== null ? ` (${count} transaktioner)` : ''}`
              : ''
            setBankErrorTitle('Filen är redan importerad')
            setBankError(
              `Den här filen är redan importerad${when}. Transaktionerna finns redan under Transaktioner. ` +
                'Exportera en ny fil från banken om du vill lägga till fler transaktioner.'
            )
          } else if (err.code === 'BANK_FILE_SKATTEKONTO_DETECTED') {
            setSkattekontoDetected(true)
          } else if (err.code === 'BANK_FILE_DEPOSIT_SPEC_DETECTED') {
            setDepositSpecFile(file)
          } else {
            setBankError(getErrorMessage(err) || 'Kunde inte läsa filen')
          }
        } else {
          setBankError(typeof err === 'string' ? err : 'Kunde inte läsa filen')
        }
        return
      }

      setParsedResult(data.data.parse_result)
      const match: FileAccountMatch | null = data.data.account_match ?? null
      setAccountMatch(match)
      setDetectedFormat(data.data.detected_format)
      setDetectedFormatName(data.data.detected_format_name)
      setFileHash(data.data.file_hash)
      setFilename(data.data.filename)

      // Read raw file content for CSV preview. Decode from bytes, not
      // file.text(): that is UTF-8-only and turns Windows-1252 åäö into
      // U+FFFD (Handelsbanken exports Windows-1252), corrupting both the
      // column-mapping preview and the re-parse on confirm. An Excel file
      // comes back from the route already read as text (file_content).
      const text: string = data.data.file_content ?? decodeFileContent(await file.arrayBuffer())
      setRawFileContent(text)

      const txCount = data.data.parse_result.transactions.length
      if (data.data.parse_result.format === 'generic_csv') {
        // Auto-detect failed or user picked "Annan CSV": always route to manual column mapping.
        // Default mapping rarely matches, so advance regardless of tx count.
        // (The duplicate check runs after column mapping instead, on the
        // client-side re-parse.)
        setDuplicateInfo(null)
        setBankStep('column_mapping')
      } else if (txCount > 0) {
        // Fire-and-forget: the warning card/badges appear when the answer
        // lands; the wizard never waits for it.
        if (cardTarget) {
          checkCardStatement(data.data.parse_result)
        } else if (origin?.fetched) {
          // A bank fetch is reviewed only when it holds something new: wait for the duplicate check.
          const duplicates = await checkDuplicates(
            data.data.parse_result.transactions,
            data.data.parse_result.format,
            match?.ledger_account,
          )
          if (duplicates !== null && duplicates >= txCount) {
            setBankInfo(NO_NEW_FETCHED_ROWS)
            return
          }
        } else {
          void checkDuplicates(
            data.data.parse_result.transactions,
            data.data.parse_result.format,
            match?.ledger_account,
          )
        }
        setBankStep('preview')
        toast({
          title: 'Fil analyserad',
          description: `${txCount} transaktioner hittades`,
        })
      } else {
        // Format detected but no transactions parsed: surface the parser's
        // real issues when it produced any, so the user sees WHY (wrong
        // columns, invalid dates, ...) instead of only a generic hint.
        const parseIssues: BankFileParseResult['issues'] = data.data.parse_result.issues ?? []
        if (parseIssues.length > 0) {
          setBankError(
            parseIssues
              .slice(0, 5)
              .map((issue) => (issue.row > 0 ? `Rad ${issue.row}: ${issue.message}` : issue.message))
              .join(' ')
          )
        } else {
          setBankError('Filen kunde läsas men inga transaktioner hittades. Kontrollera att filen innehåller transaktionsdata och inte bara rubriker.')
        }
      }
    } catch (err) {
      setBankError(err instanceof Error ? getErrorMessage(err) : 'Kunde inte läsa filen')
    } finally {
      setBankIsLoading(false)
    }
  }, [toast, checkDuplicates, cardTarget, checkCardStatement])

  // A file handed over by the import page's drop zone. A company with cards
  // says what the file is for first: a card statement's signs are flipped
  // before the preview, so the target stands before the file is read.
  const [heldFile, setHeldFile] = useState<File | null>(null)
  const hasCards = cards.length > 0
  const readInitialFile = useCallback((file: File) => {
    if (hasCards) setHeldFile(file)
    else void handleFileSelect(file)
  }, [hasCards, handleFileSelect])
  useInitialFile(initialFile, readInitialFile, { ready: !cashAccountsLoading, onTaken: onInitialFileTaken })

  const handleColumnMappingConfirm = useCallback(async (mapping: GenericCSVColumnMapping) => {
    // Re-parse with mapping via the generic CSV parser
    const { parseGenericCSV } = await import('@/lib/import/bank-file/formats/generic-csv')
    const result = parseGenericCSV(rawFileContent, mapping)
    setParsedResult(result)
    // A card statement goes to the preview: its sign switch decides how
    // every row lands.
    if (cardTarget) {
      checkCardStatement(result)
      setBankStep('preview')
      return
    }
    // The generic path never re-hits the parse route, so this is its only
    // duplicate check. Fire-and-forget: the confirm step renders immediately
    // and the warning card appears when the answer lands.
    void checkDuplicates(result.transactions, 'generic_csv')
    setBankStep('confirm')
  }, [rawFileContent, checkDuplicates, cardTarget, checkCardStatement])

  const handleExecuteImport = useCallback(async (options: BankFileExecuteOptions) => {
    if (!parseResult) return

    setBankIsLoading(true)
    setBankError(null)

    try {
      const res = await fetch('/api/import/bank-file/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          transactions: parseResult.transactions,
          format: parseResult.format,
          filename,
          file_hash: fileHash,
          // The file's own account: execute refuses a ledger of another one.
          account: parseResult.account ?? null,
          ...options,
        }),
      })

      const data = await res.json()

      if (!res.ok) {
        // An import a company switch in another tab stopped part-way: the
        // tab guard checks which company is active and raises its dialog.
        noteActiveCompanyChanged(data?.error?.code)
        // Map the parsed body plus the status: on the thrown-error path
        // `data.error` is the canonical envelope OBJECT (withRouteContext),
        // which must never be stored into a rendered string state.
        setBankError(getErrorMessage(data, { statusCode: res.status }))
        return
      }

      setIngestResult(data.data)
      setBankStep('result')

      toast({
        title: 'Import genomförd',
        description: `${data.data.imported} transaktioner importerades`,
      })
    } catch (err) {
      setBankError(err instanceof Error ? getErrorMessage(err) : 'Importen misslyckades')
    } finally {
      setBankIsLoading(false)
    }
  }, [parseResult, filename, fileHash, toast])

  const handleNewImport = () => {
    setBankStep('upload')
    setParsedResult(null)
    setFlipCardSigns(false)
    setDetectedFormat(null)
    setDetectedFormatName(null)
    setFileHash('')
    setFilename('')
    setIngestResult(null)
    setBankError(null)
    setBankErrorTitle(null)
    setSkattekontoDetected(false)
    setDepositSpecFile(null)
    setRawFileContent('')
    setDuplicateInfo(null)
    setAccountMatch(null)
  }

  return (
    <div className="space-y-6">
      {/* A deposit specification attaches to existing rows: no steps to show. */}
      <ImportWizardRail
        steps={depositSpecFile ? [] : steps}
        current={bankStep}
        label={(s) => BANK_STEP_LABELS[s]}
        onBack={onBack}
      />

      {/* Status chip for at-a-glance "auto-sync is healthy / stale / needs attention" */}
      <BankSyncStatusChip />

      {/* Overlap note: active PSD2 means a file import of the same period
          duplicates what the nightly sync already fetched. One quiet
          sentence, not a box (design convention 6). */}
      {activePsd2Banks.length > 0 && (
        <AttnLine>{tTx('import_psd2_active_warning_body', { bankName: activePsd2Banks.join(', ') })}</AttnLine>
      )}

      {depositSpecFile && <BankDepositSpecStep file={depositSpecFile} onNewImport={handleNewImport} />}

      {/* Step content */}
      {bankStep === 'upload' && !depositSpecFile && cards.length > 0 && (
        <div className="space-y-2">
          <Label htmlFor="bank-file-target">{tTx('import_target_label')}</Label>
          <Select
            value={cardTarget ? cardTarget.id : 'bank'}
            onValueChange={(value) => setCardTargetId(value === 'bank' ? null : value)}
          >
            <SelectTrigger id="bank-file-target" className="w-full sm:w-80">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="bank">{tTx('import_target_bank')}</SelectItem>
              {cards.map((card) => (
                <SelectItem key={card.id} value={card.id}>
                  {tTx('import_target_card', { name: card.name ?? card.ledger_account, ledger: card.ledger_account })}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}

      {bankStep === 'upload' && !depositSpecFile && heldFile && (
        <div>
          <Button
            onClick={() => {
              setHeldFile(null)
              void handleFileSelect(heldFile)
            }}
          >
            <span data-ph-mask="">{t('bank_read_held_file', { name: heldFile.name })}</span>
          </Button>
        </div>
      )}

      {bankStep === 'upload' && !depositSpecFile && !heldFile && (
        <BankFileUploadStep
          onFileSelect={handleFileSelect}
          isLoading={bankIsLoading}
          error={bankError}
          errorTitle={bankErrorTitle}
          info={bankInfo}
          detectedFormat={detectedFormat}
          detectedFormatName={detectedFormatName}
          skattekontoDetected={skattekontoDetected}
        />
      )}

      {bankStep === 'preview' && parseResult && (
        <BankFilePreviewStep
          parseResult={parseResult}
          duplicateInfo={duplicateInfo}
          card={cardTarget ? { name: cardTarget.name ?? cardTarget.ledger_account, ledger_account: cardTarget.ledger_account } : null}
          cardSignsFlipped={flipCardSigns}
          onCardSignsFlippedChange={handleFlipCardSigns}
          onContinue={() => {
            // A card statement came through the mapping already.
            if (parseResult.format === 'generic_csv' && !cardTarget) {
              setBankStep('column_mapping')
            } else {
              setBankStep('confirm')
            }
          }}
          onBack={() => setBankStep(parseResult.format === 'generic_csv' && cardTarget ? 'column_mapping' : 'upload')}
        />
      )}

      {bankStep === 'column_mapping' && (
        <BankFileColumnMappingStep
          rawFileContent={rawFileContent}
          onConfirm={handleColumnMappingConfirm}
          onBack={() => setBankStep('upload')}
        />
      )}

      {bankStep === 'confirm' && parseResult && (
        <BankFileConfirmStep
          parseResult={parseResult}
          duplicateInfo={duplicateInfo}
          accountMatch={accountMatch}
          card={cardTarget ? { name: cardTarget.name ?? cardTarget.ledger_account, ledger_account: cardTarget.ledger_account } : null}
          error={bankError}
          onExecute={handleExecuteImport}
          onBack={() => {
            if (parseResult.format === 'generic_csv' && !cardTarget) {
              setBankStep('column_mapping')
            } else {
              setBankStep('preview')
            }
          }}
          isLoading={bankIsLoading}
        />
      )}

      {bankStep === 'result' && ingestResult && (
        <BankFileResultStep
          result={ingestResult}
          onNewImport={handleNewImport}
          transactionsHref={cardTarget ? `/transactions?source=acct:${cardTarget.id}` : undefined}
          card={cardTarget ? { name: cardTarget.name ?? cardTarget.ledger_account } : null}
        />
      )}
    </div>
  )
}

// ============================================================
// Skattekonto File Import Wizard
// ============================================================

type SkattekontoFileStep = 'upload' | 'preview' | 'result'

const SKATTEKONTO_STEPS: SkattekontoFileStep[] = ['upload', 'preview', 'result']

const SKATTEKONTO_STEP_LABELS: Record<SkattekontoFileStep, string> = {
  upload: 'Ladda upp',
  preview: 'Förhandsgranskning',
  result: 'Resultat',
}

function SkattekontoImportWizard({ onBack, initialFile, onInitialFileTaken }: {
  onBack: () => void
  /** A file the import page's drop zone handed over: read as if dropped here. */
  initialFile?: File | null
  /** Called once initialFile is being read. */
  onInitialFileTaken?: () => void
}) {
  const { toast } = useToast()
  const t = useTranslations('import')

  const [step, setStep] = useState<SkattekontoFileStep>('upload')
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [errorTitle, setErrorTitle] = useState<string | null>(null)

  const [parseResult, setParseResult] = useState<SkattekontoFileParseResult | null>(null)
  const [fileHash, setFileHash] = useState('')
  const [filename, setFilename] = useState('')
  const [duplicateIndexes, setDuplicateIndexes] = useState<number[]>([])
  const [promotionIndexes, setPromotionIndexes] = useState<number[]>([])
  const [orgNumberMismatch, setOrgNumberMismatch] = useState(false)
  const [importResult, setImportResult] = useState<SkattekontoFileImportResult | null>(null)

  const handleFileSelect = useCallback(
    async (file: File) => {
      setError(null)
      setErrorTitle(null)
      setIsLoading(true)
      try {
        const formData = new FormData()
        formData.append('file', file)
        const res = await fetch('/api/import/skattekonto-file/parse', {
          method: 'POST',
          body: formData,
        })
        const data = await res.json()

        if (!res.ok) {
          const err = data?.error
          if (err?.code === 'SKATTEKONTO_FILE_DUPLICATE') {
            setErrorTitle(t('skattekonto_duplicate_file_title'))
          }
          setError(getErrorMessage(data, { statusCode: res.status }))
          return
        }

        setParseResult(data.data.parse_result)
        setFileHash(data.data.file_hash)
        setFilename(data.data.filename)
        setDuplicateIndexes(data.data.duplicate_row_indexes ?? [])
        setPromotionIndexes(data.data.promotion_row_indexes ?? [])
        setOrgNumberMismatch(Boolean(data.data.org_number_mismatch))
        setStep('preview')
      } catch (err) {
        setError(err instanceof Error ? getErrorMessage(err) : t('skattekonto_error_title'))
      } finally {
        setIsLoading(false)
      }
    },
    [t],
  )

  useInitialFile(initialFile, handleFileSelect, { onTaken: onInitialFileTaken })

  const handleExecute = useCallback(async () => {
    if (!parseResult) return
    setIsLoading(true)
    setError(null)
    try {
      const res = await fetch('/api/import/skattekonto-file/execute', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          rows: parseResult.rows.map((row) => ({
            transaktionsdatum: row.transaktionsdatum,
            transaktionstext: row.transaktionstext,
            belopp: row.belopp,
          })),
          filename,
          file_hash: fileHash,
          variant: parseResult.variant,
          closing_saldo: parseResult.closing_saldo,
        }),
      })
      const data = await res.json()
      if (!res.ok) {
        setError(getErrorMessage(data, { statusCode: res.status }))
        return
      }
      setImportResult(data.data)
      setStep('result')
      toast({
        title: t('skattekonto_result_title'),
        description: t('skattekonto_result_summary', {
          imported: data.data.imported,
          duplicates: data.data.duplicates,
        }),
      })
    } catch (err) {
      setError(err instanceof Error ? getErrorMessage(err) : t('skattekonto_error_title'))
    } finally {
      setIsLoading(false)
    }
  }, [parseResult, filename, fileHash, toast, t])

  const handleNewImport = () => {
    setStep('upload')
    setParseResult(null)
    setFileHash('')
    setFilename('')
    setDuplicateIndexes([])
    setPromotionIndexes([])
    setOrgNumberMismatch(false)
    setImportResult(null)
    setError(null)
    setErrorTitle(null)
  }

  return (
    <div className="space-y-6">
      <ImportWizardRail
        steps={SKATTEKONTO_STEPS}
        current={step}
        label={(s) => SKATTEKONTO_STEP_LABELS[s]}
        onBack={onBack}
      />

      {step === 'upload' && (
        <SkattekontoFileUploadStep
          onFileSelect={handleFileSelect}
          isLoading={isLoading}
          error={error}
          errorTitle={errorTitle}
        />
      )}

      {step === 'preview' && parseResult && (
        <SkattekontoFilePreviewStep
          parseResult={parseResult}
          duplicateIndexes={duplicateIndexes}
          promotionIndexes={promotionIndexes}
          orgNumberMismatch={orgNumberMismatch}
          isLoading={isLoading}
          onExecute={handleExecute}
          onBack={handleNewImport}
        />
      )}

      {step === 'preview' && error && (
        <p className="text-sm text-destructive">{error}</p>
      )}

      {step === 'result' && importResult && (
        <SkattekontoFileResultStep result={importResult} onNewImport={handleNewImport} />
      )}
    </div>
  )
}

// ============================================================
// SIE Import Wizard (unchanged, extracted into component)
// ============================================================

/** The parse route's refusal body, as far as the wizard reads it. */
type ParseRefusalBody = { error?: { code?: string; details?: { importId?: string; errors?: string[]; warnings?: string[] } } }

/** Why the picked files cannot be imported together, naming the file. */
function batchRefusalText(batchT: ReturnType<typeof useTranslations<'import.sie_batch'>>, refusal: SIEBatchRefusal): string {
  switch (refusal.reason) {
    case 'no_fiscal_year': return batchT('refused_no_fiscal_year', { filename: refusal.filename })
    case 'fiscal_year_refused': return batchT('refused_fiscal_year', { filename: refusal.filename, message: refusal.message })
    case 'existing_import': return batchT('refused_existing_import', { filename: refusal.filename })
    case 'overlapping_years': return batchT('refused_overlapping_years', { first: refusal.filenames[0], second: refusal.filenames[1] })
    case 'missing_year': return batchT('refused_missing_year', { first: refusal.filenames[0], second: refusal.filenames[1],
      from: formatDate(refusal.from), to: formatDate(refusal.to) })
    case 'different_organisations': return batchT('refused_different_organisations', { first: refusal.filenames[0], second: refusal.filenames[1] })
    case 'opening_balance_differs': return batchT('refused_opening_balance', { filename: refusal.filename })
    case 'not_carried_forward': return batchT('refused_not_carried_forward', { filename: refusal.filename })
  }
}

function SIEImportWizard({
  onBack,
  onOpenManualOpeningBalances,
  initialFile,
  onInitialFileTaken,
}: {
  /** Back to the import choices: the rail's first crumb. */
  onBack: () => void
  /**
   * Switch to the manual "Ingående balanser" wizard (SIE preview, issue #2082),
   * handing over the file being previewed so the import can resume after.
   */
  onOpenManualOpeningBalances?: (file: File | null) => void
  /** A file to read straight away: the one previewed before the manual IB detour. */
  initialFile?: File | null
  /** Called once initialFile is being read, so a remount does not read it again. */
  onInitialFileTaken?: () => void
}) {
  const { toast } = useToast()

  const [step, setStep] = useState<ImportWizardStep>('upload')
  const [isLoading, setIsLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [errorType, setErrorType] = useState<'duplicate' | 'duplicate_period' | 'validation' | 'parse' | 'network' | 'batch' | undefined>()
  const [validationErrors, setValidationErrors] = useState<string[]>([])
  const [validationWarnings, setValidationWarnings] = useState<string[]>([])
  const [duplicateImportId, setDuplicateImportId] = useState<string | null>(null)
  const isReplacing = false

  const [file, setFile] = useState<File | null>(null)
  const [, setParsed] = useState<ParsedSIEFile | null>(null)
  const [mappings, setMappings] = useState<AccountMapping[]>([])
  const [basAccounts, setBasAccounts] = useState<BASAccount[]>([])
  const [preview, setPreview] = useState<ImportPreview | null>(null)
  const [issues, setIssues] = useState<ParseIssue[]>([])
  const [importResult, setImportResult] = useState<ImportResult | null>(null)
  const [theaterModel, setTheaterModel] = useState<TheaterModel | null>(null)
  const jobSearch = useSearchParams()
  const jobRouter = useRouter()
  const [jobId,setJobId] = useState<string|null>(jobSearch.get('job'))
  const showJob = useCallback((id: string | null) => {
    setJobId(id)
    const params = new URLSearchParams(jobSearch.toString())
    params.set('mode', 'sie')
    if (id) params.set('job', id)
    else params.delete('job')
    jobRouter.replace(`/import?${params.toString()}`, { scroll: false })
  }, [jobRouter, jobSearch])
  // A year that already holds an import (issue #108): add only the file's
  // new vouchers (the default), or replace the import after review.
  const [existingYearMode,setExistingYearMode] = useState<ExistingYearMode>('append')
  const [appendOnly,setAppendOnly] = useState(false)
  const [includePossibleDuplicates,setIncludePossibleDuplicates] = useState(false)
  const [seriesMap,setSeriesMap] = useState<Record<string,string>>({})
  const [appendPlan,setAppendPlan] = useState<SIEAppendPlan | null>(null)
  const [storagePath,setStoragePath] = useState<string|null>(null)
  // Several files picked at once (sie-batch.ts): the files oldest first, and
  // how far their import has come. The first file is the lead: the state
  // above (file, storagePath, preview) is its, and drives the one review.
  const [batch,setBatch] = useState<SIEBatchFile[]|null>(null)
  const [batchProgress,setBatchProgress] = useState<SIEBatchProgress|null>(null)
  const [batchResults,setBatchResults] = useState<ImportResult[]>([])
  // What the review decided, sent again with every later file.
  const batchSubmission = useRef<{ mappings: string; options: string }|null>(null)
  // A run belongs to the wizard that started it: leaving the wizard or
  // starting over ends it, and a later file still being read is not sent.
  const batchRun = useRef(0)
  useEffect(() => { const run = batchRun; return () => { run.current++ } }, [])
  // The jobs whose completion moved the run on: a job reported completed
  // again (its poll started over) never starts the next file twice.
  const batchHandledJobs = useRef(new Set<string>())
  // A file of the batch is on its way to the server: closing the tab now
  // leaves it and the files after it unsent.
  const [batchSending,setBatchSending] = useState(false)
  // The legal form's omföring accounts: the one difference a later year may
  // open on without its own review (sieBatchNextFileRefusal).
  const { company: activeCompany } = useCompany()
  const { settings: companySettings } = useCompanySettings()
  const vatRegistered = companySettings?.vat_registered
  const resultAccounts = useMemo(() => activeCompany ? resultTransferAccounts(activeCompany.entity_type) : null, [activeCompany])
  const batchT = useTranslations('import.sie_batch')
  const flowT = useTranslations('import.sie_flow')
  const locale = useLocale() === 'en' ? 'en' : 'sv'
  const stepLabel = (s: ImportWizardStep) => flowT(`step_${s}`)
  const [, setSieAccounts] = useState<{ number: string; name: string }[]>([])
  const [isCreatingAccounts, setIsCreatingAccounts] = useState(false)

  // "Only the accounts the file uses" (#63): off by default, so the file's
  // whole chart is created as before (#2605). On, the BAS definitions the
  // file never uses leave the mapping step and the submitted mappings (the
  // company's own accounts stay); the job drops them again at submit, and
  // the archived file keeps them.
  const [onlyUsedAccounts, setOnlyUsedAccounts] = useState(false)
  const unusedSourceAccounts = useMemo(
    () => new Set((preview?.unusedAccounts ?? []).map((account) => account.number)),
    [preview?.unusedAccounts],
  )
  const leavesOutUnused = onlyUsedAccounts && unusedSourceAccounts.size > 0
  const effectiveMappings = useMemo(
    () => vatReviewToAsk(
      leavesOutUnused ? mappings.filter((m) => !unusedSourceAccounts.has(m.sourceAccount)) : mappings,
      vatRegistered,
    ),
    [leavesOutUnused, mappings, unusedSourceAccounts, vatRegistered],
  )
  const effectivePreview = useMemo(() => {
    if (!preview || !leavesOutUnused) return preview
    const stats = getMappingStats(effectiveMappings)
    return {
      ...preview,
      chart: preview.chartUsedOnly ?? preview.chart,
      mappingStatus: { total: stats.total, mapped: stats.mapped, unmapped: stats.unmapped, lowConfidence: stats.lowConfidence },
    }
  }, [preview, leavesOutUnused, effectiveMappings])

  // Skip the mapping step when all accounts are already mapped and none is
  // uncertain: the preview's "Granska mappningar" leads here for an uncertain
  // row, such as a used class 9 account suggested to 2999 (#2539).
  const hasUnmapped = effectiveMappings.some((m) => !m.targetAccount)
  const needsVatReview = effectiveMappings.some((m) =>
    m.requiresVatTreatmentReview && !m.vatTreatmentReviewed
  )
  const showMappingStep = hasUnmapped || needsVatReview || effectiveMappings.some(isLowConfidenceMapping)
  const sieSteps: ImportWizardStep[] = showMappingStep
    ? ['upload', 'preview', 'mapping', 'review', 'result']
    : ['upload', 'preview', 'review', 'result']


  // One file to the archive and through the parse route.
  const readSIEUpload = useCallback(async (selectedFile: File) => {
    const uploadedPath = await uploadSIEFile(selectedFile)
    const formData = new FormData()
    formData.append('storagePath',uploadedPath)
    formData.append('filename',selectedFile.name)
    const res = await fetch('/api/import/sie/parse', {
      method: 'POST',
      body: formData,
    })
    return { ok: res.ok, data: await res.json(), storagePath: uploadedPath }
  }, [])

  // The parse route's refusal, on the upload step. A file of several is
  // named; an earlier import of it is named only, since replacing it is that
  // file's own import.
  const showParseRefusal = useCallback((data: ParseRefusalBody, filename: string | null) => {
    const code = data?.error?.code
    const reason = getErrorMessage(data, { locale })
    const message = filename ? `${filename}: ${reason}` : reason
    const details = data?.error?.details ?? {}
    if (code === 'SIE_DUPLICATE_FILE' || code === 'SIE_DUPLICATE_PERIOD') {
      const isPeriod = code === 'SIE_DUPLICATE_PERIOD'
      setErrorType(isPeriod ? 'duplicate_period' : 'duplicate')
      setError(message)
      if (details.importId && !filename) {
        setDuplicateImportId(details.importId)
      }
      toast({
        title: isPeriod ? flowT('duplicate_period_title') : flowT('duplicate_file_title'),
        description: message,
        variant: 'destructive',
      })
    } else if (code === 'SIE_PARSE_VALIDATION_FAILED') {
      setErrorType('validation')
      setError(message)
      setValidationErrors(details.errors || [])
      setValidationWarnings(details.warnings || [])
      toast({
        title: flowT('validation_title'),
        description: flowT('validation_description', { count: (details.errors || []).length }),
        variant: 'destructive',
      })
    } else {
      setErrorType('parse')
      setError(message)
      toast({ title: flowT('parse_failed_title'), description: message, variant: 'destructive' })
    }
  }, [toast, flowT, locale])

  const showReadFailure = useCallback((err: unknown) => {
    const isNetworkError = err instanceof TypeError && (err.message === 'Failed to fetch' || err.message.includes('NetworkError'))
    const message = isNetworkError
      ? flowT('network_error')
      : getErrorMessage(err, { locale })
    setErrorType(isNetworkError ? 'network' : 'parse')
    setError(message)
    toast({ title: isNetworkError ? flowT('network_error_title') : flowT('error_title'), description: message, variant: 'destructive' })
  }, [toast, flowT, locale])

  // What the year already holds, and what to do with it, belong to the file
  // just read. Kept for the next file, they went with another year: a file
  // without an import was sent as a replacement of the one picked before it.
  const resetExistingYear = useCallback((mode: ExistingYearMode = 'append') => {
    setDuplicateImportId(null); setExistingYearMode(mode); setAppendOnly(false)
    setIncludePossibleDuplicates(false); setSeriesMap({}); setAppendPlan(null)
  }, [])

  const handleFileSelect = useCallback(async (selectedFile: File, existingYear?: ExistingYearMode) => {
    setFile(selectedFile)
    resetExistingYear(existingYear)
    setBatch(null)
    setError(null)
    setErrorType(undefined)
    setValidationErrors([])
    setValidationWarnings([])
    setIsLoading(true)

    try {
      const { ok, data, storagePath: uploadedPath } = await readSIEUpload(selectedFile)
      setStoragePath(uploadedPath)

      if (!ok) {
        showParseRefusal(data, null)
        return
      }

      setParsed({
        header: data.parsed.header,
        accounts: data.parsed.accounts,
        openingBalances: [],
        closingBalances: [],
        resultBalances: [],
        vouchers: [],
        dimensions: [],
        dimensionValues: [],
        issues: data.parsed.issues,
        stats: data.parsed.stats,
      })
      setPreview(data.preview)
      if (data.existingImport?.id) setDuplicateImportId(data.existingImport.id)
      setAppendOnly(data.appendOnly === true)
      setIssues(data.parsed.issues)
      setSieAccounts(data.parsed.accounts)

      const accounts = await fetchAccounts(false).catch(() => null) // null: the chart could not be read; the error below says so
      if (!accounts) {
        const message = flowT('chart_load_failed')
        setErrorType('parse')
        setError(message)
        toast({ title: flowT('error_title'), description: message, variant: 'destructive' })
        return
      }
      setBasAccounts(accounts)
      setMappings(enrichAccountMappingsWithVat(data.mappings, accounts))
      // These are another file's mappings, so the chart the last one carried
      // no longer describes them and the line above the table would announce
      // momskoder that are not in there. The bump invalidates a read still in
      // flight as well: it resolves against mappingsRef, which now holds these.
      sourceChartPick.current++
      setSourceChart(null)

      setStep('preview')

      toast({
        title: flowT('parsed_title'),
        description: flowT('parsed_description', {
          accounts: data.parsed.stats.totalAccounts,
          vouchers: data.parsed.stats.totalVouchers,
        }),
      })
    } catch (err) {
      showReadFailure(err)
    } finally {
      setIsLoading(false)
    }
  }, [toast, flowT, readSIEUpload, resetExistingYear, showParseRefusal, showReadFailure])

  // Several files at once: a company's fiscal years, read one after another,
  // then reviewed once and imported oldest first (sie-batch.ts).
  const handleFilesSelect = useCallback(async (selected: File[]) => {
    if (selected.length === 1) {
      await handleFileSelect(selected[0])
      return
    }
    setFile(null)
    resetExistingYear()
    setBatch(null)
    setError(null)
    setErrorType(undefined)
    setValidationErrors([])
    setValidationWarnings([])
    setIsLoading(true)

    try {
      const read: { file: File; batchFile: SIEBatchFile }[] = []
      for (const selectedFile of selected) {
        const { ok, data, storagePath: uploadedPath } = await readSIEUpload(selectedFile)
        if (!ok) {
          showParseRefusal(data, selectedFile.name)
          return
        }
        read.push({ file: selectedFile, batchFile: {
          filename: selectedFile.name,
          storagePath: uploadedPath,
          preview: data.preview,
          mappings: data.mappings,
          issues: data.parsed.issues,
          existingImportId: data.existingImport?.id ?? null,
        } })
      }
      const plan = planSIEBatch(read.map((r) => r.batchFile))
      if (plan.refusal) {
        const message = batchRefusalText(batchT, plan.refusal)
        setErrorType('batch')
        setError(message)
        toast({ title: batchT('refused_title'), description: message, variant: 'destructive' })
        return
      }

      const accounts = await fetchAccounts(false).catch(() => null) // null is answered below: chart_load_failed
      if (!accounts) {
        const message = flowT('chart_load_failed')
        setErrorType('parse')
        setError(message)
        toast({ title: flowT('error_title'), description: message, variant: 'destructive' })
        return
      }
      const lead = plan.ordered[0]
      const merged = enrichAccountMappingsWithVat(mergeSIEBatchMappings(plan.ordered), accounts)
      setBatch(plan.ordered)
      setFile(read.find((r) => r.batchFile === lead)!.file)
      setStoragePath(lead.storagePath)
      setPreview(sieBatchPreview(plan.ordered, merged, new Set(accounts.map((a) => a.account_number))))
      setIssues(sieBatchIssues(plan.ordered))
      setBasAccounts(accounts)
      setMappings(merged)
      sourceChartPick.current++
      setSourceChart(null)

      setStep('preview')

      toast({
        title: batchT('parsed_title', { count: plan.ordered.length }),
        description: batchT('parsed_description'),
      })
    } catch (err) {
      showReadFailure(err)
    } finally {
      setIsLoading(false)
    }
  }, [toast, flowT, batchT, handleFileSelect, readSIEUpload, resetExistingYear, showParseRefusal, showReadFailure])

  // Back from the manual opening balances (crm#1374): without this the file
  // was dropped and the year kept only its IB. Read again, the vouchers now
  // land on top of the IB just booked.
  const initialFileRead = useRef(false)
  useEffect(() => {
    if (!initialFile || jobId || initialFileRead.current) return
    initialFileRead.current = true
    onInitialFileTaken?.()
    void handleFileSelect(initialFile)
  }, [initialFile, jobId, onInitialFileTaken, handleFileSelect])

  const handleUndo = useCallback(async (importId:string) => {
    const response = await fetch('/api/import/sie/'+importId+'/action',{
      method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'undo'}),
    })
    const body = await response.json()
    if (!response.ok) {setError(getErrorMessage(body, { locale }));return}
    showJob(importId)
  },[showJob, locale])

  const handleReplace = useCallback(async (_importId:string) => {
    if (file) await handleFileSelect(file, 'replace')
  },[file,handleFileSelect])

  const handleMappingChange = useCallback((sourceAccount: string, targetAccount: string, targetName: string) => {
    setMappings((prev) => enrichChangedAccountMappingWithVat(
      applyMappingOverride(prev, sourceAccount, targetAccount, targetName),
      sourceAccount,
      basAccounts,
    ))

    setPreview((prev) => {
      if (!prev) return prev
      const updatedMappings = enrichChangedAccountMappingWithVat(
        applyMappingOverride(mappings, sourceAccount, targetAccount, targetName),
        sourceAccount,
        basAccounts,
      )
      const mapped = updatedMappings.filter((m) => m.targetAccount).length
      const unmapped = updatedMappings.length - mapped
      const lowConfidence = updatedMappings.filter(isLowConfidenceMapping).length

      return {
        ...prev,
        mappingStatus: {
          ...prev.mappingStatus,
          mapped,
          unmapped,
          lowConfidence,
        },
      }
    })
  }, [basAccounts, mappings])

  const handleVatTreatmentChange = useCallback((
    sourceAccount: string,
    treatment: AccountVatTreatment | null,
    rate: number | null,
  ) => {
    setMappings((prev) => applyVatTreatmentReview(prev, sourceAccount, treatment, rate))
  }, [])

  const handleConfirmAllVatTreatments = useCallback(() => {
    setMappings((prev) => applyVatTreatmentReviewAll(prev, vatRegistered))
  }, [vatRegistered])

  // The source system's chart export, when the user has one. SIE4 carries no
  // momskoder, so without it the mapping step can only guess from the account
  // label. Enrichment, never a precondition: a file that cannot be read leaves
  // the mappings untouched and reports why.
  const [sourceChart, setSourceChart] =
    useState<{ summary: SourceChartSummary; notices: ImportNotice[] } | null>(null)

  // Read through a ref rather than the closed-over value: the file is read
  // asynchronously, and a momskod the user changes while it loads would
  // otherwise be computed against the pre-edit snapshot and silently reverted.
  // The work stays outside the setMappings updater, which must remain pure
  // because React runs it twice in StrictMode.
  //
  // Written in an effect, not in the render body: a render React starts and
  // then abandons must not leave this pointing at state the app never had.
  // Costs nothing here, since the ref is only read from an event handler and
  // those run after commit.
  const mappingsRef = useRef(mappings)
  useEffect(() => {
    mappingsRef.current = mappings
  }, [mappings])

  // The company's own chart, for the same reason and read the same way: a
  // second file has to restore the rows the first one touched, and restoring
  // one means re-deriving it against this list.
  const basAccountsRef = useRef(basAccounts)
  useEffect(() => {
    basAccountsRef.current = basAccounts
  }, [basAccounts])

  // Which pick is the current one. file.text() is a promise, so choosing a
  // second chart before the first has been read would otherwise let whichever
  // resolves last win, and that is not necessarily the file on screen.
  const sourceChartPick = useRef(0)

  // One try around the whole body, so this can never reject: the caller is an
  // onChange that discards the promise, and an unhandled rejection would leave
  // the step looking exactly as if no file had been chosen. Reading the file is
  // not the only step that can fail; a format's translate is called in here too.
  const handleSourceChartSelected = useCallback(async (file: File) => {
    const pick = ++sourceChartPick.current
    try {
      const csvText = await file.text()
      if (pick !== sourceChartPick.current) return
      const result = applySourceChartCsv(mappingsRef.current, csvText, basAccountsRef.current)
      setMappings(result.mappings)
      // A file that could not be read leaves the mappings as they were, so the
      // line above the table has to keep describing the chart still in effect
      // rather than reverting to the invitation. Only its complaint changes.
      //
      // And when there is no chart in effect, the description is empty, not the
      // rejected file's: its summary still carries the format the header was
      // recognised as, so storing it made an unusable pick render as the active
      // chart with nothing applied. Same fallback the catch below already uses.
      setSourceChart((prev) => ({
        summary: result.applied ? result.summary : prev?.summary ?? emptySourceChartSummary(),
        notices: result.notices,
      }))
    } catch (err) {
      if (pick !== sourceChartPick.current) return
      // Through getErrorMessage like every other catch in this file, so a real
      // cause reaches the user instead of being flattened into one sentence.
      // legacyNotices is the sanctioned bridge for a string that has no
      // structured twin: the message is already mapped, and inventing a code
      // per failure mode of file.text() would name nothing useful.
      setSourceChart((prev) => ({
        summary: prev?.summary ?? emptySourceChartSummary(),
        notices: legacyNotices(
          [
            err instanceof Error
              ? getErrorMessage(err, { locale })
              : flowT('source_chart_read_failed'),
          ],
          'action',
        ),
      }))
    }
  }, [flowT, locale])

  const confirmVatReview = useCallback(() => {
    if (effectiveMappings.some((mapping) =>
      mapping.requiresVatTreatmentReview && !mapping.vatTreatmentReviewed
    )) {
      setError(flowT('vat_review_incomplete'))
      return
    }
    setStep('review')
    setError(null)
    setValidationErrors([])
    setValidationWarnings([])
  }, [effectiveMappings, flowT])

  const missingAccounts = effectiveMappings
    .filter((m) => !m.targetAccount && isValidBASRange(m.sourceAccount))
    .map((m) => ({ number: m.sourceAccount, name: m.sourceName }))

  const handleCreateAccounts = useCallback(async () => {
    if (missingAccounts.length === 0) return

    setIsCreatingAccounts(true)

    try {
      const res = await fetch('/api/import/sie/create-accounts', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ accounts: missingAccounts }),
      })

      const data = await res.json()

      if (!res.ok) {
        toast({ title: flowT('create_accounts_failed'), description: getErrorMessage(data, { locale }), variant: 'destructive' })
        return
      }

      toast({ title: flowT('accounts_created_title'), description: flowT('accounts_created_description', { count: data.created }) })

      const createdSet = new Set(missingAccounts.map(a => a.number))
      // New accounts exist now: refresh every cached chart (pickers app-wide)
      // and re-read the full chart for the VAT review below.
      await invalidateReferenceData('ref:accounts')
      const accounts = await fetchAccounts(false).catch(() => null) // null: the chart could not be read; the toast below says so
      if (!accounts) {
        toast({ title: flowT('create_accounts_failed'), description: flowT('chart_load_failed'), variant: 'destructive' })
        return
      }
      setBasAccounts(accounts)
      setMappings(prev => {
        let updated = prev.map(m =>
          !m.targetAccount && createdSet.has(m.sourceAccount)
            ? { ...m, targetAccount: m.sourceAccount, targetName: m.sourceName, confidence: 1.0 }
            : m
        )
        for (const sourceAccount of createdSet) {
          updated = enrichChangedAccountMappingWithVat(updated, sourceAccount, accounts)
        }
        return updated
      })
      setPreview(prev => {
        if (!prev) return prev
        const newMapped = prev.mappingStatus.mapped + createdSet.size
        return {
          ...prev,
          mappingStatus: {
            ...prev.mappingStatus,
            mapped: newMapped,
            unmapped: Math.max(0, prev.mappingStatus.unmapped - createdSet.size),
          },
          // The accounts just created now exist in the chart and are mapped
          // to themselves: they move from "Ej mappade" to "Finns redan". They
          // were never in "Läggs till" (planChartChanges counts mapped targets
          // only), so that count and its sample stay as they are.
          chart: prev.chart
            ? { ...prev.chart, existing: prev.chart.existing + createdSet.size }
            : prev.chart,
          // Accounts missing a target carry amounts, so they are used ones:
          // the plan with the switch on moves them the same way.
          chartUsedOnly: prev.chartUsedOnly
            ? { ...prev.chartUsedOnly, existing: prev.chartUsedOnly.existing + createdSet.size }
            : prev.chartUsedOnly,
        }
      })
    } catch (err) {
      toast({ title: flowT('create_accounts_failed'), description: err instanceof Error ? getErrorMessage(err, { locale }) : flowT('try_again'), variant: 'destructive' })
    } finally {
      setIsCreatingAccounts(false)
    }
  }, [missingAccounts, toast, flowT, locale])

  const handleExecuteImport = useCallback(async (options: ImportExecuteOptions) => {
    if (!file) { setError(flowT('no_file')); return }
    // A later year of a batch with no fiscal year in Accounted would be
    // refused only after the years before it are booked.
    const yearToCreate = !options.createFiscalPeriod ? batch?.slice(1).find((f) => f.preview.fiscalYear?.verdict === 'create') : undefined
    if (yearToCreate) { setError(batchT('needs_fiscal_year', { filename: yearToCreate.filename })); return }
    if (!storagePath) {
      const message = flowT('reupload_required')
      setError(message)
      toast({ title: flowT('import_aborted'), description: message, variant: 'destructive' })
      return
    }

    setIsLoading(true)
    setError(null)

    try {
      const formData = new FormData()
      formData.append('storagePath',storagePath)
      formData.append('filename',file.name)
      const submittedMappings = JSON.stringify(effectiveMappings)
      formData.append('mappings', submittedMappings)
      const mode: ExistingYearMode = duplicateImportId ? existingYearMode : 'block'
      if (batch) setBatchSending(true)
      const submittedOptions = JSON.stringify({...options,onExistingPeriod:mode,
        supersedesImportId:mode === 'replace' ? duplicateImportId : undefined,
        // An append books what its plan showed: series-less vouchers under B,
        // moved by the plan's series map, so the review step's series stays out (crm#1751).
        ...(mode === 'append' ? { voucherSeries: undefined, includePossibleDuplicates,
          ...(Object.keys(seriesMap).length ? { seriesMap } : {}) } : {}),
        ...(leavesOutUnused ? { onlyUsedAccounts: true } : {})})
      formData.append('options', submittedOptions)

      const res = await fetch('/api/import/sie/execute', { method: 'POST', body: formData })
      const data = await res.json()

      if (!res.ok) {
        // A company switch in another tab stopped the import before it
        // started: the tab guard checks which company is active.
        noteActiveCompanyChanged(data?.error?.code)
        // The route's sentence, its details and the reference for support.
        // The theater's last narration line is not the failing step.
        const failure = describeImportResponseFailure({ status: res.status, body: data })
        setError(formatImportFailure(failure))
        toast({ title: flowT('import_aborted'), description: failure.message, variant: 'destructive' })
        return
      }
      // A batch's later files go with the same answers (sie-batch.ts): a
      // batch never holds a year with an import, so every one is a 'block'.
      // Its jobs stay out of the URL: the page remounts this wizard on a new
      // ?job=, which would drop the files still to come.
      if (batch) {
        batchSubmission.current = { mappings: submittedMappings, options: submittedOptions }
        setBatchProgress({ imported: [], stopped: false, reason: null })
        setBatchResults([])
        setJobId(data.data.importId)
        return
      }
      showJob(data.data.importId)
    } catch (err) {
      const isNetworkError = err instanceof TypeError && (err.message === 'Failed to fetch' || err.message.includes('NetworkError'))
      const msg = isNetworkError
        ? flowT('connection_lost')
        : getErrorMessage(err, { locale })
      setError(msg)
      toast({ title: flowT('import_aborted'), description: msg, variant: 'destructive' })
    } finally {
      setIsLoading(false)
      setBatchSending(false)
    }
  }, [file, batch, batchT, effectiveMappings, leavesOutUnused, storagePath, existingYearMode, includePossibleDuplicates, seriesMap, duplicateImportId, showJob, toast, flowT, locale])

  // The next file of a batch, with the answers the review gave the first.
  // Read again first, now that the year before it is in the books, its
  // opening balance measured through the review's mappings: what a one-file
  // import would show and ask about before booking stops the run
  // (sieBatchNextFileRefusal). Answers the job's id, why it did not start
  // (`unsure` when the request may have reached the server), or that the run
  // ended meanwhile (`run` is no longer the wizard's): then nothing is sent.
  const submitBatchFile = useCallback(async (next: SIEBatchFile, run: number):
    Promise<{ importId: string } | { reason: string; unsure?: boolean } | { cancelled: true }> => {
    const submission = batchSubmission.current
    if (!submission) return { reason: flowT('reupload_required') }
    let sent = false
    try {
      const parseForm = new FormData()
      parseForm.append('storagePath', next.storagePath)
      parseForm.append('filename', next.filename)
      parseForm.append('mappings', submission.mappings)
      const parsedRes = await fetch('/api/import/sie/parse', { method: 'POST', body: parseForm })
      const parsedBody = await parsedRes.json()
      if (run !== batchRun.current) return { cancelled: true }
      if (!parsedRes.ok) return { reason: `${next.filename}: ${getErrorMessage(parsedBody, { locale })}` }
      const refusal = sieBatchNextFileRefusal({ filename: next.filename, preview: parsedBody.preview,
        existingImportId: parsedBody.existingImport?.id ?? null }, resultAccounts)
      if (refusal) return { reason: batchRefusalText(batchT, refusal) }

      const formData = new FormData()
      formData.append('storagePath', next.storagePath)
      formData.append('filename', next.filename)
      formData.append('mappings', submission.mappings)
      formData.append('options', submission.options)
      sent = true
      const res = await fetch('/api/import/sie/execute', { method: 'POST', body: formData })
      const data = await res.json()
      if (!res.ok) {
        noteActiveCompanyChanged(data?.error?.code)
        return { reason: formatImportFailure(describeImportResponseFailure({ status: res.status, body: data })) }
      }
      return { importId: data.data.importId }
    } catch (err) {
      const isNetworkError = err instanceof TypeError && (err.message === 'Failed to fetch' || err.message.includes('NetworkError'))
      return { reason: isNetworkError ? flowT('connection_lost') : getErrorMessage(err, { locale }), unsure: sent }
    }
  }, [flowT, batchT, locale, resultAccounts])

  const goToStep = (targetStep: ImportWizardStep) => { setStep(targetStep); setError(null); setValidationErrors([]); setValidationWarnings([]) }
  const goBack = () => { const i = sieSteps.indexOf(step); if (i > 0) setStep(sieSteps[i - 1]) }

  const handleNewImport = () => {
    setBatch(null); setBatchProgress(null); setBatchResults([]); batchSubmission.current = null
    batchRun.current++; batchHandledJobs.current = new Set(); setBatchSending(false)
    showJob(null); resetExistingYear(); setStoragePath(null)
    setStep('upload'); setFile(null); setParsed(null); setMappings([])
    setPreview(null); setIssues([]); setImportResult(null); setError(null); setErrorType(undefined)
    setValidationErrors([]); setValidationWarnings([])
    setSieAccounts([]); setIsCreatingAccounts(false); setTheaterModel(null); setOnlyUsedAccounts(false)
    sourceChartPick.current++; setSourceChart(null)
  }

  const handleJobCompleted = useCallback(async (result:ImportResult) => {
    void invalidateReferenceData(['ref:accounts','ref:fiscal-periods'])
    if (batch && batchProgress && !batchProgress.stopped) {
      if (jobId && batchHandledJobs.current.has(jobId)) return
      if (jobId) batchHandledJobs.current.add(jobId)
      const run = batchRun.current
      // The year is in the books, so the next one is admitted on top of it
      // and carries it forward (the job's prior_activity).
      const imported = [...batchProgress.imported, result.journalEntriesCreated ?? 0]
      setBatchResults((prev) => [...prev, result])
      const next = batch[imported.length]
      if (next && sieBatchYearOpenedOff(result)) {
        setBatchProgress({ imported, stopped: true,
          reason: batchT('stopped_opening_balance', { filename: batch[imported.length - 1].filename }) })
      } else if (next) {
        setBatchProgress({ imported, stopped: false, reason: null })
        setBatchSending(true)
        const started = await submitBatchFile(next, run)
        setBatchSending(false)
        if ('cancelled' in started) return
        if ('importId' in started) { setJobId(started.importId); return }
        setBatchProgress({ imported, stopped: true, reason: started.reason, unsure: started.unsure })
      } else {
        setBatchProgress({ imported, stopped: false, reason: null })
      }
    }
    setImportResult(result);setStep('result');setJobId(null)
  },[batch, batchProgress, batchT, jobId, submitBatchFile])
  // A failed job of a batch: the files after it are not started.
  const handleJobFailed = useCallback(() => {
    setBatchProgress((prev) => prev && !prev.stopped ? { ...prev, stopped: true } : prev)
  },[])
  // A job whose state can no longer be read: the run stops, and that year's
  // own outcome is unknown here (the job's screen says to reload).
  const handleJobLost = useCallback(() => {
    setBatchProgress((prev) => prev && !prev.stopped ? { ...prev, stopped: true, unsure: true } : prev)
  },[])
  // Closing the tab ends the run: the job running finishes on the server,
  // the files after it are never sent. So it warns while a file is on its
  // way or files wait behind the one running.
  useUnsavedChanges(Boolean(batch && batchProgress?.stopped !== true && (batchSending
    || (jobId && batchProgress && batchProgress.imported.length < batch.length - 1))))
  // A running job has no steps to show; the back crumb stays.
  if (jobId) return (
    <div className="space-y-6">
      <ImportWizardRail steps={[]} current={null} label={stepLabel} onBack={onBack} />
      {batch && batchProgress && <SIEBatchFiles files={batch} progress={batchProgress} />}
      <SIEJobProgress key={jobId} importId={jobId} onCompleted={handleJobCompleted} onUndone={handleNewImport}
        onFailed={batch ? handleJobFailed : undefined} onLost={batch ? handleJobLost : undefined}
        onNewImport={batch ? handleNewImport : undefined}/>
    </div>
  )

  return (
    <div className="space-y-6">
      <ImportWizardRail steps={sieSteps} current={step} label={stepLabel} onBack={onBack} />

      {/* A batch's files over its one review; the manual IB detour below hands back one file, so a batch does not offer it. */}
      {batch && step !== 'upload' && <SIEBatchFiles files={batch} progress={step === 'result' ? batchProgress : null} />}
      {step === 'upload' && <SIEUploadStep onFileSelect={handleFileSelect} onFilesSelect={handleFilesSelect} isLoading={isLoading} error={error} errorType={errorType} validationErrors={validationErrors} validationWarnings={validationWarnings} duplicateImportId={duplicateImportId} onReplace={handleReplace} isReplacing={isReplacing} />}
      {step === 'preview' && effectivePreview && (
        <SIEPreviewStep preview={effectivePreview} issues={issues} missingAccounts={missingAccounts}
          onlyUsedAccounts={unusedSourceAccounts.size > 0 ? { on: onlyUsedAccounts, onChange: setOnlyUsedAccounts,
            unused: unusedSourceAccounts.size, own: preview?.unusedOwnAccounts?.length ?? 0, total: mappings.length } : undefined}
          onCreateAccounts={handleCreateAccounts} isCreatingAccounts={isCreatingAccounts}
          onContinue={() => goToStep(showMappingStep ? 'mapping' : 'review')} onBack={goBack}
          onOpenManualOpeningBalances={onOpenManualOpeningBalances && !batch ? () => onOpenManualOpeningBalances(file) : undefined} />
      )}
      {step === 'mapping' && (
        <AccountMappingStep mappings={effectiveMappings} basAccounts={basAccounts}
          onMappingChange={handleMappingChange} onVatTreatmentChange={handleVatTreatmentChange}
          onConfirmAllVatTreatments={handleConfirmAllVatTreatments}
          onSourceChartSelected={handleSourceChartSelected} sourceChart={sourceChart}
          vatRegistered={vatRegistered} onContinue={confirmVatReview} onBack={goBack} />
      )}
      {duplicateImportId && (step === 'mapping' || step === 'review') && (
        <SIEExistingYearChoice mode={existingYearMode} onModeChange={setExistingYearMode} appendOnly={appendOnly}
          storagePath={storagePath} filename={file?.name ?? null} mappings={effectiveMappings}
          includePossibleDuplicates={includePossibleDuplicates} onIncludePossibleDuplicatesChange={setIncludePossibleDuplicates}
          seriesMap={seriesMap} onSeriesMapChange={setSeriesMap} onPlan={setAppendPlan} />
      )}
      {step === 'review' && effectivePreview && (
        <ImportReviewStep preview={effectivePreview} mappings={effectiveMappings} onlyUsedAccounts={leavesOutUnused}
          onExecute={handleExecuteImport} onBack={goBack} isLoading={isLoading}
          theaterModel={theaterModel} error={error}
          blocked={Boolean(duplicateImportId) && existingYearMode === 'append' && (!appendPlan || appendPlan.refusal !== null)}
          replacingImportId={duplicateImportId && existingYearMode === 'replace' ? duplicateImportId : null} />
      )}
      {step === 'result' && importResult && batch && batchResults.length > 1 && (
        // Each year's outcome, oldest first: what one import noticed is not
        // lost behind the last one's. The actions stand once, under the last.
        batchResults.slice(0, -1).map((result, index) => (
          <section key={result.importId ?? index} className="space-y-3" aria-label={batch[index].filename}>
            <h2 className="text-base font-medium">
              {batchT('result_heading', { filename: batch[index].filename, start: formatDate(batch[index].preview.fiscalYearStart!), end: formatDate(batch[index].preview.fiscalYearEnd!) })}
            </h2>
            <ImportResultStep result={result} onNewImport={handleNewImport} actions={false} />
          </section>
        ))
      )}
      {step === 'result' && importResult && batch && batchResults.length > 1 && (
        <h2 className="text-base font-medium">
          {batchT('result_heading', { filename: batch[batchResults.length - 1].filename, start: formatDate(batch[batchResults.length - 1].preview.fiscalYearStart!), end: formatDate(batch[batchResults.length - 1].preview.fiscalYearEnd!) })}
        </h2>
      )}
      {step === 'result' && importResult && (
        <ImportResultStep result={importResult} onNewImport={handleNewImport} onUndo={handleUndo}
          preview={batch ? null : preview} theaterModel={theaterModel} />
      )}
    </div>
  )
}

// ============================================================
// Opening Balance Flow (entity = "opening_balance" inside CSVDataImportWizard)
// ============================================================

type OpeningBalanceStep = 'upload' | 'column_mapping' | 'edit' | 'period' | 'result'

const OB_STEP_LABELS: Record<OpeningBalanceStep, string> = {
  upload: 'Ladda upp',
  column_mapping: 'Kolumnmappning',
  edit: 'Granska',
  period: 'Period',
  result: 'Resultat',
}

function OpeningBalanceFlow({ onBack, entityPicker, onResumeSieImport, initialFile, onInitialFileTaken }: {
  onBack: () => void
  entityPicker: React.ReactNode
  /** Set when the user came here from a SIE preview: back to that file once the IB is booked. */
  onResumeSieImport?: () => void
  /** A file the import page's drop zone handed over: read as if dropped here. */
  initialFile?: File | null
  /** Called once initialFile is being read. */
  onInitialFileTaken?: () => void
}) {
  const { toast } = useToast()
  const { dialogProps, confirm } = useDestructiveConfirm()
  const router = useRouter()

  const [obStep, setObStep] = useState<OpeningBalanceStep>('upload')
  const [obIsLoading, setObIsLoading] = useState(false)
  const [obError, setObError] = useState<string | null>(null)
  const [obBankFormatHint, setObBankFormatHint] = useState<string | null>(null)
  const [obFile, setObFile] = useState<File | null>(null)
  const [parseResult, setParseResult] = useState<OpeningBalanceParseResult | null>(null)
  const [editedRows, setEditedRows] = useState<{
    id: string; account_number: string; account_name: string
    debit_amount: number; credit_amount: number
  }[]>([])
  const [executeResult, setExecuteResult] = useState<OpeningBalanceExecuteResult | null>(null)

  // Determine steps: skip column mapping if confidence >= 0.8
  const needsMapping = parseResult && parseResult.detected_columns.confidence < 0.8
  const steps: OpeningBalanceStep[] = needsMapping
    ? ['upload', 'column_mapping', 'edit', 'period', 'result']
    : ['upload', 'edit', 'period', 'result']

  const handleFileSelect = useCallback(async (file: File) => {
    setObError(null)
    setObBankFormatHint(null)
    setObIsLoading(true)
    setObFile(file)

    try {
      const formData = new FormData()
      formData.append('file', file)

      const res = await fetch('/api/import/opening-balance/parse', {
        method: 'POST',
        body: formData,
      })

      const data = await res.json()

      if (!res.ok) {
        // Map the parsed body plus the status, never render `data.error` raw:
        // the thrown-error path answers with the canonical envelope OBJECT.
        setObError(getErrorMessage(data, { statusCode: res.status }))
        return
      }

      const result: OpeningBalanceParseResult = data.data
      setParseResult(result)

      if (result.rows.length === 0) {
        if (result.detected_bank_format) {
          // The file is a bank statement uploaded to the wrong importer (#918)
          setObBankFormatHint(result.detected_bank_format)
          setObError(`Filen ser ut som ett kontoutdrag från ${result.detected_bank_format}, inte ingående balanser. Kontoutdrag importeras under "Banktransaktioner".`)
        } else {
          setObError('Inga konton med belopp hittades i filen. Kontrollera att filen innehåller kontonummer och belopp.')
        }
        return
      }

      toast({
        title: 'Fil analyserad',
        description: `${result.rows.length} konton hittades`,
      })

      // Skip column mapping if confidence >= 0.8
      if (result.detected_columns.confidence < 0.8) {
        setObStep('column_mapping')
      } else {
        setObStep('edit')
      }
    } catch (err) {
      setObError(err instanceof Error ? getErrorMessage(err) : 'Kunde inte läsa filen')
    } finally {
      setObIsLoading(false)
    }
  }, [toast])

  useInitialFile(initialFile, handleFileSelect, { onTaken: onInitialFileTaken })

  const handleColumnMappingConfirm = useCallback(async (columns: DetectedColumns) => {
    if (!obFile) return

    setObIsLoading(true)
    setObError(null)

    try {
      const formData = new FormData()
      formData.append('file', obFile)
      formData.append('column_overrides', JSON.stringify(columns))

      const res = await fetch('/api/import/opening-balance/parse', {
        method: 'POST',
        body: formData,
      })

      const data = await res.json()

      if (!res.ok) {
        setObError(getErrorMessage(data, { statusCode: res.status }))
        return
      }

      setParseResult(data.data)
      setObStep('edit')
    } catch (err) {
      setObError(err instanceof Error ? getErrorMessage(err) : 'Kunde inte läsa filen')
    } finally {
      setObIsLoading(false)
    }
  }, [obFile])

  const handleEditContinue = useCallback((rows: typeof editedRows) => {
    setEditedRows(rows)
    setObStep('period')
  }, [])

  const handleExecute = useCallback(async (fiscalPeriodId: string, replace: boolean) => {
    if (replace) {
      const ok = await confirm({
        title: 'Ersätt ingående balanser?',
        description:
          'Den befintliga IB-verifikationen makuleras (stornas) och en ny bokförs med beloppen du angett. Detta går inte att ångra automatiskt.',
        confirmLabel: 'Ersätt',
        variant: 'warning',
      })
      if (!ok) return
    }

    setObIsLoading(true)
    setObError(null)

    const endpoint = replace
      ? '/api/import/opening-balance/correct'
      : '/api/import/opening-balance/execute'

    try {
      const res = await fetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fiscal_period_id: fiscalPeriodId,
          lines: editedRows.map((r) => ({
            account_number: r.account_number,
            debit_amount: r.debit_amount,
            credit_amount: r.credit_amount,
          })),
        }),
      })

      const data = await res.json()

      if (!res.ok) {
        setObError(getErrorMessage(data))
        return
      }

      setExecuteResult(data.data)
      setObStep('result')

      if (data.data.success) {
        toast({
          title: replace ? 'Ingående balanser korrigerade' : 'Ingående balanser bokförda',
          description: `${data.data.lines_created} kontorader skapades`,
        })
      }
    } catch (err) {
      setObError(err instanceof Error ? getErrorMessage(err) : 'Importen misslyckades')
    } finally {
      setObIsLoading(false)
    }
  }, [editedRows, toast, confirm])

  const handleNewImport = () => {
    setObStep('upload')
    setObFile(null)
    setParseResult(null)
    setEditedRows([])
    setExecuteResult(null)
    setObError(null)
    setObBankFormatHint(null)
  }

  return (
    <div className="space-y-6">
      <ImportWizardRail steps={steps} current={obStep} label={(s) => OB_STEP_LABELS[s]} onBack={onBack} />
      {entityPicker}

      {/* Step content */}
      {obStep === 'upload' && (
        <OpeningBalanceUploadStep
          onFileSelect={handleFileSelect}
          isLoading={obIsLoading}
          error={obError}
          errorAction={
            obBankFormatHint
              ? { label: 'Importera banktransaktioner', onClick: () => router.push('/import?mode=bank') }
              : undefined
          }
        />
      )}

      {obStep === 'column_mapping' && parseResult && (
        <OpeningBalanceColumnMappingStep
          headers={parseResult.headers}
          previewRows={parseResult.preview_rows}
          detectedColumns={parseResult.detected_columns}
          onConfirm={handleColumnMappingConfirm}
          onBack={() => setObStep('upload')}
        />
      )}

      {obStep === 'edit' && parseResult && (
        <OpeningBalanceEditStep
          rows={parseResult.rows}
          notices={parseResult.notices ?? legacyNotices(parseResult.warnings)}
          onContinue={handleEditContinue}
          onBack={() => {
            if (needsMapping) {
              setObStep('column_mapping')
            } else {
              setObStep('upload')
            }
          }}
        />
      )}

      {obStep === 'period' && (
        <OpeningBalancePeriodStep
          rows={editedRows}
          onExecute={handleExecute}
          onBack={() => setObStep('edit')}
          isLoading={obIsLoading}
          error={obError}
        />
      )}

      {obStep === 'result' && executeResult && (
        <OpeningBalanceResultStep
          result={executeResult}
          onNewImport={handleNewImport}
          onResumeSieImport={onResumeSieImport}
        />
      )}

      <DestructiveConfirmDialog {...dialogProps} />
    </div>
  )
}

// ============================================================
// CSV/Excel Data Import Wizard, entity selector + sub-flow
// ============================================================

// Labels in import.csv_data_entity, in the order the picker shows them.
const ENTITY_OPTIONS: readonly CsvDataEntity[] = ['opening_balance', 'customers', 'suppliers', 'articles', 'employees']

function CSVDataImportWizard({
  initialEntity,
  onBack,
  onResumeSieImport,
  initialFile,
  onInitialFileTaken,
}: {
  initialEntity: CsvDataEntity | null
  onBack: () => void
  onResumeSieImport?: () => void
  /** A file the import page's drop zone handed over: read as if dropped here. */
  initialFile?: File | null
  /** Called once initialFile is being read. */
  onInitialFileTaken?: () => void
}) {
  // Opens on "Ingående balanser" unless a register page deep-linked a tab
  // (/import?mode=csv_data&entity=customers, see register-import-link.ts).
  const [entity, setEntity] = useState<CsvDataEntity>(initialEntity ?? 'opening_balance')
  const tEntity = useTranslations('import.csv_data_entity')

  // The register picker sits under the flow's rail, so the back crumb stays
  // the first thing on the row like in every other wizard.
  const entityPicker = (
      <div className="flex flex-wrap gap-3">
        {ENTITY_OPTIONS.map((value) => {
          const selected = entity === value
          return (
            <div key={value} className="relative">
              {selected && (
                <svg
                  aria-hidden
                  className="pointer-events-none absolute -inset-[3px] h-[calc(100%+6px)] w-[calc(100%+6px)] overflow-visible"
                >
                  <rect
                    x="1"
                    y="1"
                    width="calc(100% - 2px)"
                    height="calc(100% - 2px)"
                    rx="8"
                    ry="8"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="1.25"
                    strokeDasharray="3 4"
                    className="animate-marching-ants text-foreground/45"
                  />
                </svg>
              )}
              <button
                type="button"
                onClick={() => setEntity(value)}
                aria-pressed={selected}
                className={cn(
                  'relative h-9 rounded-lg px-4 text-sm font-medium transition-colors bg-control shadow-raised',
                  selected
                    ? 'ring-[1.5px] ring-strong bg-foreground text-background'
                    : 'bg-card text-foreground hover:ring-1 hover:ring-foreground/30 hover:bg-secondary/60',
                )}
              >
                {tEntity(value)}
              </button>
            </div>
          )
        })}
      </div>
  )

  return entity === 'opening_balance' ? (
    <OpeningBalanceFlow key="ob-flow" onBack={onBack} entityPicker={entityPicker} onResumeSieImport={onResumeSieImport}
      initialFile={initialFile} onInitialFileTaken={onInitialFileTaken} />
  ) : (
    <RegisterImportFlow key={entity} entity={entity} onBack={onBack} entityPicker={entityPicker}
      initialFile={initialFile} onInitialFileTaken={onInitialFileTaken} />
  )
}

// ============================================================
// Banking (PSD2) connect UI
// ============================================================
// Provided by the enable-banking extension and loaded through the settings
// panel registry (dynamic import), so this core page never imports from
// @/extensions directly. The shared panel renders every connection state
// (pending account selection, active, expiring, and expired/error with the
// reconnect entry point), which the old inline wizard here did not.
const BankingPanel = getSettingsPanel('enable-banking')

// Same registry mechanism for the Stripe connect/sync surface: the feed of
// payments, fees and payouts is an import source in the same category as the
// PSD2 bank connection above.
const StripePanel = getSettingsPanel('stripe')

// And for the WooCommerce order feed: the store's paid orders and refunds are
// an import source in the same category as the Stripe feed above.
const WooCommercePanel = getSettingsPanel('woocommerce')

// And for the Shopify order feed: same category as the WooCommerce feed above.
const ShopifyPanel = getSettingsPanel('shopify')

// And for the Nyehandel order feed: same category as the Shopify feed above.
const NyehandelPanel = getSettingsPanel('nyehandel')

// And for the Zettle purchase feed: same category as the Shopify feed above.
const ZettlePanel = getSettingsPanel('zettle')

// ============================================================
// Import Page: one drop zone, the move, the history
// ============================================================

type ImportMode = null | 'psd2' | 'stripe' | 'woocommerce' | 'shopify' | 'nyehandel' | 'zettle' | 'kustom' | 'api' | 'bank' | 'skattekonto' | 'sie' | 'underlag' | 'csv_data' | 'migration'

// Query params the URL sync effect turns into an open mode (and its
// preselects). "Tillbaka till val" removes them.
const DEEP_LINK_MODE_PARAMS = ['mode', 'migration', 'provider', 'entity']

type ImportHistoryKind = 'sie' | 'bank' | 'register'

// Modes whose wizard renders "Tillbaka till val" as the first crumb of its
// step rail; every other mode gets the plain back button.
const WIZARD_MODES: ReadonlySet<ImportMode> = new Set<ImportMode>(['bank', 'skattekonto', 'sie', 'underlag', 'csv_data'])

// The file imports, each opened on its own first step by its name: for the
// person who has no file in hand yet (what a bank's export is called, which
// columns a register needs) and for the one import that reads a folder.
const FILE_IMPORTS = [
  { mode: 'sie', title: 'sie_title' },
  { mode: 'bank', title: 'bankfile_title' },
  { mode: 'csv_data', title: 'csv_data_title' },
  { mode: 'skattekonto', title: 'skattekonto_title' },
  { mode: 'underlag', title: 'underlag_title' },
  { mode: 'kustom', title: 'kustom_title' },
] as const

// The systems with a shortcut on the move row, and their marks. A system
// without an entry (WINT) is reached through "Annat system": whether it is
// offered is the server's to say, and the migration's own picker asks it.
const MOVE_SHORTCUT_MARKS: Partial<Record<string, string>> = {
  fortnox: '/logos/fortnox.svg',
  visma: '/logos/visma.jpeg',
  bokio: '/logos/bokio.png',
  bjornlunden: '/logos/bjornlunden.png',
  briox: '/logos/Briox_logo.png',
}
const MOVE_SHORTCUTS = MIGRATION_PROVIDERS.filter((provider) => provider.id in MOVE_SHORTCUT_MARKS)

// The export rows had these fragments while they lived on this page.
const EXPORT_FRAGMENTS = ['#sie-export', '#full-archive', '#cloud-backup']

const NO_NEW_FETCHED_ROWS = 'Inga nya transaktioner sedan förra hämtningen. Allt som hämtades finns redan under Transaktioner.'

export default function ImportPage() {
  const { isSandbox, company } = useCompany()
  const companyId = company?.id ?? null
  const { canWrite, lockedTitle } = useViewerLock()
  const [mode, setMode] = useState<ImportMode>(null)
  // A store whose own system sends its orders over the API has no connection
  // to open, so its row is listed once the company has such an order: there
  // its accounts per payment method and country are set. A failed read
  // leaves the row out; /import?mode=api still opens it.
  const [hasApiOrders, setHasApiOrders] = useState(false)
  useEffect(() => {
    if (!companyId) return
    let cancelled = false
    createClient()
      .from('webshop_orders')
      .select('id')
      .eq('company_id', companyId)
      .eq('platform', 'api')
      .limit(1)
      .then(({ data }) => {
        if (!cancelled) setHasApiOrders((data ?? []).length > 0)
      })
    return () => {
      cancelled = true
    }
  }, [companyId])
  const [initialProvider, setInitialProvider] = useState<string | null>(null)
  const [initialCsvEntity, setInitialCsvEntity] = useState<CsvDataEntity | null>(null)
  // The file the drop zone took, on its way to the import that reads it.
  const [droppedFile, setDroppedFile] = useState<File | null>(null)
  // The SIE file previewed when the user left for the manual opening balances
  // (#2082), and the same file once they come back to finish its import.
  const [manualIbSieFile, setManualIbSieFile] = useState<File | null>(null)
  const [resumeSieFile, setResumeSieFile] = useState<File | null>(null)
  const clearHandedFile = useCallback(() => {
    setResumeSieFile(null)
    setDroppedFile(null)
  }, [])
  const searchParams = useSearchParams()
  const [historyKind, setHistoryKind] = useState<ImportHistoryKind>('sie')
  const [userId, setUserId] = useState('')
  const t = useTranslations('import')
  const tCommon = useTranslations('common')
  // The top bar says what the menu row says (design.md convention 2).
  const tNav = useTranslations('nav')
  const router = useRouter()
  // Opened from Källor's tiles (?fran=kallor): Källor is the way back, not this page's own list of choices.
  const cameFrom = useCameFrom()

  // Sync mode from URL search params (reacts to client-side navigation changes)
  useEffect(() => {
    // External imports (provider migration, PSD2 bank connection) need live
    // third-party credentials, so their deep links are ignored in the sandbox.
    // Manual file-import modes (bank file, CSV/Excel, SIE) stay reachable.
    const allowedModes = isSandbox
      ? ['kustom', 'api', 'bank', 'skattekonto', 'sie', 'underlag', 'csv_data']
      : ['psd2', 'stripe', 'woocommerce', 'shopify', 'nyehandel', 'zettle', 'kustom', 'api', 'bank', 'skattekonto', 'sie', 'underlag', 'csv_data', 'migration']
    // A read-only member gets no import wizard from a deep link.
    if (!canWrite) {
      // stays on the choices
    } else if (!isSandbox && searchParams.get('migration')) {
      setMode('migration')
    } else {
      const modeParam = searchParams.get('mode')
      if (modeParam && allowedModes.includes(modeParam)) {
        setMode(modeParam as ImportMode)
      }
      // Deep link from the onboarding branch question: preselect the old
      // system so the wizard can jump straight to its connect step. Cleared
      // for every other mode so a stale preselect can't survive re-entry.
      setInitialProvider(
        modeParam === 'migration' && !isSandbox ? searchParams.get('provider') : null
      )
      // Same for the register list pages' "Importera" button: open the
      // CSV/Excel wizard on that register instead of on opening balances.
      setInitialCsvEntity(
        modeParam === 'csv_data' ? parseCsvDataEntity(searchParams.get('entity')) : null
      )
    }
    // Deep link from surfaces where a bad import is discovered (e.g. the
    // voucher list): /import?history=sie lands on the SIE import history so
    // "Ångra import" is one click away.
    if (searchParams.get('history') === 'sie') {
      setHistoryKind('sie')
      setTimeout(() => {
        document
          .getElementById('sie-import-history')
          ?.scrollIntoView({ block: 'start', behavior: 'smooth' })
      }, 80)
    }
  }, [isSandbox, searchParams, canWrite])

  // The export rows are a page of their own, /export. An address from before
  // (a sent backup alert, a bookmark) still lands on the row it names: a
  // fragment never reaches the server, so this is the one place that can read
  // it. ?view=export is redirected in next.config.ts.
  useEffect(() => {
    if (typeof window === 'undefined') return
    const fragment = window.location.hash
    if (EXPORT_FRAGMENTS.includes(fragment)) router.replace(`/export${window.location.search}${fragment}`)
  }, [router])

  const backToChoices = () => {
    if (cameFrom) {
      router.push(cameFrom.href)
      return
    }
    setMode(null)
    // Mode is client state (not URL-synced), so the deep-linked
    // preselect must be cleared here too or a re-entered migration
    // mode would auto-jump again.
    setInitialProvider(null)
    setInitialCsvEntity(null)
    setManualIbSieFile(null)
    setResumeSieFile(null)
    setDroppedFile(null)
    // A deep link also left the mode in the URL. Drop it, or the next
    // URL change re-runs the sync effect above and reopens the mode.
    const params = new URLSearchParams(searchParams.toString())
    if (DEEP_LINK_MODE_PARAMS.some((key) => params.has(key))) {
      DEEP_LINK_MODE_PARAMS.forEach((key) => params.delete(key))
      const qs = params.toString()
      router.replace(qs ? `/import?${qs}` : '/import', { scroll: false })
    }
  }

  // The drop zone chose the import: it opens with the file in hand.
  const openFromDrop = useCallback((target: ImportDropTarget, file: File | null) => {
    setDroppedFile(file)
    setInitialCsvEntity(target.mode === 'csv_data' ? target.entity : null)
    setMode(target.mode)
  }, [])

  // The move opens on the chosen system's connect step, or on the picker.
  const openMigration = (provider: string | null) => {
    setInitialProvider(provider)
    setMode('migration')
  }

  // Where Open Payments reads the company's bank, connecting it is Koppla
  // bank on the bank settings page (crm#1363): the PSD2 choice goes there
  // rather than to the earlier provider's bank list.
  const openPayments = useOpenPaymentsAvailability()
  useEffect(() => {
    if (mode === 'psd2' && openPayments.status === 'available') router.replace('/settings/banking')
  }, [mode, openPayments.status, router])
  // The signed-in user's id, read when the migration wizard opens: it is the
  // only reader, and the read is an auth round trip.
  useEffect(() => {
    if (mode !== 'migration') return
    let cancelled = false
    fetchSessionUser().then((user) => {
      if (user && !cancelled) setUserId(user.id)
    })
    return () => {
      cancelled = true
    }
  }, [mode])
  // Extensions are active if compiled in: no runtime toggle check needed
  const hasBankingExtension = ENABLED_EXTENSION_IDS.has('enable-banking')
  const hasMigrationExtension = ENABLED_EXTENSION_IDS.has('arcim-migration')
  const hasStripeExtension = ENABLED_EXTENSION_IDS.has('stripe')
  const hasWooCommerceExtension = ENABLED_EXTENSION_IDS.has('woocommerce')
  const hasShopifyExtension = ENABLED_EXTENSION_IDS.has('shopify')
  const hasNyehandelExtension = ENABLED_EXTENSION_IDS.has('nyehandel')
  const hasZettleExtension = ENABLED_EXTENSION_IDS.has('zettle')
  // The move needs the old system's live credentials, which never enter the sandbox.
  const moveDisabled = !canWrite || isSandbox

  return (
    <div className="space-y-8">
      <PageHeader
        title={tNav('v3_import')}
        help={
          <HelpPopover>
            <p>{t('help_text')}</p>
            <p className="mt-2">{t('pgnote')}</p>
          </HelpPopover>
        }
      />

      {mode === null && (
        <>
          {isSandbox && <AttnLine>{t('sandbox_disabled')}</AttnLine>}
          {hasMigrationExtension && <MigratedDeductionCard />}

          {/* A file: dropped, it opens the import that reads it. */}
          <div className="space-y-2">
            <ImportDropZone disabled={!canWrite} lockTitle={lockedTitle} onOpen={openFromDrop} />
            <div className="flex flex-wrap items-center gap-x-1 gap-y-1">
              <span className="mr-1 text-xs font-medium text-muted-foreground">{t('file_imports_label')}</span>
              {FILE_IMPORTS.map((entry) => (
                <Button
                  key={entry.mode}
                  variant="ghost"
                  disabled={!canWrite}
                  title={canWrite ? undefined : lockedTitle}
                  aria-label={`${t('tab_import')}: ${t(entry.title)}`}
                  onClick={() => setMode(entry.mode)}
                >
                  {t(entry.title)}
                </Button>
              ))}
            </div>
          </div>

          <div>
            {/* Another system: one press on the system itself opens its
                connect step. A click on the row opens the picker of them all;
                the buttons keep their own click, and "Annat system" is the
                keyboard's way to the same picker. */}
            {hasMigrationExtension && (
              <div
                className={cn(
                  'flex min-h-11 flex-wrap items-center gap-x-3 gap-y-2 border-b-hairline py-2',
                  LIST_BLEED_CLASS,
                  'px-2 transition-colors duration-150',
                  !moveDisabled && 'cursor-pointer hover:bg-secondary/35',
                )}
                onClick={moveDisabled ? undefined : () => openMigration(null)}
                title={canWrite ? undefined : lockedTitle}
              >
                <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="text-sm font-medium text-strong">{t('migration_title')}</span>
                  <span className="min-w-0 text-sm text-muted-foreground">{t('migration_description')}</span>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {MOVE_SHORTCUTS.map((provider) => {
                    const mark = MOVE_SHORTCUT_MARKS[provider.id]
                    return (
                      <Button
                        key={provider.id}
                        variant="outline"
                        disabled={moveDisabled}
                        aria-label={`${t('migration_title')}: ${provider.name}`}
                        onClick={(e) => {
                          e.stopPropagation()
                          openMigration(provider.id)
                        }}
                      >
                        {mark && <LogoChip src={mark} name={provider.name} />}
                        {provider.name}
                      </Button>
                    )
                  })}
                  <Button
                    variant="ghost"
                    disabled={moveDisabled}
                    onClick={(e) => {
                      e.stopPropagation()
                      openMigration(null)
                    }}
                  >
                    {t('migration_other')}
                  </Button>
                </div>
              </div>
            )}
            {/* Settings, not a connection: the orders arrive in API calls. */}
            {hasApiOrders && (
              <ImportRow
                title={t('api_orders_title')}
                action={tCommon('open')}
                sub={t('api_orders_description')}
                disabled={!canWrite}
                lockTitle={lockedTitle}
                onClick={() => setMode('api')}
              />
            )}
            {/* What arrives on its own (bank, Stripe, a webshop) is set up
                under Källor: one line where five rows used to be. */}
            <p className="pt-3 text-xs leading-5 text-muted-foreground">
              {t.rich('connections_pointer', {
                link: (chunks) => (
                  <Link href={WAYS_IN_HREF} className="text-foreground underline underline-offset-[3px]">
                    {chunks}
                  </Link>
                ),
              })}
            </p>
          </div>

          {/* What was imported, with its undo on the row. */}
          <section id="sie-import-history" className="scroll-mt-24 space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <h2 className="text-[15px] font-medium leading-[22px] text-strong">{t('history_title')}</h2>
              <SegmentedControl<ImportHistoryKind>
                value={historyKind}
                onChange={setHistoryKind}
                aria-label={t('history_title')}
                options={[
                  { value: 'sie', label: t('history_kind_sie') },
                  { value: 'bank', label: t('history_kind_bank') },
                  { value: 'register', label: t('history_kind_register') },
                ]}
              />
            </div>
            {historyKind === 'sie' && <SIEImportHistory />}
            {historyKind === 'bank' && <BankFileImportHistory />}
            {historyKind === 'register' && <RegisterImportHistory />}
          </section>
        </>
      )}

      {/* The file wizards carry this as their rail's first crumb. */}
      {mode !== null && !WIZARD_MODES.has(mode) && (
        <Button variant="ghost" size="toolbar" onClick={backToChoices}>
          <ArrowLeftIcon className="h-4 w-4" />
          {cameFrom?.label ?? t('back_to_choices')}
        </Button>
      )}

      {mode === 'psd2' && (
        hasBankingExtension && BankingPanel ? (
          <BankingPanel />
        ) : (
          <EmptyState
            icon={BuildingLibraryIcon}
            title={t('psd2_not_enabled_title')}
            description={t('psd2_not_enabled_description')}
          >
            <Button variant="outline" onClick={() => setMode('bank')}>
              {t('psd2_not_enabled_cta')}
            </Button>
          </EmptyState>
        )
      )}
      {mode === 'stripe' && (
        hasStripeExtension && StripePanel ? (
          <StripePanel />
        ) : (
          <EmptyState
            icon={CreditCardIcon}
            title={t('stripe_not_enabled_title')}
            description={t('stripe_not_enabled_description')}
          />
        )
      )}
      {mode === 'woocommerce' && (
        hasWooCommerceExtension && WooCommercePanel ? (
          <WooCommercePanel />
        ) : (
          <EmptyState
            icon={ShoppingCartIcon}
            title={t('woocommerce_not_enabled_title')}
            description={t('woocommerce_not_enabled_description')}
          />
        )
      )}
      {mode === 'shopify' && (
        hasShopifyExtension && ShopifyPanel ? (
          <ShopifyPanel />
        ) : (
          <EmptyState
            icon={ShoppingBagIcon}
            title={t('shopify_not_enabled_title')}
            description={t('shopify_not_enabled_description')}
          />
        )
      )}
      {mode === 'nyehandel' && (
        hasNyehandelExtension && NyehandelPanel ? (
          <NyehandelPanel />
        ) : (
          <EmptyState
            icon={ShoppingCartIcon}
            title={t('nyehandel_not_enabled_title')}
            description={t('nyehandel_not_enabled_description')}
          />
        )
      )}
      {mode === 'zettle' && (
        hasZettleExtension && ZettlePanel ? (
          <ZettlePanel />
        ) : (
          <EmptyState
            icon={ShoppingBagIcon}
            title={t('zettle_not_enabled_title')}
            description={t('zettle_not_enabled_description')}
          />
        )
      )}
      {mode === 'kustom' && <KustomSettlementImport initialFile={droppedFile} onInitialFileTaken={clearHandedFile} />}
      {mode === 'api' && <ApiOrderStoresPanel />}
      {mode === 'bank' && (
        <BankFileImportWizard onBack={backToChoices} initialFile={droppedFile} onInitialFileTaken={clearHandedFile} />
      )}
      {mode === 'skattekonto' && (
        <SkattekontoImportWizard onBack={backToChoices} initialFile={droppedFile} onInitialFileTaken={clearHandedFile} />
      )}
      {/* The CSV/Excel wizard opens on "Ingående balanser" by default, which is
          exactly the manual path the SIE preview offers on an IB imbalance. */}
      {mode === 'sie' && <SIEImportWizard key={searchParams.get('job') ?? 'new'} onBack={backToChoices}
        onOpenManualOpeningBalances={(file) => { setManualIbSieFile(file); setMode('csv_data') }}
        initialFile={resumeSieFile ?? droppedFile} onInitialFileTaken={clearHandedFile} />}
      {mode === 'underlag' && <UnderlagImportWizard onBack={backToChoices} />}
      {mode === 'csv_data' && <CSVDataImportWizard initialEntity={initialCsvEntity} onBack={backToChoices}
        initialFile={droppedFile} onInitialFileTaken={clearHandedFile}
        onResumeSieImport={manualIbSieFile
          ? () => { setResumeSieFile(manualIbSieFile); setManualIbSieFile(null); setMode('sie') }
          : undefined} />}
      {mode === 'migration' && (
        <MigrationWizard userId={userId} initialProvider={initialProvider ?? undefined} />
      )}
    </div>
  )
}
