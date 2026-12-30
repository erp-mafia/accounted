import { createLogger } from '@/lib/logger'

const log = createLogger('transactions/first-candidate')

/**
 * The first candidate the halves find, in order. A half that could not be read
 * does not hide the next one's candidate; when none finds any, its failure is
 * thrown, since "no duplicate" is then not known.
 */
export async function firstCandidate<T>(halves: ReadonlyArray<() => Promise<T | null>>): Promise<T | null> {
  const failures: unknown[] = []
  for (const half of halves) {
    try {
      const found = await half()
      if (found) return found
    } catch (err) {
      failures.push(err)
      log.warn('one half of the duplicate check could not be read', err as Error)
    }
  }
  if (failures.length > 0) throw failures[0]
  return null
}
