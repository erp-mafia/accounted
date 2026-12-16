'use client'

import dynamic from 'next/dynamic'
import { PanesSkeleton } from './HemSkeletons'

/**
 * Gjort's list of everything handled (HemGjort), loaded only when its switch
 * is on and Gjort is opened, so Hem's first load does not carry it.
 */
export const HemGjortLazy = dynamic(() => import('./HemGjort').then((m) => m.HemGjort), {
  loading: () => <PanesSkeleton view="gjort" />,
})
