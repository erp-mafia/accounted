export default {
  rule: 'logged-pay',
  says: "What a logged change held of somebody's pay (audit_log on employees, their time and pay additions, salary runs, bank payments to an employee, employment agreements, the fees a general meeting decided, what Skatteverket answered about an arbetsgivardeklaration, K10 inputs, körjournal) is answered to a key with payroll:read, and what was read out of a document, which can be a payslip, to one with documents:read or payroll:read; every other key is told that something changed, when and by whom, and in the raw log in which columns.",
  home: 'src/lib/reports/logged-pay.ts: loggedRowAsReadBy for a row that is answered, readsLoggedRow for one that is told in words, PAY_CHANGE_WITHHELD for the words in its place. Whether the asking key reads pay at all is readsPayroll in src/lib/auth/scope-catalog.ts',
  why: "The log is read with reports:read, a default scope, and holds whole rows: a door that prints them, or asks for the scope by hand, decides again which of them are somebody's salary, and forgets that a person in the app brings no scopes.",
  match: [
    /\.from\(['"]audit_log['"]\)(?!\.insert\()/,
    /\b(?:listAuditLogPage|getAuditLog)\(/,
    /\b(?:scopeSatisfied|hasScope|includes)\([^)]*['"]payroll:read['"]/,
  ],
  sanctioned: ['lib/reports/logged-pay.ts'],
  allowed: {
    'extensions/general/mcp-server/server.ts': 'the briefing and gnubok_propose_accruals name no pay to a call that brings no scopes at all.',
    'lib/operations/affar-context-access.ts': 'says for each part of a bundle which scope reads it, payroll among them.',
    'lib/operations/filing-reports.ts': 'auditTrailList answers each row through loggedRowAsReadBy.',
    'lib/reports/behandlingshistorik.ts': 'prints each row through readsLoggedRow.',
    'lib/reports/full-archive-export.ts': 'the only archive built for a key, of one year, takes its scopes (key_scopes) and writes each row through loggedRowAsReadBy; a person gets the log whole.',
  },
  scan: ['app/api/v1/', 'extensions/general/mcp-server/', 'lib/operations/', 'lib/pending-operations/', 'lib/reports/'],
}
