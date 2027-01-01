import { NextResponse } from 'next/server'
import { createServiceClient } from '@/lib/supabase/server'
import { withRouteContext } from '@/lib/api/with-route-context'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { readLogoUpload } from '@/lib/invoices/logo-upload'
import { writeCompanySettings } from '@/lib/company/settings-writer'
import { sessionFailureResponse } from '@/lib/operations/session'

export const POST = withRouteContext(
  'settings.logo.upload',
  async (request, { supabase, companyId, user, log, requestId }) => {
    const read = await readLogoUpload(request, log, requestId)
    if (!read.ok) return read.response
    const storagePath = `${companyId}/logo-${Date.now()}.${read.extension}`

    const bucket = createServiceClient().storage.from('logos')

    // The files the company has now, gone only once the row points at the new
    // one: a write that did not land keeps the logo it had.
    const { data: existing } = await bucket.list(companyId)

    const { error: uploadError } = await bucket.upload(storagePath, read.bytes, {
      contentType: read.contentType,
      upsert: true,
    })

    if (uploadError) {
      return NextResponse.json({ error: `Uppladdningen misslyckades: ${getUserErrorMessage(uploadError)}` }, { status: 500 })
    }

    const { data: urlData } = bucket.getPublicUrl(storagePath)

    const saved = await writeCompanySettings(
      { supabase, companyId, userId: user.id, log },
      { logo_url: urlData.publicUrl },
    )
    if (!saved.ok) {
      await bucket.remove([storagePath])
      return sessionFailureResponse(saved, log, requestId)
    }

    if (existing && existing.length > 0) {
      await bucket.remove(existing.map((f) => `${companyId}/${f.name}`))
    }

    return NextResponse.json({ data: { logo_url: urlData.publicUrl } })
  },
  { requireAdmin: true },
)

export const DELETE = withRouteContext(
  'settings.logo.delete',
  async (_request, { supabase, companyId, user, log, requestId }) => {
    // The row first: a refused write leaves the file its logo_url points at.
    const saved = await writeCompanySettings({ supabase, companyId, userId: user.id, log }, { logo_url: null })
    if (!saved.ok) return sessionFailureResponse(saved, log, requestId)

    const bucket = createServiceClient().storage.from('logos')
    const { data: existing } = await bucket.list(companyId)
    if (existing && existing.length > 0) {
      await bucket.remove(existing.map((f) => `${companyId}/${f.name}`))
    }

    return NextResponse.json({ data: { logo_url: null } })
  },
  { requireAdmin: true },
)
