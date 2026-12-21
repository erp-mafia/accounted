'use client'

import { LoadError } from '@/components/ui/empty-state'

/**
 * Shown when a settings section's fetch settled without a row (or errored).
 * Replaces the old behaviour where a null `settings` object left the loading
 * skeleton on screen indefinitely: a settled fetch always resolves to either
 * content or this retryable state, the same LoadError every page shows.
 */
export function SettingsLoadError({ onRetry }: { onRetry: () => void }) {
  return <LoadError onRetry={onRetry} />
}
