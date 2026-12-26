export default {
  rule: 'closed-year-reopened-by',
  says: 'A year closed with a bokslut in Accounted is reopened by the company owner or by a company admin who is an owner or admin of the byrå that manages the company.',
  home: 'src/lib/company/closed-year-reopen.ts: mayReopenClosedYear, hasBokslutToReopen',
  why: 'The settings page asked for the owner on its own, so an admin at the byrå that closed the year was never offered the way back.',
  match: [
    /\brole\s*===\s*['"]owner['"].*\bclosing_entry_id\b/,
    /\bclosing_entry_id\b.*\brole\s*===\s*['"]owner['"]/,
    /\bclosing_entry_id\)?\s*&&\s*!?[\w.?]*closed_?externally\b/i,
    /!\s*[\w.?]*closed_?externally\s*&&\s*(?:Boolean\(|!!)?\s*[\w.?]*closing_entry_id\b/i,
  ],
  sanctioned: ['lib/company/closed-year-reopen.ts'],
}
