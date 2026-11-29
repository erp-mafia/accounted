'use client'

import { useEffect, useState } from 'react'

/** 0 to target over `ms` with an ease-out; lands at once under reduced motion. */
export function useCountUp(target: number, ms: number): number {
  const [value, setValue] = useState(0)
  useEffect(() => {
    let raf = 0
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      raf = requestAnimationFrame(() => setValue(target))
      return () => cancelAnimationFrame(raf)
    }
    const t0 = performance.now()
    const tick = (now: number) => {
      const p = Math.min(1, (now - t0) / ms)
      const e = 1 - Math.pow(1 - p, 3)
      setValue(Math.round(target * e))
      if (p < 1) raf = requestAnimationFrame(tick)
    }
    raf = requestAnimationFrame(tick)
    return () => cancelAnimationFrame(raf)
  }, [target, ms])
  return value
}
