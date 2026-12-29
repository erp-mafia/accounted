'use client'

import dynamic from 'next/dynamic'

/**
 * Hem's connect blocks (HemConnect), each loaded where it is shown: most
 * companies are connected, and their Hem should not ship them. The server
 * still renders them with the page.
 */
export const HemConnectBank = dynamic(() => import('./HemConnect').then((mod) => mod.HemConnectBank))
export const HemConnectBankButton = dynamic(() => import('./HemConnect').then((mod) => mod.HemConnectBankButton))
export const HemBringBooks = dynamic(() => import('./HemConnect').then((mod) => mod.HemBringBooks))
export const HemConnectSkatteverket = dynamic(() => import('./HemConnect').then((mod) => mod.HemConnectSkatteverket))
