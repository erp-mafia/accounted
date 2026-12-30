/**
 * A person's name in one field, split into given names and surname.
 *
 * The company register writes the surname first with a comma, "Lindqvist,
 * Karl Erik", and the names it seeds (the board, the signer roster, holders)
 * are kept as it wrote them. The comma says where the surname ends, also one
 * of two words. A name without that comma is read as written given name
 * first: its last word is the surname. A single word has no surname.
 */
export function splitPersonName(name: string): { first: string; last: string } {
  const sides = name.split(',').map((side) => side.trim().split(/\s+/).filter(Boolean).join(' '))
  const [surname, given] = sides
  if (sides.length === 2 && surname && given) return { first: given, last: surname }
  const words = sides.filter(Boolean).join(', ').split(' ').filter(Boolean)
  if (words.length < 2) return { first: words[0] ?? '', last: '' }
  return { first: words.slice(0, -1).join(' '), last: words[words.length - 1]! }
}
