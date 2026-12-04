export default {
  rule: 'trial-ends-at',
  says: "When a company's trial ends: the latest expiry of its trial grants (its own and its team's, paid keys only) while that is still ahead and no live grant but the trial or a seat covers it; otherwise it is not on a trial.",
  home: 'src/lib/entitlements/grant-coverage.ts: trialEndsAtOf',
  why: 'The date sat inline in getCompanyEntitlements, one company per call, so a list of companies with their trial ends would have had to write it again or read the entitlements once per company.',
  match: [
    /\.eq\(\s*['"]source['"]\s*,\s*['"]trial['"]\s*\)/,
    /['"]trial['"][^\n]*\bexpires_at\b|\bexpires_at\b[^\n]*['"]trial['"]/,
  ],
  sanctioned: ['lib/entitlements/grant-coverage.ts'],
  allowed: {
    'app/api/billing/checkout/route.ts':
      "the first charge is deferred to the trial's own last expiry: the company is starting to pay at that moment, so whether something else covers it is not the question",
  },
}
