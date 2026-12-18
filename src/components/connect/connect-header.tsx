'use client'

import dynamic from 'next/dynamic'

/**
 * ConnectServiceHeader, loaded with the step that shows it, so the pages
 * that offer a connection carry only its button.
 */
export const ConnectHeader = dynamic(() => import('./ConnectServiceHeader').then((mod) => mod.ConnectServiceHeader), {
  ssr: false,
})
