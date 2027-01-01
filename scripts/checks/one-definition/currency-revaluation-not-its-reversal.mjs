export default {
  rule: 'currency-revaluation-not-its-reversal',
  says: 'Whether a verifikat is a currency revaluation, and not the återföring that turns one back (which names it in source_id), is asked of isCurrencyRevaluation where a rättelse is offered or refused.',
  home: 'src/lib/core/bookkeeping/correction-paths.ts: isCurrencyRevaluation',
  why: "The storno and corrected verifikat of the year's own revaluation no longer counted as one, so the year-end close valued the year twice. The refusal and the screens that offer a rättelse must tell the two verifikat apart the same way.",
  match: [
    // The type and the empty source_id read together by hand, on one line: source_id == null, or !entry.source_id.
    // A `!` after a name or a bracket is a non-null assertion, not a negation.
    /source_type\s*[!=]==?\s*['"]currency_revaluation['"].*(?:\bsource_id\s*[!=]==?\s*null|(?<![\w$)\]])![\w$.?]*\bsource_id\b)/,
    /(?:\bsource_id\s*[!=]==?\s*null|(?<![\w$)\]])![\w$.?]*\bsource_id\b).*source_type\s*[!=]==?\s*['"]currency_revaluation['"]/,
  ],
  sanctioned: ['lib/core/bookkeeping/correction-paths.ts'],
}
