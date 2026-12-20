'use client'

import { useTranslations } from 'next-intl'
import { attributionWordsFrom, formatActorAttribution } from '@/lib/attribution/format-actor'

/** The tool a refused call named, as the approval list names the same kind of write, else its own name. */
export function useToolLabel(): (tool: string) => string {
  const tPending = useTranslations('pending')
  return (tool) => {
    const base = tool.replace(/^(gnubok|accounted)_/, '')
    const key = `type_${base}`
    return tPending.has(key as never) ? tPending(key as never) : base
  }
}

/** The words an attribution is said in. */
export function useAttributionWords(): ReturnType<typeof attributionWordsFrom> {
  const tAttribution = useTranslations('attribution')
  return attributionWordsFrom(tAttribution as unknown as (key: string, values?: Record<string, string>) => string)
}

/** Who did it, in words: "Claude åt Anna Ek". */
export function useActorWords(): (row: { actorType: string | null; actorLabel: string | null; personName: string | null }) => string {
  const words = useAttributionWords()
  return (row) => formatActorAttribution({ actorType: row.actorType, actorLabel: row.actorLabel, personName: row.personName }, words)
}

/** An actor that is not a person: an agent, a key, a rule, the system. */
export function isMachineActor(actorType: string | null): boolean {
  return !!actorType && actorType !== 'user'
}
