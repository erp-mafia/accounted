export default {
  rule: 'readable-proposal',
  says: 'What a payroll proposal holds (the details of its title, its preview, its result and the reasons written on it) is answered to a key with payroll:read; every other key is told that it is there, and which scope reads the rest. So is one about an employment agreement, a fact about one, and a request to sign a bank payment to an employee. Of the filing of an arbetsgivardeklaration the preview alone is withheld, and an approval of a bank payment to an employee is told without who is paid.',
  home: 'src/lib/pending-operations/readable-proposal.ts: proposalAsReadBy for a stored row, previewAsReadBy for the preview a staging answers, proposalPartAsReadBy for who is paid in any other part of an answer, approvalAsReadBy for the answer of an approval, receiptAsReadBy for the decision receipt it left, mayHoldItsLink for the link to its approval, readsProposal and namesPay where a door answers in words of its own',
  why: 'Who may read it follows the scope, and a door that answers a stored proposal as it reads it would decide that again, its own way.',
  match: [
    // What a stored proposal holds, selected beside its type where keys are answered.
    /['"`][^'"`]*\boperation_type\b[^'"`]*,\s*(?:title|preview_data|agent_reason|rejection_reason)\b/,
    /['"`][^'"`]*\b(?:title|preview_data|agent_reason|rejection_reason)\b[^'"`]*,\s*operation_type\b/,
    /\b(?:get|build)DecisionReceipts\(/,
  ],
  sanctioned: ['lib/pending-operations/readable-proposal.ts'],
  allowed: {
    'app/api/v1/companies/[companyId]/journal-entries/[id]/route.ts': 'answers each receipt through receiptAsReadBy.',
    'extensions/general/mcp-server/arkiv-tools.ts': 'gnubok_get_record answers the receipt through receiptAsReadBy.',
    'extensions/general/mcp-server/server.ts': 'gnubok_list_pending_operations answers each row through proposalAsReadBy.',
    'extensions/general/mcp-server/resources/attention.ts': 'answers each row through proposalAsReadBy.',
    'lib/pending-operations/recent-refusals.ts': 'leaves a proposal that says what somebody is paid, or who is, out for a reader without payroll:read (namesPay).',
    'lib/pending-operations/view.ts': 'toPendingOperationView answers each row through proposalAsReadBy.',
    'lib/questions/operations.ts': 'reads each row through proposalAsReadBy.',
    'lib/reports/behandlingshistorik.ts': 'prints each receipt through receiptAsReadBy.',
  },
  scan: ['app/api/v1/', 'extensions/general/mcp-server/', 'lib/operations/', 'lib/pending-operations/', 'lib/questions/', 'lib/reports/'],
}
