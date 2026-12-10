const rule = {
  rule: 'flerarsoversikt-layout',
  says: 'The flerårsöversikt is laid out by flerarsoversiktTable: one row per key figure under its report heading, one column per year, the newest year first; a renderer formats the cells and takes the figures, their order and their headings from there.',
  home: 'src/lib/bokslut/arsredovisning/flerarsoversikt-table.ts: flerarsoversiktTable',
  why: 'Each renderer laid the table out itself: the K2 and K3 PDFs and the one-page screen listed the years as rows, oldest first, while the iXBRL document and the nine-step screen listed them as columns, newest first.',
  match: [
    // A renderer walking the report's years itself: flerarsoversikt.map((row) => ...
    /\bflerarsoversikt\.map\(/,
    // A figure heading written again: 'Soliditet (%)', 'Resultat e.fin.poster'.
    /(?:['"`>]|^)\s*(?:Soliditet \(%\)|Resultat e\.\s?fin\.?\s?poster)/,
  ],
  sanctioned: ['lib/bokslut/arsredovisning/flerarsoversikt-table.ts'],
}

export default rule
