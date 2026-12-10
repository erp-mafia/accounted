export default {
  rule: 'k3-deferred-tax-refused',
  says: "The K3 årsredovisning refuses a year whose balance sheet's uppskjuten skatt has nothing computed behind it, is not what the year-end's deferred tax step computes for the year now, or leaves out real property with no tax plan (AR-K3-DEFERRED-TAX-NOT-COMPUTED, AR-K3-DEFERRED-TAX-MISMATCH, AR-K3-TAX-PLAN-MISSING), a first K3 year after K2 included, and a first K3 year that chose the 35.27 relief and carries deferred tax (AR-K3-DEFERRED-TAX-RELIEF-UNSUPPORTED); the bokslut warns of the same before the close.",
  home: 'src/lib/bokslut/arsredovisning/eligibility.ts: k3DeferredTaxIssues, read before the close through src/lib/bokslut/arsredovisning/k3-deferred-tax.ts: loadK3DeferredTaxRefusals',
  why: 'The bokslut could close a K3 year whose deferred tax the årsredovisning then refused, and the way back went through opening the year again.',
  match: [
    // The year's deferred tax judged by hand from what it stands on.
    /deferredTax\??\.basis\s*[!=]==/,
  ],
  sanctioned: ['lib/bokslut/arsredovisning/eligibility.ts'],
}
