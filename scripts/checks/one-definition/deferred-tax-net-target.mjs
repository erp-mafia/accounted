export default {
  rule: 'deferred-tax-net-target',
  says: 'The year-end posts the K3 deferred tax net on one balance sheet post, a liability on 2240 or an asset on 1370 (K3 29.32), and the K3 årsredovisning holds each post to that.',
  home: 'src/lib/bokslut/tax-provision/deferred-tax.ts: deferredTaxTarget',
  why: 'The K3 årsredovisning compared only the net of the two posts, so a skattefordran and a skatteskuld that netted to what the step computes passed, while the balance sheet showed both and the step would never have posted them.',
  match: [/\bliability:\s*Math\.max\(0,/, /\basset:\s*Math\.max\(0,\s*-/],
  sanctioned: ['lib/bokslut/tax-provision/deferred-tax.ts'],
}
