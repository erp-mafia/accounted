export default {
  rule: 'bankid-engagements-read',
  says: "A page reads the engagements a person's BankID brought through one server-side read, and passes the browser only what it shows of them.",
  home: 'src/lib/company-lookup/own-engagements.ts: readOwnEngagements, storedEngagements',
  why: 'Three pages read them each in its own way, and the company picker was passed more fields than it shows.',
  match: [/from\(\s*['"]bankid_enrichment['"]/],
  sanctioned: [
    'lib/company-lookup/own-engagements.ts',
    // The firmatecknare proof, for several people at once: answers yes or no.
    'lib/company-lookup/signatory.ts',
    // Whether there is a row, nothing of what is in it.
    'lib/supabase/middleware.ts',
    // The writer.
    'extensions/general/tic/index.ts',
  ],
}
