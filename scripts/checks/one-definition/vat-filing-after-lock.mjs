export default {
  rule: 'vat-filing-after-lock',
  says: "A momsdeklaration locked for signing is filed only by a filing Skatteverket lists at /inlamnat after the lock: a kvittensnummer that was not on file when it was locked, or, for a lock stored without that list, one filed after the lock time.",
  home: 'src/lib/skatteverket/inlamnat.ts: vatFilingAfterLock',
  why: "/inlamnat lists every filing of the period, and the kvittens cron and the Moms panel took any answer as the locked declaration's signature, so a correction of a filed period was recorded, mailed and shown as filed before anyone signed it.",
  match: [/\binlamnadTidpunkt\b/, /\bkvittenserAtLock\b/],
  sanctioned: [
    'lib/skatteverket/inlamnat.ts',
    'extensions/general/skatteverket/lib/vat-lock-state.ts',
    'extensions/general/skatteverket/types.ts',
  ],
  allowed: {
    'app/api/v1/companies/[companyId]/skatteverket/vat-declarations/route.ts': "names Skatteverket's fields in the endpoint's description and example answer; it decides no filing.",
  },
}
