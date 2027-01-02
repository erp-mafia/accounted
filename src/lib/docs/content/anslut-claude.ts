import { PROPOSALS_PLACE_SV } from '@/lib/pending-operations/proposals-place'

/**
 * Swedish translation of CONNECT_CLAUDE_MD (src/lib/docs/content/connect-claude.ts).
 *
 * The docs site has no locale routing, so the two languages live at two URLs
 * and cross-link to each other. Keep them in sync: an edit to one is only half
 * an edit.
 */
export const ANSLUT_CLAUDE_MD = `# Anslut Claude

> Prata med din bokföring. Koppla Accounted till Claude (claude.ai, Claude Desktop eller Claude Code) och ställ frågor, kontera transaktioner och förbered momsdeklarationen i vanligt språk. Varje skrivning stannar för ditt godkännande först.

_This page in English: [Connect with Claude](/docs/api/connect-claude)._

Accounted har en [MCP](https://modelcontextprotocol.io)-server som exponerar hela bokföringsmotorn (150+ verktyg) för vilken MCP-klient som helst. Adressen är:

\`\`\`
https://app.accounted.se/api/extensions/ext/mcp-server/mcp?tool_namespace=accounted
\`\`\`

Det finns tre vägar in, beroende på vilken klient du använder. Alla tre når samma verktyg och samma godkännandemodell: läsverktyg svarar direkt, medan skrivverktyg (kontera, markera betald, skapa verifikat, bokslut) **lägger upp en pending operation** som du godkänner i appen under ${PROPOSALS_PLACE_SV}, eller på **/pending**, med ett eget klick på godkännandekortet där Claude visar det, eller i chatten om du bockade i **Godkänn** när du anslöt, innan något bokförs.

## Väg A: claude.ai eller Claude Desktop (ett klick)

**[→ Anslut Accounted till Claude](https://claude.ai/customize/connectors?modal=add-custom-connector&connectorName=Accounted&connectorUrl=https%3A%2F%2Fapp.accounted.se%2Fapi%2Fextensions%2Fext%2Fmcp-server%2Fmcp%3Ftool_namespace%3Daccounted%26client%3Dclaude-connector%26auth%3Drequired)**

Länken öppnar claude.ai med namn och adress ifyllda. Du granskar värdena och godkänner; länken fyller bara i formuläret och ger ingenting i sig. Ingen API-nyckel att hålla reda på.

**Du behöver inget Accounted-konto ännu.** Inloggningen öppnas direkt när du lägger till anslutningen, och där skapar du som ny kontot på plats (BankID eller e-post + 2FA).

**Claude Team eller Enterprise?** Där lägger bara organisationens ägare till kopplingar, och länken ovan fungerar inte för övriga medlemmar. Har ägaren redan lagt till Accounted: öppna Customize → Connectors i Claude, välj Accounted och klicka **Connect**. Varje person loggar in med sitt eget Accounted-konto, så flera i samma bolag kan vara anslutna samtidigt.

**Allt utom Godkänn förvalt, varje bokföringsskrivning stannar ändå.** Godkännandesidan har alla behörigheter utom **Godkänn** förvalda, så ett klick ger Claude läs- och skrivrätt medan det sista godkännandet ligger kvar hos dig. Fäll ut **Behörigheter** och välj **Endast läs** för en läsande anslutning (lista fakturor, läsa rapporter, räkna moms): så kan en granskare ansluta läsande medan du själv har en anslutning med skrivrättigheter för det dagliga arbetet. Bocka bara i **Godkänn** om Claude ska få godkänna sina egna förslag i chatten. Utan **Godkänn** kan Claude inte godkänna, men ditt eget klick på kortet gör det; det som skickas, lämnas in eller raderas öppnar du då i appen. Oavsett behörigheter lägger skrivverktygen (skapa faktura, kontera, bokföra verifikat, köra bokslut) bara upp en pending operation som du godkänner innan något bokförs, och åtkomsten går att återkalla under Agenter › Koppla en agent (\`/settings/api\`).

#### Vad som händer efter klicket

Resten av inställningarna görs på Claudes sida, i den här ordningen:

1. **Connector-dialogen.** claude.ai öppnar **Add custom connector** med namn och adress ifyllda. Kontrollera adressen och gå vidare: dialogen känner av att servern kräver inloggning (**Always required**) och att Claude kan registrera sig själv automatiskt. Behåll de valen och klicka **Add**. Claude Desktop visar samma dialog under Inställningar → Connectors.
2. **Inloggningen öppnas.** claude.ai ber dig ansluta och öppnar Accounteds inloggning (BankID eller e-post + 2FA) följd av godkännandesidan. Den visar ditt bolag med alla behörigheter utom **Godkänn** förvalda. Har du flera bolag listas alla, det som är aktivt i appen först, och du väljer **Läsa och skriva**, **Bara läsa** eller **Ingen åtkomst** för vart och ett; fäll ut **Behörigheter** och välj **Endast läs** för en läsande anslutning. Godkänn, så visas anslutningen som ansluten med Accounteds verktyg listade.
3. **Ställ din första fråga.** Till exempel *"Vilket bolag är jag ansluten till?"*. Härifrån går varje fråga mot det bolaget, och skrivningar stannar under **/pending** tills du bekräftar.

Inloggad, men Claude säger fortfarande att servern inte går att nå? Fråga igen i samma chatt först. Hjälper inte det: öppna Inställningar → Connectors, ta bort anslutningen och lägg till den igen via länken ovan, med autentisering kvar på **Always required**.

#### Lägga till manuellt i stället

I **claude.ai** (Inställningar → Connectors) eller **Claude Desktop** (Inställningar → Connectors → Add custom connector), välj **Add custom connector** och klistra in:

\`\`\`
https://app.accounted.se/api/extensions/ext/mcp-server/mcp?tool_namespace=accounted&client=claude-connector&auth=required
\`\`\`

Behåll alla tre parametrarna. \`tool_namespace=accounted\` väljer verktygsnamnen som guiden utgår från. \`auth=required\` gör att dialogen känner av inloggningen (**Always required**): utan den accepterar servern en anonym handskakning, dialogen föreslår **None**, och en anslutning som läggs till med det förvalet öppnar aldrig inloggningen. Lägger du ändå till adressen utan parametern, välj **Required when the server asks** själv. \`client=claude-connector\` är bara statistik.

## Väg B: Claude Code (plugin)

Bäst i terminalen. Pluginet installerar både anslutningen och åtta färdiga arbetsflöden som följer den svenska bokföringsrytmen, plus två kommandon (\`/accounted:setup\` och \`/accounted:use\`).

\`\`\`text
/plugin marketplace add erp-mafia/accounted
/plugin install accounted@accounted
\`\`\`

Kör sedan \`/mcp\` och logga in med Accounted (samma OAuth-ruta som i väg A). Raden **Skriv** lyder annorlunda här: den säger att klienten kan göra ändringar direkt, eftersom rutan inte kan skilja Claude Code från ett annat program på din dator, och samma nyckel öppnar också REST-API:t. Claude Code går via MCP, där bokföringen läggs som förslag. Börja med \`/accounted:start\`.

| Kommando | Vad det gör |
|---|---|
| \`/accounted:setup\` | Första gången: ansluter (skapar kontot vid behov) och sätter upp bolaget i samtalet |
| \`/accounted:start\` | Ansluter, orienterar och visar vad som behöver göras |
| \`/accounted:bookkeep\` | Betar av obokförda banktransaktioner och kvitton |
| \`/accounted:check\` | Läsande hälsokoll med prioriterad åtgärdslista |
| \`/accounted:month-close\` | Stänger månaden mot produktens checklista |
| \`/accounted:vat\` | Förbereder och stämmer av momsdeklarationen |
| \`/accounted:payroll\` | Månadens lönekörning och underlag för AGI |
| \`/accounted:year-end\` | Bokslut, spärrat mot readiness-kontrollen |
| \`/accounted:clients\` | Alla bolag på anslutningen i en tabell, mest brådskande först |
| \`/accounted:use\` | Knyter den aktuella mappen till ett bolag |

Vill du bara ha anslutningen utan arbetsflödena kopplar \`claude mcp add\` in samma server i Claude Code:

\`\`\`bash
claude mcp add --transport http accounted \\
  "https://app.accounted.se/api/extensions/ext/mcp-server/mcp?tool_namespace=accounted&client=claude-code"
\`\`\`

**Cursor** har inget pluginformat och läser inte \`claude mcp add\`. Lägg i stället till servern i \`~/.cursor/mcp.json\` (globalt) eller \`.cursor/mcp.json\` (per projekt):

\`\`\`json
{
  "mcpServers": {
    "accounted": {
      "url": "https://app.accounted.se/api/extensions/ext/mcp-server/mcp?tool_namespace=accounted&client=cursor"
    }
  }
}
\`\`\`

## Väg C: \`npx accounted-mcp\` med API-nyckel

Bäst när du hellre använder en långlivad API-nyckel än OAuth-flödet, eller när du skriptar.

1. Skapa en API-nyckel i Accounted under **Agenter › Koppla en agent** (\`/settings/api\`, gruppen Utvecklare). En \`gnubok_sk_test_*\`-nyckel läser ditt riktiga bolag men skriver aldrig: en skrivning som går att provköra tvingas till dry-run, och en som inte går att provköra (till exempel \`accounted_categorize_transaction\`) nekas, så den är säker medan du utvärderar; byt till en skarp nyckel (\`gnubok_sk_*\`, utan \`test_\`) när skrivningar ska bokföras.
2. Lägg till bryggan i din \`claude_desktop_config.json\`:
   \`\`\`json
   {
     "mcpServers": {
       "accounted": {
         "command": "npx",
         "args": ["-y", "accounted-mcp"],
         "env": {
           "ACCOUNTED_API_KEY": "gnubok_sk_test_...",
           "ACCOUNTED_CLIENT": "claude-desktop"
         }
       }
     }
   }
   \`\`\`
   Kör du Accounted i egen drift pekar du om bryggan med \`ACCOUNTED_URL\`.
3. Starta om Claude Desktop. Bryggan skickar vidare stdio-JSON-RPC till den hostade MCP-servern över HTTPS, och nyckeln bär de rättigheter du gav den när den skapades.

Nyckelns rättigheter styr exakt vilka verktyg som går att kalla: en nyckel utan skrivrättigheter kan läsa rapporter och reskontror men inte lägga upp en bokföring.

Nyckelvärdet börjar fortfarande med \`gnubok_sk_\`. Det är ett stabilt nyckelformat, inte namnet på integrationen. Befintliga \`gnubok-mcp\`-konfigurationer fortsätter att fungera oförändrade.

## Flera företag, en anslutning

Anslutningen är knuten till dig, inte till ett bolag: en inloggning eller en API-nyckel når varje bolag du är medlem i. \`accounted_list_companies\` listar dem, och \`is_default\` markerar det som används när ett anrop inte anger \`company_id\`. Varje verktygssvar börjar med \`company: { company_id, name, is_default }\`, så du ser alltid vems böcker ett svar kommer från.

Fråga om alla på en gång: \`accounted_client_overview\` ger en rad per bolag (obokfört, inkorg, nästa deadline, senast bokfört) och \`accounted_run_across_companies\` kör ett läsverktyg per bolag och sammanfattar resultaten. Byråteam anger \`scope: { companies: "team" }\` för att täcka alla klienter teamet arbetar med. En skrivning för flera bolag lägger upp en pending operation per bolag under ett gemensamt \`batch_id\`; låg- och medelriskoperationer kan godkännas tillsammans, högriskoperationer en i taget.

I Claude Code knyter du en mapp till ett bolag med \`/accounted:use <namn eller organisationsnummer>\`: kommandot skriver \`.accounted.json\` i mappen, och varje flöde som startas därifrån går mot det bolaget. En mapp per klient är byråmönstret; \`/accounted:clients\` visar hela portföljen varifrån som helst.

En nyckel kan också begränsas till några av dina bolag när du skapar den eller ansluter, och en begränsad nyckel når aldrig de övriga, hur anropet än formuleras. För varje bolag väljer du också Läsa och skriva eller Bara läsa: i ett bolag med Bara läsa kan agenten läsa allt men inte ändra något, oavsett vilka behörigheter nyckeln har. Vill du låsa en anslutning till ett enda bolag lägger du till \`?company=<bolagets id>\` i adressen (eller sätter \`ACCOUNTED_COMPANY\` för bryggan): bolagsväxlingen försvinner helt, varje anrop går mot det bolaget, och ett anrop som anger ett annat \`company_id\` avvisas.

Vill du skicka någon från din egen app direkt in i ett bolag länkar du till \`/oppna/<bolagets id>?next=<sökväg>\` på adressen de loggar in på (byråns egen domän när bolaget är byråns klient). Accounted öppnar bolaget och sedan \`next\`, en sökväg i appen som \`/invoices\`; utan \`next\` hamnar de på sin startsida. Den som är utloggad loggar in först och kommer tillbaka till länken, och ett konto utan tillgång till bolaget får veta det och kan logga in med ett annat. Bolaget öppnas direkt när webbläsaren anger att en person klickade på länken; skickar ett skript webbläsaren dit ber sidan om ett klick först. Länken bär ingen token: den öppnar inget som det inloggade kontot inte själv kan öppna.

## Verktyg som ändrar vart pengar går

Vissa indata avgör vart pengar går: en leverantörs eller anställds bankuppgifter, företagets egna betaluppgifter och kontot som fakturorna visar, kontot en betalfil betalar från och en betallänk på en faktura. Varje verktyg med sådan indata namnger den i sin definition:

\`\`\`json
"_meta": { "accounted/money_destination": ["bankgiro", "plusgiro", "bank_account", "iban", "bic", "bank_name"] }
\`\`\`

Varje post är en egenskap i indata, eller en punktad sökväg till en inbäddad egenskap; ett markerat objekt omfattar allt i det. Markeringen finns på verktyget i \`tools/list\` och i \`accounted_search_tools\` med \`detail: "full"\`, som också når verktygen som \`tools/list\` utelämnar (\`accounted_update_supplier\`, \`accounted_prepare_payments\` med flera, som förbereds via \`accounted_stage_tool\`). \`requires_approval\` bredvid säger om skrivningen väntar på ett godkännande. Läs markeringarna när en session börjar i stället för att hålla en egen lista: ett verktyg som får sådan indata namnger den i markeringen från den release som lägger till den, så en ändrad definition är signalen.

## Få en rutins sammanfattning på mejl

En schemalagd rutin visar sitt resultat i Claude. Vill du ha det på mejl också, skriv det i rutinen: *"Mejla mig sammanfattningen genom Accounted när du är klar."* Mejlet går till adressen du loggar in i Accounted med, vilken mejltjänst du än har, och aldrig till någon annan. Högst tio per bolag och dygn skickas.

## Testa med de här frågorna

Alla tre är rena läsningar och säkra att köra mot ditt riktiga bolag (med en \`gnubok_sk_test_*\`-nyckel kan inget bokföras alls). De går igenom hela läsvägen utan att boka något.

1. **"Visa mina okonterade banktransaktioner och föreslå konteringar."**
   Claude kallar \`accounted_list_uncategorized_transactions\` och sedan \`accounted_suggest_categories\` och går igenom förslagen med dig. Godkänner du ett förslag läggs en \`accounted_categorize_transaction\` upp som pending operation. Ingenting bokförs förrän du bekräftar.
2. **"Vilka fakturor är förfallna?"**
   Claude läser \`accounted_get_ar_ledger\` (kundreskontra) via \`accounted_call_tool\`, eftersom reskontran ligger utanför den vanliga verktygslistan, och listar utestående kundfakturor med åldersfördelning.
3. **"Räkna fram momsen för det här kvartalet och säg om jag kan stänga."**
   Claude kallar \`accounted_get_vat_report\` för momsdeklarationens rutor och sedan \`accounted_vat_close_check\` som letar efter stopp (okonterade rader, ej godkända leverantörsfakturor, saknade kvitton på utgifter på 4 000 kr eller mer, vilket är verktygets tröskel för väsentliga belopp; BFL kräver underlag för varje affärshändelse oavsett belopp) och rapporterar \`ready_to_close\`.

## Tiominuterstestet

En snabb genomgång som visar att anslutningen fungerar innan du släpper in den på skarp data. Kör stegen i ordning. Varje steg säger vad du gör och vad du ska se.

1. **Anslut.** Väg A eller väg B med de förvalda behörigheterna. (En läsande anslutning eller en \`gnubok_sk_test_*\`-nyckel räcker för steg 2 till 5 men kan inte lägga upp skrivningen i steg 6.) → Claude listar Accounteds verktyg (rubriker som *List Uncategorized Transactions* och *VAT Declaration (Momsdeklaration)*).
2. **Kontrollera bolaget.** Fråga *"Vilket bolag är jag ansluten till?"* → Claude namnger bolaget som nyckeln eller samtycket gäller.
3. **Kör fråga 1** (okonterade och konteringsförslag). → En lista med okonterade rader plus förslag. Ingen bokföring sker.
4. **Kör fråga 2** (förfallna fakturor). → Minst en förfallen kundfaktura med åldersfördelning.
5. **Kör fråga 3** (moms och kan jag stänga). → Momsdeklarationens rutor plus en **icke-tom lista med stopp** från \`accounted_vat_close_check\` (okonterade transaktioner, en ej godkänd leverantörsfaktura och en större utgift utan kvitto).
6. **Testa en skrivning.** Be Claude kontera en transaktion. → Claude lägger upp en pending operation och talar om var den väntar. Bokföringen sker **inte** förrän du godkänner på **/pending** eller på kortet (eller i chatten, om anslutningen har **Godkänn**).

Stämmer varje steg är anslutningen rätt kopplad och godkännandemodellen på plats.

## Support

Fastnar du, eller ser ett stopp du inte förstår? Använd supportformuläret i appen under **/help**. Det går direkt till produktteamet med ditt bolag som kontext. Skriv med vilken klient du använder (claude.ai, Desktop eller Code), vilken väg du tog (A, B eller C) och verktygsnamnet från eventuellt felmeddelande.
`
