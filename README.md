# Exact Online MCP Server

Een MCP (Model Context Protocol) server die Claude laat koppelen met
[Exact Online](https://www.exactonline.nl) via de officiële REST API.

- OAuth2-login met automatische token-refresh (access tokens zijn 10 minuten
  geldig, refresh tokens roteren bij elk gebruik — dat wordt hier afgehandeld).
- Alleen-lezen of lezen+schrijven, instelbaar per gebruiker via `.env`.
- Curated tools voor veelgebruikte entiteiten (relaties, facturen, artikelen,
  grootboek) én een generieke `exact_get`/`exact_post`/`exact_put`/`exact_delete`
  tool voor alle overige endpoints.

## Vereisten

- Node.js 18 of hoger
- Een Exact Online account met voldoende rechten voor de acties die je wilt
  uitvoeren
- Een eigen App-registratie in het Exact App Center (zie hieronder)

## 1. App registreren bij Exact Online

Exact Online vereist dat elke applicatie die via de API verbindt eerst
geregistreerd wordt. Dit doe je zelf, met je eigen Exact-account:

1. Ga naar <https://apps.exactonline.com/nl/manage> (of het App Center van
   jouw regio) en log in met je Exact Online account.
2. Maak een nieuwe app aan, bijvoorbeeld genaamd "Claude MCP".
3. Vul bij **Redirect URI** exact in: `http://localhost:8934/callback`
   (of een andere poort, zolang die overeenkomt met `EXACT_REDIRECT_URI` in
   je `.env`).
4. Sla op en kopieer de **Client ID** en **Client Secret** die je krijgt.

> Exact Online kent geen granulaire OAuth-scopes bij registratie — de
> rechten van de ingelogde gebruiker in Exact bepalen wat de API-koppeling
> mag zien/doen. Log dus in met een Exact-gebruiker die de juiste rechten
> heeft voor wat je wilt bereiken.

## 2. Project installeren

```bash
cd exact-online-mcp
npm install
cp .env.example .env
```

Vul in `.env` in:

- `EXACT_CLIENT_ID` / `EXACT_CLIENT_SECRET` — uit stap 1
- `EXACT_REDIRECT_URI` — moet exact overeenkomen met wat je in het App
  Center hebt ingevuld
- `EXACT_COUNTRY` — regio van je Exact Online omgeving (`nl`, `be`, `de`,
  `fr`, `uk`, `es`, `us`)
- `ALLOW_WRITE` — `false` voor alleen-lezen (aanbevolen startpunt),
  `true` om ook aanmaak/wijzig/verwijder-tools te activeren

## 3. Inloggen (eenmalig, en opnieuw als het refresh token verloopt)

```bash
npm run login
```

Dit opent je browser voor de Exact Online inlogpagina, vangt de callback op
via een tijdelijke lokale server, en slaat de tokens op in `tokens.json`
(staat in `.gitignore` — commit dit bestand nooit, het geeft volledige
toegang tot je administratie).

Refresh tokens van Exact Online zijn maximaal 30 dagen geldig; als je langer
dan 30 dagen niet inlogt, moet je `npm run login` opnieuw draaien.

## 4. Bouwen en koppelen aan Claude

```bash
npm run build
```

### Claude Code

```bash
claude mcp add exact-online -- node "C:\Users\JohanLandnicecloud\projects\exact-online-mcp\dist\index.js"
```

### Claude Desktop

Voeg toe aan `claude_desktop_config.json`:

```json
{
  "mcpServers": {
    "exact-online": {
      "command": "node",
      "args": ["C:\\Users\\JohanLandnicecloud\\projects\\exact-online-mcp\\dist\\index.js"]
    }
  }
}
```

Herstart Claude Desktop / Claude Code na het toevoegen.

## Beschikbare tools

**Altijd beschikbaar (lezen):**

- `whoami` — huidige gebruiker + actieve administratie (`activeDivision`)
- `list_divisions` — beschikbare administraties en welke actief is
- `set_division` — wisselt de actieve administratie (geldt voor alle volgende
  aanroepen en blijft bewaard in `tokens.json`; gaat voor op `EXACT_DIVISION`)
- `list_accounts`, `list_contacts`, `list_items`, `list_gl_accounts`,
  `list_sales_invoices`, `list_purchase_invoices`, `list_sales_orders`
  (elk met optionele `top` / `filter` / `select` / `orderby` parameters,
  conform OData)
- `exact_get` — generiek GET-request naar elk REST-endpoint

**Alleen als `ALLOW_WRITE=true`:**

- `exact_post`, `exact_put`, `exact_delete` — generieke schrijf-requests
- `create_sales_invoice`, `create_account`, `update_account`

De volledige lijst van beschikbare endpoints/entiteiten (voor gebruik met
`exact_get`/`exact_post`/etc.) staat in de
[Exact Online REST API reference](https://start.exactonline.nl/docs/HlpRestAPIResources.aspx).

## Beveiliging & rate limits

- `tokens.json` en `.env` bevatten gevoelige gegevens — nooit committen of
  delen.
- Schrijf-acties (facturen, relaties) zijn vaak lastig terug te draaien in
  een boekhouding — laat Claude bij twijfel eerst bevestigen wat er precies
  verstuurd gaat worden.
- Exact Online hanteert rate limits (per minuut en per dag, zichtbaar in de
  `X-RateLimit-*` response headers). Bij overschrijding geeft de API een
  4xx/5xx-fout terug die als tool-fout naar Claude wordt doorgegeven.

## Projectstructuur

```
src/
  config.ts       Leest .env en bepaalt land/regio, division, schrijfmodus
  exactAuth.ts    OAuth2 authorization-url + token exchange/refresh
  exactClient.ts  Authenticated API-client met automatische token-refresh
  tokenStore.ts   Lezen/schrijven van tokens.json
  mcpServer.ts    Alle tool-registraties (gedeeld tussen stdio en HTTP)
  login.ts        Eenmalige interactieve lokale login-flow (npm run login)
  index.ts        stdio-server — voor lokaal gebruik met Claude Code/Desktop
  httpApp.ts      HTTP-server — voor 24/7 hosting, bv. met Copilot Studio
app.js            Startbestand voor Plesk Node.js hosting (laadt dist/httpApp.js)
```

## Deployment op Plesk voor gebruik met Microsoft Copilot Studio

Copilot Studio draait in de cloud en kan geen lokaal proces starten zoals
Claude Code/Desktop dat doen — het moet een **altijd bereikbare HTTPS-URL**
aanspreken. Copilot Studio ondersteunt daarvoor alleen de "Streamable HTTP"
MCP-transport (sinds augustus 2025 geen SSE meer), en als eenvoudigste
authenticatie een **API key in een header**. Dat is precies wat `httpApp.ts`
implementeert.

### 1. Exact Online app bijwerken

Zet in het App Center de **Redirect URI** van je app op je publieke domein,
bijvoorbeeld:

```
https://mcp.juvion.nl/oauth/callback
```

### 2. Bestanden uploaden naar Plesk

Upload de hele projectmap (m.u.v. `node_modules/`) naar de applicatie-hoofdmap
die je bij "Node.js" hebt ingesteld (bv. `/mcp.juvion.nl`) — via Git, FTP, of
Plesk's "Bestandsbeheer".

### 3. Environment variables instellen in Plesk

Vul in het Node.js-paneel van je domein (bij "Aangepaste omgevingsvariabelen")
in:

| Variabele | Waarde |
|---|---|
| `EXACT_CLIENT_ID` | uit het App Center |
| `EXACT_CLIENT_SECRET` | uit het App Center |
| `EXACT_REDIRECT_URI` | `https://mcp.juvion.nl/oauth/callback` |
| `EXACT_COUNTRY` | `nl` (of jouw regio) |
| `ALLOW_WRITE` | `false` om te beginnen — pas later aanzetten indien nodig |
| `MCP_API_KEY` | een lang willekeurig geheim (bv. `openssl rand -hex 32`) |
| `ADMIN_SETUP_KEY` | nog een lang willekeurig geheim, apart van `MCP_API_KEY` |

### 4. Installeren

Gebruik in Plesk het tabblad **"Node.js-opdrachten uitvoeren"** (typ alleen wat
ná `npm` komt, het paneel prefixt dat zelf) om te draaien:

```
install
```

> **Let op — over de `dist/`-map:** deze projectmap bevat al een kant-en-klare
> `dist/` map met gecompileerde JavaScript-bestanden; je hoeft dus **niet**
> `npm run build` te draaien. Op sommige Plesk-installaties gebruikt de
> "Node.js-opdrachten uitvoeren"-console namelijk een verouderde,
> systeem-brede Node.js-versie in plaats van de versie die je voor dit domein
> hebt ingesteld, waardoor `tsc` crasht met een `SyntaxError`. De app zelf
> (via Passenger) draait wél gewoon op de Node.js-versie die je bij dit domein
> hebt geselecteerd, dus de meegeleverde `dist/`-bestanden werken prima. Pas
> je later de broncode in `src/` aan, dan moet je de bijbehorende
> `dist/*.js`-bestanden ook met de hand (of via `tsc` op een machine waar dat
> wél werkt) bijwerken.

Klik na `npm install` op **"App opnieuw opstarten"**.

> **CommonJS, geen ES Modules:** `dist/` en `app.js` zijn bewust in
> CommonJS (`require`/`module.exports`) geschreven, niet in ES Modules
> (`import`/`export`). Phusion Passenger — de Node.js-runner die Plesk
> gebruikt — heeft wisselende/beperkte ondersteuning voor ES Modules en kan
> daar stuklopen zonder bruikbare foutmelding (alleen een generieke "Web
> application could not be started"-pagina). CommonJS werkt overal.
> `src/*.ts` gebruikt nog wel gewone `import`/`export`-syntax (TypeScript
> compileert dat naar CommonJS dankzij `"module": "CommonJS"` in
> `tsconfig.json`).

### 5. Inloggen bij Exact Online

Open in je browser (met je eigen `ADMIN_SETUP_KEY`):

```
https://mcp.juvion.nl/oauth/login?key=<jouw-ADMIN_SETUP_KEY>
```

Log in bij Exact Online; je wordt teruggestuurd naar `/oauth/callback` dat de
tokens opslaat op de server. Dit moet je opnieuw doen als het refresh token
verloopt (na 30 dagen zonder gebruik).

### 5b. Login in leven houden (keep-alive)

Het Exact refresh-token is 30 dagen geldig vanaf uitgifte en wordt bij elk
gebruik vernieuwd. Wordt de koppeling 30 dagen niet gebruikt, dan verloopt het
en moet je opnieuw inloggen. Voorkom dat met een geplande taak in Plesk
(Domeinen → mcp.juvion.nl → **Geplande taken** → type "Een URL ophalen" of
"Shell-opdracht uitvoeren", bv. wekelijks):

```
curl -fsS "https://mcp.juvion.nl/keepalive?key=<ADMIN_SETUP_KEY>"
```

Het antwoord is `{"ok":true,...}`; bij een fout (bv. al verlopen) geeft het
HTTP 500 en moet je opnieuw inloggen via `/oauth/login`.

### 6. MCP server toevoegen in Copilot Studio

1. Ga naar je agent → **Tools** → **Add a tool** → **New tool** → **Model
   Context Protocol**.
2. **Server URL:** `https://mcp.juvion.nl/mcp`
3. **Authentication type:** **API key**
4. **Type:** **Header**, **naam:** `X-API-Key`, **waarde:** jouw `MCP_API_KEY`
5. Sla op en voeg de tool toe aan je agent.

Test daarna in de agent bijvoorbeeld: "Wat is de huidige Exact Online
gebruiker?" (roept de `whoami` tool aan).

### Verschil met de lokale (stdio) variant

De lokale `npm run login` / `npm start` blijven werken voor gebruik met
Claude Code/Desktop op je eigen machine — dat gebruikt een aparte, lokale
`EXACT_REDIRECT_URI` (`http://localhost:8934/...`). Zodra je de redirect URI
in het App Center wijzigt naar het publieke domein (stap 1 hierboven), werkt
de lokale login-flow niet meer met diezelfde app-registratie — voor gebruik
op beide plekken tegelijk heb je twee losse Exact-app-registraties nodig
(elk met hun eigen Client ID/Secret en `tokens.json`).

## Inkoopfacturen boeken (fase 0-2)

Tools: `find_supplier`, `find_gl_account`, `list_journals`, `list_vat_codes`,
`suggest_purchase_booking` (alleen lezen), `prepare_purchase_entry` (boekt niets,
levert een voorbeeld + `draftId`) en `commit_purchase_entry` (boekt echt, alleen
met `ALLOW_WRITE=true`).

- Elke schrijfactie vraagt `division` en weigert als dat niet de actieve
  administratie is.
- `prepare` controleert leverancier, dagboek (type 22), grootboekrekeningen,
  BTW-codes, dubbel factuurnummer (`YourRef`) en het factuurtotaal.
- `commit(auto:true)` (zonder mens, bv. via e-mail) wordt door de **server**
  geweigerd, tenzij de factuur routinematig is: ≥3 eerdere boekingen van die
  leverancier, zelfde dagboek, zelfde grootboek/BTW-patroon (≥80%) en netto
  bedrag tussen 0,5× en 1,5× de mediaan. Anders: voorleggen aan een mens.
- Elke prepare/commit komt in `audit.log`; concepten staan 30 min in `drafts.json`.
- `exact_post/put/delete` en `create_*` staan standaard **uit**
  (`ALLOW_GENERIC_WRITE=true` zet ze aan; niet aanbevolen).
- `npm test` draait de beslislogica (geen Exact nodig).

**Let op:** de webserver serveert bestanden uit de app-map (bv. `package.json`).
`tokens.json`, `drafts.json` en `audit.log` krijgen rechten 600, maar zet ze
bij voorkeur buiten de website-map: maak naast `mcp.juvion.nl` een map
`mcp-data` en zet `TOKEN_STORE_PATH=/var/www/vhosts/juvion.nl/mcp-data/tokens.json`
(daarna opnieuw inloggen via `/oauth/login`).

`src/` bevat deze module niet; `dist/` is leidend (tsc draait niet op de server).

## PDF bij een boeking

1. Lever de PDF aan: in de browser via `https://mcp.juvion.nl/upload` (met de
   `MCP_API_KEY`), of vanuit een flow:
   `POST /upload?name=factuur.pdf`, headers `X-API-Key` en
   `Content-Type: application/pdf`, body = het bestand (max 10 MB).
2. Je krijgt een `uploadId` (24 uur geldig).
3. Geef dat mee aan `prepare_purchase_entry`. Bij `commit` maakt de server een
   document (type 20, inkoopfactuur) met de PDF als bijlage en koppelt dat aan de
   boeking.

Geeft Exact 401/403 op `documents/...`, controleer dan of je app-registratie
rechten heeft voor documenten en log opnieuw in.

## Bonnetjes-app (boeken vanuit een foto of PDF)

`dist/receipts.js` levert `/api` voor https://bonnetjes.apps.juvion.nl:
`GET /api/divisions`, `GET /api/suppliers`, `POST /api/receipts` (bon uitlezen
met Claude en een voorstel maken) en `POST /api/book` (boeken met bijlage).

- Toegang: Microsoft ID-token van de app; alleen `ALLOWED_USERS`.
- Nodig: `APP_ORIGIN`, `ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `ALLOWED_USERS`,
  `ANTHROPIC_API_KEY` (optioneel `ANTHROPIC_MODEL`). Ontbreekt er een, dan staan
  deze routes uit.
- De app kiest per boeking de administratie; de actieve administratie van
  Copilot verandert niet.

## Koppelen aan Claude (custom connector)

Claude praat met `https://mcp.juvion.nl/mcp`. Twee manieren:

**A. Met de API-sleutel (als je organisatie "Request headers" ziet).** In Claude:
Connectors → Add custom connector → URL `https://mcp.juvion.nl/mcp` → Authentication
**No sign-in** → Request headers: `x-api-key` = je `MCP_API_KEY`. Deze functie is in beta en
nog niet overal zichtbaar.

**B. Met inloggen via Microsoft (werkt altijd).** De server is zelf de OAuth-server voor
Claude (`dist/connectorAuth.js`); inloggen gaat via de bestaande Entra-app en alleen
`ALLOWED_USERS` komt erin. Claude krijgt een eigen token van 1 uur (refresh 30 dagen,
roterend); Entra-tokens verlaten de server niet. Tokens staan alleen als hash in
`connector-auth.json` (rechten 600, naast `tokens.json`).

1. Entra-app `ENTRA_CLIENT_ID` → Authentication → **Add a platform → Web** → redirect URI
   `https://mcp.juvion.nl/connector/callback`. (De SPA-redirect van de bonnetjes-app blijft.)
2. Certificates & secrets → **New client secret** → waarde in `ENTRA_CLIENT_SECRET`.
3. Zet `CONNECTOR_PUBLIC_URL=https://mcp.juvion.nl` en herstart.
4. In Claude: Add custom connector → URL `https://mcp.juvion.nl/mcp` → laat de gedetecteerde
   OAuth-instellingen staan → Connect → log in met je Microsoft-account.

Controle: `https://mcp.juvion.nl/.well-known/oauth-authorization-server` geeft JSON.
`X-API-Key` blijft werken voor Copilot Studio en flows. Iemand uit `ALLOWED_USERS` halen
trekt zijn toegang direct in.

## Memoriaal / loonjournaalpost

Tools: `suggest_journal_entry`, `prepare_journal_entry` (boekt niets) en
`commit_journal_entry` (boekt, alleen met `ALLOW_WRITE=true`), via
`generaljournalentry/GeneralJournalEntries`.

- Dagboek moet een memoriaal zijn (type 90). Debet en credit zijn positieve bedragen.
- `prepare` controleert grootboekrekeningen, evenwicht op de cent, het totaal van het
  loonjournaal (`expectedTotal`) en dubbele referenties (`reference`, bv. `Loon 2026-12`,
  staat voor elke regelomschrijving).
- `commit(auto:true)` mag pas als hetzelfde sjabloon (bv. `loon`) in die administratie al
  3 keer via deze server is geboekt met dezelfde rekeningen aan dezelfde kant en het
  totaal tussen 0,8x en 1,25x de mediaan ligt. Bonusmaanden, eindafrekeningen en nieuwe
  looncomponenten komen dus altijd bij een mens.
- Historie in `journal-history.json`, concepten in `journal-drafts.json`, alles in `audit.log`
  (met wie het deed: e-mailadres bij OAuth, `api-key` bij de sleutel).
