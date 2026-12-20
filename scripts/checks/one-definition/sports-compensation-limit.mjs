export default {
  rule: 'sports-compensation-limit',
  says: "Idrottsersättning from an ideell förening that promotes sport is free from skatteavdrag and arbetsgivaravgifter while the year's pay from the association (pay and taxable benefits, by payment date) has not reached half a prisbasbelopp; at the limit itself the exemption is gone.",
  home: 'src/lib/salary/sports-compensation.ts: sportsCompensationLimit, reachesSportsCompensationLimit; src/lib/salary/sports-compensation-year.ts: sportsCompensationYearPay',
  why: 'SAL 2 kap. 19 § and SFL 10 kap. 4 § 4: the calculation and the review before approval must warn on the same krona, and "inte har uppgått till" makes the limit itself too much.',
  match: [/prisbasbelopp\s*\/\s*2\b/i, /prisbasbelopp\s*\*\s*0?\.5\b/i],
  sanctioned: ['lib/salary/sports-compensation.ts'],
}
