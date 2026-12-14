import { z } from 'zod'
import { VAXA_STOD_AGI_FIELDS_RETIRED_FROM } from '../vaxa-stod'
import { AGI_TEXT50_MAX, AGI_TEXT50_PATTERN } from './workplace'

/**
 * Zod schemas for Skatteverket AGI pre-flight kontrollera endpoints
 * (POST /underlag/huvuduppgift/kontrollera and /underlag/individuppgift/
 * kontrollera). They mirror Skatteverket's own JSON schemas, huvuduppgift.json
 * and individuppgift.json in the Arbetsgivardeklaration inlämning RAML
 * library 1.0.13: every property, its type and its limits, so an uppgift
 * Skatteverket's schema takes is never refused here. strict() rejects
 * unknown properties, as the official schemas do (additionalProperties:
 * false): without it a caller could put any field into the payload we
 * forward verbatim to SKV.
 *
 * The property names are the XML element names with a lower-case first
 * letter; the comments give the fältkod and the XSD type
 * (arbetsgivardeklaration_component_1.1.xsd).
 *
 * Conventions used by Skatteverket:
 *   - IDENTITET: 12 digits (orgnr prefixed "16" + 10 digits, or personnummer YYYYMMDDXXXX)
 *   - redovisningsPeriod: YYYYMM
 *   - amount fields: integer SEK (no decimals)
 *   - boolean kryss fields: true/false (JSON): SKV converts to <FK>1</FK> in XML
 */

// 12-digit IDENTITET pattern. Slightly looser than the XSD regex used in
// xml-generator.ts (we don't re-validate samordningsnummer arithmetic here)
// because SKV will reject malformed values on its end with a clearer
// felmeddelande than we can surface: what matters here is that we don't
// forward an obviously bogus or oversized string.
const IDENTITET = z
  .string()
  .regex(/^\d{12}$/, 'Förväntat 12-siffrigt IDENTITET (orgnr eller personnummer).')

const REDOVISNINGSPERIOD = z
  .string()
  .regex(/^\d{6}$/, 'Förväntat YYYYMM.')
  // First period the API accepts; same constraint as xml-generator.
  .refine((s) => Number.parseInt(s, 10) >= 201807, {
    message: 'Redovisningsperioden är tidigare än 201807 (AGI API minimum).',
  })

/**
 * A whole number within the official schema's minimum and maximum: an
 * amount in whole kronor (BELOPP6 to BELOPP12), a count or a code. Bigger
 * values are rejected locally rather than forwarded.
 */
const int = (min: number, max: number) => z.number().int().min(min).max(max)

/** A text field with the official schema's length limits. */
const text = (min: number, max: number) => z.string().min(min).max(max)

const KRYSS = z.boolean()

// FK222 Födelsetid: a valid date YYYYMMDD and a three-digit serial (the
// official schema's pattern, anchored).
const FODELSETID =
  /^(?:((((19|20)[0-9][0-9])(((01|03|05|07|08|10|12)(0[1-9]|1[0-9]|2[0-9]|3[0-1]))|((04|06|09|11)(0[1-9]|1[0-9]|2[0-9]|30))|((02)(0[1-9]|1[0-9]|2[0-8]))))|(((19|20)(04|08|12|16|20|24|28|32|36|40|44|48|52|56|60|64|68|72|76|80|84|88|92|96)(0229))|(20000229)))[0-9]{3})$/

// TEXT50 (arbetsgivardeklaration_component_1.1.xsd): 1 to 50 characters, not
// only spaces, no < or >.
const TEXT50 = z.string().trim().min(1).max(AGI_TEXT50_MAX).regex(AGI_TEXT50_PATTERN)

export const AGIKontrolleraHUSchema = z
  .object({
    agRegistreradId: IDENTITET, // FK201 IDENTITET
    redovisningsPeriod: REDOVISNINGSPERIOD, // FK006 REDOVISNINGSPERIOD
    summaSkatteavdr: int(0, 999_999_999_999).optional(), // FK497 BELOPP12
    summaArbAvgSlf: int(0, 999_999_999_999).optional(), // FK487 BELOPP12
    totalSjuklonekostnad: int(0, 999_999_999_999).optional(), // FK499 BELOPP12
    ulagSkatteavdrPensFors: int(0, 999_999_999_999).optional(), // FK491 BELOPP12
    skatteavdrPensFors: int(0, 999_999_999_999).optional(), // FK495 BELOPP12
    ulagSkatteavdrRantaUtd: int(0, 999_999_999_999).optional(), // FK492 BELOPP12
    skatteavdrRantaUtd: int(0, 999_999_999_999).optional(), // FK496 BELOPP12
    ulagSlfVinstandel: int(0, 999_999_999_999).optional(), // FK481 BELOPP12
    slfVinstandelFK486: int(0, 999_999_999_999).optional(), // FK486 BELOPP12
    ulagFoU: int(0, 999_999_999_999).optional(), // FK470 BELOPP12
    avdragFoU: int(0, 9_999_999).optional(), // FK475 BELOPP7
    ulagRegionaltStod: int(0, 999_999_999_999).optional(), // FK471 BELOPP12
    avdragRegionaltStod: int(0, 999_999).optional(), // FK476 BELOPP6
    annatDriftstod: int(0, 999_999_999_999).optional(), // FK463 BELOPP12
    ulagRederiRegress: int(0, 999_999_999_999).optional(), // FK472 BELOPP12
    avdragRederiRegress: int(0, 999_999_999_999).optional(), // FK477 BELOPP12
    ejFastDriftstalleISv: KRYSS.optional(), // FK302 KRYSS
  })
  .strict()

export const AGIKontrolleraIUSchema = z
  .object({
    agRegistreradId: IDENTITET, // FK201 IDENTITET
    redovisningsPeriod: REDOVISNINGSPERIOD, // FK006 REDOVISNINGSPERIOD
    specifikationsnummer: int(1, 9_999_999_999), // FK570 SPECIFIKATIONSNUMMER

    // The payee: a Swedish number, or födelsetid or annat id with name and
    // address. The official schema requires none of them.
    betalningsmottagarId: IDENTITET.optional(), // FK215 IDENTITET
    fodelsetid: z.string().regex(FODELSETID, 'Förväntat födelsetid ÅÅÅÅMMDDNNN.').optional(), // FK222 FODELSETID
    annatId: text(1, 50).optional(), // FK224 TEXT50
    fornamn: text(1, 50).optional(), // FK216 TEXT50
    efternamn: text(1, 50).optional(), // FK217 TEXT50
    gatuadress: text(1, 50).optional(), // FK218 TEXT50
    gatuadress2: text(1, 50).optional(), // FK228 TEXT50
    postnummer: text(1, 9).optional(), // FK219 POSTNUMMER
    postort: text(1, 50).optional(), // FK220 TEXT50
    landskodPostort: text(2, 2).optional(), // FK221 LANDSKOD
    friAdress: text(1, 200).optional(), // FK230 TEXT200
    orgNamn: text(1, 200).optional(), // FK226 TEXT200
    fodelseort: text(1, 50).optional(), // FK077 TEXT50
    landskodFodelseort: text(2, 2).optional(), // FK078 LANDSKOD
    landskodMedborgare: text(2, 2).optional(), // FK081 LANDSKOD
    tIN: text(1, 20).optional(), // FK252 TEXT20
    landskodTIN: text(2, 2).optional(), // FK076 LANDSKOD

    // Skattefält
    avdrPrelSkatt: int(0, 9_999_999_999).optional(), // FK001 BELOPP10
    avdrSkattSINK: int(0, 9_999_999_999).optional(), // FK274 BELOPP10
    avdrSkattASINK: int(0, 9_999_999_999).optional(), // FK275 BELOPP10
    skattebefrEnlAvtal: KRYSS.optional(), // FK114 KRYSS
    lokalanstalld: KRYSS.optional(), // FK253 KRYSS
    ambassadanstISvMAvtal: KRYSS.optional(), // FK094 KRYSS
    ejskatteavdragEjbeskattningSv: KRYSS.optional(), // FK276 KRYSS

    // Underlag for arbetsgivaravgifter. Kostförmån has no field of its own:
    // it is summed into FK012 with the other benefits (#81).
    kontantErsattningUlagAG: int(0, 9_999_999_999).optional(), // FK011 BELOPP10
    skatteplOvrigaFormanerUlagAG: int(0, 9_999_999_999).optional(), // FK012 BELOPP10
    skatteplBilformanUlagAG: int(0, 9_999_999).optional(), // FK013 BELOPP7
    drivmVidBilformanUlagAG: int(0, 9_999_999).optional(), // FK018 BELOPP7
    betForDrivmVidBilformanUlagAG: int(0, 9_999_999).optional(), // FK098 BELOPP7
    avdragUtgiftArbetet: int(0, 99_999_999).optional(), // FK019 BELOPP8
    bostadsformanSmahusUlagAG: KRYSS.optional(), // FK041 KRYSS
    bostadsformanEjSmahusUlagAG: KRYSS.optional(), // FK043 KRYSS
    formanHarJusterats: KRYSS.optional(), // FK048 KRYSS
    andelStyrelsearvode: int(0, 9_999_999_999).optional(), // FK023 BELOPP10

    // UlagEA variants: underlag for the recipient's egenavgifter, where the
    // AGI declares an F-skatt payee's pay and benefits (Fältlista 1.1.18.1
    // FK125 "inkomst av tjänst för mottagare med F-skatt"; #82). As for
    // FK041/FK043, the housing flags carry no amount: the förmånsvärde goes
    // in FK126 (kontroll S_157, which Skatteverket answers in kontrollsvar).
    kontantErsattningUlagEA: int(0, 9_999_999_999).optional(), // FK125 BELOPP10
    skatteplOvrigaFormanerUlagEA: int(0, 9_999_999_999).optional(), // FK126 BELOPP10
    skatteplBilformanUlagEA: int(0, 9_999_999).optional(), // FK127 BELOPP7
    drivmVidBilformanUlagEA: int(0, 9_999_999).optional(), // FK128 BELOPP7
    bostadsformanSmahusUlagEA: KRYSS.optional(), // FK123 KRYSS
    bostadsformanEjSmahusUlagEA: KRYSS.optional(), // FK124 KRYSS

    // Ej UlagSA variants: pay that is no underlag for socialavgifter
    kontantErsattningEjUlagSA: int(0, 9_999_999_999).optional(), // FK131 BELOPP10
    skatteplOvrigaFormanerEjUlagSA: int(0, 9_999_999_999).optional(), // FK132 BELOPP10
    skatteplBilformanEjUlagSA: int(0, 9_999_999).optional(), // FK133 BELOPP7
    drivmVidBilformanEjUlagSA: int(0, 9_999_999).optional(), // FK134 BELOPP7
    formanSomPensionEjUlagSA: KRYSS.optional(), // FK136 KRYSS
    bostadsformanSmahusEjUlagSA: KRYSS.optional(), // FK137 KRYSS
    bostadsformanEjSmahusEjUlagSA: KRYSS.optional(), // FK138 KRYSS

    // Other ersättningar and avdrag
    avrakningAvgiftsfriErs: int(0, 9_999_999).optional(), // FK010 BELOPP7
    andraKostnadsers: int(0, 9_999_999_999).optional(), // FK020 BELOPP10
    underlagRutarbete: int(0, 999_999).optional(), // FK021 BELOPP6
    underlagRotarbete: int(0, 999_999).optional(), // FK022 BELOPP6
    tjanstepension: int(0, 9_999_999_999).optional(), // FK030 BELOPP10
    ersEjSocAvgEjJobbavd: int(0, 9_999_999_999).optional(), // FK032 BELOPP10
    forskarskattenamnden: int(0, 9_999_999_999).optional(), // FK035 BELOPP10
    ersFormanBostadMmSINK: int(0, 9_999_999_999).optional(), // FK036 BELOPP10
    vissaAvdrag: int(0, 99_999_999).optional(), // FK037 BELOPP8
    hyresersattning: int(0, 99_999_999).optional(), // FK039 BELOPP8
    bilersattning: KRYSS.optional(), // FK050 KRYSS
    traktamente: KRYSS.optional(), // FK051 KRYSS
    personaloption: KRYSS.optional(), // FK059 KRYSS
    ersattningsKod1: int(100, 999).optional(), // FK004 ERSATTNINGSKOD
    ersattningsBelopp1: int(0, 9_999_999_999).optional(), // FK005 BELOPP10
    ersattningsKod2: int(100, 999).optional(), // FK084 ERSATTNINGSKOD
    ersattningsBelopp2: int(0, 9_999_999_999).optional(), // FK085 BELOPP10
    ersattningsKod3: int(100, 999).optional(), // FK086 ERSATTNINGSKOD
    ersattningsBelopp3: int(0, 9_999_999_999).optional(), // FK087 BELOPP10
    ersattningsKod4: int(100, 999).optional(), // FK088 ERSATTNINGSKOD
    ersattningsBelopp4: int(0, 9_999_999_999).optional(), // FK089 BELOPP10

    // Arbetsställe and arbetsplats
    arbetsstallenummer: int(0, 99_999).optional(), // FK060 ARBETSSTALLENUMMER
    // The arbetsplats keeps the XSD's TEXT50 pattern too (no < or >, not
    // only spaces), as the filed XML must (lib/salary/agi/workplace.ts).
    arbetsplatsensGatuadress: TEXT50.optional(), // FK245 TEXT50
    arbetsplatsensOrt: TEXT50.optional(), // FK246 TEXT50

    // Work abroad, sjöinkomst and verksamhet
    landskodArbetsland: text(2, 2).optional(), // FK090 LANDSKOD
    utsandUnderTid: z.enum(['A', 'B', 'C']).optional(), // FK091 SANDUNDERTID
    konventionMed: text(2, 2).optional(), // FK305 KONVENTION
    ejFastDriftstalleIndivid: KRYSS.optional(), // FK303 KRYSS
    antalDagarSjoinkomst: int(0, 34).optional(), // FK027 DAGAR
    narfartFjarrfart: z.enum(['N', 'F']).optional(), // FK028 NARFARTFJARRFART
    fartygssignal: text(4, 5).optional(), // FK026 FARTYGSSIGNAL
    fartygetsNamn: text(1, 50).optional(), // FK223 TEXT50
    verksamhetensArt: text(1, 50).optional(), // FK112 TEXT50

    // Flags. FK063 VaxaStod is in the XSD but no longer in the official
    // JSON; it stays for the periods it was valid in (see below).
    forstaAnstalld: KRYSS.optional(), // FK062 KRYSS, last valid period 202512
    vaxaStod: KRYSS.optional(), // FK063 KRYSS, last valid period 202512
    borttag: KRYSS.optional(), // FK205 KRYSS
  })
  .strict()
  // Kontroller S_186 and S_187: the street and ort of the arbetsplats together.
  .refine((iu) => (iu.arbetsplatsensGatuadress === undefined) === (iu.arbetsplatsensOrt === undefined), {
    message: 'Arbetsplatsens gatuadress (FK245) och ort (FK246) anges tillsammans (kontroll S_186, S_187).',
    path: ['arbetsplatsensOrt'],
  })
  .refine(
    (iu) => !(iu.forstaAnstalld === true && iu.vaxaStod === true),
    {
      message: 'FK062 (ForstaAnstalld) och FK063 (VaxaStod) är ömsesidigt uteslutande.',
      path: ['vaxaStod'],
    },
  )
  // Växa-stöd left the AGI with redovisningsperiod 202601 (Lag 2025:1334,
  // lib/salary/vaxa-stod.ts). The fields stay in the schema for the periods
  // they were valid in; for later ones the claim is refused here with the
  // rule instead of Skatteverket's verdict on an unknown field.
  .superRefine((iu, ctx) => {
    if (Number.parseInt(iu.redovisningsPeriod, 10) < VAXA_STOD_AGI_FIELDS_RETIRED_FROM) return
    for (const field of ['forstaAnstalld', 'vaxaStod'] as const) {
      if (iu[field] !== true) continue
      ctx.addIssue({
        code: 'custom',
        message:
          'Växa-stöd (FK062 ForstaAnstalld, FK063 VaxaStod) redovisas inte i arbetsgivardeklarationen från redovisningsperiod 202601. ' +
          'Redovisa fulla arbetsgivaravgifter och ansök om återbetalning hos Skatteverket.',
        path: [field],
      })
    }
  })
