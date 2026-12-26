export default {
  rule: 'payslip-no-avgift-underlag',
  says: "A payslip whose avgiftsunderlag the review step adjusted to 0 kr carries no arbetsgivaravgifter, on the pay or on its semesteravsättning; an F-skatt payslip ignores the adjustment.",
  home: 'src/lib/salary/declared-avgifter.ts: adjustedToNoAvgiftUnderlag; src/lib/salary/vacation-avgifter.ts: vacationAccrualAvgifter, vacationWithoutAvgifterIds',
  why: 'K2 punkt 17.10: the avgifter in the semesterlöneskuld are those the arbetsgivardeklaration declares. The adjustment took the avgifter off the pay and the AGI, while 7519/2940 and the employer cost kept 31,42 % on the semesteravsättning.',
  match: [
    /\bavgifter_basis_override\)?\s*[!=]==?\s*0\b/,
    /\.(?:eq|neq|or|filter)\(.*\bavgifter_basis_override\b/,
  ],
  sanctioned: ['lib/salary/declared-avgifter.ts', 'lib/salary/vacation-avgifter.ts'],
  allowed: {
    'lib/api/schemas.ts': 'Checks the adjustment as it is sent, before there is a payslip to ask about.',
    'lib/salary/sports-compensation-year.ts':
      'Asks for pay an earlier month owes avgifter on once the year reaches the limit, so the age exemption is left out too.',
    'lib/salary/agi/generate-declaration.ts': 'Asks for the opposite: a partial underlag above 0 kr, which the AGI refuses.',
    'lib/salary/run-calculation.ts': 'Asks whether a corrected month had avgifter before the idrottsersättning tick.',
  },
}
