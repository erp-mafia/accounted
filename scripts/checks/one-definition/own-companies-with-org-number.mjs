export default {
  rule: 'own-companies-with-org-number',
  says: 'The companies a person already has under an org number are their own memberships in live companies with that number, in either stored copy and any written form, oldest first, and a failed read is not "none".',
  home: 'src/lib/company/own-companies.ts: ownCompaniesWithOrgNumber',
  why: 'Only the browser asked, once, when the number was given: a company created in another tab since, or by a first attempt whose answer was lost, was created a second time. Two copies of the read each missed a company whose number stood in its settings only.',
  match: [
    // .eq('companies.org_number', key): the membership read written by hand.
    /['"`]companies\.org_number['"`]/,
    // orgNumberKey(company.org_number) === key: one stored copy compared by hand.
    /\borgNumberKey\(\s*company\w*\??\.org_number\s*\)\s*===/i,
  ],
  sanctioned: ['lib/company/own-companies.ts'],
}
