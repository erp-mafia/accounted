export default {
  rule: 'customer-archive',
  says: 'A customer card is archived through archiveCustomer: refused while the customer still owes on an invoice (filterOwedInvoices), has an active recurring invoice or an active autogiro mandate, then archived_at is set on the company-scoped row.',
  home: 'src/lib/customers/archive.ts: archiveCustomer',
  why: 'The owed-invoice guard lived inline in the v1 DELETE alone, so a second door that archives a customer would set archived_at without it and take a customer with an open invoice out of the list.',
  match: [
    // archived_at written straight onto a row, the inline archive the v1 DELETE held.
    /\.update\(\s*\{\s*archived_at:\s*new Date\(\)\.toISOString\(\)\s*\}\s*\)/,
  ],
  sanctioned: ['lib/customers/archive.ts'],
  scan: ['app/api/customers/', 'app/api/v1/companies/[companyId]/customers/', 'extensions/general/mcp-server/', 'lib/customers/', 'lib/operations/'],
}
