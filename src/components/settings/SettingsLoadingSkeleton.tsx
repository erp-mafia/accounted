import { LateReveal, Skeleton } from '@/components/ui/skeleton'
import { cn } from '@/lib/utils'

/**
 * Placeholder shown while a settings section's data loads, in the boxes of
 * SettingsGroup and SettingsRow (SettingsRows.tsx): the group's 22px heading
 * over its hairline, then rows with the label on the left and the control in
 * the fixed column on the right, stacked below 640px like the rows.
 */
export function SettingsLoadingSkeleton({ groups = [4, 3] }: { groups?: number[] }) {
  return (
    <LateReveal>
      {groups.map((rows, group) => (
        <div key={group} className="pt-10 first:pt-4">
          <div className="border-b-hairline pb-2">
            <div className="flex h-5.5 items-center">
              <Skeleton className="h-4 w-32" />
            </div>
          </div>
          {Array.from({ length: rows }, (_, row) => (
            <div key={row} className="@container">
              <div className="grid grid-cols-1 gap-2 border-b-hairline py-3 @min-[640px]:min-h-[60px] @min-[640px]:grid-cols-[minmax(0,1fr)_minmax(0,var(--settings-control-w))] @min-[640px]:items-center @min-[640px]:gap-x-8">
                <div className="flex h-5 items-center">
                  <Skeleton className="h-3.5 w-36" />
                </div>
                <Skeleton className="h-8 w-full pointer-coarse:h-10" />
              </div>
            </div>
          ))}
        </div>
      ))}
    </LateReveal>
  )
}

/**
 * Placeholder rows for a settings list (members, keys, templates): the list's
 * own row box. `lineClassName` is the tallest thing in a row (an avatar, a button).
 */
export function SettingsListSkeleton({ rows = 3, lineClassName = 'h-5' }: { rows?: number; lineClassName?: string }) {
  return (
    <LateReveal>
      {Array.from({ length: rows }, (_, row) => (
        <div key={row} className="border-b-hairline px-1 py-3">
          <div className={cn('flex items-center', lineClassName)}>
            <Skeleton className="h-4 w-1/2" />
          </div>
        </div>
      ))}
    </LateReveal>
  )
}
