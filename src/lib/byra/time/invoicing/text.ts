/**
 * What an invoice line says, in the customer's language: what the work was
 * and which month or day it was done. A note on the hours is the firm's own
 * and never reaches the invoice.
 */
import { formatMonth } from '@/lib/utils'
import type { BillLine, LineGrouping } from './compute'

const WORDS = {
  sv: { fixed: 'Fast pris', time: 'Arbetad tid', above: 'utöver avtalet', to: 'till' },
  en: { fixed: 'Fixed price', time: 'Time worked', above: 'above the agreement', to: 'to' },
}

/** "november 2026", or "november 2026 till januari 2027". */
export function monthSpan(from: string, to: string, locale: string): string {
  const [first, last] = [from, to].map((day) => formatMonth(day, locale, { year: true })) as [string, string]
  return first === last ? first : `${first} ${WORDS[locale === 'en' ? 'en' : 'sv'].to} ${last}`
}

export function billLineText(line: BillLine, options: { groupBy: LineGrouping; language: string; personNames: ReadonlyMap<string, string> }): string {
  const words = WORDS[options.language === 'en' ? 'en' : 'sv']
  if (line.kind === 'fixed') return `${words.fixed}, ${monthSpan(line.from, line.to, options.language)}`
  const person = options.groupBy === 'person' && line.user_id ? options.personNames.get(line.user_id) : undefined
  const when = options.groupBy === 'day' ? line.from : monthSpan(line.from, line.to, options.language)
  return [person, line.activity ?? words.time, line.above_included ? words.above : undefined, when].filter(Boolean).join(', ')
}
