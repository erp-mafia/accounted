export default {
  rule: 'capital-step-verifikat',
  says: 'A step of a capital event (a dividend, a kapitaländring, an aktieägartillskott) names its verifikat on its row while that is a draft, and only then posts it; a step is taken back only when its draft is cancelled for good.',
  home: 'src/lib/bolaget/capital/steps.ts: postStep, releaseUnpostedStep',
  why: 'Dividends, capital changes and contributions each posted first and wrote the id after, so an answer lost on the way back (a timeout after the database had committed) let the same event be booked twice or blocked it for ever.',
  match: [/\b(?:post|draft)CapitalEntry\s*\(/],
  // The share capital of a company formed here is recorded in the formation's own setup state.
  sanctioned: ['lib/bolaget/capital/postings.ts', 'lib/bolaget/capital/steps.ts', 'lib/formation/setup.ts'],
}
