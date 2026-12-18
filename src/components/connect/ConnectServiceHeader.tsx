'use client'

import { ConnectLines } from './ConnectDialog'
import { ConnectPicture } from './ConnectPicture'
import { useConnectCopy, type ConnectServiceAsk } from './connect-services'

/**
 * A part of the connect dialog for a connection whose own step already
 * stands before the service (Billo's create dialog, a payment provider's key
 * dialog, the collections activation, WhatsApp's code): its picture, or its
 * lines. That step keeps its own texts and buttons; no second dialog is put
 * in front of it.
 */
export function ConnectServiceHeader({ part = 'picture', ...ask }: ConnectServiceAsk & { part?: 'picture' | 'lines' }) {
  const copy = useConnectCopy(ask)
  if (part === 'lines') return copy.lines.length > 0 ? <ConnectLines lines={copy.lines} /> : null
  return <ConnectPicture {...copy.picture} />
}
