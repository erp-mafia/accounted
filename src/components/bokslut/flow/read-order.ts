/**
 * The order the årsredovisning flow's reads of the report land in (the
 * shell's reload in AnnualReportFlow.tsx).
 *
 * Reads run side by side: a save's read-back, the K3 editor's refresh, the
 * read after a signer is added or on coming back to the tab. One that
 * started earlier can come back after one that started later, holding the
 * report as it was before the later one's save, so it is not shown: the page
 * keeps the newest read that came back.
 *
 * A read that fails leaves the page with the report it had, which can be
 * older than what is stored (a save landed, its read-back did not). Until a
 * read started after it is in, `stale` holds, and no step is approved: an
 * approval would record the older report's fingerprint.
 */
export class ReportReadOrder {
  private started = 0
  private shown = 0
  private failed = 0

  /** A read begins: the number it is known by, higher than every read started before it. */
  start(): number {
    this.started += 1
    return this.started
  }

  /** The read came back with the report: true when it is to be shown, false when a read started after it is shown already. */
  arrived(read: number): boolean {
    if (read < this.shown) return false
    this.shown = read
    return true
  }

  /** The read failed. */
  fail(read: number): void {
    this.failed = Math.max(this.failed, read)
  }

  /** The newest read to come back failed: the page may show an older report than the one stored. */
  get stale(): boolean {
    return this.failed > this.shown
  }

  /** The number of the newest read started so far: a read numbered up to it started before now. */
  get latest(): number {
    return this.started
  }
}

/**
 * A change the page made to what it shows after a write of its own came back
 * (an approval, the confirmation it records). `after` is the newest read
 * started when the answer came back: a read numbered up to it may have been
 * answered before the write, so it does not hold the change.
 */
export interface OwnWrite<T> {
  periodId: string
  after: number
  apply: (state: T) => T
}

/**
 * The own writes to lay over a read now shown: those of the year on screen
 * that the read may not hold. A write the read holds (it started after the
 * write's answer came back) is dropped, and so is one of another year.
 */
export function writesNotIn<T>(writes: readonly OwnWrite<T>[], read: number, periodId: string): OwnWrite<T>[] {
  return writes.filter((write) => write.periodId === periodId && write.after >= read)
}

/** The page's own writes, kept until every read that may not hold them is in (#4705). */
export class OwnWrites<T> {
  private writes: OwnWrite<T>[] = []

  /** A write came back and the page shows it. */
  keep(write: OwnWrite<T>): void {
    this.writes = [...this.writes, write]
  }

  /** The state of a read now shown, with the writes it may not hold laid over it; the writes it holds are let go. */
  layOver(state: T, read: number, periodId: string): T {
    this.writes = writesNotIn(this.writes, read, periodId)
    return this.writes.reduce((current, write) => write.apply(current), state)
  }
}
