import { z } from 'zod'
import { VAXA_STOD_AGI_FIELDS_RETIRED_FROM } from '../vaxa-stod'
import { AGI_TEXT50_MAX, AGI_TEXT50_PATTERN } from './workplace'

/**
 * Zod schemas for Skatteverket AGI pre-flight kontrollera endpoints.
 * Matches the v1.7 §7 (HU) and §8 (IU) JSON spec exactly, with strict()
 * to reject unknown properties: without this guard, a caller could inject
 * fields like agRegistreradId or personnummer overrides into the payload
 * we forward verbatim to SKV.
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

// SEK amount as non-negative integer with a sanity cap matching SKV's
// internal BELOPP10 (10-digit) ceiling. Bigger values are rejected locally
// rather than forwarded.
const AMOUNT = z.number().int().nonnegative().max(9_999_999_999)

const SPEC_NUMBER = z.number().int().min(1).max(999_999_999)

// TEXT50 (arbetsgivardeklaration_component_1.1.xsd): 1 to 50 characters, not
// only spaces, no < or >.
const TEXT50 = z.string().trim().min(1).max(AGI_TEXT50_MAX).regex(AGI_TEXT50_PATTERN)

export const AGIKontrolleraHUSchema = z
  .object({
    agRegistreradId: IDENTITET,
    redovisningsPeriod: REDOVISNINGSPERIOD,
    summaSkatteavdr: AMOUNT.optional(),
    summaArbAvgSlf: AMOUNT.optional(),
    totalSjuklonekostnad: AMOUNT.optional(),
  })
  .strict()

export const AGIKontrolleraIUSchema = z
  .object({
    agRegistreradId: IDENTITET,
    redovisningsPeriod: REDOVISNINGSPERIOD,
    betalningsmottagarId: IDENTITET,
    specifikationsnummer: SPEC_NUMBER,

    // Cash + tax: FK011 / FK001
    kontantErsattningUlagAG: AMOUNT.optional(),
    avdrPrelSkatt: AMOUNT.optional(),

    // Benefit amounts (UlagAG variants). Kostförmån has no field of its
    // own: it is summed into FK012 with the other benefits (#81).
    skatteplBilformanUlagAG: AMOUNT.optional(),       // FK013
    drivmVidBilformanUlagAG: AMOUNT.optional(),       // FK018
    skatteplOvrigaFormanerUlagAG: AMOUNT.optional(),  // FK012

    // Housing benefit KRYSS flags
    bostadsformanSmahusUlagAG: z.boolean().optional(),    // FK041
    bostadsformanEjSmahusUlagAG: z.boolean().optional(),  // FK043

    // UlagEA variants: underlag for the recipient's egenavgifter, where the
    // AGI declares an F-skatt payee's pay and benefits (Fältlista 1.1.18.1
    // FK125 "inkomst av tjänst för mottagare med F-skatt"; #82). JSON names
    // per Tjänstebeskrivning Arbetsgivardeklaration inlämning 8.2. As for
    // FK041/FK043, the housing flags carry no amount: the förmånsvärde goes
    // in FK126 (kontroll S_157, which Skatteverket answers in kontrollsvar).
    kontantErsattningUlagEA: AMOUNT.optional(),           // FK125
    skatteplBilformanUlagEA: AMOUNT.optional(),           // FK127
    drivmVidBilformanUlagEA: AMOUNT.optional(),           // FK128
    skatteplOvrigaFormanerUlagEA: AMOUNT.optional(),      // FK126
    bostadsformanSmahusUlagEA: z.boolean().optional(),    // FK123
    bostadsformanEjSmahusUlagEA: z.boolean().optional(),  // FK124

    // Ej UlagSA variants: pay that is no underlag for socialavgifter
    kontantErsattningEjUlagSA: AMOUNT.optional(),         // FK131
    skatteplBilformanEjUlagSA: AMOUNT.optional(),         // FK133
    drivmVidBilformanEjUlagSA: AMOUNT.optional(),         // FK134
    skatteplOvrigaFormanerEjUlagSA: AMOUNT.optional(),    // FK132
    bostadsformanSmahusEjUlagSA: z.boolean().optional(),  // FK137
    bostadsformanEjSmahusEjUlagSA: z.boolean().optional(),// FK138

    // Where the employee works (lib/salary/agi/workplace.ts); JSON names per
    // Tjänstebeskrivning Arbetsgivardeklaration inlämning, bilaga A.
    arbetsplatsensGatuadress: TEXT50.optional(),                 // FK245
    arbetsplatsensOrt: TEXT50.optional(),                        // FK246
    arbetsstallenummer: z.number().int().min(0).max(99999).optional(), // FK060

    // Flags
    formanHarJusterats: z.boolean().optional(),  // FK048
    forstaAnstalld: z.boolean().optional(),      // FK062, last valid period 202512
    vaxaStod: z.boolean().optional(),            // FK063, last valid period 202512
    borttag: z.boolean().optional(),             // FK205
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
