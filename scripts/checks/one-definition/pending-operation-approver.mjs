export default {
  rule: 'pending-operation-approver',
  says: 'Who approved a staged operation (a person, or an agent for the person whose connection it used) is written on the operation and read back in one place.',
  home: 'src/lib/pending-operations/approver.ts: approverRecord, approvalOf',
  why: 'An agent approval names the agent and the person it acted for; a reading written beside it could name the key owner alone, as if that person had clicked Godkänn.',
  match: [
    // The approver record read off result_data by hand.
    /\b(?:result_data|resultData)\??\.approver\b/,
    /\[['"]approver['"]\]/,
  ],
  sanctioned: ['lib/pending-operations/approver.ts'],
}
