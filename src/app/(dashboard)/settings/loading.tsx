import { SettingsLoadingSkeleton } from '@/components/settings/SettingsLoadingSkeleton'

/**
 * The section alone: the layout above already draws the top bar and the
 * section picker. A second bar here pulled the whole page up by its own
 * negative margin, for as long as the fallback stood.
 */
export default function SettingsLoading() {
  return <SettingsLoadingSkeleton />
}
