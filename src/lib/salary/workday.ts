/**
 * A working day: Monday to Friday and not a Swedish public holiday
 * (Midsummer, Christmas and New Year's Eve count as one). Pure and small, so
 * the employee's page can ask it in the browser as the payroll code does on
 * the server.
 */
import { isSwedishHolidayISO } from '@/lib/tax/swedish-holidays'

export function isWorkday(iso: string): boolean {
  const weekday = new Date(`${iso}T00:00:00Z`).getUTCDay()
  return weekday !== 0 && weekday !== 6 && !isSwedishHolidayISO(iso)
}
