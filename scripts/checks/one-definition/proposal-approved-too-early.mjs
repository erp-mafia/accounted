export default {
  rule: 'proposal-approved-too-early',
  says: 'Whether a refused proposal was only approved before the one that creates what it uses, and which one that is, is decided in one place.',
  home: 'src/lib/pending-operations/approve-first.ts: approveFirstRefusal',
  why: 'A refusal closes a proposal. A second reading of the waiting proposals would keep some early ones and close others, and those had to be staged again.',
  match: [
    // Waiting proposals read by the type that creates a dimension value.
    /\.eq\(\s*['"]operation_type['"]\s*,\s*['"]create_dimension_value['"]\s*\)/,
  ],
  sanctioned: ['lib/pending-operations/approve-first.ts'],
}
