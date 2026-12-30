import { NextResponse } from 'next/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { readFormOr400 } from '@/lib/api/read-form'
import { createNewVersion, validateDocumentFile } from '@/lib/core/documents/document-service'
import { uploadedFileType } from '@/lib/documents/uploaded-file-type'
import { readUploadedFile } from '@/lib/core/documents/staged-upload'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { getErrorEntry } from '@/lib/errors/structured-errors'
import { errorResponse, isPeriodLockRefusal } from '@/lib/errors/get-structured-error'

/**
 * POST /api/documents/:id/versions
 * Create a new version of an existing document (atomic via RPC)
 *
 * Accepts multipart/form-data with:
 * - file: The new version file, or upload_id + file_name + mime_type for one
 *   sent straight to Storage first (staged-upload.ts)
 */
export const POST = withRouteContext<{ params: Promise<{ id: string }> }>(
  'document.versions.create',
  async (request, { supabase, user, companyId, log, requestId }, { params }) => {
    const { id } = await params

    try {
      const read = await readFormOr400(request, log, requestId)
      if (!read.ok) return read.response
      const formData = read.form
      const uploaded = await readUploadedFile(formData, companyId, user.id)
      if (!uploaded.ok) {
        return uploaded.code === 'DOC_UPLOAD_NO_FILE'
          ? NextResponse.json({ error: 'No file provided' }, { status: 400 })
          : NextResponse.json({ error: getErrorEntry(uploaded.code)?.message_sv }, { status: 404 })
      }
      const file = uploaded.file

      const type = await uploadedFileType(file)
      const validationError = validateDocumentFile({ size: file.size, type })
      if (validationError) {
        return NextResponse.json({ error: validationError }, { status: 400 })
      }

      const buffer = await file.arrayBuffer()

      const newVersion = await createNewVersion(supabase, user.id, id, {
        name: file.name,
        buffer,
        type,
      })

      return NextResponse.json({ data: newVersion })
    } catch (error) {
      // A new version of an underlag on a verifikat in a locked or closed year
      // is a new document row there, which enforce_period_lock_documents
      // refuses: the 400 every document door gives it, not a 500.
      if (isPeriodLockRefusal(error)) return errorResponse(error, log, { requestId })
      // A file whose bytes are not the type it claims (createNewVersion's
      // content check) is the person's own file, which a retry cannot fix:
      // 400 DOC_UPLOAD_INVALID_CONTENT in the registry's words, logged as a
      // warning. The service's own sentence can speak of file_content_base64,
      // so it reaches the log only.
      if ((error as { code?: unknown } | null)?.code === 'DOC_UPLOAD_INVALID_CONTENT') {
        return errorResponse(error, log, { requestId })
      }
      console.error('[documents/versions/POST] Version creation failed:', error)
      return NextResponse.json(
        { error: error instanceof Error ? getUserErrorMessage(error) : 'Version creation failed' },
        { status: 500 }
      )
    }
  },
  { requireWrite: true, uuidParams: { id: 'DOC_NOT_FOUND' } }
)

/**
 * GET /api/documents/:id/versions
 * List all versions in the document chain
 */
export const GET = withRouteContext<{ params: Promise<{ id: string }> }>(
  'document.versions.list',
  async (_request, { supabase, companyId }, { params }) => {
    const { id } = await params

    // First, check if the document belongs to the company
    const { data: doc, error: docError } = await supabase
      .from('document_attachments')
      .select('id, original_id')
      .eq('id', id)
      .eq('company_id', companyId)
      .single()

    if (docError || !doc) {
      return NextResponse.json({ error: 'Document not found' }, { status: 404 })
    }

    // The root document is either the original_id or the document itself
    const rootId = doc.original_id || doc.id

    // Fetch all versions in the chain
    const { data: versions, error: versionsError } = await supabase
      .from('document_attachments')
      .select('*')
      .eq('company_id', companyId)
      .or(`id.eq.${rootId},original_id.eq.${rootId}`)
      .order('version', { ascending: true })

    if (versionsError) {
      return NextResponse.json({ error: getUserErrorMessage(versionsError) }, { status: 500 })
    }

    return NextResponse.json({ data: versions })
  },
  { uuidParams: { id: 'DOC_NOT_FOUND' } },
)
