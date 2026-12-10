/**
 * The approval claim on what an employee reported through their own login (an
 * absence request, a worked-hours report), named by the write that registers
 * its days.
 *
 * The write carries the claim in a request header of its table's own
 * (ABSENCE_CLAIM_HEADER in ./absence.ts, WORKED_HOURS_CLAIM_HEADER in
 * ./worked-days.ts), and the database lets it through only while that claim is
 * still the report's and has not lapsed: the triggers
 * salary_absence_days_request_claim_held and
 * salary_worked_days_report_claim_held, which read the header through
 * request_report_claim. A write that stalled on its way is refused however
 * late it arrives.
 */

export interface ReportClaim {
  /** The absence request's or worked-hours report's id. */
  reportId: string
  /** The claim's time, as the decision function answered it. */
  claimedAt: string
}

/**
 * The write with the claim named in the header, or the write as it is when
 * there is no claim. The value is the report id, one space, then the claim's
 * time: the form request_report_claim reads.
 */
export function namingReportClaim<W extends { setHeader(name: string, value: string): W }>(
  write: W,
  header: string,
  claim: ReportClaim | undefined,
): W {
  return claim ? write.setHeader(header, `${claim.reportId} ${claim.claimedAt}`) : write
}
