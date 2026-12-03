export default {
  rule: 'grant-coverage',
  says: 'What a capability grant says about how the company is covered: the seeded trial covers nothing, a multi_user grant is a seat, a Stripe grant is the subscription, a team grant or a byrå grant (the byrå pays for the company) is the byrå\'s, and any other live company grant given by hand (manual, comp, connector) is an agreement.',
  home: 'src/lib/entitlements/grant-coverage.ts: grantCoverage',
  why: 'The billing page read a company covered by a hand-given grant as covered and offered no subscription, while the usage stop read the same company as nobody paying and told it to start one, so a Kivra send was refused with a step that did not exist.',
  match: [/\bsource\s*[!=]==\s*['"](stripe|comp|manual)['"]/],
  sanctioned: ['lib/entitlements/grant-coverage.ts'],
  scan: ['lib/entitlements', 'lib/usage', 'app/api/billing', 'components/settings'],
}
