/**
 * What a warning says when the INK2 SRU file cannot carry a figure the
 * declaration needs. Skatteverket documents filöverföring as "Gör klart hela
 * deklarationen i deklarationsprogrammet och spara ner filerna", then the
 * upload, then signing on Mina sidor, and documents no way to complete an
 * uploaded utkast elsewhere; the e-tjänst Inkomstdeklaration 2, 3 och 4
 * takes the whole declaration ("kan du lämna hela deklarationen inklusive
 * Räkenskapsschema (INK2R), Skattemässiga justeringar (INK2S)"). Source:
 * Skatteverket, "Så här lämnar du in och fyller i inkomstdeklarationen åt ett
 * aktiebolag eller en ekonomisk förening". So the advice is the e-tjänst
 * instead of the upload, never "add it in the e-tjänst" after one.
 *
 * `figure` names what the user fills in there, e.g. "schablonintäkten i
 * punkt 4.6a". Swedish, like every INK2 warning.
 */
export function fileInEtjanstInstead(figure: string): string {
  return `Vid filöverföring ska hela deklarationen finnas i filen, så lämna i stället deklarationen i Skatteverkets e-tjänst Inkomstdeklaration 2, 3 och 4, med ${figure}.`
}
