export default {
  rule: 'capital-step-verifikat',
  says: 'A step of a capital event (a dividend, a kapitaländring, an aktieägartillskott, the share capital of a company formed here) names its verifikat on its row while that is a draft, and only then posts it; a step is taken back only when its draft is cancelled for good.',
  home: 'src/lib/bolaget/capital/steps.ts: postStep, postNamedDraft, releaseUnpostedStep',
  why: 'Dividends, capital changes and contributions each posted first and wrote the id after, so an answer lost on the way back (a timeout after the database had committed) let the same event be booked twice or blocked it for ever.',
  match: [/\b(?:post|draft)CapitalEntry\s*\(/],
  sanctioned: ['lib/bolaget/capital/postings.ts', 'lib/bolaget/capital/steps.ts'],
}
