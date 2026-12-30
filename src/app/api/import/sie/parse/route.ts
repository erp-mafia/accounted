import { NextResponse } from 'next/server'
import {
  parseSIEFile,
  validateSIEFile,
  detectEncoding,
  decodeBuffer,
  calculateFileHash,
} from '@/lib/import/sie-parser'
import { getMappingStats } from '@/lib/import/account-mapper'
import { class9YearsOf, suggestSIEMappings } from '@/lib/import/sie-preview-mappings'
import { voucherMonthsOf } from '@/lib/import/sie-voucher-months'
import { planChartChanges } from '@/lib/import/chart-plan'
import { scanSieForCp1252Artifacts, formatSieArtifactWarning } from '@/lib/import/sie-artifact-scan'
import {
  generateImportPreview,
  checkDuplicateImport,
  checkDuplicatePeriodImport,
  precheckFiscalPeriod,
  loadMappings,
} from '@/lib/import/sie-import'
import { BAS_REFERENCE } from '@/lib/bookkeeping/bas-data'
import { fetchAllRows } from '@/lib/supabase/fetch-all'
import { withRouteContext } from '@/lib/api/with-route-context'
import { readFormOr400 } from '@/lib/api/read-form'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { SIEJobMappingsSchema } from '@/lib/api/schemas'
import { hasSIEFileExtension } from '@/lib/import/sie-file-extensions'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { readSIERequestFile } from '@/lib/import/sie-intake'
import { resolveSIEFiscalYear, SIEJobValidationError } from '@/lib/import/sie-jobs'
import { sieJobValidationResponse } from '@/lib/import/sie-job-validation-response'
import { checkSourceOrgNumber } from '@/lib/company/org-number'
import { diagnoseOpeningBalanceContinuity } from '@/lib/import/sie-continuity'
import { isVoucherOnlySIE } from '@/lib/import/sie-voucher-only'
import type { AccountMapping } from '@/lib/import/types'

/**
 * POST /api/import/sie/parse
 * Parse an uploaded SIE file and return preview data.
 */
export const POST = withRouteContext(
  'sie_import.parse',
  async (request, ctx) => {
    const { supabase, companyId, log, requestId } = ctx

    const read = await readFormOr400(request, log, requestId)
    if (!read.ok) return read.response
    const formData = read.form
    const file = await readSIERequestFile(formData,supabase,companyId)

    if (!file) {
      return errorResponseFromCode('SIE_PARSE_NO_FILE', log, { requestId })
    }

    if (!hasSIEFileExtension(file.name)) {
      return errorResponseFromCode('SIE_PARSE_INVALID_TYPE', log, {
        requestId,
        details: { filename: file.name },
      })
    }

    const MAX_FILE_SIZE = 50 * 1024 * 1024
    if (file.size > MAX_FILE_SIZE) {
      return errorResponseFromCode('SIE_PARSE_FILE_TOO_LARGE', log, {
        requestId,
        details: { sizeMb: +(file.size / 1024 / 1024).toFixed(1) },
      })
    }

    if (file.size === 0) {
      return errorResponseFromCode('SIE_PARSE_EMPTY', log, { requestId })
    }

    // A later file of a several-file import is read again with the mappings
    // its review submits (sie-batch.ts), so the opening balance is measured
    // as the import will book it. Only the continuity uses them: the preview
    // and the mappings answered stay the file's own suggestion.
    let reviewedMappings: AccountMapping[] | null = null
    const suppliedMappings = formData.get('mappings')
    if (suppliedMappings) {
      let supplied: unknown = null
      try { supplied = JSON.parse(String(suppliedMappings)) } catch { /* answered below as invalid */ }
      const checked = SIEJobMappingsSchema.safeParse(supplied)
      if (!checked.success) return errorResponse(checked.error, log, { requestId })
      reviewedMappings = checked.data
    }

    const opLog = log.child({ filename: file.name, sizeBytes: file.size })

    try {
      const arrayBuffer = await file.arrayBuffer()
      const encoding = detectEncoding(arrayBuffer)
      const content = decodeBuffer(arrayBuffer, encoding)

      const duplicate = await checkDuplicateImport(supabase, companyId!, content)
      const parsed = parseSIEFile(content)
      await resolveSIEFiscalYear(supabase,companyId,parsed)

      // Mojibake tripwire (warn, never block): CP437 bytes decoded as
      // windows-1252 somewhere upstream leave C1 specials mid-word in account
      // names and voucher texts. Surface it as a parse-issue warning, the
      // preview's existing warnings card, so the user can abort before import.
      const artifactScan = scanSieForCp1252Artifacts(parsed)
      if (artifactScan.flagged) {
        const contentLines = content.split(/\r?\n/)
        const firstSample = artifactScan.samples[0]
        const sampleLine = firstSample
          ? contentLines.findIndex((l) => l.includes(firstSample))
          : -1
        parsed.issues.push({
          severity: 'warning',
          line: sampleLine >= 0 ? sampleLine + 1 : 1,
          message: formatSieArtifactWarning(artifactScan),
        })
        opLog.warn('sie parse: CP1252 mojibake artifacts in decoded content', {
          encoding,
          artifactCount: artifactScan.artifactCount,
          samples: artifactScan.samples,
        })
      }

      const periodDuplicate = parsed.stats.fiscalYearStart && parsed.stats.fiscalYearEnd
        ? await checkDuplicatePeriodImport(supabase,companyId!,parsed.stats.fiscalYearStart,parsed.stats.fiscalYearEnd)
        : null

      const validation = validateSIEFile(parsed)

      if (!validation.valid) {
        // The answer carries the errors; the log line of the code does not,
        // so a refused file could not be sorted by cause afterwards.
        opLog.warn('sie parse: the file failed validation', {
          errorCount: validation.errors.length,
          errors: validation.errors.slice(0, 5),
        })
        return errorResponseFromCode('SIE_PARSE_VALIDATION_FAILED', opLog, {
          requestId,
          details: { errors: validation.errors, warnings: validation.warnings },
        })
      }

      const storedMappings = await loadMappings(supabase, companyId!)

      const { mappings, archivedOnlyAccounts, excludedSystemAccounts, unusedAccounts, unusedOwnAccounts } = suggestSIEMappings(
        parsed,
        BAS_REFERENCE,
        storedMappings,
      )

      const preview = generateImportPreview(parsed, mappings)
      preview.excludedSystemAccounts = excludedSystemAccounts
      preview.archivedOnlyAccounts = archivedOnlyAccounts
      preview.unusedAccounts = unusedAccounts
      preview.unusedOwnAccounts = unusedOwnAccounts
      preview.class9Years = class9YearsOf(parsed)
      preview.voucherMonths = voucherMonthsOf(parsed) ?? undefined
      preview.accountCount = parsed.accounts.length - excludedSystemAccounts.length

      // The mapping stats above score the file against the BAS reference. A
      // consultant with a 41-account seeded company reads "150 mappade" as
      // "your chart replaces mine", so also say what happens to THIS company's
      // chart: how many of the file's accounts are new here, how many exist.
      const chartRows = await fetchAllRows<{ account_number: string }>(({ from, to }) =>
        supabase
          .from('chart_of_accounts')
          .select('account_number')
          .eq('company_id', companyId)
          .order('account_number')
          .range(from, to),
      )
      const chartNumbers = new Set(chartRows.map((r) => r.account_number))
      preview.chart = planChartChanges(mappings, chartNumbers)
      // The same plan with the "only the accounts the file uses" switch on
      // (#63), so the wizard can show either without parsing again.
      if (unusedAccounts.length > 0) {
        const unused = new Set(unusedAccounts.map((account) => account.number))
        preview.chartUsedOnly = planChartChanges(
          mappings.filter((mapping) => !unused.has(mapping.sourceAccount)),
          chartNumbers,
        )
      }

      // Another organisation's file: the review step asks for the
      // confirmation the submit gate (submitSIEJob) requires.
      const orgCheck = await checkSourceOrgNumber(supabase, companyId!, parsed.header.orgNumber)
      preview.orgNumberMismatch = orgCheck.mismatch
      preview.companyOrgNumber = orgCheck.companyOrgNumber

      // Same containment/overlap verdict the import runs (ensureFiscalPeriod),
      // so a fiscal-year conflict shows here instead of after the mapping step.
      if (parsed.stats.fiscalYearStart && parsed.stats.fiscalYearEnd) {
        preview.fiscalYear = await precheckFiscalPeriod(
          supabase,
          companyId!,
          parsed.stats.fiscalYearStart,
          parsed.stats.fiscalYearEnd,
        )
      }

      // What the year will open on in the books against the file's #IB
      // (crm#1099): a continuation import carries the prior year forward and
      // never books the file's IB, so the user sees the difference here. A
      // replacement of the year's earlier import does not count that import.
      // Through the review's mappings when the request brings them.
      const continuity = await diagnoseOpeningBalanceContinuity(supabase, companyId!, parsed, reviewedMappings ?? mappings, {
        replacesImportId: periodDuplicate?.id ?? null,
      })
      if (continuity) preview.openingBalanceContinuity = continuity

      const fileHash = await calculateFileHash(content)

      return NextResponse.json({
        success: true,
        existingImport: duplicate ?? periodDuplicate,
        // A verifikat-only file over an imported year can only be appended:
        // replacing the year with it would drop every verifikat it does not
        // carry (crm#1049). The wizard offers only "Lägg till verifikationerna".
        appendOnly: Boolean(periodDuplicate) && isVoucherOnlySIE(parsed),
        encoding,
        fileHash,
        parsed: {
          header: parsed.header,
          accounts: parsed.accounts,
          stats: parsed.stats,
          issues: parsed.issues,
        },
        mappings,
        mappingStats: getMappingStats(mappings),
        preview,
        validation: {
          valid: validation.valid,
          errors: validation.errors,
          warnings: validation.warnings,
        },
      })
    } catch (err) {
      // The file is readable and the import's own rule refused it (a file
      // without #RAR no company year contains): its sentence says what to do.
      // As SIE_PARSE_FAILED it read "the file may be damaged" instead, as on
      // execute and append-plan.
      if (err instanceof SIEJobValidationError) return sieJobValidationResponse(err, opLog, requestId)
      opLog.error('sie parse failed', err as Error)
      return errorResponseFromCode('SIE_PARSE_FAILED', opLog, {
        requestId,
        details: { reason: err instanceof Error ? getUserErrorMessage(err) : 'unknown' },
      })
    }
  },
)
