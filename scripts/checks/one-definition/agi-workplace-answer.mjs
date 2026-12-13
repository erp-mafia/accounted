export default {
  rule: 'agi-workplace-answer',
  says: "An employee's tjänsteställe for the arbetsgivardeklaration is the employer's answer: one tjänsteställe with its street and ort together, several tjänsteställen with no address, or not answered; an employee without an answer of their own takes the tjänsteställe the company has stated (company_settings.agi_workplace_street and agi_workplace_city), and with none stated is named in a warning. The individuppgift states fält 245 and 246 together only for one tjänsteställe, and fält 060 when an arbetsställenummer is given; Accounted never guesses an address.",
  home: 'src/lib/salary/agi/workplace.ts: workplaceAnswerIssue, companyWorkplaceIssue, workplaceSourceOf, agiWorkplaceFields, employeesWithoutWorkplace',
  why: "SFL 26 kap. 19 a § första stycket 7 asks for the address of the employee's one workplace, Skatteverket leaves the fields out for several tjänsteställen and refuses one without the other (S_186, S_187); a second reading of the answer would let the employee page, the doors and the file disagree.",
  match: [/ArbetsplatsensGatuadress|ArbetsplatsensOrt/],
  sanctioned: ['lib/salary/agi/workplace.ts', 'lib/salary/agi/xml-generator.ts'],
}
