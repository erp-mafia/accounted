import { createHash } from 'node:crypto'
import type { ExtensionContext } from '@/lib/extensions/types'
import { withSIEPeriodRead } from '@/lib/import/sie-period-read'
import { generateINK2Declaration } from '@/lib/reports/ink2/ink2-engine'
import { generateInk3Underlag } from '@/lib/reports/ink3/ink3-engine'
import { buildIncomeTaxPackage, buildInk2Xbrl, buildInk3Xbrl, taxonomyFor } from '@/lib/reports/income-tax-xbrl'
import { uploadDocument } from '@/lib/core/documents/document-service'
import { createLogger } from '@/lib/logger'
import { incomeTaxApiEnvironment } from '@/lib/skatteverket/income-tax-api'
import { skvUnavailableAnswer, skvUnreachable } from './api-client'
import { uploadIncomeTaxUnderlag, type IncomeTaxFilframstallare } from './income-tax-client'
import { ink2UnderlagCheck, ink3UnderlagCheck, type IncomeTaxUnderlagCheck } from './income-tax-send-check'
import { MAY_BE_SAVED, recordIncomeTaxSubmission, type IncomeTaxUploadResult } from './income-tax-submissions'

const log = createLogger('skatteverket-income-tax-upload')

/** The year an upload is for, as readIncomeTaxYear (index.ts) answers it. */
export interface IncomeTaxYear {
  fiscalPeriodId: string
  /** The räkenskapsår's last day, YYYY-MM-DD. */
  raTom: string
  form: 'INK2' | 'INK3'
  /** The company's 16NNNNNNNNNN identity. */
  idPers: string
}

/**
 * The sentence for an upload Skatteverket gave no answer to: the registry's
 * (skvUnavailableAnswer), and that whether the underlag was saved is unknown,
 * as the terms ask the product to say (Allmänna villkor avsnitt 8 a.c, a.d).
 */
export function incomeTaxUploadUnansweredSv(): string {
  return `${skvUnavailableAnswer().messageSv} Det är oklart om underlaget hann sparas hos Skatteverket; ett nytt underlag ersätter det förra.`
}

/** The year's return as it would be sent. */
export interface IncomeTaxUnderlag {
  xbrl: string
  companyName: string
  /** What the send step answers to before it is sent (income-tax-send-check.ts). */
  check: IncomeTaxUnderlagCheck
}

/**
 * The year's INK2 or INK3 as the XBRL instance Skatteverket takes, read from
 * the books inside the SIE import's read lease: no underlag is built from books
 * an unfinished import holds (SIE_IMPORT_UNFINISHED, as the SRU download and
 * the momsdeklaration refuse). The INK2 comes from the INK2 engine, the INK3
 * from the INK3 underlag with the förening's own statements. Refusals of the
 * figures are track H1's (IncomeTaxXbrlRefusedError,
 * IncomeTaxXbrlPeriodNotSupportedError) and propagate to the route.
 */
export async function buildIncomeTaxUnderlag(
  ctx: Pick<ExtensionContext, 'supabase' | 'companyId'>,
  year: IncomeTaxYear,
): Promise<IncomeTaxUnderlag> {
  return withSIEPeriodRead(ctx.supabase, ctx.companyId, 'report_export', async () => {
    if (year.form === 'INK3') {
      const underlag = await generateInk3Underlag(ctx.supabase, ctx.companyId, year.fiscalPeriodId)
      return { xbrl: buildInk3Xbrl(underlag), companyName: underlag.companyInfo.companyName, check: ink3UnderlagCheck(underlag) }
    }
    const declaration = await generateINK2Declaration(ctx.supabase, ctx.companyId, year.fiscalPeriodId)
    return { xbrl: buildInk2Xbrl(declaration), companyName: declaration.companyInfo.companyName, check: ink2UnderlagCheck(declaration) }
  })
}

/** sha256 of the instance: what tells a later page view the books have moved on. */
export function xbrlSha256(xbrl: string): string {
  return createHash('sha256').update(xbrl, 'utf8').digest('hex')
}

/**
 * Put the year's return in the company's eget utrymme at Skatteverket, on the
 * caller's own BankID token (a write is never made on someone else's), keep
 * the package as a document when it may have reached Skatteverket, and record
 * the attempt. Skatteverket's no-answer becomes the 'unknown' outcome: a
 * re-send is safe, since "det alltid är det senaste deklarationsunderlaget som
 * visas" (Tjänstebeskrivning Inkomstdeklaration 2-4 v1.04, 2.3).
 */
export async function uploadIncomeTaxReturn(
  ctx: Pick<ExtensionContext, 'supabase' | 'companyId' | 'userId'>,
  year: IncomeTaxYear,
  underlag: { xbrl: string },
  filframstallare: Omit<IncomeTaxFilframstallare, 'orgnr'>,
): Promise<IncomeTaxUploadResult> {
  const pkg = await buildIncomeTaxPackage({ form: year.form, xbrl: underlag.xbrl })

  let result: IncomeTaxUploadResult
  try {
    result = await uploadIncomeTaxUnderlag(
      { mode: 'user', supabase: ctx.supabase, userId: ctx.userId, companyId: ctx.companyId },
      {
        idPers: year.idPers,
        raTom: year.raTom,
        filframstallare: { ...filframstallare, orgnr: year.idPers },
        deklarationspaket: pkg.base64,
      },
      { companyId: ctx.companyId, userId: ctx.userId },
    )
  } catch (err) {
    if (!skvUnreachable(err)) throw err
    result = { kind: 'unknown', messageSv: incomeTaxUploadUnansweredSv() }
  }

  // Archived only when the package may be at Skatteverket: saved, or an
  // answer that leaves it open. A refusal kept nothing there.
  const documentId = MAY_BE_SAVED.includes(result.kind) ? await archivePackage(ctx, year, pkg.base64) : null

  await recordIncomeTaxSubmission(ctx.supabase, {
    companyId: ctx.companyId,
    fiscalPeriodId: year.fiscalPeriodId,
    form: year.form,
    raTom: year.raTom,
    taxonomyVersion: taxonomyFor(year.form, year.raTom)?.taxonomyVersion ?? 'unknown',
    environment: incomeTaxApiEnvironment(),
    result,
    xbrlSha256: xbrlSha256(underlag.xbrl),
    documentId,
    userId: ctx.userId,
  })
  return result
}

/**
 * The exact package sent, kept as the company's own copy (a document of its
 * own, not underlag for a verifikat, and never sent for AI extraction). A
 * failure is logged and the upload stands: the package is in eget utrymme
 * either way, and the attempt is recorded without it.
 */
async function archivePackage(
  ctx: Pick<ExtensionContext, 'supabase' | 'companyId' | 'userId'>,
  year: IncomeTaxYear,
  base64: string,
): Promise<string | null> {
  const bytes = Buffer.from(base64, 'base64')
  try {
    const doc = await uploadDocument(
      ctx.supabase,
      ctx.userId,
      ctx.companyId,
      {
        name: `${year.form}_${year.raTom}_till_Skatteverket.zip`,
        buffer: bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer,
        type: 'application/zip',
      },
      { upload_source: 'system', extractionOwner: 'none' },
    )
    return doc.id
  } catch (err) {
    log.error('income tax package not archived', {
      companyId: ctx.companyId,
      error: err instanceof Error ? err.message : String(err),
    })
    return null
  }
}
