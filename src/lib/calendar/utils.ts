import type { Deadline, DeadlineType } from '@/types'
import { isPastDue, todayIsoStockholm } from '@/lib/dates/iso'
import { isOpenDeadline } from '@/lib/deadlines/open'

// Parse ISO date string to Date object at start of day
export function parseDate(dateString: string): Date {
  const [year, month, day] = dateString.split('-').map(Number)
  return new Date(year, month - 1, day)
}

// Format date as ISO string (YYYY-MM-DD)
export function formatDateISO(date: Date): string {
  const year = date.getFullYear()
  const month = String(date.getMonth() + 1).padStart(2, '0')
  const day = String(date.getDate()).padStart(2, '0')
  return `${year}-${month}-${day}`
}

// Get start of day
export function startOfDay(date: Date): Date {
  return new Date(date.getFullYear(), date.getMonth(), date.getDate())
}

// Check if deadline is overdue
export function isDeadlineOverdue(deadline: Deadline): boolean {
  if (!isOpenDeadline(deadline)) return false
  return isPastDue(deadline.due_date, todayIsoStockholm())
}

// The types the form offers for a deadline a person adds, in its order; their
// names are in the deadlines messages (type_*). Tax deadlines are the system's.
export const DEADLINE_TYPES = ['delivery', 'invoicing', 'report', 'other'] as const satisfies readonly DeadlineType[]
