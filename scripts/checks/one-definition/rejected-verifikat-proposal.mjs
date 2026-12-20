export default {
  rule: 'rejected-verifikat-proposal',
  says: 'Which verifikat or supplier invoice a person has turned down for a bank row is read from the suggestion_cleared rows of the behandlingshistorik in one place, for the company that asks.',
  home: 'src/lib/reconciliation/rejected-pairs.ts: readRejectedPairs, readRejectedSupplierInvoices, readVouchersOfRejectedInvoices, readRejectedInvoicesOfVouchers',
  why: 'Anyone signed in can write a row without a company_id to that log, about any bank row: a copy that does not ask for the company counts those too.',
  match: [/\.eq\(\s*['"`]action['"`],\s*['"`]suggestion_cleared['"`]/],
  sanctioned: ['lib/reconciliation/rejected-pairs.ts'],
}
