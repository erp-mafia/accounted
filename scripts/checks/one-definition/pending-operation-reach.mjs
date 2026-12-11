const rule = {
  rule: 'pending-operation-reach',
  says: 'Pending operations are listed, read, approved and routed by id across companies only in the companies the connection reaches where the person\'s role may read them; one the connection staged itself is routed to its company whatever the role, so the role gate there explains the refusal, and any other operation out of reach is answered as an unknown one.',
  home: 'src/extensions/general/mcp-server/company-routing.ts: listPendingOperationCompanies for a set of companies, resolveOperationCompanyId for the one company an operation id names (both ask roleAllowsScope with PENDING_OPERATIONS_REACH_SCOPE)',
  why: 'The cross-company list, the batch approval and the routing of an operation id left the role out of their reach, so proposals in a company where the person holds the invoicing-only role were listed and named, and an operation id was answered differently by where it lived.',
  match: [
    // The role narrowing for pending operations written at a call site.
    /\broleScope:\s*['"`]pending_operations:/,
    // The role rule asked about pending operations by hand.
    /\broleAllowsScope\([^)]*['"`]pending_operations:/,
  ],
  sanctioned: ['extensions/general/mcp-server/company-routing.ts'],
}

export default rule
