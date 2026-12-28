/**
 * The whole-dataset view of several fiscal years' SIE files (the provider
 * migration's /preview and /sie-data), built one year's parse at a time.
 *
 * mergeParsedSIEFiles over every year's parse gives the same view, but keeps
 * every year's vouchers alive at once, and a parse is several times its file
 * in memory: six large years ran the hosted function out of memory (#4545).
 * Here each year's parse is tallied for what the view reads from vouchers
 * (the theater, the mapping decision, the preview's counts and series, the
 * accounts that carry amounts) and can then be let go. Across years only the
 * tallies and the parse without its vouchers stay.
 *
 * Add the years oldest first, the order mergeParsedSIEFiles takes them in:
 * the view is then the one their merged parse gives, ties and first names
 * included.
 */

import { sieAccountsCarryingAnyAmount } from './sie-amounts-without-target'
import { sieVoucherSeries } from './sie-import'
import { mergeParsedSIEFiles } from './sie-merge'
import { isOpeningBalanceVoucherShape } from './sie-parser'
import type { Class9Year } from './sie-class9'
import { class9YearsOf, tallySIEVoucherUsage, type SIEVoucherUsage } from './sie-preview-mappings'
import { emptyTheaterTally, tallyTheater, type TheaterTally } from './theater-model'
import type { ParsedSIEFile } from './types'

export class SIEDatasetTally {
  /** For theaterModelFromTally. */
  readonly theater: TheaterTally = emptyTheaterTally()
  /** For suggestSIEMappings. */
  readonly usage: SIEVoucherUsage = tallySIEVoucherUsage([])
  /** For suggestSIEMappings and the wizard: class 9 is judged a year at a time (sie-class9.ts). */
  readonly class9Years: Class9Year[] = []
  /** For generateImportPreview. */
  readonly voucherSeries = new Set<string>()
  /** For sieAccountsOfferedForMapping. */
  readonly carrying = new Set<string>()
  private readonly years: ParsedSIEFile[] = []
  private vouchers = 0
  private lines = 0

  add(parsed: ParsedSIEFile): void {
    tallyTheater(parsed.vouchers, this.theater)
    tallySIEVoucherUsage(parsed.vouchers, this.usage)
    this.class9Years.push(...class9YearsOf(parsed))
    sieVoucherSeries(parsed.vouchers, this.voucherSeries)
    sieAccountsCarryingAnyAmount(parsed, this.carrying)
    this.vouchers += parsed.vouchers.length
    for (const voucher of parsed.vouchers) this.lines += voucher.lines.length
    // The opening-balance candidates stay: getEffectiveOpeningBalances looks
    // for one on the merged view's first day, which only the last year added
    // settles. They are a voucher or two a year.
    this.years.push({ ...parsed, vouchers: parsed.vouchers.filter(isOpeningBalanceVoucherShape) })
  }

  /**
   * The merged parse of every year added, without the vouchers: `vouchers`
   * holds only the opening-balance candidates and `stats` counts every
   * voucher. What the vouchers say is in the tallies above.
   */
  merged(): ParsedSIEFile {
    const merged = mergeParsedSIEFiles(this.years)
    return { ...merged, stats: { ...merged.stats, totalVouchers: this.vouchers, totalTransactionLines: this.lines } }
  }
}
