'use client'

import { useCallback, useEffect, useState } from 'react'
import { matchedRuleId, streakRuleFrom, type StreakRule, type WalkStreak } from '@/lib/pending-operations/walk-streak'

/** What is known about a counterparty's rule, and at which length of its run it was read. */
interface Found {
  rule: StreakRule | null
  count: number
}

/**
 * The rule of the counterparty on screen once its run is long enough to name
 * it: the matcher the booking flows use finds it (GET /api/settings/
 * counterparty-templates?counterparty=), and the rule itself says whether
 * the reader can let it book on its own (GET /api/rules/[id]). A rule that
 * could not be offered yet is read again as the run grows, since each
 * approval may be the one it lacked. markBooksOnItsOwn records the reader's
 * yes once the server has taken it.
 */
export function useStreakRule(streak: WalkStreak | null): { rule: StreakRule | null; markBooksOnItsOwn: (ruleId: string) => void } {
  const [found, setFound] = useState<Readonly<Record<string, Found>>>({})

  const known = streak ? found[streak.key] : undefined
  const due = streak?.namesRule === true && (!known || (known.rule?.state === 'other' && known.count < streak.count))
  const key = due ? streak.key : null
  const name = due ? streak.name : null
  const count = due ? streak.count : 0
  const ruleId = known?.rule?.id ?? null

  useEffect(() => {
    if (!key || !name) return
    const controller = new AbortController()
    const read = async (): Promise<StreakRule | null> => {
      let id = ruleId
      if (!id) {
        const match = await fetch(`/api/settings/counterparty-templates?counterparty=${encodeURIComponent(name)}`, { signal: controller.signal })
        id = match.ok ? matchedRuleId(await match.json()) : null
      }
      if (!id) return null
      const res = await fetch(`/api/rules/${id}`, { signal: controller.signal })
      // An unread rule is still linked to: it is there, its page says the rest.
      return streakRuleFrom(id, res.ok ? await res.json() : null)
    }
    read()
      .catch(() => (ruleId ? streakRuleFrom(ruleId, null) : null))
      .then((rule) => {
        if (!controller.signal.aborted) setFound((prev) => ({ ...prev, [key]: { rule, count } }))
      })
    return () => controller.abort()
  }, [key, name, count, ruleId])

  const markBooksOnItsOwn = useCallback((ruleId: string) => {
    setFound((prev) =>
      Object.fromEntries(
        Object.entries(prev).map(([party, entry]) => [
          party,
          entry.rule?.id === ruleId ? { ...entry, rule: { ...entry.rule, state: 'auto' as const } } : entry,
        ]),
      ),
    )
  }, [])

  return { rule: streak?.namesRule ? (known?.rule ?? null) : null, markBooksOnItsOwn }
}
