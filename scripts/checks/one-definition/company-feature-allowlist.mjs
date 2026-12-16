export default {
  rule: 'company-feature-allowlist',
  says: 'A feature that rolls out per company is on when its environment allow-list names the company (or is `*`) or company_features holds an enabled row for it; every switch asks the one definition, which parses the variable and reads the table.',
  home: 'src/lib/company-features/rollout.ts: companyFeatureOn, companyFeatureRollout (the variables in src/lib/company-features/registry.ts: COMPANY_FEATURES)',
  why: 'About twenty switches each parsed their own comma-separated variable, with different rules for case, `*` and duplicates, so a feature could only be flipped with a deploy and a table that switches it on would have needed twenty copies.',
  match: [
    // a switch reading its allow-list variable by hand
    /\benv\??\.[A-Z0-9_]*_COMPANY_IDS\b/,
    /\benv\[\s*['"`][A-Z0-9_]*_COMPANY_IDS['"`]\s*\]/,
    /\benv\??\.(COLLECTIONS_PILOT_COMPANIES|SIGNING_ENABLED|SIGNING_ARSREDOVISNING_ENABLED)\b/,
  ],
  sanctioned: ['lib/company-features/rollout.ts', 'lib/company-features/registry.ts'],
  allowed: {
    'lib/env/loss-carryforward-switch.ts': 'the loss register alone also reads `1` and `true` in BOLAGET_COMPANY_IDS as every company, before it asks the one definition',
    'lib/env/gjort-list-switch.ts': 'Gjort reads ATT_GORA_LIST_COMPANY_IDS through parseCompanyAllowlist alone until att_gora_list is a key in COMPANY_FEATURES (its CHECK change comes with the one list of Att göra); then it asks companyFeatureOn',
  },
}
