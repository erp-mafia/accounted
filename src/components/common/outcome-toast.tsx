import type { ReactNode } from 'react'
import { toastDurationMs } from '@/components/ui/toast-duration'

/** A warning beside an answer that went through, as the session doors send it: `message` is the Swedish. */
export interface AnswerWarning {
  code: string
  message: string
  message_en?: string
}

export interface OutcomeToast {
  title: string
  description?: ReactNode
  variant?: 'destructive' | 'success'
  duration?: number
}

/** The warnings in the server's words, in the reader's language. */
export function warningTexts(warnings: readonly AnswerWarning[] | undefined, locale: 'sv' | 'en'): string[] {
  return (warnings ?? []).map((warning) => (locale === 'en' ? warning.message_en ?? warning.message : warning.message))
}

/**
 * The toast of something that went through with warnings: what happened, then
 * every warning in the server's words. One toast, because the toaster shows
 * one at a time (use-toast TOAST_LIMIT): a warning in a toast of its own was
 * replaced by the outcome before anybody had read it. Without a warning the
 * outcome is returned as it is.
 *
 * A step that failed (a code that ends in _FAILED) leaves something to do, so
 * its title is in the red ink. Warnings stay for the time their text takes to
 * read, up to the longest an error stays (toast-duration.ts). Several can be taller than a
 * phone, so the text scrolls within the screen, by keyboard too.
 */
export function outcomeToast(
  outcome: { title: string; description?: string; variant?: 'destructive' | 'success' },
  warnings: readonly AnswerWarning[] | undefined,
  locale: 'sv' | 'en',
): OutcomeToast {
  if (!warnings?.length) return outcome
  const texts = warningTexts(warnings, locale)
  const paragraphs = outcome.description ? [outcome.description, ...texts] : texts
  const failed = warnings.some((warning) => warning.code.endsWith('_FAILED'))
  return {
    ...outcome,
    ...(failed ? { variant: 'destructive' as const } : {}),
    description: (
      <div className="max-h-[60vh] space-y-2 overflow-y-auto" tabIndex={0}>
        {paragraphs.map((text, index) => (
          <p key={index}>{text}</p>
        ))}
      </div>
    ),
    duration: toastDurationMs({ variant: 'destructive', title: outcome.title, description: paragraphs }),
  }
}
