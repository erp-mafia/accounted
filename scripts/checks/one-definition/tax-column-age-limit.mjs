export default {
  rule: 'tax-column-age-limit',
  says: 'The columns of the tax tables are drawn at one age per income year, the age a person had turned when the year began: 66 through income year 2026, 67 from 2027. It is not the age limit for reduced arbetsgivaravgifter, which the payroll config holds. The suggested column, the names of the columns and the texts on the employee page all read it.',
  home: 'src/lib/salary/tax-column.ts: taxColumnAgeLimit',
  why: 'Skatteverket states the age in each year\'s technical description (SKV 433). It was written as 66 in the calculation, in four column names and in two texts, so the 2027 tables would have sent a person born in 1960 to column 3, which withholds too little.',
  match: [
    // The limit subtracted from a year by hand (year, incomeYear, taxYear).
    /\b\w*year\s*-\s*6[67]\b/i,
    // The age at the start of the year held against a written limit.
    /calculateAgeAtYearStart\([^)]*\)\s*(?:>=?|<=?)\s*6[67]\b/,
    // A column named with its own age.
    /(?:Anställd|Pensionär|Pension|aktivitetsersättning,) (?:under )?6[67]\+? år/,
  ],
  sanctioned: [],
}
