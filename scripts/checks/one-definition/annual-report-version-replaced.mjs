export default {
  rule: 'annual-report-version-replaced',
  says: 'An årsredovisning version is replaced when another version of the same company and fiscal period, locked after it, is out for signature, signed, filed or registered: nobody signs the replaced one, and a lock that gives it back locks nothing.',
  home: 'src/lib/signing/subjects.ts: laterLockedAnnualReportVersion',
  why: 'A lock superseded only the newest row of the period, so a draft saved between two locks left the earlier version open (migration 20261209124713), and the paper signature, the BankID request, the BankID signature and the lock each need the same answer for the periods locked before that.',
  match: [/\.gt\(\s*['"]finalized_at['"]/],
  sanctioned: ['lib/signing/subjects.ts'],
}
