export default {
  rule: 'document-type-question',
  says: 'A document waits for a type when it is admitted, uploaded in the last 60 days, on no verifikat, and its current model classification is "other" or uncertain.',
  home: 'src/lib/documents/type-questions.ts: filterTypeQuestions, REVIEW_RECENT_DAYS',
  why: 'Att göra, its step list and Granska each wrote the rule, and Granska applied half of it after a bounded read, so a large archive was told that documents lacked a type and then shown none.',
  match: [
    // The uncertain-classification test written by hand in a query.
    /doc_type\.eq\.other,confidence\.lt\./,
    // The window declared a second time.
    /REVIEW_RECENT_DAYS\s*=/,
  ],
  sanctioned: ['lib/documents/type-questions.ts'],
}
