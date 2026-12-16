'use client'

import { useEffect, useState } from 'react'
import { ENABLED_EXTENSION_IDS } from '@/lib/extensions/_generated/enabled-extensions'

export interface FeedConnectorState {
  /** This installation holds the connector's credentials, so a store can be connected. */
  configured: boolean
  /** The company has an active connection. */
  connected: boolean
}

const UNAVAILABLE: FeedConnectorState = { configured: false, connected: false }

/**
 * Whether a connector feed can be used here, from its own GET /status
 * (lib/feed-sync/connector-routes). For a connector that ships enabled but
 * stays dormant until its key is set: what leads to it shows only once this
 * says configured, so nobody is sent to a page that says it is not. False
 * until the answer is in, and when it cannot be read.
 *
 * @param active false asks nothing yet (a closed dialog, the sandbox).
 */
export function useFeedConnector(extensionId: string, active = true): FeedConnectorState {
  const [state, setState] = useState(UNAVAILABLE)
  const asks = active && ENABLED_EXTENSION_IDS.has(extensionId)
  useEffect(() => {
    if (!asks) return
    let cancelled = false
    fetch(`/api/extensions/ext/${extensionId}/status`)
      .then(async (res) => {
        if (!res.ok) return
        const body = (await res.json()) as { configured?: boolean; connections?: Array<{ status?: string }> }
        if (cancelled) return
        setState({
          configured: body.configured === true,
          connected: (body.connections ?? []).some((connection) => connection.status === 'active'),
        })
      })
      .catch(() => {
        // Unreadable: the way in stays out of sight, as when it is not configured.
      })
    return () => {
      cancelled = true
    }
  }, [asks, extensionId])
  return asks ? state : UNAVAILABLE
}
