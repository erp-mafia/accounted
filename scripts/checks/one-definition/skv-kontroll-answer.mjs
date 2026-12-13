export default {
  rule: 'skv-kontroll-answer',
  says: "Skatteverket's kontroll of a momsdeklaration is read where each answer puts it: at the top level of the Kontrollera answer, under kontrollResultat in the utkast and lås answers; a status of ERROR is an error even without an itemised finding.",
  home: 'src/lib/skatteverket/kontroll.ts: readKontrollResultat',
  why: "The Kontrollera answer was read as if nested, so Validera showed no findings and said Skatteverket had no objections, and the one-click chain's pre-check never stopped on an ERROR, while the MCP tools read it right with their own copy.",
  match: [/kontroll[Rr]esultat\??\.(resultat|status)\b/],
  sanctioned: ['lib/skatteverket/kontroll.ts'],
}
