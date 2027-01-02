export default {
  rule: 'readable-proposal',
  says: 'What a payroll proposal holds (the details of its title, its preview, its result and the reasons written on it) is answered to a key with payroll:read; every other key is told that it is there, and which scope reads the rest.',
  home: 'src/lib/pending-operations/readable-proposal.ts: proposalAsReadBy for a stored row, approvalAsReadBy for the answer of an approval, receiptAsReadBy for the decision receipt it left, readsProposal where a door answers in words of its own',
  why: 'Who may read it follows the scope, and a door that answers a stored proposal as it reads it would decide that again, its own way.',
  match: [
    // What a stored proposal holds, selected beside its type where keys are answered.
    /['"`][^'"`]*\boperation_type\b[^'"`]*,\s*(?:title|preview_data|agent_reason|rejection_reason)\b/,
    /['"`][^'"`]*\b(?:title|preview_data|agent_reason|rejection_reason)\b[^'"`]*,\s*operation_type\b/,
    /\bgetDecisionReceipts\(/,
  ],
  sanctioned: ['lib/pending-operations/readable-proposal.ts'],
  allowed: {
    'app/api/v1/companies/[companyId]/journal-entries/[id]/route.ts': 'answers each receipt through receiptAsReadBy.',
    'extensions/general/mcp-server/arkiv-tools.ts': 'gnubok_get_record answers the receipt through receiptAsReadBy.',
    'extensions/general/mcp-server/server.ts': 'gnubok_list_pending_operations answers each row through proposalAsReadBy.',
    'extensions/general/mcp-server/resources/attention.ts': 'answers each row through proposalAsReadBy.',
    'extensions/general/mcp-server/view-approval.ts': 'judges a click and answers nothing of the row; one the key may not read is not decided by a click (readsProposal).',
    'lib/pending-operations/recent-refusals.ts': 'leaves a payroll proposal out for a reader without payroll:read (isPayrollProposal).',
    'lib/pending-operations/view.ts': 'toPendingOperationView answers each row through proposalAsReadBy.',
    'lib/questions/operations.ts': 'reads each row through proposalAsReadBy.',
  },
  scan: ['app/api/v1/', 'extensions/general/mcp-server/', 'lib/operations/', 'lib/pending-operations/', 'lib/questions/'],
}
