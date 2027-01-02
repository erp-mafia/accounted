/**
 * The behandlingsregler the systemdokumentation has to spell out (BFNAR
 * 2013:2 p. 9.2-9.15): rules the software applies on its own, written once
 * here so the archive's `revision/systemdokumentation.json` and the
 * Systemdokumentation report (PDF) cannot drift apart. Change references
 * (PR and issue numbers) are deliberate: p. 9.16 dates changes to the
 * behandlingsregler, and app_releases plus behandlingshistorik carry the
 * date each build first ran, so a reader can tie a rule to a version.
 *
 * Swedish, because the document is räkenskapsinformation and is read by
 * revisorer and Skatteverket without the product running.
 */

/** SIE import: which account definitions survive and where amounts must land. */
export const SIE_IMPORT_RULES =
  'SIE-importer bevarar oanvända kontodefinitioner i klass 9. Oanvända konton under 1000 är källsystemets interna konton och tas inte med. Konton med belopp mappas till konton 1000-8999, eftersom klass 0 och 9 inte ingår i balans- och resultatrapporten; för klass 9 med belopp föreslås 2999 OBS-konto. Ett undantag finns: källsystemets konton i klass 9 (internredovisning) får behållas i klass 9 av den som själv väljer det i kontomappningen, så som källsystemet bokfört dem. Har de ingående balans avvisas importen. Det gör den också när bara en del av klass 9 behålls, om den delen varken är noll eller har samma saldo som hela klass 9 i filen. Är klass 9 inte noll för räkenskapsåret visas beloppet på en egen rad under resultatet i resultaträkningen och resultatrapporten. En påfyllnad av ett importerat räkenskapsår följer årets egen mappning av klass 9. Samma mappningsregel gäller i alla importvägar (SIE-fil, flytt från tidigare system, API och MCP) och går före en mappning till klass 9 som en tidigare import sparat utan att någon valt den; importvägar utan mappningssteg tillämpar förslaget direkt (ärende #3312). Källfil och kontomappningar bevaras i importarkivet.'

/** Öresavrundning on supplier invoices, both bokföringsmetoder. */
export const SUPPLIER_INVOICE_ROUNDING_RULES = {
  val: 'Avstängd som standard för nya leverantörsfakturor oavsett företagsinställning. Användaren väljer avrundning när den finns på leverantörens faktura. Redan inlästa avrundningsrader behålls även när valet är avstängt.',
  registrering:
    'När öresavrundning väljs i leverantörsfakturaeditorn sparas skillnaden till hel krona som en separat fakturarad på 3740 utan moms. Raden ingår i fakturabeloppet och bokförs vid registrering enligt faktureringsmetoden eller vid betalning enligt kontantmetoden.',
  moms: 'Avrundningsraden ändrar inte momsbeloppet och ingår inte i beskattningsunderlaget för omvänd skattskyldighet.',
  omfattning:
    'Undantaget från beskattningsunderlaget gäller bara fakturor i SEK och rader på 3740 med momssats 0 och absolutbelopp högst 0,50 kronor. Det avgränsar regeln till avrundning som editorn kan skapa, inte en allmän momstolerans. Större belopp, andra valutor och rader med annan momssats behåller tidigare behandling.',
  historik:
    'Regeln infördes i PR #2849. Programversion och första observerade driftsättning registreras i app_releases och visas i behandlingshistoriken. Äldre fakturor med enbart visningsavrundning ändras inte av denna regel.',
  betalning_kontantmetoden:
    'Enligt kontantmetoden bokförs leverantörsfakturan vid betalningen, och betalkontot krediteras med det belopp som faktiskt lämnade banken. När en banktransaktion i SEK matchas mot fakturan och beloppet avviker mindre än 1 krona från fakturabeloppet bokförs mellanskillnaden på 3740 utan moms och fakturan blir slutbetald. En avvikelse på 1 krona eller mer är en delbetalning och avvisas. När betalningen registreras utan banktransaktion och fakturan har enbart visningsavrundning (äldre fakturor) krediteras betalkontot med det avrundade beloppet att betala och mellanskillnaden bokförs på 3740. Kostnad och ingående moms bokförs alltid med fakturans exakta belopp. Regeln infördes med ärende #2852; programversion och driftsättning framgår av behandlingshistoriken. Redan bokförda verifikationer ändras inte.',
} as const

/**
 * A customer invoice whose stated total is its rows' total rounded to whole
 * kronor before it came here (lib/bookkeeping/invoice-rounding.ts
 * headerOreRounding), in the registration, the kreditfaktura, the
 * kontantmetoden payment and the year-end carry alike.
 */
export const ROUNDED_INVOICE_TOTAL_RULE =
  'En kundfaktura vars totalbelopp redan är avrundat till hel krona, till exempel en importerad faktura, bokförs med det beloppet oavsett inställningen, och skillnaden mot fakturans rader bokförs på 3740 utan moms. Det gäller bara när totalbeloppet är radernas summa avrundad till hel krona och fakturans moms är radernas moms. Annars avvisas fakturans bokföring, och en hel kreditfaktura bokförs med radernas belopp. Regeln infördes för betalningar enligt kontantmetoden i PR #3985 och för övriga verifikat i PR #5032; programversion och driftsättning framgår av behandlingshistoriken.'

/**
 * An invoice issued outside Accounted is stored with ore_rounding false: the
 * provider migration, an invoice registered from the books and a self-billed
 * invoice. The company's setting is about the invoices the company issues here.
 */
export const EXTERNAL_INVOICE_TOTAL_RULE =
  'En kundfaktura som har ställts ut utanför systemet, det vill säga en som har förts över från ett annat program, registrerats från bokföringen eller är en självfaktura, avrundas inte av företagsinställningen utan behåller sitt eget totalbelopp. Regeln infördes i PR #6184; programversion och driftsättning framgår av behandlingshistoriken. Fakturor som redan var lagrade som utställda ändras inte av regeln.'

/**
 * Kontantmetoden: a part payment of a customer invoice that never reached the
 * ledger as a fordran (lib/bookkeeping/invoice-lines.ts
 * buildInvoiceCashPartialLines, checked against the earlier installments by
 * checkPriorCashRecognition). Listed for a cash-method company while
 * CASH_PARTIAL_PAYMENTS_ENABLED is set, and for any company whose books hold
 * a part payment the rule booked.
 */
export const CASH_PARTIAL_PAYMENT_RULE =
  'En delbetalning av en kundfaktura som inte bokförts som fordran bokförs vid betalningen med intäkt och utgående moms per momssats i proportion till det inbetalda beloppet. Andelarna räknas på det sammanlagt inbetalda beloppet, så att delbetalningarna tillsammans ger exakt fakturans belopp per konto och varje delbetalnings moms per momssats avviker högst 1 öre från den exakta andelen. Regeln gäller inte fakturor i utländsk valuta, fakturor med ROT/RUT-avdrag eller skattereduktion för grön teknik, fakturor med periodiserade rader, betalningar med egna konteringsrader, betalningar som matchas direkt mot en enda faktura från en bankhändelse eller markeras med API-nyckel, eller fakturor vars tidigare delbetalningar är bokförda på annat sätt. Då avvisas den automatiska bokföringen och betalningen bokförs manuellt. Programversion och driftsättning framgår av behandlingshistoriken.'

/**
 * Kvittning (lib/invoices/counterparty-setoff): a customer invoice and a
 * supplier invoice of the same counterparty settled against each other.
 * Listed while COUNTERPARTY_SETOFF_ENABLED is set, and for any company whose
 * books hold a set-off voucher.
 */
export const COUNTERPARTY_SETOFF_RULE =
  'En kundfaktura och en leverantörsfaktura till samma motpart (samma organisationsnummer) kan kvittas mot varandra med ett eget verifikat: debet leverantörsskulder och kredit kundfordringar på de konton fakturornas egna verifikat bokförde, med högst det lägsta av de två återstående beloppen. Momsen påverkas inte, eftersom den bokfördes när fakturorna registrerades. Båda fakturorna får en betalningsrad daterad kvittningsdagen och nettot matchas mot bankraden som en vanlig delbetalning. En kvittningsavräkning arkiveras som underlag på verifikatet. Kvittning görs bara i svenska kronor, för fakturor som bokförts som fordran respektive skuld (inte kontantmetoden), utan ROT/RUT-avdrag, utan pågående inkassoärende och utan pågående betalning av leverantörsfakturan. En felaktig kvittning rättas genom att verifikatet återförs (storno), vilket återställer båda fakturorna; verifikatet ändras aldrig i efterhand.'

/**
 * How a verifikation lands in a series, in resolution order, plus the
 * exceptions. The concrete mappings live in the data tables named here.
 */
export const VOUCHER_SERIES_RULES = {
  ordning: [
    'Serie vald av användaren i bokföringsdialogen',
    'Bankkontots egen verifikationsserie (data/cash_accounts.json, fältet voucher_series), gäller verifikat som skapas från banktransaktioner',
    'Serien för kvitton (data/company_settings.json, fältet receipt_voucher_series) när företaget har valt en, gäller verifikat vars underlag är kvitton oavsett om de bokförs mot en banktransaktion, från inkorgen, som utlägg eller av en agent',
    'Webbutikens egen serie för betalsättet (data/webshop_store_settings.json, fältet payment_method_account_map), gäller bokförda order och återbetalningar och kontantfakturor skapade från en order; en order som bokförs igen efter en storno bokförs i det stornerade verifikatets serie',
    'Standardserie per verifikattyp (data/company_settings.json, fältet default_voucher_series_per_source_type)',
    'Serie A',
  ],
  undantag: [
    'Betalningar av kund- och leverantörsfakturor som matchas mot en banktransaktion använder fakturatypens serie, inte bankkontots',
    'Samlingsverifikat (bokföring av flera banktransaktioner i ett verifikat) använder standardserien för banktransaktioner',
    'Serien för kvitton gäller när verifikatets samtliga underlag är typade som kvitton när verifikatet skapas; ett underlag som ännu inte är avläst, eller kvitto tillsammans med annat underlag, följer verifikattypens serie',
    'Underlag som inte är kvitton och bokförs direkt från inkorgen mot en banktransaktion använder standardserien för inkorgsverifikat, inte bankkontots egen serie',
    'En webbutiksorder som bokförs mot en angiven banktransaktion (operationen webshop-orders.book med transaction_id) använder webbutikens serie för betalsättet, annars standardserien för webbutiksorder, inte bankkontots egen serie',
  ],
} as const

/**
 * How a sales invoice gets its löpnummer (ML 17 kap 24 § p. 2): the series, the
 * next number, and when a number is refused.
 */
export const INVOICE_NUMBER_RULES = {
  serie:
    'Kundfakturor och kreditfakturor numreras i företagets egen serie: fakturaprefixet följt av ett löpnummer med minst tre siffror. Proformafakturor har en egen serie (PF-) och tar inga nummer från fakturaserien. Offerter (OF-) och följesedlar (FS-) har egna serier.',
  nasta_nummer:
    'Nästa fakturanummer är det första lediga numret från den inställda startpunkten (Inställningar > Fakturor, Nästa fakturanummer). Nummer som redan finns, till exempel importerade från ett tidigare system, hoppas över; ett överhoppat nummer finns redan och är ingen lucka.',
  unikt:
    'Ett fakturanummer är ett värde: 1 och 001 är samma löpnummer. Databasen avvisar en faktura vars nummer redan finns skrivet på ett annat sätt, oavsett om fakturan skapas, importeras eller registreras via API.',
  ordning:
    'Ett nummer delas aldrig ut under ett högre nummer som redan finns i serien, eftersom det skulle fylla en lucka i serien eller starta om den. Då stoppas utfärdandet utan att något nummer förbrukas, och företaget anger var serien fortsätter: nästa nummer efter det högsta, eller ett nytt prefix för en ny serie. Inställningen avvisar ett nummer som redan finns eller ligger under det högsta. Varje ändring av nästa fakturanummer sparas i ändringsloggen (audit_log, i arkivet revision/behandlingshistorik.json) med tidpunkt och användare. Accounteds egna nummer i det äldre formatet med årtal före löpnumret (till exempel 2026383), utfärdade före den 11 maj 2026, räknas som en avslutad serie.',
  andring:
    'Regeln infördes med migration 20261012161600; programversion och första driftsättning framgår av behandlingshistoriken. Redan utfärdade fakturor och deras nummer ändras inte.',
} as const

/** What the supplier payment row means when a bank match settles a debt. */
export const SUPPLIER_PAYMENT_RULES = {
  bankmatchning:
    'supplier_invoice_payments.amount anger den reglerade skulden i fakturans valuta, inklusive eventuell öresavrundning på 3740. Beloppet motsvarar ökningen av supplier_invoices.paid_amount. Banktransaktionen och verifikatets betalningskonto visar det faktiskt utbetalda beloppet.',
  andring:
    'PR #2850 rättar bankmatchningens betalningsrad. Ändringen gäller nya matchningar från den programversion som innehåller rättningen. Programversionernas första registrerade drifttid finns i app_releases och rapporten Behandlingshistorik; fakturans betalningsdatum anger inte vilken programversion som skapade raden.',
  historik:
    'Äldre bankmatchningar med öresavrundning kan ha sparat utbetalt belopp i stället för reglerad skuld. Historiska reskontror och återföringar som använder dessa rader kan därför avvika med den tidigare avrundningen. Rättningen ändrar inte äldre betalningsrader eller redan avvikande fakturasaldon. Vid granskning jämförs raden med det ursprungliga betalningsverifikatet och banktransaktionen. Äldre delbetalningar utan avrundning har samma belopp enligt båda reglerna.',
} as const

/**
 * The kontantmetoden year-end cut-off (#3440): årsomföring per invoice, no
 * vändning. Shown in the systemdokumentation as a behandlingsregel.
 */
export const KONTANTMETOD_CUTOFF_RULES =
  'Enligt kontantmetoden bokförs kund- och leverantörsfakturor som är obetalda vid räkenskapsårets utgång (BFL 5 kap 2 §) genom årsomföring: en verifikation per faktura, daterad räkenskapsårets sista dag och bokförd som fakturans registrering enligt faktureringsmetoden (intäkt eller kostnad, moms på de ordinarie momskontona, kundfordran på 1510 eller leverantörsskuld på 2440 och för ROT/RUT Skatteverkets del på 1513). Verifikationen kopplas till fakturan, så betalningen nästa år bokförs mot 1510 eller 2440 utan intäkt, kostnad eller moms, och momsen redovisas en gång, i den momsperiod som innehåller räkenskapsårets sista dag. Ingen vändning bokförs. En faktura som betalades efter årsskiftet men innan årsomföringen bokfördes rättas genom storno och rättelse av betalningsverifikationen på dess eget datum. En faktura som vid räkenskapsårets utgång var betald med mer än sitt belopp årsomförs inte, eftersom inget av den är obetalt; den nämns i en varning så att betalningarna kan kontrolleras, utom när en faktura i kronor betalades med mindre än en krona för mycket, vilket betalningen bokförde som öresavrundning. En obetald faktura vars sparade uppgifter inte ger en riktig verifikation (en rad på leverantörsskuldkontot, en valutakurs som saknas eller rader som inte stämmer med fakturans belopp) årsomförs inte förrän den har rättats: den nämns med skälet, bokslutet väntar på den och övriga fakturor årsomförs. En årsomföring kan bara ångras genom storno daterad samma dag, och bara så länge fakturan saknar betalningar och krediteringar. Äldre bokslutsavgränsningar med vändning ändras inte. Regeln infördes med ärende #3440; programversion och driftsättning framgår av behandlingshistoriken.'

/**
 * Kontantmetoden and an EU goods acquisition (#73): booked at registration,
 * because ML 2023:200 7 kap. 26 and 40 §§ fix the moms period whatever the
 * method. Shown in the systemdokumentation of a cash-method company.
 */
export const KONTANTMETOD_EU_GOODS_RULE =
  'Enligt kontantmetoden bokförs leverantörsfakturor när de betalas. En faktura för varor från ett annat EU-land (unionsinternt förvärv, omvänd skattskyldighet) bokförs ändå när den registreras, daterad som under Varor från annat EU-land, registreringsdatum, och som en registrering enligt faktureringsmetoden (kostnad, beskattningsunderlag på 4515, 4516 eller 4517 mot 4598, beräknad moms på 2614, 2624 eller 2634 och 2645, leverantörsskuld på 2440), eftersom momsen ska redovisas för den period då fakturan utfärdats, senast för perioden med den 15:e i månaden efter leveransen (ML 7 kap. 26 och 40 §§). Betalningen bokförs sedan mot 2440 utan kostnad eller moms. Köp av tjänster från utlandet bokförs som tidigare vid betalning (ML 7 kap. 16 och 34 §§). Regeln infördes med ärende #73; programversion och driftsättning framgår av behandlingshistoriken.'

/**
 * The registration date of an EU goods acquisition (#93), both methods:
 * supplierInvoiceRegistrationDate (lib/bookkeeping/booking-mode.ts).
 */
export const EU_GOODS_REGISTRATION_DATE_RULE =
  'En leverantörsfaktura för varor från ett annat EU-land (unionsinternt förvärv, omvänd skattskyldighet) registreras daterad fakturadatum, men senast den 15:e i månaden efter den månad då varorna levererades när fakturan har ett leveransdatum, eftersom den beräknade utgående och ingående momsen ska redovisas senast för den period som omfattar den dagen (ML 7 kap. 12, 26 och 40 §§). Utan leveransdatum dateras registreringen fakturadatum. Regeln gäller enligt både faktureringsmetoden och kontantmetoden och infördes med ärende #93; programversion och driftsättning framgår av behandlingshistoriken. Redan bokförda verifikationer ändras inte.'

/**
 * Semesterlöneskuld (2920/2940): the automatkontering of the salary run's
 * vacation verifikat under the company's booking method
 * (company_settings.salary_vacation_liability_method), BFN vägledning
 * Bokföring punkt 9.9 c. Text per method and day-value convention.
 */
export function vacationLiabilityRuleText(
  method: 'accrual' | 'remeasure',
  dayValue: 'daily_divisor' | 'percent_4_6',
): string {
  const dagvarde =
    dayValue === 'percent_4_6'
      ? 'Dagvärdet är vid sammalöneregeln 4,6 procent av månadslönen plus semestertillägget, och vid procentregeln semesterlöneprocenten av årslönen delad med antalet semesterdagar.'
      : 'Dagvärdet är vid sammalöneregeln månadslönen delad med 21 vid femdagarsvecka (dagdivisorn för annat schema) plus semestertillägget, och vid procentregeln semesterlöneprocenten av årslönen delad med antalet semesterdagar.'
  const berakning =
    'Skulden beräknas per anställd som obetald semesterlön för intjänade dagar som inte är uttagna: återstående betalda dagar för semesteråret (vid sammanfallande semesterår den del av årets dagar som är intjänad), sparade dagar och, vid semesterår 1 april till 31 mars, dagar som tjänas in under pågående intjänandeår, gånger dagvärdet, plus obetald semesterlön på rörliga lönedelar enligt sammalöneregeln. Sociala avgifter beräknas med varje anställds avgiftssats för året efter värderingsdagen. ' +
    dagvarde
  const andring =
    'Regeln infördes med migration 20261027213121; programversion och driftsättning framgår av behandlingshistoriken, och byte av metod sparas i ändringsloggen. Redan bokförda verifikationer ändras inte.'
  if (method === 'remeasure') {
    return (
      'Vid varje bokförd lönekörning bokförs semesterlöneskulden till sitt beräknade värde: verifikatet för semesterlöneskuld är skillnaden mellan den beräknade skulden per lönekörningens utbetalningsdag, med lönekörningen inräknad, och det som är bokfört på 2920 och 2940. ' +
      berakning +
      ' Kostnadssidan bokförs per anställd på 7090 (kollektivanställda) eller 7290 (övriga) mot 2920 och på 7519 mot 2940, debet när skulden ökar och kredit när den minskar. Belopp inom 1 krona bokförs inte. Samma beräkning kan bokföras per ett passerat datum utan lönekörning (Stäm av i rapporten Semesterskuld), och vid byte till metoden bokförs en första justering per bytesdagen. Varje beräkning sparas som underlag för sitt verifikat. Vid semesterårsavslutet bokförs bara en kvarvarande skillnad. ' +
      andring
    )
  }
  return (
    'Vid varje bokförd lönekörning bokförs en semesteravsättning: debet 7090 (kollektivanställda) eller 7290 (övriga) mot kredit 2920, och debet 7519 mot kredit 2940 med den anställdes avgiftssats. Enligt procentregeln är avsättningen semesterlöneprocenten av den semesterlönegrundande lönen, enligt sammalöneregeln semestertillägget för årets dagar och semesterlön på rörliga lönedelar. Uttagen semester bokförs som lönekostnad och minskar inte 2920 löpande. Vid semesterårsavslutet bokförs skillnaden mot den beräknade skulden som ett justeringsverifikat daterat semesterårets sista dag, och beräkningen sparas som underlag. ' +
    berakning +
    ' Rapporten Semesterskuld visar den beräknade skulden och det bokförda beloppet per datum, och skillnaden kan bokföras per ett passerat datum (Stäm av). ' +
    andring
  )
}

/** Retention and integrity of the stored räkenskapsinformation. */
export const ARCHIVE_RULES = {
  lagringsregel: 'Till och med utgången av det sjunde kalenderåret efter det kalenderår då räkenskapsåret avslutades',
  gallring_tidigare_an: '1 januari det åttonde efterföljande kalenderåret',
  format: 'WORM (Write Once, Read Many)',
  integritetskontroll: 'SHA-256 hashning vid uppladdning, regelbunden verifiering',
  lagringsplats: 'Supabase Storage (krypterad)',
} as const

/** How a locked årsredovisning version is bound to its evidence. */
export const ANNUAL_REPORT_RULES = {
  versionering: 'Låsta versioner är oföränderliga och SHA-256-hashade',
  kontrollunderlag: 'Regelverksprofil, upplysningsbekräftelser och valideringsresultat sparas med versionen',
  underskrifter: 'Undertecknarlista, metod, datum och bevisreferens binds till exakt version',
  inlamning: 'Exakt skickad iXBRL-fil och Bolagsverkets kvittens arkiveras före och efter överföring',
} as const

/** BFNAR 2013:2 p. 9.15: where and how the behandlingshistorik is produced. */
export const BEHANDLINGSHISTORIK_RULES = {
  beskrivning:
    'Skapas automatiskt (BFL 5 kap. 11 §, BFNAR 2013:2 punkt 9.16): registreringstidpunkt och utförare för varje bokföringspost (journal_entries), förändringar via databasens oföränderliga ändringslogg audit_log (kontoplan, inställningar som styr bokföringen, räkenskapsår, API-nycklar, anställdas lönegrunder, kopplingar och ignoreringar av skattekontohändelser, bankrader som ignoreras eller återställs flera på en gång, makuleringar, raderingar), rättelser i samma verifikat (journal_entry_rattelse_log) samt SIE-, bankfils- och migreringsloggar.',
  rapport: 'Rapporter > Export & arkiv > Behandlingshistorik: per räkenskapsår eller datumintervall, som PDF, CSV eller Excel',
  arkivfil:
    'revision/behandlingshistorik.json i detta arkiv (råa loggrader; i ett arkiv som hämtas med en API-nyckel står en rad med behörigheten som krävs i stället för det nyckeln inte får läsa)',
  tidszon: 'Europe/Stockholm i rapporten, UTC i JSON-filen',
} as const

/**
 * Rättelse (BFL 5 kap. 5 §) and period locks as the database enforces them.
 * Stated as the system behaves, not as policy: what is not checked is said.
 */
export const CORRECTION_AND_LOCK_RULES: readonly string[] = [
  'Bokförda verifikationer kan inte ändras eller raderas utanför de två loggade rättelsevägarna nedan; databastriggrar avvisar varje annan skrivning (varaktighet, BFNAR 2013:2 punkt 2.1).',
  'Stornobokning: en ny verifikation omför den felaktiga posten och länkas till originalet, som i sin tur visar rättelseposten. Alltid tillåten.',
  'Rättelse i samma verifikat: uppgifter eller rader stryks och ersätts inom verifikatet; ursprungsvärdet förblir läsbart och vem som rättade och när loggas oföränderligt i rättelseloggen. Tillåten bara i ett öppet, olåst räkenskapsår och för datum efter företagets låsdatum.',
  'Rättelse i samma verifikat spärras dessutom för stornoposter, rader i utländsk valuta, rader med kopplat underlag och rader som hör till en banktransaktion eller betalning; där återstår stornobokning.',
  'Systemet kontrollerar inte om en deklaration har lämnats för perioden. Låsdatumet sätts av företaget efter deklaration, så att bara stornobokning återstår.',
  'Ett stängt eller låst räkenskapsår och datum till och med låsdatumet tar inte emot nya bokföringsposter; spärren ligger i databasen, inte bara i gränssnittet.',
  'Ett utkast som inte bokförs makuleras; det raderas aldrig.',
]
