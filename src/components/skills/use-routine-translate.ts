import { useTranslations } from 'next-intl'
import type { RoutineTranslate } from '@/lib/agent-skills/routine'

/**
 * The page's translator in the shape routine.ts takes, so the request is
 * written in one place. On its own: Hem reads it on the first load, without
 * the Skills page's panels.
 */
export function useRoutineTranslate(): RoutineTranslate {
  const t = useTranslations('skills_registry')
  return (key, values) => t(key, values)
}
