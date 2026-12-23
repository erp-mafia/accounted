export default {
  rule: 'own-companies-with-org-number',
  says: 'The companies a person already has under an org number are their own memberships in live companies with that number, oldest first, and a failed read is not "none".',
  home: 'src/lib/company/own-companies.ts: ownCompaniesWithOrgNumber',
  why: 'Only the browser asked, once, when the number was given: a company created in another tab since, or by a first attempt whose answer was lost, was created a second time.',
  match: [
    // .eq('companies.org_number', key): the membership read written by hand.
    /['"`]companies\.org_number['"`]/,
  ],
  sanctioned: ['lib/company/own-companies.ts'],
}
