import { NextResponse } from 'next/server'
import { z } from 'zod'
import { requireAuth } from '@/lib/auth/require-auth'
import { LOCALE_COOKIE, SUPPORTED_LOCALES, type Locale } from '@/i18n/config'
import { httpOnlyCookieOptions, requestProtocolFromHeaders } from '@/lib/supabase/cookie-options'
import { toError } from '@/lib/errors/to-error'
import { createLogger } from '@/lib/logger'

const log = createLogger('user/locale')

const BodySchema = z.object({
  locale: z.enum(SUPPORTED_LOCALES),
})

export async function POST(request: Request) {
  const { user, supabase, error } = await requireAuth()
  if (error) return error

  let body: unknown
  try {
    body = await request.json()
  } catch {
    // A body that cannot be read as JSON is the caller's error: answered as a 400.
    return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 })
  }

  const parsed = BodySchema.safeParse(body)
  if (!parsed.success) {
    return NextResponse.json({ error: 'Invalid locale' }, { status: 400 })
  }

  const locale: Locale = parsed.data.locale

  const { error: upsertError } = await supabase
    .from('user_preferences')
    .upsert({ user_id: user.id, locale }, { onConflict: 'user_id' })

  if (upsertError) {
    log.error('language preference save failed', toError(upsertError))
    return NextResponse.json({ error: 'Could not save language preference' }, { status: 500 })
  }

  const response = NextResponse.json({ data: { locale } })
  // HttpOnly: only the server reads it (i18n/request.ts).
  response.cookies.set(
    LOCALE_COOKIE,
    locale,
    httpOnlyCookieOptions(60 * 60 * 24 * 365, requestProtocolFromHeaders(request.headers)),
  )
  return response
}
