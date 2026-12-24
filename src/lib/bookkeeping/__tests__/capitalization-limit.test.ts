import { describe, expect, it } from 'vitest'
import { CAPITALIZATION_THRESHOLD_YEARS, capitalizationLimit, costWithoutVat, getCapitalizationThreshold } from '../capitalization-limit'

/**
 * The regulation that sets each year's prisbasbelopp, in its own words, from
 * https://data.riksdagen.se/dokument/sfs-<number>.text (2021-866 for SFS
 * 2021:866), read 2026-12-23. A new year is added by quoting its regulation
 * here and putting its amount in capitalization-limit.ts.
 */
const REGULATIONS: ReadonlyArray<readonly [sfs: string, text: string]> = [
  ['2008:753', 'Regeringen fastställer prisbasbeloppet och det förhöjda prisbasbeloppet enligt 1 kap. 6 § lagen (1962:381) om allmän försäkring till 42 800 kronor respektive 43 600 kronor för år 2009.'],
  ['2009:924', 'Regeringen fastställer prisbasbeloppet och det förhöjda prisbasbeloppet enligt 1 kap. 6 § lagen (1962:381) om allmän försäkring till 42 400 kronor respektive 43 300 kronor för år 2010.'],
  ['2010:1132', 'Regeringen fastställer prisbasbeloppet och det förhöjda prisbasbeloppet enligt 1 kap. 6 § lagen (1962:381) om allmän försäkring till 42 800 kronor respektive 43 700 kronor för år 2011.'],
  ['2011:1015', 'Regeringen fastställer prisbasbeloppet och det förhöjda prisbasbeloppet enligt 2 kap. 6-8 §§ socialförsäkringsbalken till 44 000 kronor respektive 44 900 kronor för år 2012.'],
  ['2012:558', 'Regeringen fastställer prisbasbeloppet och det förhöjda prisbasbeloppet enligt 2 kap. 6-8 §§ socialförsäkringsbalken till 44 500 kronor respektive 45 400 kronor för år 2013.'],
  ['2013:715', 'Regeringen fastställer prisbasbeloppet och det förhöjda prisbasbeloppet enligt 2 kap. 6-8 §§ socialförsäkringsbalken till 44 400 kronor respektive 45 300 kronor för år 2014.'],
  ['2014:1053', 'Regeringen fastställer prisbasbeloppet och det förhöjda prisbasbeloppet enligt 2 kap. 6-8 §§ socialförsäkringsbalken till 44 500 kronor respektive 45 400 kronor för år 2015.'],
  ['2015:536', 'Regeringen fastställer prisbasbeloppet och det förhöjda prisbasbeloppet enligt 2 kap. 6-8 §§ socialförsäkringsbalken till 44 300 kronor respektive 45 200 kronor för år 2016.'],
  ['2016:863', 'Regeringen fastställer prisbasbeloppet och det förhöjda prisbasbeloppet enligt 2 kap. 6-8 §§ socialförsäkringsbalken till 44 800 kronor respektive 45 700 kronor för år 2017.'],
  ['2017:865', '1 § Prisbasbeloppet och det förhöjda prisbasbeloppet enligt 2 kap. 6-8 §§ socialförsäkringsbalken ska vara 45 500 kronor respektive 46 500 kronor för år 2018.'],
  ['2018:1549', '1 § Prisbasbeloppet och det förhöjda prisbasbeloppet enligt 2 kap. 6-8 §§ socialförsäkringsbalken ska vara 46 500 kronor respektive 47 400 kronor för år 2019.'],
  ['2019:572', '1 § Prisbasbeloppet och det förhöjda prisbasbeloppet enligt 2 kap. 6-8 §§ socialförsäkringsbalken ska vara 47 300 kronor respektive 48 300 kronor för år 2020.'],
  ['2020:764', '1 § Prisbasbeloppet och det förhöjda prisbasbeloppet enligt 2 kap. 6-8 §§ socialförsäkringsbalken ska vara 47 600 kronor respektive 48 600 kronor för år 2021.'],
  ['2021:866', '1 § Prisbasbeloppet och det förhöjda prisbasbeloppet enligt 2 kap. 6-8 §§ socialförsäkringsbalken ska vara 48 300 kronor respektive 49 300 kronor för år 2022.'],
  ['2022:1398', '1 § Prisbasbeloppet och det förhöjda prisbasbeloppet enligt 2 kap. 6-8 §§ socialförsäkringsbalken ska vara 52 500 kronor respektive 53 500 kronor för år 2023.'],
  ['2023:532', '1 § Prisbasbeloppet och det förhöjda prisbasbeloppet enligt 2 kap. 6-8 §§ socialförsäkringsbalken ska vara 57 300 kronor respektive 58 500 kronor för år 2024.'],
  ['2024:663', '1 § Prisbasbeloppet och det förhöjda prisbasbeloppet enligt 2 kap. 6-8 §§ socialförsäkringsbalken ska vara 58 800 kronor respektive 60 000 kronor för år 2025.'],
  ['2025:872', '1 § Prisbasbeloppet och det förhöjda prisbasbeloppet enligt 2 kap. 6-8 §§ socialförsäkringsbalken ska vara 59 200 kronor respektive 60 500 kronor för år 2026.'],
  ['2026:1779', '1 § Prisbasbeloppet och det förhöjda prisbasbeloppet enligt 2 kap. 6-8 §§ socialförsäkringsbalken ska vara 59 600 kronor respektive 60 900 kronor för år 2027.'],
]

const SET_BY_REGULATION = REGULATIONS.map(([sfs, text]) => {
  const [, amount, year] = text.match(/(\d{2} \d{3}) kronor respektive \d{2} \d{3} kronor för år (\d{4})/)!
  return { sfs, year: Number(year), prisbasbelopp: Number(amount.replace(' ', '')) }
})

describe('getCapitalizationThreshold', () => {
  it.each(SET_BY_REGULATION)('is half the prisbasbelopp of $year, $prisbasbelopp kr (SFS $sfs)', ({ year, prisbasbelopp }) => {
    expect(getCapitalizationThreshold(year)).toBe(prisbasbelopp / 2)
  })

  it('knows the years a regulation is quoted for, and no other', () => {
    expect([...CAPITALIZATION_THRESHOLD_YEARS].sort()).toEqual(SET_BY_REGULATION.map(({ year }) => year))
  })

  // IL 18 kap. 4 § has read "ett halvt prisbasbelopp" since Lag (2009:547),
  // for beskattningsår that begin after 31 December 2008.
  it('starts with the first year the limit is half a prisbasbelopp', () => {
    expect(Math.min(...CAPITALIZATION_THRESHOLD_YEARS)).toBe(2009)
  })

  it.each([2008, 2099, 0, Number.NaN])('has no amount for %s, and lends it no other year\'s', (year) => {
    expect(getCapitalizationThreshold(year)).toBeNull()
  })
})

const calendar = (year: number) => ({ period_start: `${year}-01-01`, period_end: `${year}-12-31` })

describe('capitalizationLimit', () => {
  // IL 2 kap. 27 §: the prisbasbelopp "som gällde för det kalenderår då beskattningsåret gick ut".
  it.each([
    ['a calendar year', calendar(2022), 24_150],
    ['July 2022 to June 2023', { period_start: '2022-07-01', period_end: '2023-06-30' }, 26_250],
    ['a first year of 18 months', { period_start: '2022-07-01', period_end: '2023-12-31' }, 26_250],
  ])('is the one of the year the räkenskapsår ends in: 14 October 2022 in %s', (_, year, limit) => {
    expect(capitalizationLimit(['2022-10-14'], [calendar(2021), year, calendar(2024)])).toBe(limit)
  })

  // The government's own example, prop. 2008/09:129 p. 9: "Ett företag med brutet räkenskapsår som löper
  // från den 1 juli 2009 till den 30 juni 2010 [...] ska företaget [...] använda prisbasbeloppet för år 2010."
  it('is 2010\'s for all of July 2009 to June 2010', () => {
    const year = { period_start: '2009-07-01', period_end: '2010-06-30' }
    for (const day of ['2009-07-01', '2009-12-31', '2010-06-30']) expect(capitalizationLimit([day], [year])).toBe(21_200)
  })

  it('is the lower of two räkenskapsår the dates lie in, whichever comes first', () => {
    const years = [calendar(2014), calendar(2015), calendar(2016), calendar(2022), calendar(2023)]
    expect(capitalizationLimit(['2022-12-28', '2023-01-02'], years)).toBe(24_150)
    expect(capitalizationLimit(['2023-01-02', '2022-12-28'], years)).toBe(24_150)
    // The prisbasbelopp fell from 2015 to 2016.
    expect(capitalizationLimit(['2015-12-28', '2016-01-02'], years)).toBe(22_150)
  })

  it('is, for a date in no recorded räkenskapsår, the lowest of the years it can end in', () => {
    expect(capitalizationLimit(['2022-10-14'], [])).toBe(24_150)
    expect(capitalizationLimit(['2022-10-14'], [calendar(2021)])).toBe(24_150)
    // 22 200 kr for 2014, 22 250 kr for 2015, 22 150 kr for 2016: 18 months from December 2014 end in 2016.
    expect(capitalizationLimit(['2015-10-14'], [])).toBe(22_150)
    expect(capitalizationLimit(['2014-12-15'], [])).toBe(22_150)
  })

  it('counts the first and the last day of a räkenskapsår as in it', () => {
    // 22 250 kr for 2013. In no räkenskapsår the first day would give 22 000 kr (2012), the last 22 200 kr (2014).
    const year = { period_start: '2012-07-01', period_end: '2013-06-30' }
    for (const day of ['2012-07-01', '2013-06-30']) expect(capitalizationLimit([day], [year])).toBe(22_250)
    for (const day of ['2012-06-30', '2013-07-01']) expect(capitalizationLimit([day], [year])).not.toBe(22_250)
  })

  // Prop. 2008/09:129 p. 9: until it is set, "det prisbasbelopp som gällde för året dessförinnan".
  it('is the year before\'s while the amount of the year it ends in is not set', () => {
    const newest = Math.max(...CAPITALIZATION_THRESHOLD_YEARS)
    const year = { period_start: `${newest}-07-01`, period_end: `${newest + 1}-06-30` }
    expect(capitalizationLimit([`${newest}-10-14`], [year])).toBe(getCapitalizationThreshold(newest))
    // But never one from before the purchase.
    expect(capitalizationLimit([`${newest + 1}-02-14`], [year])).toBeNull()
  })

  it('is not known for a räkenskapsår begun before 2009, nor without a date', () => {
    expect(capitalizationLimit(['2009-03-01'], [{ period_start: '2008-07-01', period_end: '2009-06-30' }])).toBeNull()
    expect(capitalizationLimit(['2008-10-14'], [])).toBeNull()
    expect(capitalizationLimit(['2008-10-14', '2010-02-01'], [])).toBeNull()
    expect(capitalizationLimit([], [calendar(2022)])).toBeNull()
    expect(capitalizationLimit([null, undefined, 'igår'], [calendar(2022)])).toBeNull()
  })
})

describe('costWithoutVat', () => {
  it.each([
    ['the VAT the payment holds is left out', 37_500, 7_500, 30_000],
    ['to the öre', 36_999.99, 7_400, 29_599.99],
    ['no VAT stated', 25_000, 0, 25_000],
    ['a part paid before: 48 000 kr and 12 000 kr VAT, 40 000 kr left', 40_000, 12_000, 48_000],
    ['a part paid before: 48 000 kr and 12 000 kr VAT, 20 000 kr left', 20_000, 12_000, 48_000],
    ['a sum rounded down: 25 001 kr and 6 250,25 kr VAT', 31_251, 6_250.25, 25_001],
  ])('%s', (_, paid, vat, cost) => {
    expect(costWithoutVat(paid, vat)).toBe(cost)
  })
})
