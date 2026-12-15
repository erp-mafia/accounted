import { todayIsoStockholm } from '@/lib/dates/iso'

/**
 * Runs a flow and answers what it answered beside the Swedish calendar days
 * (todayIsoStockholm) it ran on: one day, or two when it ran across midnight
 * in Stockholm. A flow dates a storno's or a correction's event "today" at the
 * moment it makes it, so the event stands on one of these days. A day read
 * only after the flow is the next day for an event made before midnight, which
 * failed pg-real on a run that crossed 23:00:00 UTC (00:00 in Stockholm).
 */
export async function swedishDaysOf<T>(run: () => Promise<T>): Promise<[result: T, days: string[]]> {
  const first = todayIsoStockholm()
  const result = await run()
  return [result, [...new Set([first, todayIsoStockholm()])]]
}
