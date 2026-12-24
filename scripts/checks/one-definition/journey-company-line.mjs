export default {
  rule: 'journey-company-line',
  says: "The onboarding journey identifies an organisation with one line (name, legal form, org number, town), and the number is in it only when both the form and the number say it is a legal person's.",
  home: 'src/lib/onboarding-journey/company-line.ts: companyLine',
  why: 'The journey chose between the form and the number by the mapped form alone, so a form the map did not know printed a person-shaped number in plain text, and the question whose answer creates the company named no organisation at all.',
  match: [
    // An org number formatted for display inside the journey: the line decides
    // whether the number may be shown before it formats it.
    /\bformatOrgNumberDisplay\(/,
    // <span>{role.companyRegistrationNumber}</span>, or the braces on a line of
    // their own: the number printed as it is.
    /(?:^|>)\s*\{[\w.?]*(?:companyRegistrationNumber|org_number|orgNumber)\}/,
  ],
  scan: ['components/onboarding/journey/', 'components/onboarding/BankIdCompanyPicker.tsx'],
}
