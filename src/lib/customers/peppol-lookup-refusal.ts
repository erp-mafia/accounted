import type { ErrorLocale } from '@/lib/errors/get-error-message'

/**
 * The sentence POST /api/customers/peppol-lookup wrote for a number it will
 * not look up (an invalid one, or a personnummer: a sole trader receives on a
 * GLN), in the language the customer form reads. The shared formatter would
 * show the registry's generic "Validation error" for an English form instead,
 * so the form reads the authored sentence first and leaves every other
 * failure to serverErrorMessage. Null when the body carries none.
 */
export function peppolLookupRefusalMessage(body: unknown, locale: ErrorLocale): string | null {
  if (typeof body !== 'object' || body === null) return null
  const error = (body as { error?: unknown }).error
  if (typeof error !== 'object' || error === null) return null
  const { code, message, message_en: messageEn } = error as { code?: unknown; message?: unknown; message_en?: unknown }
  if (code !== 'VALIDATION_ERROR') return null
  const authored = locale === 'en' ? messageEn : message
  return typeof authored === 'string' && authored.trim() ? authored.trim() : null
}
