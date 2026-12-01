'use client'

import { useEffect, useState } from 'react'
import DocumentViewerPane from '@/components/bookkeeping/DocumentViewerPane'
import { UNDERLAG_CHANNEL, readUnderlagWindowMessage, underlagWindowHref } from '@/lib/documents/viewer/pop-out'

/**
 * The body of the underlag's own window (app/underlag/[id]): the viewer on
 * the app's panel, filling the window. When the tab that opened it shows
 * another document, it says so on the channel and the window switches,
 * keeping its address in step so a reload shows the same document.
 */
export function UnderlagWindow({ documentId: openedWith }: { documentId: string }) {
  const [documentId, setDocumentId] = useState(openedWith)

  useEffect(() => {
    if (typeof BroadcastChannel === 'undefined') return
    const channel = new BroadcastChannel(UNDERLAG_CHANNEL)
    channel.onmessage = (event: MessageEvent) => {
      const message = readUnderlagWindowMessage(event.data)
      if (!message) return
      setDocumentId(message.documentId)
      window.history.replaceState(null, '', underlagWindowHref(message.documentId))
    }
    return () => channel.close()
  }, [])

  return (
    <div className="flex h-dvh flex-col bg-frame p-2.5">
      <DocumentViewerPane
        documentId={documentId}
        ownWindow={false}
        className="min-h-0 flex-1 rounded-xl bg-background shadow-panel"
      />
    </div>
  )
}
