/**
 * Skatteverket's own example answers for API Momsdeklaration, copied from the
 * RAML definition (asset momsdeklaration 1.0.25, momsdeklaration-library
 * 1.0.38, examples/responses/*.raml) on Utvecklarportalen. Tests of code that
 * reads these answers start from them, not from a mock shaped like the reader.
 */

/** RAML momsuppgift with every field 0, as in the /inlamnat example. */
const ZERO_MOMSUPPGIFT = {
  momspliktigForsaljning: 0,
  momspliktigaUttag: 0,
  vinstmarginal: 0,
  hyresInkomst: 0,
  momsForsaljningUtgaendeHog: 0,
  momsForsaljningUtgaendeMedel: 0,
  momsForsaljningUtgaendeLag: 0,
  inkopVarorEU: 0,
  inkopTjansterEU: 0,
  inkopTjansterUtanforEU: 0,
  inkopVarorSE: 0,
  inkopTjansterSE: 0,
  momsInkopUtgaendeHog: 0,
  momsInkopUtgaendeMedel: 0,
  momsInkopUtgaendeLag: 0,
  forsaljningVarorEU: 0,
  forsaljningVarorUtanforEU: 0,
  inkopVaror3pHandel: 0,
  forsaljningVaror3pHandel: 0,
  ovrigForsaljningTjansterUtanforSE: 0,
  forsaljningTjansterEU: 0,
  momsfriForsaljning: 0,
  ingaendeMomsAvdrag: 0,
  summaMoms: 0,
  momsImportUtgaendeHog: 0,
  momsImportUtgaendeMedel: 0,
  momsImportUtgaendeLag: 0,
  forsaljningBskKopareSE: 0,
  import: 0,
}

/** examples/responses/200_inlamnatGET.raml: GET /inlamnat/{redovisare}/{redovisningsperiod}. */
export const RAML_INLAMNAT_GET = [
  {
    kvittensnummer: 'cedbf89f-a5ef-4cee-821f-a4cffcf6cc6c',
    redovisningsperiod: '202403',
    redovisare: '165560000092',
    inlamnadTidpunkt: '2025-05-08T11:06:25.721357',
    inlamnadAv: '165560000092',
    momsuppgift: ZERO_MOMSUPPGIFT,
  },
]

/**
 * examples/responses/200_kontrollresultat.raml: POST /kontrollera answers the
 * kontrollresultat itself, its status and resultat at the top level.
 */
export const RAML_KONTROLLERA_POST = {
  status: 'ERROR',
  resultat: [
    {
      status: 'ERROR',
      kod: '49',
      beskrivning: 'Det måste finnas ett belopp i fält 49.',
    },
  ],
}

/** examples/responses/200_utkastPOST.raml: POST /utkast nests the kontrollresultat. */
export const RAML_UTKAST_POST = {
  sparad: true,
  last: true,
  kontrollResultat: { status: 'OK', resultat: [] },
  signeringsLank: 'signingBaseURL',
}

/**
 * A Kontrollera answer with a rimlighetskontroll only, in the RAML shape (the
 * RAML has no WARNING example): "WARNING: det finns minst ett kontrollfel med
 * status WARNING. Inga fel med status ERROR förekommer. Deklarationsutkastet
 * kan ändå skrivas under." (Tjänstebeskrivning 1.6, 4.1.1.2). The text is
 * RK009's "Text som visas" (4.1.1.6).
 */
export const KONTROLLERA_WARNING_ONLY = {
  status: 'WARNING',
  resultat: [
    {
      status: 'WARNING',
      kod: '10',
      beskrivning:
        'Momsuppgifter avseende utgående moms stämmer inte med momsuppgifter som avser momspliktig försäljning eller uttag, momspliktiga inköp vid omvänd betalningsskyldighet eller import.',
    },
  ],
}

/**
 * examples/responses/200_utkastGET.raml: GET /utkast/{redovisare}/{redovisningsperiod}.
 * `last` says whether the draft is locked (Tjänstebeskrivning 1.6, 4.1.1:
 * "uppgift om deklarationsutkastet är låst eller inte").
 */
export const RAML_UTKAST_GET = {
  redovisningsperiod: '202109',
  redovisare: '5020000013',
  sparadTidpunkt: '2019-02-12T08:00:10Z',
  last: false,
  kontrollResultat: { status: 'OK', resultat: [] },
  momsuppgift: { ...ZERO_MOMSUPPGIFT, momspliktigForsaljning: 1000, momspliktigaUttag: 10, momsForsaljningUtgaendeHog: 250 },
}

/** examples/responses/200_lasPUT.raml: PUT /las/{redovisare}/{redovisningsperiod}. */
export const RAML_LAS_PUT = {
  locked: true,
  kontrollResultat: { status: 'OK', resultat: [] },
  signeringsLank: 'signingBaseURL',
}

/**
 * One more filing in the /inlamnat shape: the same period signed again (an
 * ändringsdeklaration), with the documented time format (4.1.1.2,
 * "ÅÅÅÅ-MM-DDTHH:MM:SSZ").
 */
export function inlamnadUppgift(kvittensnummer: string, inlamnadTidpunkt: string, redovisningsperiod = '202403') {
  return { ...RAML_INLAMNAT_GET[0], kvittensnummer, inlamnadTidpunkt, redovisningsperiod }
}
