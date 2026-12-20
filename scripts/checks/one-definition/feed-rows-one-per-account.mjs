export default {
  rule: 'feed-rows-one-per-account',
  says: "A feed connector's open rows are listed, and counted on Hem where the decision inbox is on, as one row per cash account, or per feed for a row on no cash account.",
  home: 'src/lib/bookkeeping/feed-rows.ts: feedFoldKey (listed by next-step-list.ts foldRows, counted by worklist/categories.ts countFeedRowsFoldedAway)',
  why: 'The decision inbox gathered a payment provider\'s events into one row per cash account while Hem counted each event, so Hem said hundreds of things waited where the Inkorg listed a few dozen.',
  match: [
    // The gathering key written again: the cash account, else the feed.
    /cashAccountId\s*\?\?\s*(source|importSource|\w+\.import_source|\w+\.source)\b/,
    /cash_account_id\s*\?\?\s*(\w+\.)?import_source\b/,
  ],
  sanctioned: ['lib/bookkeeping/feed-rows.ts'],
}
