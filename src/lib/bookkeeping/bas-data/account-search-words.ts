/**
 * What was bought, in everyday words, and the BAS accounts it is booked on:
 * what the account search (lib/bookkeeping/account-search.ts) reads beside an
 * account's own number, name and description. The browser gets the words on the
 * catalogue rows of GET /api/bookkeeping/accounts/bas-catalog, never from here.
 *
 * Only words a search for the account's name does not answer: it does not say
 * them ("frimärken" for Porto), or other accounts hold them inside another
 * word ("tåg" in every "företag"). The search shows the word beside the account, so
 * where the account depends on who gets the thing or where it was used, the
 * word says so ("julklapp till kund"). A word is typed in full by its first
 * words: "julklapp" lists the gifts to staff and the gifts to customers.
 *
 * Not built from the purchase categories' words (lib/categories/
 * purchase-category-keywords.ts): those sort a receipt line into a category,
 * and a category has more accounts than one word is right for (a kundlunch on
 * 6071, a medlemsavgift on 6560).
 *
 * The accounts follow the cost types of the swedish-daily-bookkeeping skill
 * (references/cost-types-and-underlag.md, part B).
 */
import type { AccountSearchWord } from '@/lib/bookkeeping/account-search'

interface WordsOnAccounts {
  words: readonly string[]
  /** The usual account first. */
  accounts: readonly string[]
}

const WORDS: readonly WordsOnAccounts[] = [
  // Gifts (B9): who gets it decides the account.
  {
    words: [
      'julklapp till anställda', 'julklappar till anställda', 'julgåva till anställda', 'present till anställda',
      'presenter till anställda', 'gåva till anställda', 'gåvor till anställda', 'personalgåva',
      'julklapp till personalen', 'present till personalen', 'gåva till personalen',
    ],
    accounts: ['7690', '7699'],
  },
  // A representation gift at a holiday is not deductible (Skatteverket, Avdragslexikon
  // för företag), so a julklapp is never suggested on 6071. One with the company's
  // logo can be a reklamgåva, 5960.
  { words: ['julklapp till kund', 'julklappar till kunder', 'julgåva till kund'], accounts: ['6072', '5960'] },
  {
    words: ['present till kund', 'presenter till kunder', 'gåva till kund', 'gåvor till kunder', 'kundgåva', 'kundpresent'],
    accounts: ['6071', '6072', '5960'],
  },
  { words: ['gåva till välgörenhet'], accounts: ['6993'] },

  // Friskvård (B3) is a benefit to staff.
  {
    words: [
      'friskvård till anställda', 'friskvård till personalen', 'friskvårdsbidrag', 'gymkort till anställda',
      'träningskort till anställda', 'massage till anställda',
    ],
    accounts: ['7699', '7690'],
  },

  // A meal is not deductible, with a customer or with staff (B1, B2; IL 16 kap. 2 §).
  { words: ['lunch med kund', 'middag med kund', 'kundlunch', 'kundmiddag', 'affärslunch'], accounts: ['6072'] },
  {
    words: ['lunch med personalen', 'lunch med anställda', 'middag med personalen', 'middag med anställda', 'personallunch', 'julbord med personalen'],
    accounts: ['7632'],
  },

  // Paying late (B13), and fines (B6; IL 9 kap. 9 §).
  { words: ['påminnelseavgift från leverantör'], accounts: ['6991'] },
  { words: ['dröjsmålsränta till leverantör'], accounts: ['8422'] },
  { words: ['parkeringsbot', 'parkeringsböter', 'fortkörningsböter'], accounts: ['6992'] },

  // Travel and the car (B5, B6).
  { words: ['tåg', 'tågbiljett', 'flygbiljett', 'bussbiljett', 'taxi'], accounts: ['5810'] },
  { words: ['hotell i Sverige'], accounts: ['5831'] },
  { words: ['hotell i utlandet'], accounts: ['5832'] },
  { words: ['parkering med företagets bil'], accounts: ['5619'] },
  { words: ['parkering på tjänsteresa'], accounts: ['5890'] },
  { words: ['bensin till företagets bil', 'diesel till företagets bil'], accounts: ['5611'] },

  // Equipment (B4): 5410 up to half a prisbasbelopp, else an asset.
  {
    words: ['dator', 'laptop', 'bildskärm', 'skrivare', 'surfplatta', 'headset', 'tangentbord', 'kontorsstol', 'skrivbord'],
    accounts: ['5410', '1220'],
  },

  // The office.
  { words: ['kontorsmaterial', 'papper', 'pennor'], accounts: ['6110'] },
  { words: ['frimärken'], accounts: ['6250'] },
  { words: ['mobilabonnemang'], accounts: ['6212'] },
  { words: ['kontorshyra'], accounts: ['5010'] },
  { words: ['elräkning'], accounts: ['5020'] },

  // Courses, books, memberships, insurance, bank, bookkeeping (B10 to B13).
  // 7610 is a cost for staff. An owner's own course in an enskild firma goes on
  // 6991, as the purchase category expense_education books it (category-mapping.ts).
  { words: ['kurs för anställda', 'kursavgift för anställda', 'konferensavgift för anställda'], accounts: ['7610'] },
  {
    words: ['kurs för ägaren i enskild firma', 'kursavgift för ägaren i enskild firma', 'konferensavgift för ägaren i enskild firma'],
    accounts: ['6991'],
  },
  { words: ['bok', 'böcker', 'dagstidning'], accounts: ['6970'] },
  { words: ['medlemsavgift', 'medlemskap'], accounts: ['6982'] },
  { words: ['reseförsäkring', 'ansvarsförsäkring'], accounts: ['6310'] },
  { words: ['bankavgift', 'kontoavgift'], accounts: ['6570'] },
  { words: ['bokföringsbyrå'], accounts: ['6530'] },
]

/** Account number to the words it is found by, the ones it is the usual account for first. */
export const SE_ACCOUNT_SEARCH_WORDS: ReadonlyMap<string, readonly AccountSearchWord[]> = (() => {
  const map = new Map<string, AccountSearchWord[]>()
  for (const { words, accounts } of WORDS) {
    accounts.forEach((account, place) => {
      map.set(account, [...(map.get(account) ?? []), ...words.map((word) => ({ word, place }))])
    })
  }
  for (const list of map.values()) list.sort((a, b) => a.place - b.place)
  return map
})()
