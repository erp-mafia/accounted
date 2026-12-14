import { fileInEtjanstInstead } from './filing-path'

/**
 * What a sale of shares on INK2S 4.7 Avyttring av delägarrätter needs from
 * the company: what was sold. Skatteverket taxes the sale by the character of
 * what was sold ("För det första måste du titta på vad det är som sålts. Är
 * det aktier eller handelsbolagsandelar? Om det är aktier, vilken karaktär har
 * de (d.v.s. är de lageraktier, näringsbetingade aktier eller
 * kapitalplaceringsaktier)?", SKV 294 utgåva 25, "Aktier och andelar"), and
 * the books cannot tell which, so the company answers for each sale and
 * nothing is assumed. Pure: the INK2 page reads it too.
 */

/**
 * The BAS kontogrupper for the result of a sale of andelar and värdepapper:
 * 802 Resultat vid försäljning av andelar i koncernföretag, 812 ... i
 * intresseföretag och gemensamt styrda företag samt övriga företag som det
 * finns ett ägarintresse i, 822 Resultat vid försäljning av värdepapper i och
 * långfristiga fordringar hos andra företag, and 835 Resultat vid försäljning
 * av kortfristiga placeringar. 822 and 835 also take fordringar and other
 * placeringar than delägarrätter: the company's answer says which.
 */
const SHARE_SALE_ACCOUNT = /^(?:802|812|822|835)\d$/

/** Whether a booked result on the account is the result of a sale of andelar or värdepapper (BAS 802x, 812x, 822x, 835x). */
export function isShareSaleAccount(accountNumber: string): boolean {
  return SHARE_SALE_ACCOUNT.test(accountNumber)
}

/** The company's answers, in the order the question lists them. */
export const SHARE_SALE_ANSWERS = [
  'naringsbetingad',
  'naringsbetingad_inom_ett_ar',
  'kapitalplacering',
  'handelsbolagsandel',
  'annat',
] as const

export type ShareSaleAnswer = (typeof SHARE_SALE_ANSWERS)[number]

export function isShareSaleAnswer(value: unknown): value is ShareSaleAnswer {
  return typeof value === 'string' && (SHARE_SALE_ANSWERS as readonly string[]).includes(value)
}

/**
 * Where an answer files the sale's booked result:
 *   - '4.7': 4.7 a (vinst) and 4.7 b (förlust), with no taxable part
 *     (näringsbetingade andelar under the main rule);
 *   - '4.7-taxed': 4.7 a and b, and the taxable vinst on 4.7 e and the
 *     deductible förlust on 4.7 f;
 *   - '4.8': 4.8 a (vinst) and 4.8 c (förlust), for a handelsbolagsandel;
 *   - null: no adjustment, the booked result is the taxed result.
 */
export function shareSaleRow(answer: ShareSaleAnswer): '4.7' | '4.7-taxed' | '4.8' | null {
  switch (answer) {
    case 'naringsbetingad':
      return '4.7'
    case 'naringsbetingad_inom_ett_ar':
    case 'kapitalplacering':
      return '4.7-taxed'
    case 'handelsbolagsandel':
      return '4.8'
    case 'annat':
      return null
  }
}

/**
 * Skatteverket's definitions, quoted from SKV 294 utgåva 25 ("Broschyren
 * gäller när beskattningsåret gått ut under 2026"), page 10, the text the
 * question shows before the answers. Swedish in every locale: it is
 * Skatteverket's.
 */
export const SHARE_SALE_DEFINITIONS =
  'Aktier delas skattemässigt in i kapitaltillgångar och lagertillgångar. Aktier är en lagertillgång om det ägande företaget yrkesmässigt bedriver handel med värdepapper. Omsättning av sådana lageraktier beskattas enligt de vanliga reglerna för näringsverksamhet. En aktie som är en kapitaltillgång kan i sin tur antingen vara en näringsbetingad aktie eller en kapitalplaceringsaktie. Aktien är näringsbetingad om aktien inte är marknadsnoterad (d.v.s. alla onoterade aktier är näringsbetingade om de inte är lageraktier), aktien är marknadsnoterad och innehavet motsvarar 10 % eller mer av röstetalet, eller innehavet betingas av den rörelse som bedrivs av företaget eller av ett företag som med hänsyn till äganderättsförhållandena kan anses stå det nära. Om aktien inte är en näringsbetingad aktie är den en kapitalplaceringsaktie. (Skatteverket, SKV 294.)'

/**
 * What each answer means for the sale, in Skatteverket's words (SKV 294
 * utgåva 25, pages 10-11 and 29-30, and inkomstskattelagen where SKV 294
 * refers to the rule).
 */
export const SHARE_SALE_ANSWER_RULES: Readonly<Record<ShareSaleAnswer, string>> = {
  naringsbetingad:
    `Vinster som uppstår vid försäljning av näringsbetingade aktier ska enligt huvudregeln inte tas upp till beskattning. Förluster vid en försäljning får då inte heller dras av. (SKV 294.) Den bokförda vinsten dras bort vid punkt 4.7 a och en bokförd förlust läggs till vid punkt 4.7 b. Var det sålda företaget ett skalbolag gäller inte huvudregeln: "Överstiger marknadsvärdet på det avyttrade företagets likvida tillgångar halva ersättningen för aktierna eller andelarna är det ett skalbolag", och en juridisk person "ska beskattas för hela ersättningen utan avdrag för andelarnas omkostnadsbelopp" om inte en skalbolagsdeklaration har kommit in inom 60 dagar eller särskilda skäl talar emot det (SKV 294). SRU-filen räknar inte med skalbolagsbeskattning. ${fileInEtjanstInstead('skalbolagsbeskattningen')}`,
  naringsbetingad_inom_ett_ar:
    'Är den näringsbetingade aktien marknadsnoterad och har innehavet varat kortare tid än ett år gäller dock inte huvudregeln. I dessa situationer är vinsten skattepliktig och förlusten avdragsgill. (SKV 294.) Kapitalvinsten på en marknadsnoterad andel är skattefri om andelen under en sammanhängande tid om ett år närmast före avyttringen har varit näringsbetingad hos säljaren (IL 25 a kap. 6 §).',
  kapitalplacering:
    'För kapitalplaceringsaktier gäller att vinster är skattepliktiga. Förluster som uppkommer får bara dras av mot vinster på delägarrätter. Till den del förlusterna inte kan nyttjas får de rullas vidare till nästa år och utnyttjas på motsvarande sätt. En förlust som uppkommer vid avyttring till ett företag i intressegemenskap får dock inte dras av omedelbart. (SKV 294.) Hit hör också andra delägarrätter som inte är näringsbetingade, till exempel andelar i en värdepappersfond (IL 48 kap. 2 §).',
  handelsbolagsandel:
    'En andel i ett handelsbolag behandlas alltid som näringsbetingad andel om den är en kapitaltillgång och ägs av ett företag. Om det är en handelsbolagsandel som sålts ska den justeringen inte ske vid punkt 4.7 utan vid punkt 4.8. (SKV 294.) Den bokförda vinsten läggs tillbaka vid punkt 4.8 a och en bokförd förlust vid punkt 4.8 c.',
  annat:
    'Ingen justering vid punkt 4.7: det sålda är inte aktier eller andra delägarrätter som är kapitaltillgångar, till exempel en fordran, en obligation eller lageraktier i en värdepappersrörelse ("Omsättning av sådana lageraktier beskattas enligt de vanliga reglerna för näringsverksamhet", SKV 294). Det bokförda resultatet beskattas som det står.',
}
