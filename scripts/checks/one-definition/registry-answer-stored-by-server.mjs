export default {
  rule: 'registry-answer-stored-by-server',
  says: "What the company register says about a company (companies.tic_snapshot, and when it was given) is the answer the server itself got, stored by the server with its own client.",
  home: 'src/lib/company/registry-snapshot.ts: storeRegistryAnswer',
  why: "The legal form, the registration day and the annual reports registered are read from it as the register's word, so each stored answer is one the register gave the server.",
  match: [
    // A value given to one of the two columns. A type that names them is not a write.
    /\btic_snapshot(?:_fetched_at)?['"]?\s*:(?!\s*(?:string\b|unknown\b|[A-Z]))/,
  ],
  sanctioned: ['lib/company/registry-snapshot.ts'],
}
