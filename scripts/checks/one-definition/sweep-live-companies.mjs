// The SQL repeats this rule: six functions choose a job's work list in the database, where a TypeScript
// function cannot reach, and this guard does not scan SQL: document_backfill_candidates,
// document_retry_candidates, claim_document_jobs, enqueue_missing_document_extractions,
// enqueue_invoice_completion_work and claim_invoice_completion_work (newest in
// supabase/migrations/20261220190500_archived_companies_leave_database_queues.sql).
// tests/pg/archived-company-queues.pg.test.ts pins each of them.

// Reads that answer a person or a door about their own companies, written before
// the filter had a home. Each moves onto it with its next change; a new copy fails.
const BEFORE_HOME = 'a membership or register read from before the filter had a home.'

export default {
  rule: 'sweep-live-companies',
  says: 'A scheduled job that sends, books, stages, fetches or asks the AI model for a company leaves archived (deleted) companies out of its work list.',
  home: 'src/lib/company/live-company.ts: ofLiveCompanies, liveCompanyIds',
  why: 'Jobs run as the service role, where RLS does not hide an archived company: some filtered by hand and most did not, so the mailbox sweep went on reading a deleted company and the recurring invoices would have billed for one.',
  // The hand-written half of the filter: the joined company's archived_at.
  match: [/\.is\(\s*['"`]companies\.archived_at['"`]\s*,\s*null\s*\)/],
  sanctioned: ['lib/company/live-company.ts'],
  allowed: {
    'app/api/account/delete/route.ts': BEFORE_HOME,
    'app/api/company/check-org-number/route.ts': BEFORE_HOME,
    'app/api/company/route.ts': BEFORE_HOME,
    'app/api/v1/api-key/route.ts': BEFORE_HOME,
    'app/api/v1/companies/route.ts': BEFORE_HOME,
    'extensions/general/enable-banking/lib/session-sharing.ts': BEFORE_HOME,
    'extensions/general/mcp-server/server.ts': BEFORE_HOME,
    'extensions/general/whatsapp-inbox/index.ts': BEFORE_HOME,
    'extensions/general/whatsapp-inbox/lib/list-question.ts': BEFORE_HOME,
    'extensions/general/whatsapp-inbox/lib/routing.ts': BEFORE_HOME,
    'extensions/general/whatsapp-inbox/lib/company-question.ts': BEFORE_HOME,
    'extensions/general/whatsapp-inbox/lib/keeps-the-books.ts': BEFORE_HOME,
    'lib/clients/register-allowance.ts': BEFORE_HOME,
    'lib/clients/kyc.ts': BEFORE_HOME,
    'lib/company/active-company.ts': BEFORE_HOME,
    'lib/company/company-access.ts': BEFORE_HOME,
    'lib/company/actions.ts': BEFORE_HOME,
    'lib/digital-mailboxes/connect.ts': BEFORE_HOME,
    'lib/supabase/middleware.ts': BEFORE_HOME,
  },
}
