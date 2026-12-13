'use client'

import { useCallback, useEffect, useState } from 'react'
import type { RunReview } from '@/lib/salary/run-review'

async function readReview(runId: string): Promise<RunReview | null> {
  try {
    const res = await fetch(`/api/salary/runs/${runId}/kontroll`)
    if (!res.ok) return null
    const body = (await res.json()) as { data?: RunReview }
    return body.data ?? null
  } catch {
    // The review explains the table; without it the table still works.
    return null
  }
}

/**
 * The run's Kontroll (GET /api/salary/runs/:id/kontroll) while the run can be
 * checked: calculated and not yet approved. Reads again when `refreshKey`
 * changes (the run's figures moved), and after a payslip is marked or
 * unmarked. `toggle` answers false when the mark was refused.
 */
export function useRunReview(runId: string, enabled: boolean, refreshKey: string) {
  const [review, setReview] = useState<RunReview | null>(null)
  const [nonce, setNonce] = useState(0)

  useEffect(() => {
    if (!enabled) return
    let cancelled = false
    void readReview(runId).then((next) => {
      if (!cancelled) setReview(next)
    })
    return () => {
      cancelled = true
    }
  }, [runId, enabled, refreshKey, nonce])

  const toggle = useCallback(
    async (employeeId: string, checked: boolean): Promise<boolean> => {
      try {
        const res = await fetch(`/api/salary/runs/${runId}/employees/${employeeId}/check`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ checked }),
        })
        setNonce((n) => n + 1)
        return res.ok
      } catch {
        // Safe to drop: the mark is optional and never blocks; the box keeps
        // its old state and the person can press it again.
        return false
      }
    },
    [runId],
  )

  return { review: enabled ? review : null, toggle }
}
