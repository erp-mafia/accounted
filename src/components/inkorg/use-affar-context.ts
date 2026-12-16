'use client'

import { useEffect, useState } from 'react'
import type { AffarContext } from '@/lib/operations/affar-context'

type Answer = { anchor: string; context: AffarContext | null }

/**
 * The opened item's affär context (GET /api/inkorg/context), read once the
 * item itself is on screen (`enabled`) and again after each action
 * (`revision`). Never in the item's way: null while it is read the first
 * time and when the read fails; a re-read keeps the last answer until the
 * new one lands, so the section does not blink after every answer.
 */
export function useAffarContext(by: 'inbox_item_id' | 'transaction_id', id: string, enabled: boolean, revision = 0): AffarContext | null {
  const anchor = `${by}:${id}`
  const [answer, setAnswer] = useState<Answer | null>(null)

  useEffect(() => {
    if (!enabled) return
    const controller = new AbortController()
    fetch(`/api/inkorg/context?${by}=${encodeURIComponent(id)}`, { signal: controller.signal })
      .then(async (res) => {
        if (!res.ok) throw new Error(String(res.status))
        const json = (await res.json()) as { data?: AffarContext }
        setAnswer({ anchor, context: json.data ?? null })
      })
      .catch(() => {
        // What we know is extra: a failed read shows nothing, and the item works as before.
        if (!controller.signal.aborted) setAnswer({ anchor, context: null })
      })
    return () => controller.abort()
  }, [by, id, anchor, enabled, revision])

  return answer?.anchor === anchor ? answer.context : null
}
