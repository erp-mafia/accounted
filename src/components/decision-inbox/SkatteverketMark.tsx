/** Skatteverket's own mark (public/logos), as the skattekonto and Bankrader show it. */
const SKATTEVERKET_LOGO = '/logos/skatteverket_color.svg'

/**
 * Skatteverket's whole mark, letters and all, in a white chip at the size
 * asked for (22 in a row, 40 in an opened row's head): a crop to the chip
 * would cut the letters.
 */
export function SkatteverketMark({ size }: { size: number }) {
  const inner = Math.round(size * 0.72)
  return (
    <span
      aria-hidden="true"
      className="inline-flex flex-none items-center justify-center overflow-hidden rounded-full border border-border bg-white"
      style={{ width: size, height: size }}
    >
      {/* eslint-disable-next-line @next/next/no-img-element -- a small SVG shipped in public/logos; nothing for the optimiser to do */}
      <img src={SKATTEVERKET_LOGO} alt="" width={inner} height={inner} className="object-contain" style={{ width: inner, height: inner }} />
    </span>
  )
}
