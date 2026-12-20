export default {
  rule: 'own-verifikat',
  says: "A company's own verifikat are the posted or reversed ones that are no import and no opening balance, plus a mailed SIE file's; a reader of since when it has booked here asks fetchFirstOwnEntryDate, one of whether it has asks hasOwnEntry.",
  home: 'src/lib/bookkeeping/own-entries.ts: fetchFirstOwnEntryDate',
  why: "The bank feed's books start read it inline, and the Inkorg's start step needed the same answer to know a company has booked nothing here; two copies would drift on what counts as own. Hem asked for any posted verifikat instead, so a company that had only imported its books was told everything was done.",
  match: [
    /\bNOT_OWN_SOURCES\s*=/,
    /\.in\('status', \['posted', 'reversed'\]\)\.limit\(1\)/,
    /\.not\(\s*'source_type',\s*'in',\s*['"`]\(import,\s*opening_balance\)/,
  ],
  sanctioned: ['lib/bookkeeping/own-entries.ts'],
  allowed: {},
}
