export default {
  rule: 'k3-outside-support-code',
  says: "A K3 finding that puts the year outside what Accounted's K3 document covers is the one whose code ends in -UNSUPPORTED (AR-K3-...-UNSUPPORTED), and that suffix alone makes it hold the step of the nine-step årsredovisning that shows it.",
  home: 'src/lib/bokslut/arsredovisning/flow/issues.ts: isOutsideSupportCode',
  why: "A hand-kept list of the outside-support codes missed the K3 matrix's going-concern and fair-value blocks, so their steps could be approved while the lock refused the year.",
  match: [
    // The suffix tested by hand: a regex anchored on it, or the suffix as a string (endsWith).
    /-UNSUPPORTED\$/,
    /['"`]-UNSUPPORTED['"`]/,
    // A hand-kept list of outside-support codes on one line.
    /['"`]AR-K3-[A-Z0-9-]+-UNSUPPORTED['"`]\s*,\s*['"`]AR-K3-[A-Z0-9-]+-UNSUPPORTED['"`]/,
  ],
  sanctioned: ['lib/bokslut/arsredovisning/flow/issues.ts'],
}
