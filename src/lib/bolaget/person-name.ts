/**
 * A person's name as the words in it, lower case and sorted: "Lindqvist,
 * Karl Erik" is erik, karl, lindqvist. A word that stands twice is kept
 * twice: "Anna Anna" is not "Anna". Pure: the registers (people.ts) and the
 * board page read a name the same way.
 */
export function personNameWords(name: string): string[] {
  return name.toLocaleLowerCase('sv').split(/[\s,]+/).filter(Boolean).sort()
}
