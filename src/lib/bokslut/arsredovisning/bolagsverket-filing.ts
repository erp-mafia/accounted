/**
 * Filing a signed årsredovisning with Bolagsverket through the MCP door: an
 * agent stages it (gnubok_file_arsredovisning) and a person approves it in
 * Accounted. The filing itself is the dashboard's: the bolagsverket
 * extension's services run the POST /submissions route's own gate and
 * submitArsredovisning, with every check it makes (core never imports the
 * extension; it finds the services through the registry, the seam
 * lib/skatteverket/extension-actions.ts uses). When the extension is not
 * loaded every call answers EXTENSION_DISABLED.
 *
 * Who files: the person who approves, and only the styrelseledamot or VD the
 * locked version names to sign the fastställelseintyg. Their personnummer is
 * the one their own BankID login gave Accounted (lib/auth/bankid-signer.ts).
 * A number typed elsewhere, such as the one a bank accepted at a payment
 * signing, proves nothing about who typed it and is never used here. It is
 * never typed into a proposal or stored on one. It must be the personnummer
 * that signed this version for them with BankID in Accounted, so a filing
 * never lands in someone else's Eget utrymme. Bolagsverket then mails them,
 * and they sign the fastställelseintyg at Bolagsverket with BankID: no door
 * does that.
 *
 * The staging pins the Bolagsverket environment it showed (prod or a test
 * environment): an approval that would file anywhere else is refused, so a
 * proposal staged as a test filing never becomes a real one.
 *
 * Two answers only the approver can give come back as refusals that keep the
 * proposal pending for them (returnToPending): accepting Bolagsverket's
 * avtalstext, and filing past the warnings of Bolagsverket's kontroll. The
 * approvals page asks and sends the approval again with the answer in
 * acknowledged_warnings.
 *
 * External-call rule: the staging dry run never reaches Bolagsverket.
 */
import type { SupabaseClient } from '@supabase/supabase-js'
import { hashPersonalNumber } from '@/lib/auth/bankid'
import { signerPersonalNumberFromBankIdLogin } from '@/lib/auth/bankid-signer'
import { getCanonicalAppOrigin } from '@/lib/domains/trusted-app-origin'
import { extensionRegistry } from '@/lib/extensions/registry'
import { certificateRole } from '@/lib/bokslut/ixbrl/certificate-role'
import type { OperationContext, OperationOutcome } from '@/lib/operations/types'
import { splitPersonName } from '@/lib/invariants/person-name'
import { maskPersonnummerDeep } from '@/lib/pending-operations/skatteverket-commit'
import { createServiceClient } from '@/lib/supabase/server'
import {
  AVTAL_ACCEPTED_PREFIX,
  KONTROLL_WARNINGS_CONFIRMED,
  type ArsredovisningFilingFailure,
  type BolagsverketFilingServices,
  type FilingKontrollUtfall,
} from './bolagsverket-filing-types'
import { preflightRefusalCode, type PreflightIssue } from '@/lib/bokslut/ixbrl/validate/rules'
import { kontrolleraStopsFiling } from './bolagsverket-submissions'
import { listAnnualReportVersions } from './version-service'
import { isAuditorRole } from './workflow-schemas'

export interface FileArsredovisningInput {
  fiscal_period_id: string
  annual_report_version_id: string
  signer_email?: string
  receipt_emails?: string[]
  auditor_emails?: string[]
  /** The Bolagsverket environment the filing is for, pinned at staging. */
  environment?: string
}

export interface FileArsredovisningResult {
  submission_id: string
  status: 'uploaded' | 'unknown'
  environment: string
  version_number: number
  certificate_signer: { name: string; role: string }
  signer_email: string
  next: string
}

type Failure = Extract<OperationOutcome<never>, { ok: false }>

// EXTENSION_DISABLED's registry copy names no feature: this door says which.
const DISABLED: Failure = {
  ok: false,
  code: 'EXTENSION_DISABLED',
  messageSv: 'Kopplingen till Bolagsverket är inte aktiverad i den här installationen.',
  messageEn: 'The Bolagsverket integration is not enabled on this installation.',
  details: { extension: 'bolagsverket' },
}

async function filingServices(): Promise<BolagsverketFilingServices | null> {
  const wired = (await extensionRegistry.get('bolagsverket'))?.services as Partial<BolagsverketFilingServices> | undefined
  if (!wired?.previewArsredovisningFiling || !wired.fileArsredovisning) return null
  return wired as BolagsverketFilingServices
}

/** The extension's answer as this door's failure; Bolagsverket's free text never carries a personnummer out. */
function toFailure(result: ArsredovisningFilingFailure): Failure {
  return {
    ok: false,
    code: result.code,
    messageSv: result.error,
    ...(result.details ? { details: maskPersonnummerDeep(result.details) } : {}),
  }
}

function pageUrl(fiscalPeriodId: string): string {
  const url = new URL('/bookkeeping/year-end/arsredovisning', getCanonicalAppOrigin())
  url.searchParams.set('period', fiscalPeriodId)
  return url.toString()
}

const normalizeName = (value: string) => value.trim().replace(/\s+/g, ' ').toLocaleLowerCase('sv')

/** A slot's name given name first, as the certificate signer's is written: the roster may hold the company register's order. */
function slotName(signerName: string): string {
  const { first, last } = splitPersonName(signerName)
  return `${first} ${last}`
}

interface CertificateSigner {
  first_name: string
  last_name: string
  role: string
  name: string
  version_number: number
  /** Where Bolagsverket mails the signer unless the proposal names another address: where their BankID signing link went. */
  email: string | null
  /** sha256 of the personnummer that signed the version for them with BankID in Accounted. */
  personnummer_hash: string
}

/**
 * The styrelseledamot or VD the version names to sign the fastställelseintyg,
 * and the BankID signature they gave this version in Accounted. Without that
 * signature nothing here can tell whose personnummer goes to Bolagsverket:
 * the filing is then made on the årsredovisning page, where it is typed.
 */
async function certificateSigner(
  ctx: Pick<OperationContext, 'supabase' | 'companyId'>,
  input: FileArsredovisningInput,
): Promise<{ ok: true; signer: CertificateSigner } | Failure> {
  const versions = await listAnnualReportVersions(ctx.supabase, ctx.companyId, input.fiscal_period_id)
  const version = versions.find((candidate) => candidate.id === input.annual_report_version_id)
  const named = version?.certificate_signer
  if (!version || !named) {
    return {
      ok: false,
      code: 'ARSREDOVISNING_FILING_NO_CERTIFICATE_SIGNER',
      details: { annual_report_version_id: input.annual_report_version_id },
    }
  }
  const name = `${named.first_name} ${named.last_name}`.trim()
  const unverified: Failure = {
    ok: false,
    code: 'ARSREDOVISNING_FILING_SIGNER_UNVERIFIED',
    messageSv: `${name} undertecknar fastställelseintyget men har inte skrivit under version ${version.version_number} med BankID i Accounted, så Accounted vet inte vems personnummer som ska till Bolagsverket. Lämna in från årsredovisningssidan, där personnumret anges.`,
    messageEn: `${name} signs the fastställelseintyg but has not signed version ${version.version_number} with BankID in Accounted, so Accounted cannot tell whose personnummer goes to Bolagsverket. File from the årsredovisning page, where the personnummer is entered.`,
    details: { certificate_signer: name, app_url: pageUrl(input.fiscal_period_id) },
  }

  const { data: slotRows, error: slotError } = await ctx.supabase
    .from('arsredovisning_signature_requests')
    .select('id, role, signer_name, status, signing_method')
    .eq('company_id', ctx.companyId)
    .eq('fiscal_period_id', input.fiscal_period_id)
    .eq('annual_report_version_id', version.id)
  if (slotError) throw new Error(`Failed to load the annual report signers: ${slotError.message}`)
  const signedByName = (
    (slotRows ?? []) as Array<{ id: string; role: string; signer_name: string; status: string; signing_method: string | null }>
  ).filter(
    (slot) =>
      !isAuditorRole(slot.role) &&
      slot.status === 'signed' &&
      slot.signing_method === 'bankid' &&
      normalizeName(slotName(slot.signer_name)) === normalizeName(name),
  )
  // One person may hold two slots, styrelseledamot and VD
  // (lib/signing/requests.ts), each signed with their own BankID: the slots in
  // the role the version names, else every slot of theirs.
  const inRole = signedByName.filter((slot) => certificateRole(slot.role) === certificateRole(named.role))
  const slots = inRole.length > 0 ? inRole : signedByName
  if (slots.length === 0) return unverified

  // The BankID evidence is service-role only (signing_signer_private): read
  // with the service client, filtered by the company.
  const service = createServiceClient()
  const { data: signerRows, error: signerError } = await service
    .from('signing_request_signers')
    .select('id, email, signed_at')
    .eq('company_id', ctx.companyId)
    .in('annual_report_signature_id', slots.map((slot) => slot.id))
    .eq('status', 'signed')
    .order('signed_at', { ascending: false })
  if (signerError) throw new Error(`Failed to load the BankID signer: ${signerError.message}`)
  const signers = (signerRows ?? []) as Array<{ id: string; email: string | null }>
  if (signers.length === 0) return unverified
  const { data: evidenceRows, error: evidenceError } = await service
    .from('signing_signer_private')
    .select('signer_id, bankid_personnummer_hash')
    .eq('company_id', ctx.companyId)
    .in('signer_id', signers.map((row) => row.id))
  if (evidenceError) throw new Error(`Failed to load the BankID signature: ${evidenceError.message}`)
  const hashBySigner = new Map(
    ((evidenceRows ?? []) as Array<{ signer_id: string; bankid_personnummer_hash: string | null }>).map((row) => [
      row.signer_id,
      row.bankid_personnummer_hash,
    ]),
  )
  // Every BankID signature behind the name must be one person's: two people
  // of one name in one role say nothing about whose personnummer to send.
  const hashes = new Set(signers.map((row) => hashBySigner.get(row.id) ?? null))
  const [hash] = [...hashes]
  if (hashes.size !== 1 || !hash) return unverified
  const signerRow = signers[0]

  return {
    ok: true,
    signer: {
      first_name: named.first_name,
      last_name: named.last_name,
      role: named.role,
      name,
      version_number: version.version_number,
      email: signerRow.email,
      personnummer_hash: hash,
    },
  }
}

/** The approval's answers to the two questions only the approver can answer. */
function approverAnswers(ctx: Pick<OperationContext, 'pendingOperationId' | 'acknowledgedWarnings'>) {
  // Only the commit of a staged proposal carries a person's answers.
  const acknowledged = ctx.pendingOperationId !== undefined ? (ctx.acknowledgedWarnings ?? []) : []
  const avtal = acknowledged.find((code) => code.startsWith(AVTAL_ACCEPTED_PREFIX))
  return {
    acceptedAvtalstextAndrad: avtal ? avtal.slice(AVTAL_ACCEPTED_PREFIX.length) : undefined,
    filePastWarnings: acknowledged.includes(KONTROLL_WARNINGS_CONFIRMED),
  }
}

const slimUtfall = (utfall: FilingKontrollUtfall[]) => utfall.map(({ kod, text, typ }) => ({ kod, text, typ }))

async function submissionEnvironment(supabase: SupabaseClient, companyId: string, submissionId: string): Promise<string | null> {
  // read-error-ignored: read after the filing is made, only to label the answer, which falls back to the preview's environment; a failure here must not read as a failed filing and invite a second one
  const { data } = await supabase
    .from('arsredovisning_submissions')
    .select('environment')
    .eq('company_id', companyId)
    .eq('id', submissionId)
    .maybeSingle()
  return (data as { environment?: string } | null)?.environment ?? null
}

/**
 * Stage (dry run) or make (approval) the filing of a signed årsredovisning
 * version with Bolagsverket.
 */
export async function fileArsredovisningWithBolagsverket(
  ctx: OperationContext,
  input: FileArsredovisningInput,
  { dryRun }: { dryRun: boolean },
): Promise<OperationOutcome<FileArsredovisningResult>> {
  const services = await filingServices()
  if (!services) return DISABLED
  try {
    // The filing's own local checks first, so a version that cannot be filed
    // is refused for that reason before anything else is read.
    const preview = await services.previewArsredovisningFiling(ctx.supabase, ctx.userId, ctx.companyId, {
      fiscal_period_id: input.fiscal_period_id,
      annual_report_version_id: input.annual_report_version_id,
    })
    if (!preview.ok) return toFailure(preview)
    // The environment the proposal was staged for: a test filing never
    // becomes a real one, nor the other way round. Terminal: stage anew.
    if (input.environment !== undefined && input.environment !== preview.data.environment) {
      return {
        ok: false,
        code: 'ARSREDOVISNING_FILING_ENVIRONMENT_CHANGED',
        details: { staged_for: input.environment, files_to: preview.data.environment },
      }
    }

    const found = await certificateSigner(ctx, input)
    if (!found.ok) return found
    const { signer } = found
    const signerEmail = input.signer_email ?? signer.email
    if (!signerEmail) {
      return {
        ok: false,
        code: 'VALIDATION_ERROR',
        messageSv: `Ange signer_email: adressen dit Bolagsverket mejlar ${signer.name} om fastställelseintyget.`,
        messageEn: `Give signer_email: the address Bolagsverket mails ${signer.name} about the fastställelseintyg.`,
      }
    }

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        preview: {
          fiscal_period_id: input.fiscal_period_id,
          annual_report_version_id: input.annual_report_version_id,
          version_number: signer.version_number,
          environment: preview.data.environment,
          certificate_signer: { name: signer.name, role: signer.role },
          signer_email: signerEmail,
          ...(input.receipt_emails?.length ? { receipt_emails: input.receipt_emails } : {}),
          ...(input.auditor_emails?.length ? { auditor_emails: input.auditor_emails } : {}),
          approver: `${signer.name} godkänner själv, inloggad i Accounted.`,
        },
      }
    }

    // The approver files as themselves, with the personnummer their own
    // BankID login gave Accounted, and only as the person the version names.
    const personnummer = await signerPersonalNumberFromBankIdLogin(ctx.userId)
    if (!personnummer) {
      return { ok: false, code: 'ARSREDOVISNING_FILING_PERSONNUMMER_MISSING', returnToPending: true }
    }
    if (hashPersonalNumber(personnummer) !== signer.personnummer_hash) {
      return {
        ok: false,
        code: 'ARSREDOVISNING_FILING_NOT_CERTIFICATE_SIGNER',
        returnToPending: true,
        messageSv: `${signer.name} undertecknar fastställelseintyget och godkänner själv inlämningen, inloggad i Accounted.`,
        messageEn: `${signer.name} signs the fastställelseintyg and approves the filing themselves, signed in to Accounted.`,
        details: { certificate_signer: signer.name },
      }
    }

    const answers = approverAnswers(ctx)
    const filed = await services.fileArsredovisning(ctx.supabase, ctx.userId, ctx.companyId, {
      fiscal_period_id: input.fiscal_period_id,
      annual_report_version_id: input.annual_report_version_id,
      avsandare_pnr: personnummer,
      undertecknare: {
        pnr: personnummer,
        fornamn: signer.first_name,
        efternamn: signer.last_name,
        roll: certificateRole(signer.role),
        epost: signerEmail,
      },
      ...(input.receipt_emails?.length ? { kvittens_epost: input.receipt_emails } : {}),
      ...(input.auditor_emails?.length ? { notifiering_epost: input.auditor_emails } : {}),
      ...(answers.acceptedAvtalstextAndrad ? { accepted_avtalstext_andrad: answers.acceptedAvtalstextAndrad } : {}),
      ...(answers.filePastWarnings ? { ignore_warnings: true } : {}),
    })
    if (!filed.ok) return toFailure(filed)

    const result = filed.data
    switch (result.outcome) {
      case 'avtal_required':
        // Bolagsverket's terms for filing through Accounted, accepted once
        // per person and version of the text: only the approver can.
        return {
          ok: false,
          code: 'BOLAGSVERKET_AVTAL_REQUIRED',
          returnToPending: true,
          details: { avtalstext: result.avtalstext, avtalstext_andrad: result.avtalstextAndrad },
        }
      case 'preflight_failed':
        // The preview refuses these before Bolagsverket is called; this is a
        // stämma changed between the preview and the token. Worded by cause:
        // the årsstämma's record, or the document.
        return {
          ok: false,
          code: preflightRefusalCode(result.issues as PreflightIssue[]),
          details: { issues: maskPersonnummerDeep(result.issues) },
        }
      case 'kontrollera_stopped': {
        const utfall = maskPersonnummerDeep(slimUtfall(result.utfall))
        if (kontrolleraStopsFiling(result.utfall)) {
          return { ok: false, code: 'BOLAGSVERKET_KONTROLLERA_STOPPED', details: { submission_id: result.submissionId, utfall } }
        }
        // Warnings only: the approver reads them and may file anyway.
        return {
          ok: false,
          code: KONTROLL_WARNINGS_CONFIRMED,
          returnToPending: true,
          details: { submission_id: result.submissionId, utfall },
        }
      }
      case 'uploaded':
      case 'state_unknown': {
        const environment = (await submissionEnvironment(ctx.supabase, ctx.companyId, result.submissionId)) ?? preview.data.environment
        const uploaded = result.outcome === 'uploaded'
        return {
          ok: true,
          created: true,
          data: {
            submission_id: result.submissionId,
            status: uploaded ? 'uploaded' : 'unknown',
            environment,
            version_number: signer.version_number,
            certificate_signer: { name: signer.name, role: signer.role },
            signer_email: signerEmail,
            next: uploaded
              ? `The årsredovisning is in ${signer.name}'s Eget utrymme at Bolagsverket, which mails ${signerEmail}. ${signer.name} signs the fastställelseintyg there with BankID; only then has Bolagsverket received it. Follow with gnubok_get_arsredovisning_status.`
              : 'Whether Bolagsverket received the upload is unknown. Never file again before it is resolved: follow with gnubok_get_arsredovisning_status and ask the person to check their Eget utrymme at Bolagsverket.',
          },
        }
      }
    }
  } catch (error) {
    return { ok: false, code: 'UNKNOWN_ERROR', error }
  }
}
