export default {
  rule: 'a1-certificate-coverage',
  says: "Pay is free from arbetsgivaravgifter because of another country's social insurance only when the A1 certificate on the employee covers every day the payslip pays for (the month of a fixed salary, the days an hourly run reads, and the earlier days its late hours, additions and semesterersättning are for), counted within the employment; otherwise the whole pay carries avgifter.",
  home: 'src/lib/salary/foreign-social-insurance.ts: certificateCoverage, otherDaysPaidFor; src/lib/salary/deviation-period.ts: payslipPaidDays',
  why: 'SAL 1 kap. 3 § and Regulation (EC) No 987/2009 article 5: the calculation, the review before approval and the semesterlöneskuld must agree on which days the certificate covers, or a month is booked one way and warned about another.',
  match: [/\bforeign_social_insurance_(?:from|to)\)?!?\s*(?:<=?|>=?)/, /(?:<=?|>=?)\s*[\w.!?]*\bforeign_social_insurance_(?:from|to)\b/],
  sanctioned: ['lib/salary/foreign-social-insurance.ts'],
}
