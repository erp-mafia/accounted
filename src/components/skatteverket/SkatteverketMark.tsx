import { cn } from '@/lib/utils'

/**
 * Skatteverket's crest on a button or link that connects to Skatteverket.
 * The crest is drawn for white, so it sits on a white chip and reads on a
 * dark primary button as well as on a quiet one.
 */
export function SkatteverketMark({ className }: { className?: string }) {
  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src="/logos/skatteverket_color.svg"
      alt=""
      aria-hidden="true"
      className={cn('h-4 w-4 shrink-0 rounded-sm bg-white p-px', className)}
    />
  )
}
