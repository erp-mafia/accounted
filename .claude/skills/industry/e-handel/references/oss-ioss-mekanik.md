---
areas: [moms]
---

# OSS- och IOSS-mekanik

## OSS: unionsordningen för distansförsäljning

### Registreringsförfarande
- Anmälan via Skatteverkets e-tjänst "Moms: särskilda ordningar" (kräver BankID och momsregistrering i Sverige).
- Ikraftträdande: från första dagen i nästkommande kalenderkvartal efter anmälan.
- Frivillig anmälan under tröskeln 99 680 SEK: bindande i minst två kalenderår. Den som är OSS-registrerad kan inte använda tröskeln, även om försäljningen ligger under den (6 kap. 64 a § ML från 2027-01-01, tillämpades så redan tidigare).
- Vid passerande av tröskeln 6 kap. 62 § ML 2023:200: anmälan ska göras senast den 10:e i månaden efter den månad då tröskeln passerades; OSS kan tillämpas retroaktivt från överskridandetransaktionen.
- Identifieringsstat = Sverige för svenska säljare. Vid flytt av etableringsstat krävs avregistrering + omregistrering.

### Deklarationsperiod
- **Kvartalsvis**: Q1 (jan-mar) → deklaration senast 30 april; Q2 → 31 juli; Q3 → 31 oktober; Q4 → 31 januari.
- Betalning samtidigt med deklaration till Skatteverkets särskilda OSS-bankgiro.
- Noll-deklaration krävs även om ingen omsättning skett under perioden.
- **Vilket kvartal en försäljning hör till, från 2027-01-01** (22 kap. 32 a-32 d §§ ML, SFS 2026:1918): kvartalet då varan levereras eller tjänsten tillhandahålls, eller, för det som betalas i förskott, kvartalet då betalningen tas emot. För en plattform som anses ha sålt varan (5 kap. 6 § ML): kvartalet då betalningen godkänns.
- Paragraferna går före 7 kap. ML, så bokslutsmetoden gäller inte i OSS: en vara som levereras i mars 2027 och betalas i april hör till Q1 2027. De gäller svensk moms. För moms i andra EU-länder får de länderna inte heller ha andra tidpunkter för OSS-försäljning (art. 66.2 i direktiv 2006/112/EG, lydelse enligt direktiv (EU) 2025/516).
- **Har den beskattningsgrundande händelsen inträffat före 2027-01-01** gäller de äldre reglerna. Svensk moms följer då 7 kap. ML: perioden då leveransen bokförts eller borde ha bokförts, eller då förskottet tagits emot (14 §), och med bokslutsmetoden perioden då betalningen tas emot (16 §). Det som är levererat men obetalt den 31 december hör med bokslutsmetoden till Q4, även med brutet räkenskapsår (2 kap. 6 § och 7 kap. 16 § ML). Moms i andra EU-länder följer reglerna i respektive land.

### Valutaomräkning
- Deklareras i EUR oavsett faktureringsvaluta.
- Omräkningskurs: ECB:s referenskurs **sista dagen i deklarationsperioden** (eller närmast föregående bankdag om sista dagen ej är bankdag).
- Bokföringen får hållas i SEK med löpande omräkning per transaktion till destinationslandets momssats; vid deklaration sker konsoliderad omräkning till EUR.

### Korrigeringar
- Korrigering av tidigare period görs i en senare deklaration (max 3 år bakåt) med referens till ursprunglig deklarationsperiod.
- Lagstöd: kommissionens genomförandeförordning (EU) 2020/194.
- Retur eller kreditnota = negativ post per destinationsland och momssats i den period kreditnotan ställs ut.

### Underkontostruktur i BAS för OSS
Rekommenderad struktur på **2670**:
- 2670-DE-19 (Tyskland 19 %)
- 2670-DE-7 (Tyskland 7 %)
- 2670-FR-20 (Frankrike 20 %)
- 2670-FR-10 (Frankrike 10 %)
- 2670-FR-5.5 (Frankrike 5,5 %)
- 2670-NL-21, 2670-NL-9, etc. per land och sats.

Motsvarande underkontostruktur på **3106** för försäljningssidan.

## IOSS: importordningen

### Tillämpningsområde
- Försändelser från tredjeland till EU-konsument, **verkligt värde ≤ 150 EUR** exkl. punktskattepliktiga varor.
- Verkligt värde = pris exkl. transport, försäkring och skatter (Tullverkets praxis enligt TFS 2022:5, Unionstullkodexen art. 23).
- Frivilligt: alternativ är standardimportförfarande där mottagaren betalar moms vid gränsen.
- Inte för säljare som omfattas av 18 kap. ML (liten årsomsättning): uttryckligt i 22 kap. 5 och 15 §§ ML från 2027-01-01, tillämpades så redan tidigare.

### Registreringsförfarande
- IOSS-nummer (IM-prefix) tilldelas av Skatteverket vid registrering.
- Försäljare utanför EU måste utse en EU-baserad förmedlare (mellanman): den blir solidariskt ansvarig för momsen.

### Deklarationsperiod
- **Månadsvis**: deklaration + betalning senast sista dagen i månaden efter rapporteringsmånaden. En försäljning hör till månaden då betalningen godkänns, även med bokslutsmetoden: för andra EU-länders moms enligt art. 369n i direktiv 2006/112/EG, för svensk moms från 2027-01-01 (22 kap. 32 och 32 d §§ ML; dessförinnan styr 7 kap. 14 och 16 §§ ML perioden).
- Noll-deklaration krävs vid utebliven omsättning.

### Tullhantering
- IOSS-numret anges i tulldeklarationen (H7 standardförfarande för försändelser ≤ 150 EUR).
- Importen blir momsbefriad (10 kap. 58 § ML, art. 143.1 ca direktivet).
- Saknas IOSS-nummer på paketet → standard importmomshantering, Tullverket tar ut moms av mottagaren (eller transportören som agerar förmedlare).

### Bokföring
- Intäkt på **3106** med underkonto per destinationsland.
- Utgående moms på **2670** med destinationslandets sats.
- Inget importmomskonto (2615/2645) används: själva importen är momsbefriad vid korrekt IOSS-tillämpning.

## Samspel med ordinarie momsdeklaration
- OSS-omsättning ska **inte** redovisas i ordinarie momsdeklaration (Ruta 35 är för B2B intra-EU varor, ej OSS).
- Periodisk sammanställning (VIES) krävs inte för OSS-försäljning (B2C).
- Ingående moms på inköp i destinationslandet dras inte av i OSS-deklarationen. En säljare som är etablerad i Sverige ansöker om återbetalning från det landet i Skatteverkets elektroniska portal (22 kap. 71-72 §§ ML, direktiv 2008/9/EG). Den som måste vara momsregistrerad i landet för annan verksamhet drar i stället av momsen i landets momsdeklaration (art. 369j i direktiv 2006/112/EG). 13:e direktivet (86/560/EEG) gäller bara säljare utan etablering i EU (för svensk moms 22 kap. 63 och 66-68 §§ ML, från 2027-01-01 uttryckligen även i OSS; tillämpades så redan tidigare).

## Avregistrering
- 15 dagars notice till identifieringsstaten innan tillämpning upphör.
- Vid avregistrering pga upphört användande av OSS: karantäntid 2 år innan återanmälan tillåten.
