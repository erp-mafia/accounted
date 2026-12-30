import { CpuChipIcon } from '@/components/icons'
import type { AI_CLIENTS } from '@/lib/onboarding/ai-clients'
import { cn } from '@/lib/utils'

/**
 * An AI's own logo, or the chip for one we cannot name (null). A black logo
 * is turned white where it stands on a dark ground: on the page in dark, on
 * a filled button in light (`onFilled`, whose colours are the page's reversed).
 */
export function AiClientLogo({ client, onFilled = false, className }: {
  client: Pick<(typeof AI_CLIENTS)[number], 'logo' | 'mono'> | null
  onFilled?: boolean
  className?: string
}) {
  if (!client) return <CpuChipIcon className={cn(!onFilled && 'text-muted-foreground', className)} aria-hidden />
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img src={client.logo} alt="" className={cn('rounded-full', client.mono && (onFilled ? 'invert dark:invert-0' : 'dark:invert'), className)} />
  )
}
