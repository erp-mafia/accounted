import { NextResponse } from 'next/server'
import { detectFileMagic } from '@/lib/core/documents/document-service'
import { requireAuth } from '@/lib/auth/require-auth'
import { createServiceClient } from '@/lib/supabase/server'
import { requireByraBrandAccess } from '@/lib/byra/brand-access'
import { clearBrandCache } from '@/lib/branding/resolve'
import { getErrorMessage as getUserErrorMessage } from '@/lib/errors/get-error-message'
import { LOGO_UPLOAD_MAX_BYTES, LOGO_UPLOAD_MAX_MB } from '@/lib/invoices/branding-constants'
import { toError } from '@/lib/errors/to-error'
import { createLogger } from '@/lib/logger'
import { readFormOr400 } from '@/lib/api/read-form'

const log = createLogger('byra/brand/logo')

/**
 * POST/DELETE /api/byra/brand/logo
 * Byrå self-service brand logo (the ONE brand field byråer edit themselves;
 * domain, app name and colors stay ops-managed, see DECISIONS.md).
 *
 * brands has no write RLS (ops-managed rows), so writes go through the
 * service client behind an explicit owner/admin check on the caller's byrå
 * team: the same authorization idiom as /api/team/members. Files live in
 * the public `logos` bucket under byra/{teamId}/ (company invoice logos use
 * {companyId}/ top-level; the byra/ prefix keeps the namespaces apart).
 *
 * The timestamped filename doubles as a cache-buster; the 60s brand cache
 * in lib/branding/resolve.ts means other lambda instances can serve the old
 * logo_url for up to a minute after a change. clearBrandCache() covers the
 * instance that handled the write.
 */

// Raster formats only, decided by the file's magic bytes (detectFileMagic),
// never by the client-declared Content-Type: the logos bucket is PUBLIC and a
// scripted SVG on a public URL is a script-capable document.
const LOGO_TYPE_EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
}

/** Whether a public URL (brands.favicon_url) names the object at `path` in the logos bucket. */
function urlNamesObject(url: string | null | undefined, path: string): boolean {
  return !!url && url.split(/[?#]/)[0].endsWith(`/logos/${path}`)
}

/**
 * Clears the team's folder for a new logo, or when the logo goes. The folder
 * also holds the tab icon ops set up (brands.favicon_url, which this route
 * never writes): that file stays, or every page of the branded host asks
 * for a tab icon that is gone.
 */
async function purgeLogoFiles(
  serviceClient: ReturnType<typeof createServiceClient>,
  teamId: string,
  faviconUrl: string | null | undefined,
): Promise<void> {
  const prefix = `byra/${teamId}`
  const { data: existing } = await serviceClient.storage.from('logos').list(prefix)
  const paths = (existing ?? [])
    .map((f) => `${prefix}/${f.name}`)
    .filter((path) => !urlNamesObject(faviconUrl, path))
  if (paths.length > 0) {
    await serviceClient.storage.from('logos').remove(paths)
  }
}

export async function POST(request: Request) {
  const { user, error } = await requireAuth()
  if (error) return error

  const { teamId, serviceClient, errorResponse } = await requireByraBrandAccess(user.id)
  if (errorResponse) return errorResponse

  const { data: brand } = await serviceClient
    .from('brands')
    .select('id, favicon_url')
    .eq('team_id', teamId)
    .maybeSingle()
  if (!brand) {
    return NextResponse.json({ error: 'Ingen varumärkesprofil är aktiverad ännu.' }, { status: 404 })
  }

  const read = await readFormOr400(request, log)
  if (!read.ok) return read.response
  const formData = read.form
  const file = formData.get('file') as File | null

  if (!file) {
    return NextResponse.json({ error: 'Ingen fil angiven' }, { status: 400 })
  }
  if (file.size > LOGO_UPLOAD_MAX_BYTES) {
    return NextResponse.json(
      { error: `Filen är för stor (max ${LOGO_UPLOAD_MAX_MB} MB).` },
      { status: 400 },
    )
  }

  const buffer = Buffer.from(await file.arrayBuffer())
  const detectedType = detectFileMagic(new Uint8Array(buffer))
  const ext = detectedType ? LOGO_TYPE_EXTENSIONS[detectedType] : undefined
  if (!detectedType || !ext) {
    return NextResponse.json(
      { error: 'Filtypen går inte att använda. Välj PNG, JPG eller WebP.' },
      { status: 400 },
    )
  }
  const storagePath = `byra/${teamId}/logo-${Date.now()}.${ext}`

  await purgeLogoFiles(serviceClient, teamId, brand.favicon_url)

  const { error: uploadError } = await serviceClient.storage
    .from('logos')
    .upload(storagePath, buffer, { contentType: detectedType, upsert: true })
  if (uploadError) {
    log.error('logo upload failed', toError(uploadError))
    return NextResponse.json(
      { error: `Uppladdningen misslyckades: ${getUserErrorMessage(uploadError)}` },
      { status: 500 },
    )
  }

  const { data: urlData } = serviceClient.storage.from('logos').getPublicUrl(storagePath)

  const { error: updateError } = await serviceClient
    .from('brands')
    .update({ logo_url: urlData.publicUrl })
    .eq('team_id', teamId)
  if (updateError) {
    log.error('brand logo save failed', toError(updateError))
    return NextResponse.json({ error: 'Kunde inte uppdatera varumärket.' }, { status: 500 })
  }

  clearBrandCache()
  return NextResponse.json({ data: { logo_url: urlData.publicUrl } })
}

export async function DELETE() {
  const { user, error } = await requireAuth()
  if (error) return error

  const { teamId, serviceClient, errorResponse } = await requireByraBrandAccess(user.id)
  if (errorResponse) return errorResponse

  const { data: brand } = await serviceClient
    .from('brands')
    .select('id, logo_url, favicon_url')
    .eq('team_id', teamId)
    .maybeSingle()
  if (!brand) {
    return NextResponse.json({ error: 'Ingen varumärkesprofil är aktiverad ännu.' }, { status: 404 })
  }

  await purgeLogoFiles(serviceClient, teamId, brand.favicon_url)

  const { error: updateError } = await serviceClient
    .from('brands')
    .update({ logo_url: null })
    .eq('team_id', teamId)
  if (updateError) {
    log.error('brand logo removal failed', toError(updateError))
    return NextResponse.json({ error: 'Kunde inte uppdatera varumärket.' }, { status: 500 })
  }

  clearBrandCache()
  return NextResponse.json({ data: { logo_url: null } })
}
