import { cn } from '@/lib/utils'

/** One full brand logo (a wordmark, not a square icon) and the height it is drawn at. */
export interface BrandLogo {
  src: string
  /** In px, set per logo so a row reads as one size: a long wordmark is drawn lower than a short one. */
  height: number
}

/**
 * The logos of what a block asks the person to connect (the big banks over
 * Koppla banken, the shop platforms over Anslut webshop), in one row above
 * the block's title, so they see their bank or shop before they press. The
 * title and the button say what happens, so the row is decorative. Logos are
 * drawn for white: in dark mode each sits on a white chip.
 */
export function BrandLogos({ logos, className }: { logos: readonly BrandLogo[]; className?: string }) {
  if (logos.length === 0) return null
  return (
    <ul aria-hidden="true" className={cn('flex flex-wrap items-center justify-center gap-x-7 gap-y-3', className)}>
      {logos.map((logo) => (
        <li key={logo.src} className="flex items-center dark:h-9 dark:rounded-md dark:bg-white dark:px-2.5">
          {/* eslint-disable-next-line @next/next/no-img-element */}
          <img src={logo.src} alt="" style={{ height: logo.height }} className="w-auto" />
        </li>
      ))}
    </ul>
  )
}
