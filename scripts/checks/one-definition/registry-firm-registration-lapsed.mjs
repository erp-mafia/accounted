export default {
  rule: 'registry-firm-registration-lapsed',
  says: "A sole trader struck off at Bolagsverket has no registered firm name and no innehavare there: the ones the register keeps from that registration are former.",
  home: 'src/lib/company-lookup/registered-firm.ts: isRegisteredFirmLapsed (read through tic/lib/lookup.ts pickCompanyName and tic/lib/register-facts.ts representativesInForce)',
  why: "Lens keeps a struck-off sole trader's firm name and innehavare with no end date, and the lookup wrote that former name into a restarted sole trader's new company and showed the former innehavare as its owner.",
  // A name off a Lens document (lookup.ts pickCompanyName) and its board (register-facts.ts representativesInForce): each has one reader, which applies the rule.
  match: [/\bcompanyNamingType\b/, /\bgetRepresentatives\(/],
  sanctioned: [
    'extensions/general/tic/lib/lookup.ts',
    'extensions/general/tic/lib/register-facts.ts',
    'extensions/general/tic/lib/tic-client.ts',
    'extensions/general/tic/lib/tic-types.ts',
  ],
}
