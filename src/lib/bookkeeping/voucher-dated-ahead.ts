/**
 * A typed verifikat dated after today in Sweden: a warning the person
 * confirms, never a refusal. A verifikat states when its affärshändelse
 * happened, so a date ahead is most often a typo or a wrong year (2027-01-20
 * typed in December 2026). Some are meant: a periodisering or avskrivning
 * booked on the last day of a month that has not ended, which is why the
 * person can book past it.
 *
 * A rättelse that keeps the date of the verifikat it replaces is not asked
 * again: that date was already booked.
 */
import { todayIsoStockholm } from '@/lib/dates/iso'
import type { VoucherWarning } from './voucher-plausibility'

export function voucherDatedAheadWarning(
  entryDate: string,
  options: { replacesEntryDate?: string | null; now?: Date } = {},
): VoucherWarning | null {
  if (!entryDate) return null
  if (options.replacesEntryDate && options.replacesEntryDate === entryDate) return null
  const today = todayIsoStockholm(options.now)
  if (entryDate <= today) return null
  return {
    code: 'VOUCHER_DATED_AHEAD',
    message_sv: `Verifikationen är daterad ${entryDate}, efter dagens datum ${today}. Stäm av datumet mot underlaget.`,
    message_en: `The voucher is dated ${entryDate}, after today's date ${today}. Check the date against the underlag.`,
    details: { entry_date: entryDate, today },
  }
}
