export default {
  rule: 'decision-rows-written-by-server',
  says: 'A row in suggestion_log (what was suggested on a bank line, an underlag or a staged operation, and what was decided) is written by the server, with its own client, after the thing it describes went through.',
  home: 'src/lib/suggestion-log/write.ts: insertDecisionRows, called by recordDecisions, recordInboxDecision and recordOperationDecision',
  why: 'A rule books on its own, and a discarded inbox item is put back, on the strength of these rows, so each one is what the server saw happen.',
  match: [
    // An insert on one line. One broken over lines is not seen.
    /from\(\s*['"]suggestion_log['"]\s*\)\s*\.\s*(?:insert|upsert)\(/,
  ],
  sanctioned: ['lib/suggestion-log/write.ts'],
}
