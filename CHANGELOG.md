# Wijzigingen

## 0.26.0 — 2026-12-02

- De zoekindex vanzelf bijhouden (migratie 019). Het platform onthoudt per object welke stand in de index staat. De worker werkt op de achtergrond bij wat afwijkt: na het aanzetten alles wat er al was, daarna elke wijziging die de outbox miste.
- Is de index nieuw of leeg (een ander kenmerk, de uuid van de index; bijvoorbeeld na een verloren volume), dan indexeert hij alles opnieuw.
- Een stuk dat niet lukt, wordt een uur later opnieuw geprobeerd en houdt de rest niet tegen. De worker meldt de voortgang in zijn log.
- Is de index even weg (of start hij nog), dan zoekt het platform in het register op naam en kenmerken, in plaats van een fout te geven.
- Het indexeren vindt nu ook de gedeelde objecttypen (zoals bij PDF/A).

## 0.25.0 — 2026-12-02

- Woo, fase 3 (OA-ontwerp woo). `/zoeken` combineert de zoekindex (inhoud) met het register: naam, kenmerken en identificatie, ook als de index uit staat (dan geen 503 meer). Erbij: de zoektaal, filters, facetten, sorteren, doel (een Woo-verzoek alleen zakelijk) en de stand bij de behandeling.
- Migratie 018: `woo_verwijzingen` en `woo_zoekslagen`.
  - Een stuk van elders opnemen in een Woo-dossier, met een vaste versie; het stuk blijft waar het is.
  - Toestemming van de eigenaar: een taak, en alleen de eigenaar beslist. Bij bezwaar neemt de behandelaar het stuk toch op, met een reden.
  - Intrekken, en zoekslagen (in het logboek en in de inventarislijst).
- Een stuk in een lopend Woo-verzoek wordt niet vernietigd, onleesbaar gemaakt of op een vernietigingslijst gezet.
- Bijwerken: migratie 018 gaat vanzelf (VPS 2).

## 0.24.0 — 2026-12-02

- Woo, fase 2 (OA-ontwerp woo). Migratie 017: `woo_stukken`, de beoordeling per stuk in een behandeling.
- Routes: `GET /procedures/:id/stukken` (de stukken van het dossier, ook in mappen daarin, met ontbrekende metadata en beoordeling), `PUT /procedures/:id/stukken/:object` (concept), `POST …/bevestigen` (vier ogen: niet door wie beoordeelde; een deels openbaar stuk vraagt een gelakte weergave; daarna sluiten de taken om te bevestigen) en `GET /procedures/:id/inventaris?formaat=csv|html`.
- Bijwerken: migratie 017 gaat vanzelf bij de start (VPS 2).

## 0.23.0 — 2026-12-02

- Woo-verzoeken (OA-ontwerp woo, fase 1). Migratie 016: procedures, procedurelog, taken, werkgroepen en medewerkers_gezien, met RLS per gemeente.
- Routes: `/procedures` (lijst, starten), `/procedures/:id` en de acties stap, verdagen, opschorten, hervatten, besluit, afronden en wijzigen; `/objecten/:id/procedure`; `/taken` (voor mij of bij een stuk; toewijzen, afhandelen); `/werkgroepen` (beheer door informatiebeheer); `/medewerkers` (wie de assistent gebruikte, voor de keuzelijst).
- De eerste taak *informatie vergaren* zet een net ontvangen verzoek door naar die stap.
- Bijwerken: migratie 016 gaat vanzelf bij de start (VPS 2).

## 0.22.1 — 2026-12-01

- De standaardtypen bevatten dossier versie 2 (met soort); nieuwe dossiers krijgen die versie.
- Een object noemt zijn laatste vastlegging en wie die deed (`laatsteWijziging`), voor de kolom *Gewijzigd door* in de verkenner.
- oa-contract 0.16.3.

## 0.22.0 — 2026-12-01

- **Aggregaties** (migratie 015): map, dossier en zaak als object zonder inhoud (gedeelde standaardtypen), en een object erin via `POST /objecten/:id/onderdeel-van` (met gebeurtenis; geen kringen, geen persoonlijke stukken). `GET /objecten/:id/onderdelen`.
- **Erven bij het lezen:** classificatie en bewaartermijn van de dichtstbijzijnde geclassificeerde aggregatie (afwijken alleen met `afwijkingReden`; `POST /objecten/:id/classificatie/volgen`), legal hold, en de minimale vertrouwelijkheid (bij erbij voegen of een strengere aggregatie wordt het stuk verhoogd, met een gebeurtenis; lager zetten wordt geweigerd). Voorstellen voor informatiecategorie, taak, zaak en dossier.
- De bewaartermijn van een aggregatie en wat erin zit gaat in bij afsluiten (status afgesloten); afsluiten vraagt eerst een classificatie. `opslagbescherming` zet bewaartermijn en legal hold ook bij alles in een aggregatie.
- Vernietigingslijsten: een stuk in een aggregatie gaat mee met de aggregatie; een aggregatie is pas kandidaat als alles erin mag. Een legal hold op een aggregatie blokkeert ook onleesbaar maken en PII vernietigen van de stukken erin.
- oa-contract 0.16.2. Ontwerp: `oa-uitrol/docs/ontwerp/aggregaties.md`.

## 0.21.0 — 2026-12-01

- **Vernietigen** (migratie 014). Een persoonlijk stuk of één versie ervan vernietigt de maker zelf; een zakelijk stuk alleen via een vernietigings- of overbrengingslijst, na de bewaartermijn, goedgekeurd door een ander (vier ogen). Inhoud en alle versies gaan uit de opslag (taak `opruimen`), de sleutel wordt vernietigd, metadata en titel verdwijnen; de identificatie, de classificatie en het merkteken `vernietigd` blijven.
- **Logboek:** de vertrouwelijke velden van nieuwe gebeurtenissen (metadata, doorgegeven, reden, toelichting, attributen) zijn versleuteld met de sleutel van het object. Bij vernietiging worden ze afgeschermd; de trigger staat geen andere wijziging toe. De reden van onleesbaar maken, PII vernietigen en legal hold blijft leesbaar.
- **Legal hold** (`POST /objecten/:id/legal-hold`, rol beheerder) en de toets op bewaartermijn en legal hold vóór onleesbaar maken, PII vernietigen en vernietigen. Bij een zakelijk stuk zet de taak `opslagbescherming` de bewaartermijn (Object Lock, GOVERNANCE) en een legal hold ook in S3.
- Instellingen per gemeente: `GET`/`PUT /gemeente/instellingen`. Lijsten: `/vernietiging/kandidaten`, `/vernietigingslijsten` (opstellen, beoordelen, uitvoeren).
- Opgelost: de cache van de metadatavalidatie hield geen rekening met verschillende schema's onder dezelfde naam in verschillende gemeenten (bijvoorbeeld `document@2`); een stuk kon zo tegen het schema van een andere gemeente worden gecontroleerd.
- oa-contract 0.16.1. Ontwerp: `oa-uitrol/docs/ontwerp/vernietigen.md`.

## 0.20.1 — 2026-11-25

- oa-contract 0.16.0.

## 0.20.0 — 2026-11-23

**Archiefregeling 2026.** Ontwerp: `oa-uitrol/docs/ontwerp/archiefregeling-2026.md`.
- Openbaarheid: grond, duur en einddatum zijn verplicht bij "beperkt openbaar" (anders onvolledig); een duur boven het maximum voor de grond is ongeldig.
- Werkomgeving (art. 2.8 onder a): `omgeving` bij nieuwe objecten, versies en anonimiseringen; het platform kort in en vult zichzelf aan (naam, versie, Node.js, besturingssysteem). Bij elke versie in het antwoord en in de gebeurtenis.
- Integriteitscontrole (art. 2.8 onder b): de worker leest elke versie eens per `INTEGRITEIT_DAGEN` (30) terug en vergelijkt de sha256; resultaat in `integriteitscontroles`, de laatste bij elke versie. Een afwijking wordt de gebeurtenis `integriteit.afwijking`, met een melding in het log (mogelijk meldplichtig, art. 7.1).
- PDF/A (art. 2.9): taak `pdfa` bij elke zakelijke versie en elke geanonimiseerde weergave. Gotenberg (`OMZETTER_URL`) zet om naar PDF/A-2b met PDF/UA; titel, auteur, omschrijving, trefwoorden en taal gaan vooraf als documenteigenschappen in een kopie van docx of odt. Weergave `pdf` met `profiel`, versleuteld zoals de versie. Mislukt omzetten: na een uur opnieuw.
- Migratie 013. Nieuwe afhankelijkheid: fflate.
- oa-contract 0.15.0.

## 0.19.0 — 2026-11-23

**Een gemeente sluit zichzelf aan.**
- `PUT /gemeente` (met de dienstsleutel): de integratielaag meldt de thuisgemeente aan na het inloggen, het beheerportaal de gemeente die de beheerder kiest. Een nieuwe gemeente komt in het register; bucket, zoekindex en sleutels ontstaan bij het eerste gebruik. `GET /gemeente` geeft naam en datum van aansluiten.
- Migratie 012: kolom `gemeenten.aangesloten`; de app-rol mag een gemeente toevoegen en haar naam wijzigen, niet verwijderen.
- Elk informatieobject heeft `gemeenteNaam`.
- `GEMEENTEN` mag e-maildomeinen bevatten (`haarlem:Gemeente Haarlem:haarlem.nl`, zoals op VPS 3); het platform negeert die. `GEMEENTEN` is niet meer nodig.
- oa-contract 0.14.0.

## 0.18.1 — 2026-11-20

- oa-contract 0.13.0.

## 0.18.0 — 2026-11-20

**De status van een stuk en het classificatiemodel.** Werkt ook met een eigen statusveld (bijvoorbeeld de zaakstatus in een MDTO-model: ontvangen, in behandeling, afgesloten, geannuleerd).
- Een stuk krijgt een status uit `classificerenVerplichtBij` alleen als het geclassificeerd is, met de attributen die bij die status verplicht zijn (409 `status-vraagt-classificatie`). Een nieuw stuk kan zo'n status dus niet meteen hebben.
- Een status uit `doorgevenBij` gaat in dezelfde transactie naar alle zakelijke stukken in dezelfde zaak (of, zonder zaak, hetzelfde dossier), ook bij een andere versie van het objecttype. Stukken die de status al hebben of al vergrendeld zijn, blijven zoals ze zijn. Is een van de stukken niet klaar, dan krijgt geen enkel stuk de status (409 `status-zaak-onvolledig`, met per stuk wat ontbreekt). De gebeurtenis bij de andere stukken noemt het stuk waar het vandaan kwam (`doorgegeven`); de brondatum en vergrendeling volgen zoals bij een gewone statuswijziging.
- Bij classificeren is een attribuut met `verplichtBij` verplicht als het stuk die status nu heeft.
- Het antwoord op het vastleggen van metadata noemt `doorgegeven`.

## 0.17.0 — 2026-11-19

- `GET /classificatie?versie=N`: die versie van het classificatiemodel, met de selectielijst. Het paneel toont een vastgelegde classificatie daarmee zoals ze is vastgelegd. Een versie die niet bestaat geeft `model: null`.

## 0.16.0 — 2026-11-19

- Standaardattributen in het classificatiemodel (oa-contract 0.11.0): `standaard` en `koppeling` per attribuut.
- Vastleggen: een attribuut dat voor de klasse niet geldt (de openbaarheidsbeperking bij vernietigen), is niet verplicht en wordt niet bewaard.

## 0.15.0 — 2026-11-19

- Ondersteunende stukken met **categorieën en toetsvragen** (oa-contract 0.10.0). Het classificatiemodel accepteert `ondersteunend.categorieen` en `ondersteunend.toetsvragen`.
- `PUT /objecten/:id/classificatie` met `ondersteunend.<code>`; heeft het model toetsvragen, dan is `toetsvragenBevestigd: true` verplicht (anders 422) en wordt het met de classificatie vastgelegd. Met categorieën is het kale `ondersteunend` niet meer te kiezen.
- De klasse van de zaak telt ondersteunende stukken niet meer mee: een kopie of tussenversie in een zaak zegt niets over de klasse van de zaak.

## 0.14.0 — 2026-11-19

- `GET /objecten/:id/zaakclassificatie`: hoe de andere zakelijke stukken in dezelfde zaak zijn geclassificeerd (anders: in hetzelfde dossier), op de rollen `zaak` en `dossier` van het metadatamodel, over alle versies ervan. Alleen klassen, aantallen en de laatste einddatum van het procesobject; geen titels. Alleen klassen die het model nu gebruikt.
- Classificeren als **ondersteunend** (`resultaat: "ondersteunend"`) als het model dat toestaat; de termijn loopt vanaf het classificeren.
- Het classificatiemodel neemt `zoektermen` en `ondersteunend` aan; `GET /classificatie` geeft de zoektermen bij de resultaten.
- Vereist oa-contract 0.9.0.

## 0.13.0 — 2026-11-19

**Een geplande versie wijzigen** (metadatamodel en classificatiemodel). Een versie die nog niet is ingegaan, is nog niet in gebruik en mag nog veranderen; zodra ze geldt, leidt elke wijziging tot een nieuwe versie.

- `POST /objecttypen/:naam/model` en `POST /classificatiemodel` nemen een optionele `vervangt` (het nummer van de geplande versie). In één transactie komt er een nieuwe versie (met de opgegeven ingang, of meteen) en gaat de geplande niet meer in.
- De tabellen blijven alleen-toevoegen: de vervangen versie krijgt een rij in `ingetrokken_versies` met `vervangen_door`, en de gebeurtenis `…ingetrokken` met `vervangenDoor`. Geen stuk kan naar een geplande versie verwijzen, dus er raakt niets los.
- Alleen de versie die nu gepland staat, is te vervangen; anders 409 `niet-gepland`.
- De versielijsten geven bij een intrekking ook `vervangenDoor`.
- Migratie `011_vervangen.sql`.

## 0.12.0 — 2026-11-19

**Ingangsdatum voor een nieuwe modelversie** (metadatamodel en classificatiemodel).

- `POST /objecttypen/:naam/model` en `POST /classificatiemodel` nemen een optionele `ingang` (ISO-datum en -tijd, hoogstens twee jaar vooruit). Leeg of in het verleden: de versie geldt meteen.
- De versie in gebruik is de hoogste versie die is ingegaan en niet is ingetrokken. Tot de ingang blijft de huidige versie gelden voor nieuwe stukken; vastgelegde stukken houden hun versie.
- Zolang er een versie gepland staat, weigert het platform een volgende met 409 `versie-gepland` en een uitleg.
- Nieuw: `POST /objecttypen/:naam/versies/:versie/intrekken` en `POST /classificatiemodel/versies/:versie/intrekken` met `{reden}`. Alleen een geplande versie is in te trekken; hij gaat dan nooit in. De intrekking staat in `ingetrokken_versies` (alleen toevoegen) en als gebeurtenis `objecttype.ingetrokken` of `classificatiemodel.ingetrokken`.
- De versielijsten geven per versie `ingang` en `ingetrokken` (reden, door, op).
- Migratie `010_ingang.sql`: kolom `ingang` (bestaande versies: het moment van publiceren) en de tabel `ingetrokken_versies`, met RLS per gemeente.
- Vereist oa-contract 0.8.2.

## 0.11.1 — 2026-11-10

Het metadatamodel accepteert `geenCategorie` bij het veld voor de Woo-informatiecategorie (oa-contract 0.8.1).

## 0.11.0 — 2026-11-10

**Classificeren, bewaren, vergrendelen en wijzigingsvoorstellen.**

- Migratie 009: `classificatiemodellen` (versies per gemeente), `objecten.classificatie` en `objecten.statusdata` (per status de dag waarop het stuk die status voor het eerst kreeg), en `wijzigingsvoorstellen` (naast het stuk; de inhoud versleuteld met de sleutel van het stuk). Alles met rijbeveiliging per gemeente.
- `GET /classificatiemodel`, `POST /classificatiemodel/controle`, `POST /classificatiemodel` (publiceren, getoetst tegen de statussen van het metadatamodel); `GET /classificatie` (`?alleenModel=1` zonder de lijst).
- `PUT /objecten/:id/classificatie`: klasse en attributen, getoetst tegen het model.
- **Vergrendeld** (status in `vergrendelBij`): geen nieuwe versie (409 `vergrendeld`), geen andere metadata of classificatie, behalve voor een vrijgever. Een geanonimiseerde versie (voor openbaarmaking) mag wel.
- `POST /objecten/:id/voorstellen`, `GET /voorstellen` (open voorstellen alleen voor een vrijgever), `GET /voorstellen/:id/weergave`, `POST /voorstellen/:id/beoordeling`: goedkeuren maakt een versie op naam van de indiener; niet het eigen voorstel; een voorstel op een verouderde versie wordt geweigerd.

## 0.10.0 — 2026-11-10

- Het metadatamodel kan een naam hebben (`config.naam`, hoogstens 80 tekens); een andere naam is een nieuwe versie van het objecttype.
- `GET /objecttypen/:naam/versies` noemt per versie de `modelnaam`.

## 0.9.0 — 2026-11-09

**Kwaliteit van het anonimiseren.**

- Migratie 008: tabel `anonimisering_metingen` (gemeente, dag, herkenner, items), met rijbeveiliging per gemeente. Geen koppeling met het stuk, geen waarden, alleen de dag.
- `POST /objecten/:id/pii/bevestig` neemt een `meting` aan en bewaart die in dezelfde transactie. Het schema laat geen waarden door: de vorm mag alleen `9`, `A`, `a`, spaties en leestekens bevatten, het signaalwoord moet van de vaste lijst komen.
- `GET /anonimisering/kwaliteit?dagen=90&drempel=5`: precisie en "gevonden" (een bovengrens voor de recall) per soort en per herkenner, zekerheid tegen terecht/onterecht, gewijzigde grondslag, en de vormen die medewerkers zelf toevoegden of lieten staan, met een regexp als begin voor een patroon. Een vorm verschijnt pas als hij in minstens `drempel` bevestigingen voorkwam.

## 0.8.0 — 2026-11-09

**Metadatamodellen per gemeente.**

- `GET /metadatamodellen`: de catalogus (MDTO, RGBZ, TMLO, waardelijsten). `POST /metadatamodellen/controle`: een keuze toetsen en de velden tonen, zonder iets vast te leggen.
- `POST /objecttypen/:naam/model`: een keuze publiceren als nieuwe versie van het objecttype, alleen voor deze gemeente (gebeurtenis `objecttype.gepubliceerd`). Andere gemeenten houden de gedeelde versie; stukken houden de versie waarmee ze zijn vastgelegd.
- `GET /objecttypen/:naam/versies`: de versies, eigen en gedeeld, met wie ze publiceerde en welk model.
- Zoeken en indexeren via de rollen in het schema: een RGBZ-veld *titel* komt in de index als naam, filters op informatiecategorie en vertrouwelijkheid werken ongeacht het model. Zoekresultaten hebben `kern`.

## 0.7.2 — 2026-11-09

**De grondslag van een persoonsgegeven aanpassen.**

- `POST /objecten/:id/pii/categorie` (`plaatshouder`, `categorie`): een voorvertoning in een andere AVG-categorie. De waarde gaat over naar de sleutel van die categorie; de plaatshouder blijft. Je moet het origineel kunnen lezen (het niveau van de oude categorie). Na bevestigen ligt de grondslag vast (409). Gebeurtenis `pii.categorie-gewijzigd` (plaatshouder, van, naar; zonder waarde).
- Registreren kan meteen met een andere categorie (`items[].categorie`).
- Geen nieuwe rechten in de database: wijzigen is weghalen en opnieuw toevoegen in één transactie, binnen de regels van migratie 007.

## 0.7.1 — 2026-11-09

`/gezondheid` noemt de versie van het platform (voor de overzichtspagina).

## 0.7.0 — 2026-11-09

**Anonimiseren in het document** (migratie 007, draait vanzelf).

- Registreren als voorvertoning (`voorvertoning: true`): versleuteld en met een vast nummer, maar nog zonder gebeurtenis. `POST /objecten/:id/pii/vervallen` haalt voorvertoningen weg die de medewerker laat staan (bevestigde gegevens blijven).
- `POST /objecten/:id/pii/bevestig`: de voorvertoningen die nog in het document staan worden definitief, de rest vervalt, en het geanonimiseerde document wordt een nieuwe versie (soort anonimisering, met de bronversie). De versies tot en met de bronversie vragen daarna PPL 3.
- Per versie het niveau dat nodig is om haar te lezen (`ppl`) en of ze alleen voor informatiebeheer is (`beperkt`); dat vervangt `pii_tot_versie`.
- `POST /objecten/:id/pii/terugzetten`: een bevestigd gegeven terug in het document (binnen het eigen niveau); de volgende versie vraagt dat niveau.
- `POST /objecten/:id/versies/:n/terugzetten`: een eerdere versie als nieuwe versie (het niveau van die versie, en een reden).
- Sleutel vernietigen met `originelen: "beperken"`: de versies met persoonsgegevens zijn daarna alleen nog voor informatiebeheer. Vernietigen van de originelen zelf loopt via het vernietigingsproces (Archiefwet; Object Lock).

## 0.6.0 — 2026-11-09

**Register van persoonsgegevens** (migratie 006, draait vanzelf). Elk persoonsgegeven dat de medewerker bij anonimiseren bevestigt, staat versleuteld in `pii_register`, met een eigen sleutel per document per AVG-categorie (`pii_sleutels`):

- c1, gewone persoonsgegevens (art. 6): AES-256-GCM;
- c2, bijzondere persoonsgegevens (art. 9): ChaCha20-Poly1305;
- c3, strafrechtelijke gegevens (art. 10): RSA-OAEP met een eigen sleutelpaar (certificaat) per document; de privésleutel staat versleuteld.

De datasleutels zijn verpakt door het sleutelbeheer (OpenBao transit, sleutel `oa-<gemeente>-<object>-pii-cN`). Dezelfde waarde krijgt dezelfde plaatshouder (`[PERSOON 1]`), via een HMAC-zoeksleutel.

- `POST /objecten/:id/pii` registreert en geeft de plaatshouders;
- `GET /objecten/:id/pii` geeft het register zonder waarden;
- `POST /objecten/:id/pii/onthul` geeft waarden, als het niveau van de medewerker (PPL) hoog genoeg is: c1 vraagt PPL 1, c2 PPL 2, c3 PPL 3. Elk inzien is een gebeurtenis;
- `POST /objecten/:id/pii/vernietig` (beheerder) vernietigt de sleutel van een categorie: die waarden zijn daarna onleesbaar (crypto-shredding).

Versies van vóór het anonimiseren bevatten de gegevens nog leesbaar; die geeft het platform alleen aan PPL 3. Vraagt `SLEUTELBEHEER` (lokaal of openbao).

## 0.5.0 — 2026-11-09

Migratie 005: **geanonimiseerde weergaven**. `POST /objecten/:id/versies/:n/anonimisering` legt de door de medewerker bevestigde, geanonimiseerde html vast als weergave bij die versie (soort `geanonimiseerd`, versleuteld zoals de versie, in de bucket van het stuk). Een correctie krijgt een hoger volgnummer; ongewijzigd levert niets nieuws op. De gebeurtenis `anonimisering.vastgelegd` bevat alleen de aantallen per soort, nooit de gegevens. Lezen: `GET …/weergaven/html?soort=geanonimiseerd` (de laatste). Het origineel, de gewone weergave en de zoekindex blijven ongewijzigd. Tests: `test/anonimisering.test.js`.

## 0.4.0 — 2026-11-09

Migratie 004: **zakelijk of persoonlijk**.

- `POST /objecten` kent `aard` (standaard zakelijk). Een persoonlijk stuk heeft geen metadata (409 `persoonlijk-geen-metadata`), staat in een eigen bucket per gemeente (`<voorvoegsel><gemeente>-persoonlijk`, zonder Object Lock), komt niet in de zoekindex en is alleen zichtbaar voor wie het vastlegde; voor anderen bestaat het niet (404).
- `PUT /objecten/:id/aard`: persoonlijk naar zakelijk kan altijd. Versies en weergaven komen als kopie in de bucket van de gemeente; de registratie wijst daarna daarheen; gebeurtenis `aard.gewijzigd`; daarna in de zoekindex. Zakelijk naar persoonlijk kan nog niet (409); dat volgt met de bedenktijd en het verzoek bij de informatiebeheerder. De persoonlijke kopie blijft in het prototype staan.
- Elke aanroep op één object toetst eerst de toegang (`toetsToegang`).
- Tests: `test/persoonlijk.test.js`.

## 0.3.0 — 2026-11-08

Migratie 003: een versie is het origineel (docx, odt …); de html gaat mee als **weergave** (tabel `weergaven`, versleuteld zoals de versie). "Ongewijzigd" wordt bepaald op de weergave, omdat een docx of odt bij elke export anders is. `GET /objecten/:id/versies/:n/weergaven/:formaat`. De zoekindex leest de html-weergave.

## 0.2.0 — 2026-11-07

Fase 1b. Versleuteling per object met OpenBao en onleesbaar maken door de sleutel te vernietigen (OA-ADR-008). Zoeken met OpenSearch, één index per gemeente, met bevestiging van elk resultaat in het register (OA-ADR-007). Beide optioneel. De worker indexeert na elke vastlegging.

## 0.1.1 — 2026-11-07

S3-opslag in de uitrol is SILO, de open-source voortzetting van MinIO (OA-ADR-006).

## 0.1.0 — 2026-11-07

Fase 1 van het werkende prototype: contract, minimaal platform, integratielaag met twee ingangen, assistentkern, paneel en een demo-werkomgeving met de modules metadateren en toegankelijkheid.
