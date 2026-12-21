export default {
  rule: 'account-vat-decided-in-chart',
  says: 'A chart account holds an answer of its own about its momskod when it carries one or was changed after it was created.',
  home: 'src/lib/import/account-vat-treatment.ts: vatDecidedInChart',
  why: 'The import takes a source system\'s momskod without asking only where the chart holds no answer; a second reading could let a re-sync overwrite a momskod the user cleared in the kontoplan.',
  match: [
    /account\w*\??\.updated_at\s*[!=]==?\s*account\w*\??\.created_at/,
    /account\w*\??\.created_at\s*[!=]==?\s*account\w*\??\.updated_at/,
  ],
  sanctioned: ['lib/import/account-vat-treatment.ts'],
}
