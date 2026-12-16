import { after, NextResponse } from 'next/server'
import { detectEncoding, decodeBuffer, parseSIEFile } from '@/lib/import/sie-parser'
import { suggestSIEMappings } from '@/lib/import/sie-preview-mappings'
import { BAS_REFERENCE } from '@/lib/bookkeeping/bas-data'
import { withRouteContext } from '@/lib/api/with-route-context'
import { readFormOr400 } from '@/lib/api/read-form'
import { errorResponse, errorResponseFromCode } from '@/lib/errors/get-structured-error'
import { SIEJobMappingsSchema, SIEJobOptionsSchema } from '@/lib/api/schemas'
import { submitSIEJob, SIEJobValidationError } from '@/lib/import/sie-jobs'
import { sieJobValidationResponse } from '@/lib/import/sie-job-validation-response'
import { runSIEWorker } from '@/lib/import/sie-job-worker'
import { SIE_LIMITS } from '@/lib/import/sie-job-contract'
import { loadMappings } from '@/lib/import/sie-import'
import { readSIERequestFile } from '@/lib/import/sie-intake'
import { hasSIEFileExtension } from '@/lib/import/sie-file-extensions'
import { refusedByCompanyContext } from '@/lib/company/company-context-refusal'

export const maxDuration = 300

/** Submit an execution; no ledger work runs before the 202 response. */
export const POST = withRouteContext('sie_import.execute', async (request,ctx) => {
  const {supabase,companyId,user,log,requestId} = ctx
  try {
    const read = await readFormOr400(request,log,requestId)
    if (!read.ok) return read.response
    const form = read.form
    const file = await readSIERequestFile(form,supabase,companyId)
    if (!(file instanceof File)) return errorResponseFromCode('SIE_PARSE_NO_FILE',log,{requestId})
    if (!hasSIEFileExtension(file.name)) return errorResponseFromCode('SIE_PARSE_INVALID_TYPE',log,{requestId})
    if (file.size > SIE_LIMITS.fileBytes) return errorResponseFromCode('SIE_PARSE_FILE_TOO_LARGE',log,{requestId})
    if (!file.size) return errorResponseFromCode('SIE_PARSE_EMPTY',log,{requestId})
    const options = SIEJobOptionsSchema.parse(JSON.parse(String(form.get('options') ?? '{}')))
    const buffer = await file.arrayBuffer()
    const content = decodeBuffer(buffer,detectEncoding(buffer))
    let mappings
    if (form.get('mappings')) {
      const supplied: unknown = JSON.parse(String(form.get('mappings')))
      const checked = SIEJobMappingsSchema.safeParse(supplied)
      if (!checked.success) {
        return errorResponse(checked.error, log, { requestId, details: {
          issues: checked.error.issues.map(issue => ({
            field: issue.path.join('.'), message: issue.message, code: issue.code,
            ...(Array.isArray(supplied) && typeof issue.path[0] === 'number' &&
              typeof supplied[issue.path[0]]?.sourceAccount === 'string' &&
              /^\d{1,40}$/.test(supplied[issue.path[0]].sourceAccount)
              ? { sourceAccount: supplied[issue.path[0]].sourceAccount } : {}),
          })),
        } })
      }
      mappings = checked.data
    }
    else {
      const stored = await loadMappings(supabase,companyId!)
      // The upload's own decision (#3312): a stored 9xxx target for an account
      // with amounts would otherwise reach the job's class check and refuse.
      mappings = SIEJobMappingsSchema.parse(suggestSIEMappings(parseSIEFile(content),BAS_REFERENCE,stored).mappings)
    }
    const job = await submitSIEJob(supabase,companyId!,user.id,content,mappings,{...options,filename:file.name},file)
    after(async () => { await runSIEWorker({importId:job.id}) })
    return NextResponse.json({data:{importId:job.id,state:job.job_state,statusUrl:`/api/import/sie/${job.id}`}},
      {status:202,headers:{Location:`/api/import/sie/${job.id}`,'Retry-After':'2'}})
  } catch (error) {
    if (error instanceof SyntaxError) return errorResponseFromCode('VALIDATION_ERROR',log,{requestId})
    // The validator's own sentence and details (the voucher outside the
    // fiscal year, the accounts behind SIE_IMPORT_UNSUPPORTED_ACCOUNT_CLASS)
    // travel with the structured code so the client can name them instead of
    // the registry's generic sentence.
    if (error instanceof SIEJobValidationError) return sieJobValidationResponse(error,log,requestId)
    // The database refused the session's own write (42501), not the file:
    // the active company was switched in another tab after the door let the
    // upload in. The job is created last, so nothing started; the tab is told
    // as for any write from another company's tab, not that it lacks rights.
    if (refusedByCompanyContext(error)) return errorResponseFromCode('ACTIVE_COMPANY_CHANGED',log,{requestId})
    return errorResponse(error,log,{requestId})
  }
},{requireWrite:true})
